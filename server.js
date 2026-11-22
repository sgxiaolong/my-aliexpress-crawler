import { config } from "./src/config/index.js";
import { createApp } from "./src/app.js";
import { disconnectPersistentBrowser, getPersistentBrowser } from "./utils/tabScraper.js";

const app = createApp();

const shutdown = async () => {
  console.log("\n接收到退出信号，正在断开连接；采集 Chrome 和登录页面继续保留...");
  await disconnectPersistentBrowser();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

const server = app.listen(config.port, config.host, async () => {
  console.log("==========================================================");
  console.log("AliExpress crawler service started");
  console.log(`Role: scrape-executor`);
  console.log(`URL: http://${config.host}:${config.port}`);
  console.log("==========================================================");

  getPersistentBrowser().catch((err) =>
    console.error("后台预热启动浏览器出现警示:", err.message)
  );
});

server.once("error", (error) => {
  console.error(`AliExpress crawler failed to listen on ${config.host}:${config.port}:`, error.message);
  process.exit(1);
});
