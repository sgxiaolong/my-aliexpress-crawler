import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";

const recordPath = (userDataDir) => path.join(userDataDir, "crawler-browser.json");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readEndpoint = async (port) => {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("CRAWLER_CDP_PORT 必须是 1 到 65535 的端口号");
  }
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${port}/json/version`, {
      signal: AbortSignal.timeout(1_500),
    });
  } catch (error) {
    if (error.cause?.code === "ECONNREFUSED") return null;
    throw new Error(`无法确认采集 Chrome 端口 ${port} 的状态`, { cause: error });
  }
  if (!response.ok) throw new Error(`采集 Chrome 端口 ${port} 返回 HTTP ${response.status}`);
  const version = await response.json();
  const endpoint = URL.parse(version.webSocketDebuggerUrl);
  if (!/^Chrome\//.test(version.Browser || "") || !endpoint ||
      endpoint.protocol !== "ws:" || endpoint.hostname !== "127.0.0.1" ||
      Number(endpoint.port) !== port || !endpoint.pathname.startsWith("/devtools/browser/")) {
    throw new Error(`采集 Chrome 端口 ${port} 未返回有效的本机浏览器调试地址`);
  }
  return endpoint.href;
};

// 固定 CDP 端口不会更新 DevToolsActivePort。用本 Profile 登记的浏览器实例地址核对归属。
export const getManagedChromeEndpoint = async ({ userDataDir, port }) => {
  const endpoint = await readEndpoint(port);
  if (!endpoint) return null;
  let record;
  try {
    record = JSON.parse(await fs.readFile(recordPath(userDataDir), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (record?.browserWSEndpoint !== endpoint || record?.userDataDir !== path.resolve(userDataDir)) {
    throw new Error(`CDP 端口 ${port} 被未登记的浏览器占用；请核对并关闭旧采集 Chrome 后重试，不会连接其他浏览器`);
  }
  return endpoint;
};

export const ensureManagedChrome = async ({
  userDataDir, port, executablePath, startMinimized = true, timeoutMs = 15_000,
  launch = spawn,
}) => {
  const existing = await getManagedChromeEndpoint({ userDataDir, port });
  if (existing) return { browserWSEndpoint: existing, reused: true };
  if (!executablePath) throw new Error("未找到系统 Chrome，请设置 CRAWLER_CHROME_EXECUTABLE 指向 chrome.exe");
  await fs.mkdir(userDataDir, { recursive: true });
  const args = [
    "--remote-debugging-address=127.0.0.1",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${path.resolve(userDataDir)}`,
    ...(startMinimized ? ["--start-minimized"] : []),
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
  ];
  // 普通系统 Chrome 独立常驻；不附加 Puppeteer 的自动化、密码存储或沙箱参数。
  const child = launch(executablePath, args, { detached: true, windowsHide: false, stdio: "ignore" });
  let failure;
  const onError = (error) => { failure = error; };
  const onExit = (code) => { failure = new Error(`采集 Chrome 启动后退出（${code}），请检查该 Profile 是否已被其他 Chrome 占用`); };
  child.once("error", onError);
  child.once("exit", onExit);
  child.unref();
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (failure) throw failure;
      const endpoint = await readEndpoint(port);
      if (failure) throw failure;
      if (endpoint) {
        await fs.writeFile(recordPath(userDataDir), JSON.stringify({
          userDataDir: path.resolve(userDataDir), browserWSEndpoint: endpoint,
        }) + "\n", "utf8");
        return { browserWSEndpoint: endpoint, reused: false };
      }
      await delay(250);
    }
    throw new Error(`采集 Chrome 未在 ${timeoutMs} 毫秒内于端口 ${port} 就绪；浏览器保留供排查`);
  } finally {
    child.removeListener("error", onError);
    child.removeListener("exit", onExit);
  }
};
