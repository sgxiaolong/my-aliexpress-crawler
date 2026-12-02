import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { config } from '../src/config/index.js';
import * as tabPool from '../src/services/tabPool.service.js';
import { HttpError } from '../src/utils/httpError.js';
import { VerificationRequiredError, VerificationPages, publicPageUrl } from '../utils/sliderVerification.js';

const source = (await fs.readFile(new URL('../src/services/scrape.service.js', import.meta.url), 'utf8'))
  .replace(/^import[\s\S]*?;\r?\n/gm, '').replace(/^export /gm, '');

test('product and CSP verification failures remain distinct from expired login and release their slot', async () => {
  let released = 0;
  const context = vm.createContext({
    console: { log() {} }, HttpError,
    acquireTabSlot: async () => {}, releaseTabSlot: () => released++,
    getTabPoolStatus: () => ({ activeTabs: 0, maxConcurrentTabs: 1 }),
    scrapeWithTab: async () => { throw new VerificationRequiredError(2); },
    fetchCspUrlByProductId: async () => ({ cspUrl: 'fixture' }),
    scrapeCspProductAttrs: async () => { throw new VerificationRequiredError(2); },
  });
  vm.runInContext(source, context);
  const isVerification = (error) => error.status === 409 && error.errorCode === 'CAPTCHA_REQUIRED' &&
    error.extra.action_required === 'COMPLETE_VERIFICATION' && error.extra.verification_attempts === 2 &&
    error.extra.retryable === false;
  await assert.rejects(context.scrapeProduct('123'), isVerification);
  context.scrapeWithTab = async () => ({ title: 'fixture' });
  await assert.rejects(context.scrapeProduct('123'), (error) => isVerification(error) && error.extra.page_kind === 'csp');
  await assert.rejects(context.scrapeCspAttrs({ cspUrl: 'fixture' }), isVerification);
  context.scrapeWithTab = async () => { throw new Error('SCRAPE_DATA_TIMEOUT: fixture'); };
  await assert.rejects(context.scrapeProduct('123'), { status: 504, errorCode: 'SCRAPE_DATA_TIMEOUT' });
  context.scrapeWithTab = async () => { throw Object.assign(new Error('login required'), { code: 'LOGIN_REQUIRED' }); };
  await assert.rejects(context.scrapeProduct('123'), { status: 401, errorCode: 'COOKIE_EXPIRED_OR_BLOCKED' });
  assert.equal(released, 5);
});

test('both scraper entry points retain blocked pages and remove listeners before a retry', async () => {
  const file = await fs.readFile(new URL('../utils/tabScraper.js', import.meta.url), 'utf8');
  for (const kind of ['product', 'csp']) {
    const start = kind === 'product' ? 'export const scrapeWithTab' : 'export const scrapeCspProductAttrs';
    const end = kind === 'product' ? 'export const scrapeCspProductAttrs' : 'export const disconnectPersistentBrowser';
    const code = file.slice(file.indexOf(start), file.indexOf(end)).replace(/^export /gm, '');
    const page = new EventEmitter();
    let visited = 0, opened = 0;
    Object.assign(page, { isClosed: () => false, close: () => assert.fail('verification page closed'),
      goto: async () => { visited++; }, title: async () => 'CAPTCHA Verification',
      url: () => 'https://sec.aliexpress.com/punish?token=secret' });
    const verificationPages = new VerificationPages(async () => ({ required: true, observed: true }));
    const context = vm.createContext({
      getPersistentBrowser: async () => ({ newPage: async () => { opened++; return page; } }),
      verificationPages, publicPageUrl, console: { log() {} },
      waitForVerifiedData: async () => { throw new VerificationRequiredError(2); },
    });
    vm.runInContext(code + `\nglobalThis.run = ${kind === 'product' ? 'scrapeWithTab' : 'scrapeCspProductAttrs'};`, context);
    await assert.rejects(context.run('123'), { code: 'CAPTCHA_REQUIRED' });
    await assert.rejects(context.run('123'), { code: 'CAPTCHA_REQUIRED' });
    assert.equal(opened, 1);
    assert.equal(visited, 1);
    assert.equal(page.listenerCount('response'), 0);
    assert.equal(page.listenerCount('request'), 0);
    assert.deepEqual(verificationPages.pages(kind), [page]);
  }
});

