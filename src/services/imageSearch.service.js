import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getPersistentBrowser } from "../../utils/tabScraper.js";
import { inspectVerification } from "../../utils/sliderVerification.js";
import { HttpError } from "../utils/httpError.js";

const maxBytes = 10 * 1024 * 1024;
const shopHome = "https://es.aliexpress.com/";
const cameraSelector = '[aria-label="Search by image" i], [class*="picture-search-btn"]';
const inputSelector = '[class*="picture-search-container"] input[type="file"], [class*="upload-container"] input[type="file"]';

function trustedImageUrl(value) {
  let url;
  try { url = new URL(value); } catch { /* handled below */ }
  if (url?.protocol !== "https:" || url.username || url.password || url.port ||
      !/(^|\.)(alicdn\.com|aliexpress-media\.com)$/i.test(url.hostname)) {
    throw new HttpError(400, "IMAGE_SEARCH_INVALID_IMAGE_URL", "CSP 主图地址须为速卖通官方图片 CDN 的 HTTPS 链接");
  }
  return url;
}

function imageExtension(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (bytes.toString("ascii", 0, 2) === "BM") return "bmp";
  throw new HttpError(422, "IMAGE_SEARCH_FORMAT", "速卖通网页支持 JPG、PNG、WebP 和 BMP 主图");
}

export async function downloadSearchImage(imageUrl) {
  let url = trustedImageUrl(imageUrl);
  const signal = AbortSignal.timeout(15000);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetch(url, {
      redirect: "manual", signal, headers: { Accept: "image/jpeg,image/png,image/webp,image/bmp" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.get("location")) {
      await response.body?.cancel();
      url = trustedImageUrl(new URL(response.headers.get("location"), url));
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new HttpError(502, "IMAGE_SEARCH_DOWNLOAD_FAILED", `读取 CSP 主图失败（HTTP ${response.status}）`);
    }
    const tooLarge = () => new HttpError(413, "IMAGE_SEARCH_TOO_LARGE", "CSP 主图超过 10 MB");
    if (Number(response.headers.get("content-length")) > maxBytes) {
      await response.body.cancel();
      throw tooLarge();
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > maxBytes) throw tooLarge();
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks, size);
    return { bytes, extension: imageExtension(bytes) };
  }
  throw new HttpError(502, "IMAGE_SEARCH_DOWNLOAD_FAILED", "CSP 主图地址重定向次数过多");
}

function shopUrl(value) {
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.port && !url.username && !url.password &&
    /^(?:[a-z0-9-]+\.)*aliexpress\.com$/i.test(url.hostname) ? url : null;
}

export function isImageSearchResult(value) {
  const url = shopUrl(value);
  return !!url?.pathname.startsWith("/w/") && !!url.searchParams.get("filename")?.trim();
}

async function showSearchPage(page) {
  const session = await page.target().createCDPSession();
  try {
    const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
    if (bounds?.windowState === "minimized") {
      await session.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
    }
  } finally { await session.detach(); }
  await page.bringToFront();
}

async function checkAccess(page) {
  const state = await inspectVerification(page);
  if (state.login || state.required) {
    throw new HttpError(409, "IMAGE_SEARCH_ACTION_REQUIRED", "请在已打开的采集 Chrome 完成速卖通登录或验证，再点一次搜同款");
  }
}

async function submitSearch(browser, filename) {
  const page = await browser.newPage();
  let resultPage = page;
  try {
    await showSearchPage(page);
    await page.goto(shopHome, { waitUntil: "domcontentloaded", timeout: 20000 });
    await checkAccess(page);
    const camera = await page.waitForSelector(cameraSelector, { visible: true, timeout: 9000 });
    await camera.click();
    const input = await page.waitForSelector(inputSelector, { timeout: 5000 });
    if (!shopUrl(page.url())) throw new Error("图片上传控件不在速卖通网站内");
    const source = page.target();
    await input.uploadFile(filename);
    // waitForTarget also scans existing targets, including popups opened synchronously by the upload.
    const target = await browser.waitForTarget(candidate =>
      (candidate === source || candidate.opener() === source) && isImageSearchResult(candidate.url()), { timeout: 28000 });
    const destination = await target.page();
    if (!destination) throw new Error("结果标签页已关闭");
    resultPage = destination;
    await resultPage.waitForFunction(() => document.readyState !== "loading", { timeout: 7000 });
    await checkAccess(resultPage);
    const searchUrl = resultPage.url();
    if (!isImageSearchResult(searchUrl)) throw new Error("未进入图片搜索结果页");
    await showSearchPage(resultPage);
    if (resultPage !== page) await page.close().catch(() => {});
    return searchUrl;
  } catch (error) {
    if (!resultPage.isClosed()) await checkAccess(resultPage);
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "IMAGE_SEARCH_PAGE_FAILED", "速卖通网页未能完成图片搜索，请查看已打开的采集 Chrome 后重试");
  }
}

export async function openImageSearch(imageUrl) {
  let image;
  try {
    image = await downloadSearchImage(imageUrl);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "IMAGE_SEARCH_DOWNLOAD_FAILED", "获取 CSP 主图失败，请检查图片地址和网络后重试");
  }
  const browser = await getPersistentBrowser();
  const directory = await mkdtemp(path.join(tmpdir(), "smt-image-search-"));
  const file = path.join(directory, `csp-main.${image.extension}`);
  try {
    await writeFile(file, image.bytes);
    return await submitSearch(browser, file);
  } finally {
    await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
    await rmdir(directory);
  }
}
