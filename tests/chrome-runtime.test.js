import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureManagedChrome, getManagedChromeEndpoint } from '../utils/chromeRuntime.js';

const port = 19223;
const endpoint = `ws://127.0.0.1:${port}/devtools/browser/fixture`;
const offline = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } }); };
const online = () => Response.json({ Browser: 'Chrome/157.0', webSocketDebuggerUrl: endpoint });
const fixture = async (t) => {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'crawler-chrome-'));
  t.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
  return { userDataDir, port, executablePath: 'fixture-chrome.exe' };
};

test('普通 Chrome 使用原资料目录，服务重连忽略旧端口文件且不重复启动', async t => {
  const options = await fixture(t);
  await fs.writeFile(path.join(options.userDataDir, 'login-data-fixture'), 'keep original data');
  await fs.writeFile(path.join(options.userDataDir, 'DevToolsActivePort'), '1470\n/devtools/browser/old');
  const transport = t.mock.method(globalThis, 'fetch', offline);
  let launches = 0;
  options.launch = (exe, args, spawnOptions) => {
    launches++;
    assert.equal(exe, options.executablePath);
    assert.ok(args.includes(`--user-data-dir=${options.userDataDir}`));
    assert.ok(args.includes(`--remote-debugging-port=${port}`));
    assert.equal(args.some(arg => /enable-automation|password-store|mock-keychain|no-sandbox|disable-sync/.test(arg)), false);
    assert.equal(spawnOptions.detached, true);
    transport.mock.mockImplementation(online);
    return Object.assign(new EventEmitter(), { unref() {} });
  };
  assert.deepEqual(await ensureManagedChrome(options), { browserWSEndpoint: endpoint, reused: false });
  assert.deepEqual(await ensureManagedChrome(options), { browserWSEndpoint: endpoint, reused: true });
  assert.equal(launches, 1);
  assert.equal(await fs.readFile(path.join(options.userDataDir, 'login-data-fixture'), 'utf8'), 'keep original data');
  assert.equal(await fs.readFile(path.join(options.userDataDir, 'DevToolsActivePort'), 'utf8'), '1470\n/devtools/browser/old');
  // 浏览器重开后调试标识变化，不能凭固定端口误认另一个实例。
  transport.mock.mockImplementation(() => Response.json({ Browser: 'Chrome/157', webSocketDebuggerUrl: endpoint + '-other' }));
  await assert.rejects(ensureManagedChrome(options), /未登记/);
  assert.equal(launches, 1);
});

test('其他 Profile 或未登记的浏览器占用端口时拒绝复用', async t => {
  const options = await fixture(t);
  t.mock.method(globalThis, 'fetch', online);
  options.launch = () => assert.fail('must not launch into an occupied port');
  await assert.rejects(ensureManagedChrome(options), /未登记/);
  await fs.writeFile(path.join(options.userDataDir, 'crawler-browser.json'), JSON.stringify({
    userDataDir: path.join(options.userDataDir, 'other'), browserWSEndpoint: endpoint,
  }));
  await assert.rejects(ensureManagedChrome(options), /未登记/);
});

test('端口非 CDP、超时或返回异机地址时不启动或连接浏览器', async t => {
  const options = await fixture(t);
  options.launch = () => assert.fail('must not launch before resolving the port conflict');
  const transport = t.mock.method(globalThis, 'fetch', () => new Response('', { status: 503 }));
  await assert.rejects(ensureManagedChrome(options), /HTTP 503/);
  transport.mock.mockImplementation(() => { throw new Error('timeout'); });
  await assert.rejects(ensureManagedChrome(options), /无法确认/);
  transport.mock.mockImplementation(() => Response.json({ Browser: 'Chrome/157', webSocketDebuggerUrl: 'ws://example.test:19223/devtools/browser/foreign' }));
  await assert.rejects(ensureManagedChrome(options), /本机浏览器/);
});

test('启动失败及时报告，不能把失败的浏览器登记为可复用', async t => {
  const options = await fixture(t);
  t.mock.method(globalThis, 'fetch', offline);
  const error = new Error('spawn failed');
  options.launch = () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => child.emit('error', error));
    return child;
  };
  await assert.rejects(ensureManagedChrome(options), failure => failure === error);
  await assert.rejects(fs.access(path.join(options.userDataDir, 'crawler-browser.json')), { code: 'ENOENT' });
  assert.equal(await getManagedChromeEndpoint(options), null);
});
