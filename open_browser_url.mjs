import puppeteer from "puppeteer";
import { config } from "./src/config/index.js";
import { getManagedChromeEndpoint } from "./utils/chromeRuntime.js";

const urls = process.argv.slice(2);
if (urls.length === 0) throw new Error("At least one URL is required");

const browserWSEndpoint = await getManagedChromeEndpoint({
  userDataDir: config.userDataDir, port: Number(process.env.CRAWLER_CDP_PORT || 9223),
});
if (!browserWSEndpoint) throw new Error("请先启动采集服务的 Chrome");
const browser = await puppeteer.connect({
  browserWSEndpoint,
  defaultViewport: null,
});

let lastPage = null;
for (const url of urls) {
  const page = await browser.newPage();
  lastPage = page;
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
    console.log(JSON.stringify({ url: page.url(), title: await page.title() }));
  } catch (error) {
    console.log(JSON.stringify({ url: page.url(), warning: error.message }));
  }
}
if (lastPage) await lastPage.bringToFront();
browser.disconnect();
