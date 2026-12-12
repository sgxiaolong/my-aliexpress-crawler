import puppeteer from "puppeteer-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import * as cheerio from "cheerio";
import fs from "fs";
import path from "path";
import { config } from "../src/config/index.js";
import { ensureManagedChrome } from "./chromeRuntime.js";
import { inspectVerification, publicPageUrl, waitForVerifiedData, VerificationPages, VerificationRequiredError } from "./sliderVerification.js";

import { getReviews, parseJsonp, extractDataFromApiResponse, buildProductJson } from "aliexpress-product-scraper";
import { normalizeCookies, ALIEXPRESS_DOMAIN, CSP_DOMAIN } from "./cookieUtils.js";

puppeteer.use(StealthPlugin());

let persistentBrowser = null;
let browserLaunchingPromise = null;
let startupPages = { product: null, csp: null };
const verificationPages = new VerificationPages();
// 始终保留既有独立 Profile 中的登录资料；站点仍可能要求重新验证。
const USER_DATA_DIR = config.userDataDir;
const CRAWLER_CDP_PORT = Number(process.env.CRAWLER_CDP_PORT || 9223);
const SYSTEM_CHROME_EXECUTABLES = [
  process.env.CRAWLER_CHROME_EXECUTABLE,
  process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Google", "Chrome", "Application", "chrome.exe"),
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "Google", "Chrome", "Application", "chrome.exe"),
].filter(Boolean);
/** 速卖通商品详情页 Cookie 存储文件 */
const COOKIE_FILE = config.cookieFile;
/** 跨境卖家中心 CSP Cookie 存储文件 */
const CSP_COOKIE_FILE = config.cspCookieFile;
const STARTUP_URLS = [
  "https://www.aliexpress.com/item/1005012147729552.html",
  "https://csp.aliexpress.com/",
];

const resolveSystemChromeExecutable = () =>
  SYSTEM_CHROME_EXECUTABLES.find((candidate) => fs.existsSync(candidate)) || null;

/**
 * 采集使用独立 Chrome Profile，但 Puppeteer 新建标签页时 Chrome 仍可能把该窗口
 * 激活到前台。通过 CDP 最小化整个采集窗口，让页面继续在后台工作；遇到登录/验证码
 * 时用户仍可自行从任务栏恢复该窗口。
 */
const keepCrawlerWindowMinimized = async (page) => {
  if (String(process.env.CRAWLER_KEEP_WINDOW_MINIMIZED || "true").toLowerCase() === "false") return;
  if (!page || page.isClosed()) return;
  let session = null;
  try {
    session = await page.target().createCDPSession();
    const { windowId } = await session.send("Browser.getWindowForTarget");
    if (windowId) {
      await session.send("Browser.setWindowBounds", {
        windowId,
        bounds: { windowState: "minimized" },
      });
    }
  } catch (error) {
    // 窗口状态调整是非关键能力；DevTools 不支持该命令时不影响采集。
    console.warn("[BrowserPool] 采集窗口后台化失败：", error.message);
  } finally {
    await session?.detach().catch(() => {});
  }
};

/**
 * 从速卖通原始页面/API 数据中提取可选的商品说明书。
 * 只接受 PDF，其他媒体类型不传给店小秘上架流程。
 */
export const extractInstructionManual = (source) => {
  const info = source?.data?.result?.DESC?.instructionInfo ||
    source?.DESC?.instructionInfo ||
    source?.productDescComponent?.instructionInfo ||
    null;
  if (!info?.mediaUrl || String(info.mediaType || "").toUpperCase() !== "PDF") return null;
  return {
    url: String(info.mediaUrl),
    mediaType: "PDF",
    title: info.title ? String(info.title) : null,
  };
};

/**
 * 获取常驻浏览器单例实例（方案 A：单实例常驻 + 多标签页并发池 + 自动复用现存实例 + 并发防冲突）
 */
