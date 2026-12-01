import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const samples = JSON.parse(await readFile(new URL('./fixtures/product-and-csp.json', import.meta.url), 'utf8'));
const productApi = 'https://fixture.invalid/mtop.aliexpress.pdp.pc.query';
const cspApi = 'https://seller-acs.aliexpress.com/mtop.ae.price.super.link.bidding.task.query';
const cspPage = 'https://csp.example.invalid/activity';

// Deliver the response to the same page listener used by the running service.
function fixturePage(responseUrl, body) {
  const page = new EventEmitter();
  const frame = { evaluate: async () => ({}) };
  let location;
  return Object.assign(page, {
    frames: () => [frame], mainFrame: () => frame,
    title: async () => 'Sample page', url: () => location,
    isClosed: () => false, close: async () => {},
    async goto(url) {
      location = url;
      const response = {
        url: () => responseUrl, status: () => 200, request: () => ({ method: () => 'GET' }),
        text: async () => body,
      };
      for (const handler of page.listeners('response')) await handler(response);
    },
  });
}

test('商品页和 CSP 页面报文生成的最终商品 JSON', async t => {
  let pages = [];
  const browser = {
    isConnected: () => true,
    pages: async () => [
      { url: () => 'https://www.aliexpress.com/item/90001.html' },
      { url: () => 'https://csp.aliexpress.com/' },
    ],
    newPage: async () => { assert.ok(pages.length, 'unexpected browser page'); return pages.shift(); },
  };
  t.mock.module('../utils/chromeRuntime.js', {
    namedExports: { ensureManagedChrome: async () => ({ reused: true, browserWSEndpoint: 'fixture' }) },
  });
  t.mock.module('puppeteer-extra', { defaultExport: { use() {}, connect: async () => browser } });
  t.mock.method(globalThis, 'fetch', async url => {
    const lookup = new URL(url);
    assert.ok(lookup.pathname.endsWith('/bidding/csp-url'));
    assert.equal(lookup.searchParams.get('super_link_id'), '90001');
    return Response.json({ data: { csp_url: cspPage, period_name: 'sample', activity_id: 21, task_id: 22 } });
  });
  const { scrapeProduct } = await import('../src/services/scrape.service.js');
  const specs = samples.product.data.result.PRODUCT_PROP_PC.showedProps;
  const productAttrs = { Material: 'Plastic', Shape: 'Square', 'Drawer count': 0 };

  async function collect(product, csp) {
    const body = 'sampleCallback(' + JSON.stringify(product, null, 4) + ')';
    pages = [fixturePage(productApi, body)];
    if (csp) pages.push(fixturePage(cspApi, JSON.stringify(csp)));
    const result = await scrapeProduct('90001', { includeCsp: Boolean(csp) });
    assert.equal(pages.length, 0);
    assert.equal(result.productId, 90001);
    assert.equal(result.title, 'Sample storage box');
    assert.deepEqual(result.specs, specs);
    return result;
  }

  function checkMerged(result, { categoryId, categorySource, categoryIdList, categoryChain, attrs, raw }) {
    assert.equal(result.categoryId, categoryId);
    assert.equal(result.categorySource, categorySource);
    assert.equal(result.sourceCategoryId, '120');
    assert.deepEqual(result.attributes, { ...productAttrs, ...attrs });
    assert.deepEqual(result.cspProductAttrs, attrs);
    assert.deepEqual(result.cspInfo, {
      success: true, cspUrl: cspPage, periodName: 'sample', activityId: 21, taskId: 22,
      productAttrs: attrs, attrsCount: Object.keys(attrs).length, rawKeyAttributes: raw,
      categoryIdList, categoryId: categoryIdList.at(-1) ?? '', categoryChain,
    });
  }

  await t.test('同名属性取 CSP 值，两边独有的属性均保留', async () => {
    const csp = samples.csp.conflict;
    const result = await collect(samples.product, csp);
    checkMerged(result, {
      categoryId: '301', categorySource: 'csp_bidding', categoryIdList: ['300', '301'],
      categoryChain: 'Home > Storage', attrs: { Material: 'Steel', Finish: 'Matte' },
      raw: csp.data.data.biddingTaskInfo.keyAttributes,
    });
  });
  await t.test('缺少 CSP 类目时仍合并属性，最终类目回退到商品页', async () => {
    const csp = samples.csp.missingCategory;
    const result = await collect(samples.product, csp);
    checkMerged(result, {
      categoryId: '120', categorySource: 'product_page', categoryIdList: [],
      categoryChain: '', attrs: { Finish: 'Gloss' }, raw: csp.data.data.biddingTaskInfo.keyAttributes,
    });
  });
  await t.test('商品页改用 props，CSP 改用嵌套 itemAttributes 与 label/value', async () => {
    const product = structuredClone(samples.product);
    product.data.result.PRODUCT_PROP_PC = { props: specs };
    const csp = samples.csp.renamedFields;
    const result = await collect(product, csp);
    checkMerged(result, {
      categoryId: '401', categorySource: 'csp_bidding', categoryIdList: ['400', '401'],
      categoryChain: 'Home > Containers', attrs: { Shape: 'Round', depth: '0' },
      raw: csp.data.payload.task.itemAttributes,
    });
  });
  await t.test('仅采集主站时保留原始类目类型与 specs', async () => {
    const result = await collect(samples.product);
    assert.equal(result.categoryId, 120);
    assert.equal(result.sourceCategoryId, 120);
    assert.equal(result.categorySource, 'product_page');
    assert.equal(result.cspInfo, null);
    assert.deepEqual(result.cspProductAttrs, {});
    assert.equal(Object.hasOwn(result, 'attributes'), false);
  });
});