test('status reports a blocked work page even when the startup page is ready', async () => {
  const file = await fs.readFile(new URL('../utils/tabScraper.js', import.meta.url), 'utf8');
  const code = file.slice(file.indexOf('const inspectSessionPage'), file.indexOf('const injectCookieByDomain')).replace(/^export /gm, '');
  const page = (url) => ({ isClosed: () => false, url: () => url });
  const work = page('https://sec.aliexpress.com/punish?token=secret');
  const error = new VerificationRequiredError(2);
  const context = vm.createContext({
    getPersistentBrowser: async () => {}, publicPageUrl,
    startupPages: { product: page('https://www.aliexpress.com/item/123.html'), csp: page('https://csp.aliexpress.com/') },
    inspectVerification: async (candidate) => ({ observed: true, required: candidate === work, login: false }),
    verificationPages: { entries: new Map([[work, { error }]]), pages: kind => kind === 'product' ? [work] : [] },
  });
  vm.runInContext(code + '\nglobalThis.run = getAliExpressSessionStatus;', context);
  const result = await context.run();
  assert.equal(result.product.status, 'captcha_required');
  assert.equal(result.product.message, error.message);
  assert.equal(result.product.url, 'https://sec.aliexpress.com/punish');
  assert.equal(result.csp.status, 'logged_in');
});

test('one slot owns one page and main-site failure never starts orphan CSP work', async () => {
  let pages = 0, peak = 0, cspCalls = 0, released = 0;
  const pageWork = async value => {
    peak = Math.max(peak, ++pages);
    await new Promise(resolve => setTimeout(resolve, 5));
    pages--;
    return value;
  };
  const context = vm.createContext({
    console: { log() {} },
    HttpError: class extends Error { constructor(status, code, message) { super(message); this.status = status; } },
    acquireTabSlot: async () => {}, releaseTabSlot: () => released++,
    getTabPoolStatus: () => ({ activeTabs: 0, maxConcurrentTabs: 1 }),
    scrapeWithTab: () => pageWork({ title: 'fixture', categoryId: '1' }),
    fetchCspUrlByProductId: async () => ({ cspUrl: 'fixture' }),
    scrapeCspProductAttrs: () => { cspCalls++; return pageWork({ attrs: { size: '1' } }); },
  });
  vm.runInContext(source + '\nglobalThis.run = scrapeProduct;', context);
  await context.run('1');
  assert.equal(peak, 1);
  assert.equal(cspCalls, 1);
  context.scrapeWithTab = async () => { throw new Error('main failed'); };
  await assert.rejects(context.run('2'), /main failed/);
  assert.equal(cspCalls, 1);
  assert.equal(released, 2);
});

test('existing product attribute mappings take precedence over raw specs before applying CSP', async () => {
  const context = vm.createContext({
    ...tabPool, HttpError, console: { log() {} },
    scrapeWithTab: async () => ({
      title: 'Sample', specs: [{ name: 'Material', value: 'Plastic' }, { name: 'Size', value: 'Small' }],
      attributes: { Material: 'Wood', Colour: 'Green' },
    }),
    fetchCspUrlByProductId: async () => ({ cspUrl: 'fixture' }),
    scrapeCspProductAttrs: async () => ({ attrs: { Colour: 'Blue' }, raw: [] }),
  });
  vm.runInContext(source, context);
  const product = await context.scrapeProduct('1');
  assert.deepEqual({ ...product.attributes }, { Size: 'Small', Material: 'Wood', Colour: 'Blue' });
});

test('product and standalone CSP requests share slots and a failed page releases the next request', async t => {
  const previousLimit = config.maxConcurrentTabs;
  config.maxConcurrentTabs = 1;
  t.after(() => { config.maxConcurrentTabs = previousLimit; });
  const productPage = Promise.withResolvers();
  const cspVisits = [];
  const context = vm.createContext({
    ...tabPool, HttpError, console: { log() {} },
    scrapeWithTab: () => productPage.promise,
    fetchCspUrlByProductId: async id => ({ cspUrl: 'csp-' + id }),
    scrapeCspProductAttrs: async url => {
      cspVisits.push(url);
      if (url === 'broken') throw new Error('page failed');
      return { attrs: { size: '1' }, raw: [] };
    },
  });
  vm.runInContext(source, context);

  const product = context.scrapeProduct('1');
  const failed = assert.rejects(context.scrapeCspAttrs({ cspUrl: 'broken' }),
    { status: 500, errorCode: 'CSP_SCRAPE_FAILED' });
  const standalone = context.scrapeCspAttrs({ productId: '2' });
  // Let the URL lookup finish while the product page still owns the only slot.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cspVisits, []);
  assert.deepEqual(tabPool.getTabPoolStatus(), { activeTabs: 1, queuedTabs: 2, maxConcurrentTabs: 1 });

  productPage.resolve({ title: 'fixture' });
  const [, , result] = await Promise.all([product, failed, standalone]);
  assert.deepEqual(cspVisits, ['csp-1', 'broken', 'csp-2']);
  assert.equal(result.attrs_count, 1);
  assert.deepEqual(tabPool.getTabPoolStatus(), { activeTabs: 0, queuedTabs: 0, maxConcurrentTabs: 1 });
});

