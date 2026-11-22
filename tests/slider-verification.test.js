import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import http from "node:http";
import puppeteer from "puppeteer-extra";
import {
  inspectVerification, resolveSliderVerification, waitForVerifiedData,
  VerificationPages, VerificationRequiredError, publicPageUrl,
} from "../utils/sliderVerification.js";

const blocked = { observed: true, required: true, login: false, slider: {}, frames: [] };
const clear = { observed: true, required: false, login: false, slider: null, frames: [] };
const fast = { pollMs: 1, renderTimeoutMs: 2, attemptTimeoutMs: 5, durationMs: 0 };

test("a rejected challenge is bounded, preserves the page and never returns business data", async () => {
  let drags = 0;
  await assert.rejects(waitForVerifiedData({}, () => assert.fail("blocked data accepted"), {
    ...fast, inspect: async () => blocked,
    verificationOptions: {
      ...fast, inspect: async () => blocked,
      drag: async () => { drags++; return true; }, refresh: async () => {},
    },
  }), (error) => error.code === "CAPTCHA_REQUIRED" && error.attempts === 2 && error.preservePage);
  assert.equal(drags, 2);
});

test("verification disappearing still requires actual data; unavailable frames are not success", async () => {
  let cleared = false;
  const result = await waitForVerifiedData({}, async () => null, {
    ...fast, timeoutMs: 8, inspect: async () => cleared ? clear : blocked,
    resolve: async () => { cleared = true; return { attempts: 1 }; },
  });
  assert.equal(result, null);
  let checks = 0;
  await assert.rejects(resolveSliderVerification({}, {
    ...fast, inspect: async () => checks++ ? { observed: false, required: false } : blocked,
    drag: async () => true, refresh: async () => {},
  }), { code: "CAPTCHA_REQUIRED" });
});

test("the same request resumes data extraction after verification; login is distinct", async () => {
  let solved = false;
  const data = { title: "fixture", productId: "123" };
  assert.equal(await waitForVerifiedData({}, async () => data, {
    ...fast, inspect: async () => solved ? clear : blocked,
    resolve: async () => { solved = true; return { attempts: 1 }; },
  }), data);
  await assert.rejects(waitForVerifiedData({}, async () => data, {
    inspect: async () => ({ ...clear, login: true }),
  }), { code: "LOGIN_REQUIRED", preservePage: true });
});

test("controller retries retain and reuse a blocked tab without new gestures or new tabs", async () => {
  let state = blocked;
  let created = 0, closed = 0;
  const page = { isClosed: () => false, close: async () => closed++ };
  const browser = { newPage: async () => { created++; return page; } };
  const pages = new VerificationPages(async () => state);
  assert.equal(await pages.acquire(browser, "product"), page);
  const error = new VerificationRequiredError(2);
  await pages.release(page, error);
  for (let retry = 0; retry < 3; retry++) await assert.rejects(pages.acquire(browser, "product"), error);
  assert.equal(created, 1);
  assert.equal(closed, 0);
  assert.deepEqual(pages.pages("product"), [page]);
  state = clear;
  assert.equal(await pages.acquire(browser, "product"), page);
  await pages.release(page);
  assert.equal(closed, 1);
  assert.deepEqual(pages.pages("product"), []);
});

test("diagnostic URLs exclude query credentials and fragments", () => {
  assert.equal(publicPageUrl("https://sec.aliexpress.com/punish?token=secret#secret"), "https://sec.aliexpress.com/punish");
});

test("a navigating challenge iframe cannot be mistaken for cleared verification", async () => {
  const main = { evaluate: async () => ({ required: false, login: false }) };
  const child = {
    frameElement: async () => ({ evaluate: async () => true, dispose: async () => {} }),
    evaluate: async () => { throw new Error('Execution context was destroyed'); },
  };
  const state = await inspectVerification({ frames: () => [main, child], mainFrame: () => main });
  assert.equal(state.observed, false);
});