export const getPersistentBrowser = async () => {
  if (persistentBrowser && persistentBrowser.isConnected()) {
    return persistentBrowser;
  }

  // 防止高并发请求同时启动或连接多个 Chrome。
  if (browserLaunchingPromise) {
    return await browserLaunchingPromise;
  }

  browserLaunchingPromise = (async () => {
    try {
      console.log("🚀 [BrowserPool] 正在连接独立的系统 Chrome...");
      const { browserWSEndpoint, reused: reusedBrowser } = await ensureManagedChrome({
        userDataDir: USER_DATA_DIR,
        port: CRAWLER_CDP_PORT,
        executablePath: resolveSystemChromeExecutable(),
        startMinimized: String(process.env.CRAWLER_KEEP_WINDOW_MINIMIZED || "true").toLowerCase() !== "false",
      });
      persistentBrowser = await puppeteer.connect({ browserWSEndpoint, defaultViewport: null });
      console.log(reusedBrowser
        ? "✅ [BrowserPool] 已复用原有 Chrome Profile，会话与已打开页面保持不变。"
        : `✅ [BrowserPool] 普通系统 Chrome 已以 CDP ${CRAWLER_CDP_PORT} 挂载原有 Profile 启动。`);

      // 仅新启动 Chrome 时加载可选旧 Cookie 文件；重连不覆盖浏览器中的最新登录态。
      const cookieLoadTasks = reusedBrowser ? [] : [
        { file: COOKIE_FILE, label: "速卖通主站", domain: ALIEXPRESS_DOMAIN },
        { file: CSP_COOKIE_FILE, label: "CSP 卖家中心", domain: CSP_DOMAIN },
      ];
      for (const { file, label, domain } of cookieLoadTasks) {
        if (fs.existsSync(file)) {
          try {
            const cookieStr = fs.readFileSync(file, "utf-8").trim();
            await injectCookieByDomain(cookieStr, domain);
            console.log(`🍪 [BrowserPool] ${label} Cookie 载入完成（文件: ${file}）`);
          } catch (err) {
            console.warn(`⚠️ [BrowserPool] ${label} Cookie 载入异常:`, err.message);
          }
        }
      }

      // Reconnecting must never navigate or close pages opened by the user.
      const existingPages = await persistentBrowser.pages();
      const openedStartupPages = await Promise.all(
        STARTUP_URLS.map(async (url) => {
          const origin = new URL(url).origin;
          const existing = existingPages.find((page) => {
            const current = URL.parse(page.url());
            if (!current) return false;
            // AliExpress redirects www product pages to regional hosts such as es.
            // They still use the same Profile; reconnecting must not open another copy.
            if (origin === "https://www.aliexpress.com" &&
                /(^|\.)aliexpress\.com$/.test(current.hostname) &&
                /^\/item\/\d+\.html\/?$/.test(current.pathname)) return true;
            if (current.origin === origin) return true;
            // CSP 未登录时会跳转统一登录域名；重启服务也应复用该页，保留输入内容。
            return origin === "https://csp.aliexpress.com" &&
              ["login.aliexpress.com", "passport.aliexpress.com"].includes(current.hostname) &&
              (current.searchParams.get("bizSegment") === "CSP" ||
                URL.parse(current.searchParams.get("return_url"))?.hostname === "csp.aliexpress.com");
          });
          if (existing) return existing;
          const page = await persistentBrowser.newPage();
          try {
            await page.goto(url, {
              waitUntil: "domcontentloaded",
              timeout: 60000,
            });
            console.log(`[BrowserPool] Startup page opened: ${url}`);
          } catch (err) {
            // Keep the tab open even when a slow page exceeds the navigation timeout.
            console.warn(`[BrowserPool] Startup page navigation warning: ${url}`, err.message);
          }
          return page;
        })
      );
      startupPages = {
        product: openedStartupPages[0] || null,
        csp: openedStartupPages[1] || null,
      };
      if (!reusedBrowser) await keepCrawlerWindowMinimized(startupPages.product || startupPages.csp);
      // 不主动前置任何页面；需要登录或处理验证码时由用户从任务栏打开。

      return persistentBrowser;
    } finally {
      browserLaunchingPromise = null;
    }
  })();

  return await browserLaunchingPromise;
};

