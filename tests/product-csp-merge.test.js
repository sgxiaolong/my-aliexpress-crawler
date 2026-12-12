import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const samples = JSON.parse(await readFile(new URL('./fixtures/product-and-csp.json', import.meta.url), 'utf8'));
const productApi = 'https://fixture.invalid/mtop.aliexpress.pdp.pc.query';
const cspApi = 'https://seller-acs.aliexpress.com/mtop.ae.price.super.link.bidding.task.query';
const cspPage = 'https://csp.example.invalid/activity';

// Deliver the response to the same page listener used by the running service.
function fixturePage(responseUrl, body, expectedUrl) {
  const page = new EventEmitter();
  const frame = { evaluate: async () => ({}) };
  let location;
  return Object.assign(page, {
    frames: () => [frame], mainFrame: () => frame,
    title: async () => 'Sample page', url: () => location,
    isClosed: () => false, close: async () => {},
    async goto(url) {
      assert.equal(url, expectedUrl);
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
  let expectedCspId = '90001';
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
  const cspLookup = t.mock.method(globalThis, 'fetch', async url => {
    const lookup = new URL(url);
    assert.ok(lookup.pathname.endsWith('/bidding/csp-url'));
    assert.equal(lookup.searchParams.get('super_link_id'), expectedCspId);
    return Response.json({ data: { csp_url: cspPage, period_name: 'sample', activity_id: 21, task_id: 22 } });
  });
  const { scrapeProduct, scrapeCspAttrs } = await import('../src/services/scrape.service.js');
  const specs = samples.product.data.result.PRODUCT_PROP_PC.showedProps;
  const productAttrs = { Material: 'Plastic', Shape: 'Square', 'Drawer count': 0 };

  async function collect(product, csp, mainProductId) {
    const previousLookups = cspLookup.mock.callCount();
    const body = 'sampleCallback(' + JSON.stringify(product, null, 4) + ')';
    pages = [fixturePage(productApi, body, `https://www.aliexpress.com/item/${mainProductId || '90001'}.html`)];
    if (csp) pages.push(fixturePage(cspApi, JSON.stringify(csp), cspPage));
    const result = await scrapeProduct('90001', { includeCsp: Boolean(csp), mainProductId });
    assert.equal(pages.length, 0);
    assert.equal(cspLookup.mock.callCount() - previousLookups, csp ? 1 : 0);
    assert.equal(result.productId, mainProductId ? '90001' : 90001);
    assert.equal(result.mainProductId, mainProductId || undefined);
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
  await t.test('替代 ID 仅用于主站，CSP 和返回商品归属使用原 ID', async () => {
    const alternate = '90071992547409931';
    const product = structuredClone(samples.product);
    product.data.result.GLOBAL_DATA.globalData.productId = alternate;
    const csp = structuredClone(samples.csp.conflict);
    const skuImage = 'https://ae01.alicdn.com/kf/sample.jpg';
    Object.assign(csp.data.data.biddingTaskInfo, {
      superLinkId: '90001',
      superLinkSkuList: [
        { skuId: '91000000000000001', skuTitle: '颜色:12 Colours', skuType: '2', skuImg: skuImage },
        { skuId: '91000000000000002', skuTitle: '颜色:2 Pack', skuType: '1' },
      ],
    });
    const withCsp = await collect(product, csp, alternate);
    assert.equal(withCsp.categoryId, '301');
    assert.equal(withCsp.cspProductAttrs.Material, 'Steel');
    assert.deepEqual(withCsp.cspInfo.requiredSkus, {
      productId: '90001', rows: [
        { skuId: '91000000000000001', attributes: [{ name: '颜色', value: '12 Colours' }], image: skuImage },
        { skuId: '91000000000000002', attributes: [{ name: '颜色', value: '2 Pack' }] },
      ],
    });
    await assert.rejects(collect(product, samples.csp.conflict, alternate), { errorCode: 'CSP_REQUIRED_SKUS_MISSING' });
    assert.equal((await collect(samples.product, csp)).cspInfo.requiredSkus, undefined);
    const withoutCsp = await collect(product, null, alternate);
    assert.equal(withoutCsp.cspInfo, null);
    const previousLookups = cspLookup.mock.callCount();
    await assert.rejects(collect(samples.product, samples.csp.conflict, alternate), { errorCode: 'MAIN_PRODUCT_ID_MISMATCH' });
    assert.equal(cspLookup.mock.callCount(), previousLookups);
  });
  await t.test('历史商品单独补取原 CSP 必报 SKU，保持稀疏组合、稳定顺序及完整长编号', async () => {
    const originalId = '9100000000000001';
    expectedCspId = originalId;
    const rows = [];
    for (const width of [8, 9, 15, 19, 25]) {
      for (const length of [10, 15, 20, 25]) {
        if (width === 19 && length === 15) continue;
        rows.push({ skuId: String(91000000000000000n + BigInt(rows.length)),
          skuTitle: `宽度:${width} mm;长度:${length} m;颜色:Black`, skuType: rows.length === 0 ? '2' : '1' });
      }
    }
    const read = (task) => {
      pages = [fixturePage(cspApi, JSON.stringify({ data: { data: { biddingTaskInfo: task } } }), cspPage)];
      return scrapeCspAttrs({ productId: originalId, requiredSkusOnly: true });
    };
    try {
      // 模拟上游直接传 JSON 整数，相邻 SKU 超出 JS 安全整数范围仍须逐字保留。
      const result = await read({
        superLinkId: JSON.rawJSON(originalId),
        superLinkSkuList: rows.map(row => ({ ...row, skuId: JSON.rawJSON(row.skuId) })),
      });
      assert.equal(result.productId, originalId);
      assert.equal(result.requiredSkus.productId, originalId);
      assert.deepEqual(result.requiredSkus.rows.map(row => row.skuId), rows.map(row => row.skuId));
      assert.deepEqual(result.requiredSkus.rows.map(row => row.attributes.map(({ name, value }) => name + ':' + value).join(';')), rows.map(row => row.skuTitle));
      await assert.rejects(read({ superLinkId: originalId + '1', superLinkSkuList: rows }), { errorCode: 'CSP_SKU_PRODUCT_MISMATCH' });
      await assert.rejects(read({ superLinkId: originalId, superLinkSkuList: [] }), { errorCode: 'CSP_REQUIRED_SKUS_MISSING' });
      for (const invalid of [{}, { skuId: '1', skuTitle: '颜色:' }, { skuId: '2', skuTitle: '颜色:红;颜色:白' }, rows[0]]) {
        await assert.rejects(read({ superLinkId: originalId, superLinkSkuList: [rows[0], invalid] }), { errorCode: 'CSP_REQUIRED_SKU_INVALID' });
      }
      await assert.rejects(scrapeCspAttrs({ cspUrl: cspPage, requiredSkusOnly: true }), { status: 400 });
      await assert.rejects(scrapeCspAttrs({ productId: originalId, imageOnly: true, requiredSkusOnly: true }), { status: 400 });
    } finally {
      expectedCspId = '90001';
    }
  });
  await t.test('仅采集主站时保留原始类目类型与 specs', async () => {
    const result = await collect(samples.product, null, '');
    assert.equal(result.categoryId, 120);
    assert.equal(result.sourceCategoryId, 120);
    assert.equal(result.categorySource, 'product_page');
    assert.equal(result.cspInfo, null);
    assert.deepEqual(result.cspProductAttrs, {});
    assert.equal(Object.hasOwn(result, 'attributes'), false);
  });
  await t.test('缓存原 CSP 主图，独立查图可处理没有竞价属性的失败商品', async () => {
    const url = 'https://ae-pic-a1.aliexpress-media.com/kf/sample.jpg';
    const csp = structuredClone(samples.csp.conflict);
    Object.assign(csp.data.data.biddingTaskInfo, { superLinkId: 90001, superLinkItemMainImg: url });
    const result = await collect(samples.product, csp);
    assert.deepEqual(result.cspInfo.mainImage, { productId: '90001', url });

    expectedCspId = '90071992547409931';
    const lookup = async (taskInfo) => {
      pages = [fixturePage(cspApi, JSON.stringify({ data: { data: { biddingTaskInfo: taskInfo } } }), cspPage)];
      const result = await scrapeCspAttrs({ productId: expectedCspId, imageOnly: true });
      assert.equal(pages.length, 0);
      return result;
    };
    assert.deepEqual(await lookup({ superLinkId: expectedCspId, superLinkItemMainImg: url }),
      { productId: expectedCspId, mainImage: { productId: expectedCspId, url } });
    await assert.rejects(lookup({ superLinkId: '90071992547409932', superLinkItemMainImg: url }),
      { errorCode: 'CSP_IMAGE_PRODUCT_MISMATCH' });
    await assert.rejects(lookup({ superLinkId: expectedCspId, superLinkSkuList: [{ skuImg: url }] }),
      { errorCode: 'CSP_MAIN_IMAGE_MISSING' });
  });
});