test('disconnected product and CSP requests leave the queue before the next page opens', async t => {
  const previousLimit = config.maxConcurrentTabs;
  config.maxConcurrentTabs = 1;
  t.after(() => { config.maxConcurrentTabs = previousLimit; });
  const visits = [];
  const context = vm.createContext({
    ...tabPool, HttpError, AbortController, console: { log() {} },
    scrapeWithTab: async id => { visits.push(id); return { title: 'fixture' }; },
    scrapeCspProductAttrs: () => assert.fail('disconnected CSP request started'),
    sendError: () => assert.fail('wrote a response after disconnect'),
  });
  const controllers = (await fs.readFile(new URL('../src/controllers/scrape.controller.js', import.meta.url), 'utf8'))
    .replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, '');
  vm.runInContext(source + '\n' + controllers, context);
  const productResponse = new EventEmitter();
  const cspResponse = new EventEmitter();
  await tabPool.acquireTabSlot();
  try {
    const product = vm.runInContext('scrapeProductController', context)({ query: { id: 'gone' } }, productResponse);
    const csp = vm.runInContext('scrapeCspAttrsController', context)({ body: { cspUrl: 'unused' } }, cspResponse);
    assert.equal(tabPool.getTabPoolStatus().queuedTabs, 2);
    productResponse.emit('close');
    cspResponse.emit('close');
    await Promise.all([product, csp]);
    assert.equal(tabPool.getTabPoolStatus().queuedTabs, 0);
    assert.equal(tabPool.getTabPoolStatus().activeTabs, 1);
    assert.equal(productResponse.listenerCount('close'), 0);
    assert.equal(cspResponse.listenerCount('close'), 0);
  } finally {
    tabPool.releaseTabSlot();
  }
  await context.scrapeProduct('next', { includeCsp: false });
  assert.deepEqual(visits, ['next']);
  assert.equal(tabPool.getTabPoolStatus().activeTabs, 0);
});

for (const [productUrl, cspUrl] of [
  ['https://www.aliexpress.com/item/123.html', 'https://csp.aliexpress.com/user-page'],
  ['https://www.aliexpress.com/item/123.html', 'https://login.aliexpress.com/user/seller/login?bizSegment=CSP&return_url=https%3A%2F%2Fcsp.aliexpress.com%2F'],
  ['https://es.aliexpress.com/item/123.html', 'https://csp.aliexpress.com/user-page'],
]) {
test(`reconnecting Chrome preserves pages on ${new URL(productUrl).hostname} and ${new URL(cspUrl).hostname}`, async () => {
  const file = await fs.readFile(new URL('../utils/tabScraper.js', import.meta.url), 'utf8');
  const code = file.slice(file.indexOf('export const getPersistentBrowser'), file.indexOf('const inspectSessionPage'))
    .replace('export const', 'const');
  const page = url => ({ url: () => url,
    close: () => assert.fail('existing page closed'), goto: () => assert.fail('existing page navigated') });
  const pages = [page(productUrl), page(cspUrl), page('https://example.com/work')];
  const browser = { isConnected: () => true, pages: async () => pages, newPage: () => assert.fail('unnecessary new page') };
  const context = vm.createContext({ persistentBrowser: null, browserLaunchingPromise: null,
    ensureManagedChrome: async () => ({ browserWSEndpoint: 'fixture', reused: true }),
    puppeteer: { connect: async () => browser }, USER_DATA_DIR: 'fixture', CRAWLER_CDP_PORT: 9223,
    resolveSystemChromeExecutable: () => 'fixture-chrome', process: { env: {} },
    COOKIE_FILE: '', CSP_COOKIE_FILE: '', ALIEXPRESS_DOMAIN: '', CSP_DOMAIN: '',
    STARTUP_URLS: ['https://www.aliexpress.com/', 'https://csp.aliexpress.com/'],
    fs: { existsSync: () => true }, URL, console: { log() {} }, startupPages: {},
    injectCookieByDomain: () => assert.fail('reconnecting must not overwrite current cookies'),
    keepCrawlerWindowMinimized: () => assert.fail('existing browser minimized') });
  vm.runInContext(code + '\nglobalThis.run = getPersistentBrowser;', context);
  assert.equal(await context.run(), browser);
  assert.equal(context.startupPages.product, pages[0]);
  assert.equal(context.startupPages.csp, pages[1]);
});
}

test('stopping the service disconnects without closing Chrome or user pages', async () => {
  const file = await fs.readFile(new URL('../utils/tabScraper.js', import.meta.url), 'utf8');
  const code = file.slice(file.indexOf('export const disconnectPersistentBrowser')).replace('export const', 'const');
  let disconnected = 0;
  const context = vm.createContext({ persistentBrowser: {
    disconnect: () => disconnected++, close: () => assert.fail('Chrome must remain open'),
  }, startupPages: { product: {}, csp: {} } });
  vm.runInContext(code + '\nglobalThis.run = disconnectPersistentBrowser;', context);
  await context.run();
  await context.run();
  assert.equal(disconnected, 1);
  assert.equal(context.persistentBrowser, null);
  assert.equal(context.startupPages.csp, null);
});