const inspectSessionPage = async (page, kind) => {
  if (!page || page.isClosed()) {
    return { status: "unknown", message: "浏览器页面尚未就绪" };
  }

  const snapshot = { url: publicPageUrl(page.url()) };
  const { required: isCaptcha, login: isLogin, observed } = await inspectVerification(page);
  if (!observed) return { status: "unknown", message: "页面正在跳转，等待会话状态确认", url: snapshot.url };

  if (isCaptcha) {
    const blocked = verificationPages.entries.get(page)?.error;
    return { status: "captcha_required", message: blocked?.message || "检测到安全验证，采集时将自动尝试拖动滑块", url: snapshot.url };
  }
  if (isLogin) {
    return { status: "login_required", message: "页面已跳转登录，请在已打开窗口登录", url: snapshot.url };
  }
  if (kind === "csp" && !snapshot.url.includes("csp.aliexpress.com")) {
    return { status: "unknown", message: "CSP 页面正在跳转或尚未加载", url: snapshot.url };
  }
  if (kind === "product" && !snapshot.url.includes("aliexpress.com")) {
    return { status: "unknown", message: "商品页面正在跳转或尚未加载", url: snapshot.url };
  }
  return {
    status: kind === "product" ? "ready" : "logged_in",
    message: kind === "product" ? "商品页可采集，未检测到验证码" : "CSP 后台已登录",
    url: snapshot.url,
  };
};

/**
 * 优先读取当前采集/保留的验证页，再读取启动页面；不导航、不注入 Cookie。
 * 控制台据此展示主站验证码状态与 CSP 登录状态。
 */
export const getAliExpressSessionStatus = async () => {
  try {
    await getPersistentBrowser();
    const statusFor = async (kind) => {
      for (const page of verificationPages.pages(kind)) {
        const status = await inspectSessionPage(page, kind);
        if (["captcha_required", "login_required"].includes(status.status)) return status;
      }
      return inspectSessionPage(startupPages[kind], kind);
    };
    const [product, csp] = await Promise.all([statusFor("product"), statusFor("csp")]);
    return { product, csp };
  } catch (error) {
    const message = error?.message || String(error);
    return {
      product: { status: "offline", message },
      csp: { status: "offline", message },
    };
  }
};

/**
 * 内部通用 Cookie 注入函数（支持指定域名）
 * @param {string} cookieStr - Cookie 字符串
 * @param {string} domain - 目标域名
 */
const injectCookieByDomain = async (cookieStr, domain) => {
  if (!cookieStr) return 0;
  const browser = await getPersistentBrowser();
  const page = await browser.newPage();
  try {
    const parsedCookies = normalizeCookies(cookieStr, domain);
    if (parsedCookies.length > 0) {
      await page.setCookie(...parsedCookies);
    }
    return parsedCookies.length;
  } finally {
    await page.close();
  }
};

/**
 * 方案 A 核心方法：基于多标签页 (Tab) 并行抓取商品信息
 * @param {string} id 商品 ID
 * @param {object} options 配置参数
 */
