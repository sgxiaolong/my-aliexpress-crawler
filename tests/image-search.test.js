import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";

const cdn = "https://ae-pic-a1.aliexpress-media.com/kf/sample.jpg";
const result = "https://es.aliexpress.com/w/wholesale-.html?filename=OSS%2Fsample";
const jpeg = Buffer.from([255, 216, 255, 217]);

test("网页搜同款使用 CSP 图片，只接受本次搜索产生的官方结果页", async t => {
  let openedPages = 0, uploadedFile, retained, blocked = false;
  const browser = {
    async newPage() {
      openedPages++;
      let current = "about:blank";
      let closed = false;
      const target = { url: () => current, page: async () => page, opener: () => null,
        createCDPSession: async () => ({ send: async () => ({}), detach: async () => {} }) };
      const page = {
        target: () => target, url: () => current, isClosed: () => closed, close: async () => { closed = true; },
        goto: async link => { current = link; }, bringToFront: async () => {},
        waitForSelector: async selector => selector.includes("file") ? {
          uploadFile: async file => {
            uploadedFile = file;
            assert.deepEqual(await fs.readFile(file), jpeg);
            current = result;
          },
        } : { click: async () => {} },
        waitForFunction: async () => {},
      };
      retained = page;
      return page;
    },
    async waitForTarget(check) {
      assert.equal(check({ url: () => result, opener: () => null }), false);
      assert.ok(check(retained.target()));
      return retained.target();
    },
  };
  t.mock.module("../utils/tabScraper.js", { namedExports: { getPersistentBrowser: async () => browser } });
  t.mock.module("../utils/sliderVerification.js", { namedExports: { inspectVerification: async () => ({ required: blocked }) } });
  const { downloadSearchImage, isImageSearchResult, openImageSearch } = await import("../src/services/imageSearch.service.js");
  await t.test("文件写入、正常结果和临时文件清理", async child => {
    child.mock.method(globalThis, "fetch", async url => {
      assert.equal(String(url), cdn);
      return new Response(jpeg);
    });
    assert.equal(await openImageSearch(cdn), result);
    assert.equal(retained.isClosed(), false);
    await assert.rejects(fs.stat(uploadedFile), { code: "ENOENT" });
  });
  await t.test("验证页保留给用户，不提交图片或报告成功", async child => {
    child.mock.method(globalThis, "fetch", async () => new Response(jpeg));
    blocked = true;
    uploadedFile = null;
    await assert.rejects(openImageSearch(cdn), { status: 409, errorCode: "IMAGE_SEARCH_ACTION_REQUIRED" });
    assert.equal(uploadedFile, null);
    assert.equal(retained.isClosed(), false);
    blocked = false;
  });
  await t.test("非官方地址和跳转在下载前拦截，不创建浏览器标签", async child => {
    let calls = 0;
    child.mock.method(globalThis, "fetch", async () => {
      calls++;
      return new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/sample.jpg" } });
    });
    const count = openedPages;
    for (const bad of ["https://alicdn.com.example.org/a", "https://someone@alicdn.com/a", "http://alicdn.com/a", "https://alicdn.com:444/a"]) {
      await assert.rejects(openImageSearch(bad), { status: 400 });
    }
    assert.equal(calls, 0);
    await assert.rejects(openImageSearch(cdn), { status: 400 });
    assert.equal(calls, 1);
    assert.equal(openedPages, count);
  });
  await t.test("检查格式和流式大小，扩展名可与 CDN 返回的实际格式不同", async child => {
    const responses = [
      new Response("<html>not image</html>"),
      new Response(new Uint8Array(10 * 1024 * 1024 + 1)),
      new Response("RIFF1234WEBPsample"),
    ];
    child.mock.method(globalThis, "fetch", async () => responses.shift());
    await assert.rejects(downloadSearchImage(cdn), { status: 422 });
    await assert.rejects(downloadSearchImage(cdn), { status: 413 });
    assert.equal((await downloadSearchImage(cdn)).extension, "webp");
  });
  assert.equal(isImageSearchResult(result), true);
  for (const url of ["https://es.aliexpress.com/", "https://es.aliexpress.com/w/wholesale-.html", "https://notaliexpress.com/w/x?filename=example"]) {
    assert.equal(isImageSearchResult(url), false);
  }
});