// Controlled, offline fixtures test mouse events, frame coordinates and DOM visibility.
// They are not evidence that the remote AliExpress risk engine will accept a gesture.
const fixture = ({ modern = false, reject = 0, puzzle = false } = {}) => `<!doctype html>
<title>CAPTCHA Verification</title><style>
body{margin:0} .nc-container,#aliyunCaptcha-sliding-wrapper{margin:40px}
.track{position:relative;width:320px;height:40px;background:#ddd}
.handle{position:absolute;left:0;top:0;width:40px;height:40px;background:#777;cursor:move}
</style><div class="nc-container" id="aliyunCaptcha-sliding-wrapper">
<p>${puzzle ? "Move the puzzle piece into its gap" : "Please drag the slider to the far right"}</p>
<div class="track ${modern ? "" : "nc_scale"}"><span class="handle btn_slide" id="${modern ? "aliyunCaptcha-sliding-slider" : "nc_17_n1z"}"></span></div>
<div class="errloading" hidden><a href="#">Refresh</a></div></div>
<script>(()=>{
const handle=document.querySelector('.handle'), root=document.querySelector('.nc-container');
let start=null, distance=0; window.gestures=0;
handle.addEventListener('mousedown', e=>{start=e.clientX; distance=0; e.preventDefault()});
document.addEventListener('mousemove', e=>{if(start===null)return; distance=Math.max(0,Math.min(280,e.clientX-start));handle.style.left=distance+'px'});
document.addEventListener('mouseup', ()=>{if(start===null)return;start=null;window.gestures++;
if(distance>=280 && window.gestures>${reject}){root.remove();document.title='Product';window.fixtureData={productId:'123',title:'fixture'};parent.postMessage('verified','*')}
else{handle.hidden=true;root.querySelector('.errloading').hidden=false}});
root.querySelector('a').addEventListener('click', e=>{e.preventDefault();handle.hidden=false;handle.style.left='0px';root.querySelector('.errloading').hidden=true});
})();</script>`;

const chromePath = process.env.CRAWLER_CHROME_EXECUTABLE || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
test("real Chrome verifies DOM recognition, iframe offsets, drag and bounded retries", {
  skip: !fs.existsSync(chromePath), timeout: 30000,
}, async (t) => {
  const frameServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(fixture());
  });
  await new Promise((resolve) => frameServer.listen(0, "127.0.0.1", resolve));
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<iframe style="margin:80px 120px;width:500px;height:220px" src="http://127.0.0.1:${frameServer.address().port}"></iframe>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const browser = await puppeteer.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage();
  const browserFast = { pollMs: 25, renderTimeoutMs: 50, attemptTimeoutMs: 200, durationMs: 60 };
  try {
    await t.test("legacy slider in a cross-origin iframe resumes the same data wait", async () => {
      await page.goto(`http://127.0.0.1:${server.address().port}`, { timeout: 5000 });
      const frame = await page.waitForFrame((frame) => frame.url().startsWith(`http://127.0.0.1:${frameServer.address().port}`), { timeout: 5000 });
      await frame.waitForSelector(".nc_scale");
      const result = await waitForVerifiedData(page, () => frame.evaluate(() => window.fixtureData || null), {
        timeoutMs: 500, pollMs: 25, verificationOptions: browserFast,
      });
      assert.equal(result.productId, "123");
      assert.equal(await frame.evaluate(() => window.gestures), 1);
    });
    await t.test("a rejected legacy slider is refreshed and the second gesture succeeds", async () => {
      await page.setContent(fixture({ reject: 1 }));
      assert.deepEqual(await resolveSliderVerification(page, browserFast), { attempts: 2 });
      assert.equal(await page.evaluate(() => window.gestures), 2);
    });
    await t.test("rejection stops after two gestures and leaves the page open", async () => {
      await page.setContent(fixture({ reject: 9 }));
      await assert.rejects(resolveSliderVerification(page, browserFast), { code: "CAPTCHA_REQUIRED", attempts: 2 });
      assert.equal(page.isClosed(), false);
      assert.equal(await page.evaluate(() => window.gestures), 2);
    });
    await t.test("modern slide-to-end succeeds; puzzle variant remains untouched", async () => {
      await page.setContent(fixture({ modern: true }));
      assert.deepEqual(await resolveSliderVerification(page, browserFast), { attempts: 1 });
      await page.setContent(fixture({ modern: true, puzzle: true }));
      await assert.rejects(resolveSliderVerification(page, browserFast), { code: "CAPTCHA_REQUIRED", attempts: 0 });
      assert.equal(await page.evaluate(() => window.gestures), 0);
    });
    await t.test("normal product copy and hidden verification widgets do not trigger a drag", async () => {
      await page.setContent('<title>Product</title><p>Image slider. Sign in. 验证码</p><div style="display:none" class="nc_scale"><span id="nc_1_n1z"></span></div>');
      const state = await inspectVerification(page);
      assert.equal(state.required, false);
      assert.equal(state.login, false);
    });
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => frameServer.close(resolve));
  }
});