export const scrapeWithTab = async (
  id,
  { reviewsCount = 10, filterReviewsBy = "all", timeout = 60000 } = {}
) => {
  if (!id) {
    throw new Error("请提供有效的速卖通商品 ID");
  }

  const browser = await getPersistentBrowser();
  // 核心：在常驻浏览器中打开一个新的并发标签页 (Tab)
  const page = await verificationPages.acquire(browser, "product");
  // 浏览器在启动阶段已最小化。这里不能再次切换窗口状态：newPage 会短暂
  // 激活 Chrome，而紧随其后的最小化会造成“前台闪一下再收起”的循环。
  // 新标签继承已最小化的窗口状态，采集过程无需再碰窗口。

  let failure = null;
  let onRequest;
  let onResponse;
  try {
    let apiData = null;

    // 监听发送出去的请求
    onRequest = (req) => {
      const url = req.url();
      if (url.includes("mtop.aliexpress") || url.includes("aliexpress.com/item/")) {
        console.log(`🌐 [HTTP请求] ${req.method()} -> ${publicPageUrl(url)}`);
      }
    };
    page.on("request", onRequest);

    // 监听接收到的 HTTP 响应流
    onResponse = async (response) => {
      const url = response.url();
      const status = response.status();
      if (url.includes("mtop.aliexpress") || url.includes("aliexpress.com/item/")) {
        console.log(`📥 [HTTP响应] 状态码: ${status} | URL: ${publicPageUrl(url)}`);
      }
      if (url.includes("mtop.aliexpress") && url.includes("pdp")) {
        try {
          const text = await response.text();
          console.log(`📦 [API截获] 收到 pdp 详情报文，大小: ${text?.length} 字节`);
          if (text && text.length > 1000) {
            const parsed = parseJsonp(text);
            if (parsed?.data?.result) {
              apiData = parsed;
              console.log(`✨ [API截获] 成功从报文中解析出 JSON API 数据结构！`);
            }
          }
        } catch (err) {
          console.warn(`⚠️ [API截获] 读取详情报文异常:`, err.message);
        }
      }
    };
    page.on("response", onResponse);

    // 访问商品详情页面
    const targetUrl = `https://www.aliexpress.com/item/${id}.html`;
    console.log(`🚀 [页面跳转] 准备打开商品详情页面: ${targetUrl}`);
    await page.goto(targetUrl, {
      waitUntil: "domcontentloaded",
      timeout: timeout,
    }).catch(async (error) => {
      const state = await inspectVerification(page);
      if (!state.required && !state.login) throw error;
    });

    const currentUrl = page.url();
    const pageTitle = await page.title();
    console.log(`📄 [当前页面] 标题: "${pageTitle}" | 最终有效地址: ${publicPageUrl(currentUrl)}`);

    let data = null;
    let instructionManual = null;
    data = await waitForVerifiedData(page, async () => {
      if (apiData) {
        const extracted = extractDataFromApiResponse(apiData);
        if (extracted) {
          instructionManual = extractInstructionManual(apiData);
          console.log(`🎉 [数据提取] 从拦截 API 成功提取商品核心数据！商品标题: ${extracted.subject || extracted.title}`);
          return extracted;
        }
      }

      const runParamsData = await page.evaluate(() => {
        try {
          return window.runParams?.data || null;
        } catch {
          return null;
        }
      }).catch(() => null);

      if (runParamsData && Object.keys(runParamsData).length > 0) {
        instructionManual = extractInstructionManual(runParamsData);
        console.log(`🎉 [数据提取] 从 window.runParams 成功提取商品核心数据！`);
        return runParamsData;
      }
      return null;
    }, { verificationOptions: { onAttempt: (attempt) => console.log(`[验证] 商品 ${id} 自动拖动滑块，第 ${attempt}/2 次`) } });

    if (!data) {
      throw new Error(
        `SCRAPE_DATA_TIMEOUT: 商品 ${id} 页面未在等待时限内返回有效详情数据`
      );
    }

    // 抓取详情描述数据：为避免覆盖当前主详情页的 DOM 状态，采用独立 HTTP 快速拉取策略
    const descriptionUrl = data?.productDescComponent?.descriptionUrl;
    let descriptionDataPromise = Promise.resolve("");
    if (descriptionUrl) {
      descriptionDataPromise = (async () => {
        try {
          // 优先使用轻量级 HTTP 请求拉取描述 HTML，避免对主页面句柄二次跳转
          const resp = await fetch(descriptionUrl, { signal: AbortSignal.timeout(10000) });
          if (!resp.ok) return "";
          const htmlText = await resp.text();
          const $ = cheerio.load(htmlText);
          return $("body").html() || htmlText;
        } catch {
          return "";
        }
      })();
    }

    // 并行抓取评价数据
    const reviewsPromise = getReviews({
      productId: id,
      limit: reviewsCount,
      total: data.feedbackComponent?.totalValidNum || 0,
      filterReviewsBy,
    });

    const [descriptionData, reviews] = await Promise.all([
      descriptionDataPromise,
      reviewsPromise,
    ]);

    const productResult = {
      ...buildProductJson({ data, descriptionData, reviews }),
      instructionManual,
    };

    // 以商品标题 (title) 是否有效非空作为主站抓取是否成功的最终判断依据
    if (!productResult || !productResult.title || String(productResult.title).trim() === "") {
      throw new Error(`SCRAPE_TITLE_EMPTY: 商品 ${id} 抓取主站失败，未能提取到有效的商品标题`);
    }

    return productResult;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (onRequest) page.off("request", onRequest);
    if (onResponse) page.off("response", onResponse);
    await verificationPages.release(page, failure);
  }
};

/**
 * 抓取 CSP 跨境卖家中心竞价报名页面的「商品属性」键值对
 * 策略：拦截页面加载时自动发起的 mtop.ae.price.super.link.bidding.task.query 接口
 *       从响应 JSON 的 keyAttributes 数组中精准提取属性，避免 DOM 噪声污染
 * @param {string} cspUrl - 完整的 CSP 竞价报名页面 URL
 * @param {number} timeout - 超时毫秒数，默认 60000
 * @returns {Promise<{ attrs: Record<string, string>, raw: Array }>}
 */
export const scrapeCspProductAttrs = async (cspUrl, timeout = 60000, { imageOnly = false, requiredSkusOnly = false } = {}) => {
  if (!cspUrl) throw new Error("请提供有效的 CSP 竞价报名页面 URL");

  const browser = await getPersistentBrowser();
  const page = await verificationPages.acquire(browser, "csp");
  // 同上：仅在浏览器启动时最小化一次，避免 CSP 采集新标签反复抢焦点。

  let failure = null;
  let onResponse;
  try {
    console.log(`🏪 [CSP抓取] 正在打开竞价页: ${publicPageUrl(cspUrl)}`);

    /** 存放从网络拦截到的原始 keyAttributes 数组 */
    let capturedKeyAttributes = null;
    let mainImage = null;
    let referenceSkus = null;
    /** CSP 竞价接口给出的完整类目链及其末级类目 */
    let capturedCategoryIdList = [];
    let capturedCategoryId = "";
    let capturedCategoryChain = "";

    // 拦截来自 seller-acs.aliexpress.com 的竞价任务查询接口响应
    onResponse = async (response) => {
      const url = URL.parse(response.url());
      if (
        url?.origin === "https://seller-acs.aliexpress.com" &&
        url.pathname.includes("mtop.ae.price.super.link.bidding.task.query")
      ) {
        try {
          // 提前过滤预检请求或非成功响应报文，避免读取空报文触发 JSON 解析报错
          const status = response.status();
          if (status < 200 || status >= 300) return;
          const reqMethod = response.request().method();
          if (reqMethod === "OPTIONS") return;

          const text = await response.text();
          if (!text || text.trim().length < 5) return;

          console.log(`📦 [CSP-API] 截获竞价任务查询接口，响应大小: ${text.length} 字节`);
          const json = JSON.parse(text, (key, value, context) => {
            // CSP 有时将长编号作为 JSON 数字发送，读取报文原文才能区分相邻 SKU。
            if ((key === "superLinkId" || key === "skuId") && typeof value === "number") return context.source;
            return value;
          });
          const taskInfo = json?.data?.data?.biddingTaskInfo;
          if (taskInfo) {
            const id = taskInfo.superLinkId;
            mainImage = {
              productId: typeof id === "string" || Number.isSafeInteger(id) ? String(id) : "",
              url: typeof taskInfo.superLinkItemMainImg === "string" ? taskInfo.superLinkItemMainImg.trim() : "",
            };
            referenceSkus = { productId: mainImage.productId, rows: taskInfo.superLinkSkuList };
          }
          if (imageOnly || requiredSkusOnly) return;

          // 此接口的标准结构是 data.data.biddingTaskInfo；保留递归兜底，
          // 避免接口外层包装调整后丢失类目信息。
          const extractBiddingTaskInfo = (obj, depth = 0) => {
            if (!obj || typeof obj !== "object" || depth > 6) return null;
            if (Array.isArray(obj.categoryIdList)) return obj;
            for (const value of Object.values(obj)) {
              if (value && typeof value === "object") {
                const found = extractBiddingTaskInfo(value, depth + 1);
                if (found) return found;
              }
            }
            return null;
          };
          const biddingTaskInfo = extractBiddingTaskInfo(json);
          const categoryIdList = Array.isArray(biddingTaskInfo?.categoryIdList)
            ? biddingTaskInfo.categoryIdList
                .map((categoryId) => String(categoryId ?? "").trim())
                .filter(Boolean)
            : [];
          if (categoryIdList.length) {
            capturedCategoryIdList = categoryIdList;
            capturedCategoryId = categoryIdList.at(-1);
            capturedCategoryChain = String(biddingTaskInfo?.supperLinkItemCategory || "").trim();
            console.log(
              `🗂️ [CSP-API] 获取竞价类目：${capturedCategoryIdList.join(" > ")}（末级 ${capturedCategoryId}）`
            );
          }

          // 深度查找响应结构中的 keyAttributes / itemAttributes / attributes
          const extractAttrs = (obj, depth = 0) => {
            if (!obj || typeof obj !== "object" || depth > 6) return null;
            if (Array.isArray(obj.keyAttributes)) return obj.keyAttributes;
            if (Array.isArray(obj.itemAttributes)) return obj.itemAttributes;
            if (Array.isArray(obj.attributes)) return obj.attributes;
            for (const k of Object.keys(obj)) {
              if (obj[k] && typeof obj[k] === "object") {
                const found = extractAttrs(obj[k], depth + 1);
                if (found !== null) return found;
              }
            }
            return null;
          };

          const foundAttrs = extractAttrs(json);
          if (foundAttrs !== null) {
            capturedKeyAttributes = foundAttrs;
            console.log(`✨ [CSP-API] 成功提取到商品竞价属性 (keyAttributes)，共 ${capturedKeyAttributes.length} 项`);
          } else {
            console.warn(`⚠️ [CSP-API] 响应 JSON 中未匹配到 keyAttributes 数组，预览:`, JSON.stringify(json).slice(0, 300));
          }
        } catch (err) {
          console.warn(`⚠️ [CSP-API] 解析响应 JSON 失败:`, err.message);
        }
      }
    };
    page.on("response", onResponse);

    await page.goto(cspUrl, { waitUntil: "domcontentloaded", timeout }).catch(async (error) => {
      const state = await inspectVerification(page);
      if (!state.required && !state.login) throw error;
    });

    const currentUrl = page.url();
    const pageTitle = await page.title();
    console.log(`📄 [CSP页面] 标题: "${pageTitle}" | URL: ${publicPageUrl(currentUrl)}`);

    if (imageOnly || requiredSkusOnly) {
      // 独立查询只等原商品的竞价报文。遇到登录或验证码，保留页面供用户处理。
      await waitForVerifiedData(page, () => imageOnly ? mainImage : referenceSkus, {
        timeoutMs: 25000,
        resolve: async () => { throw new VerificationRequiredError(0, "manual"); },
      });
      return imageOnly ? { mainImage } : { referenceSkus };
    }

    await waitForVerifiedData(page, async () => capturedKeyAttributes, {
      timeoutMs: 25000,
      verificationOptions: { onAttempt: (attempt) => console.log(`[验证] CSP 自动拖动滑块，第 ${attempt}/2 次`) },
    });

    if (capturedKeyAttributes === null) {
      // 截图备查
      const screenshotPath = `./debug_csp_${Date.now()}.png`;
      await page.screenshot({ path: screenshotPath, fullPage: true });
      console.warn(`⚠️ [CSP抓取] 超时未截获到 keyAttributes，诊断截图: ${screenshotPath}`);
      throw new Error("CSP_SCRAPE_TIMEOUT: CSP 竞价页加载已达 25 秒，未截取到竞价属性查询接口的数据返回");
    }

    // 将 keyAttributes 数组转换为简洁键值对格式
    // 原始结构: [{ key, name, valueList: [{ value, valueId }] }]
    /** @type {[string, string][]} */
    const entries = [];
    for (const attr of capturedKeyAttributes) {
      const attrName = attr?.name || attr?.label || attr?.key;
      const attrValue = attr?.valueList?.[0]?.value ?? attr?.value;
      if (attrName != null && attrName !== "" && attrValue != null && attrValue !== "") {
        entries.push([String(attrName), String(attrValue)]);
      }
    }
    const productAttrs = Object.fromEntries(entries);

    console.log(
      `🎉 [CSP抓取] 商品属性提取完成，共 ${Object.keys(productAttrs).length} 个:`,
      productAttrs
    );

    return {
      attrs: productAttrs,
      mainImage,
      referenceSkus,
      // 同时保留原始结构，供调用方按需使用
      raw: capturedKeyAttributes,
      // CSP 竞价类目是店小秘上架的优先分类依据；categoryId 为末级类目。
      categoryIdList: capturedCategoryIdList,
      categoryId: capturedCategoryId,
      categoryChain: capturedCategoryChain,
    };
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    if (onResponse) page.off("response", onResponse);
    await verificationPages.release(page, failure);
  }
};

/**
 * 进程退出只断开 CDP，保留独立 Chrome、登录态与人工操作页面。
 */
export const disconnectPersistentBrowser = async () => {
  if (persistentBrowser) {
    await persistentBrowser.disconnect();
    persistentBrowser = null;
    startupPages = { product: null, csp: null };
  }
};
