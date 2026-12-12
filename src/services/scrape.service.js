import {
  scrapeWithTab,
  scrapeCspProductAttrs,
} from "../../utils/tabScraper.js";
import { HttpError } from "../utils/httpError.js";
import { fetchCspUrlByProductId } from "./cspUrl.service.js";
import { acquireTabSlot, getTabPoolStatus, releaseTabSlot } from "./tabPool.service.js";

const isCookieExpiredOrBlockedError = (err) => {
  if (!err) return false;
  const msg = (err.message || err.toString()).toLowerCase();
  return (
    msg.includes("login") ||
    msg.includes("sec.aliexpress.com") ||
    msg.includes("slider") ||
    msg.includes("punish") ||
    msg.includes("validate") ||
    msg.includes("403") ||
    msg.includes("401")
  );
};

const mapVerificationFailure = (error, kind = "product") => {
  if (error?.code === "CAPTCHA_REQUIRED") {
    return new HttpError(409, "CAPTCHA_REQUIRED", error.message, {
      action_required: "COMPLETE_VERIFICATION",
      retryable: false,
      verification_attempts: error.attempts,
      verification_reason: error.reason,
      page_kind: kind,
    });
  }
  if (error?.code === "LOGIN_REQUIRED") {
    return new HttpError(401, kind === "csp" ? "CSP_COOKIE_EXPIRED" : "COOKIE_EXPIRED_OR_BLOCKED", error.message, {
      action_required: kind === "csp" ? "RELOGIN_CSP" : "RELOGIN",
    });
  }
  return null;
};

const mapCspFailureToHttpError = (productId, failReason) => {
  if (
    failReason.includes("CSP_COOKIE_EXPIRED") ||
    failReason.includes("login") ||
    failReason.includes("punish")
  ) {
    return new HttpError(
      401,
      "CSP_COOKIE_EXPIRED",
      "CSP 卖家中心会话已过期或未配置，被转跳至登录/验证页面。请在 crawler 管理的 Chrome 窗口重新登录或完成验证。",
      { action_required: "RELOGIN_CSP", details: failReason }
    );
  }

  if (failReason.includes("CSP_ACTIVITY_NOT_FOUND")) {
    return new HttpError(
      404,
      "CSP_ACTIVITY_NOT_FOUND",
      `主站商品存在，但该商品 ID (${productId}) 未查询到报名的 CSP 竞价活动快照，无法获取 CSP 属性。`,
      { details: failReason }
    );
  }

  if (failReason.includes("CSP_SCRAPE_TIMEOUT")) {
    return new HttpError(
      504,
      "CSP_SCRAPE_TIMEOUT",
      "打开了 CSP 竞价页，但在等待时限内接口响应数据未回传（请求超时）。",
      { details: failReason }
    );
  }

  return new HttpError(
    422,
    "CSP_ATTRIBUTES_EMPTY",
    `未能从该 CSP 竞价页面提取到有效的商品属性：${failReason}`,
    { details: failReason }
  );
};

const normalizeCategoryId = (categoryId) => String(categoryId ?? "").trim();

function readRequiredSkus(reference, productId) {
  if (reference?.productId && reference.productId !== productId) {
    throw new HttpError(422, "CSP_SKU_PRODUCT_MISMATCH", "竞价页参考 SKU 不属于原商品 " + productId);
  }
  if (reference?.productId !== productId || !Array.isArray(reference.rows) || !reference.rows.length) {
    throw new HttpError(422, "CSP_REQUIRED_SKUS_MISSING", "竞价页未返回原商品 " + productId + " 的必报 SKU");
  }
  const seen = new Set();
  const rows = reference.rows.map((sku, index) => {
    const id = sku?.skuId;
    const skuId = typeof id === "string" || Number.isSafeInteger(id) ? String(id).trim() : "";
    if (!/^\d+$/.test(skuId) || seen.has(skuId)) {
      throw new HttpError(422, "CSP_REQUIRED_SKU_INVALID", `CSP 第 ${index + 1} 条必报 SKU 编号无效或重复`);
    }
    seen.add(skuId);
    const parts = typeof sku.skuTitle === "string" ? sku.skuTitle.split(/[;；]/u).map(part => part.trim()).filter(Boolean) : [];
    const names = new Set();
    const attributes = parts.map(part => {
      const colon = part.search(/[:：]/u);
      const name = colon > 0 ? part.slice(0, colon).trim() : "";
      const value = colon > 0 ? part.slice(colon + 1).trim() : "";
      if (!name || !value || names.has(name)) {
        throw new HttpError(422, "CSP_REQUIRED_SKU_INVALID", `CSP 必报 SKU ${skuId} 的销售属性无法完整识别`);
      }
      names.add(name);
      return { name, value };
    });
    if (!attributes.length) {
      throw new HttpError(422, "CSP_REQUIRED_SKU_INVALID", `CSP 必报 SKU ${skuId} 缺少销售属性`);
    }
    const image = typeof sku.skuImg === "string" ? sku.skuImg.trim() : "";
    return { skuId, attributes, ...(image && { image }) };
  });
  return { productId, rows };
}

/**
 * CSP 竞价页的末级类目对应当前活动实际要求的商品类目，应优先于商品页数据。
 * 商品页类目仍保留为回退值和排障依据。
 */
export const resolveEffectiveCategory = (productCategoryId, cspCategoryId) => {
  const sourceCategoryId = normalizeCategoryId(productCategoryId);
  const effectiveCspCategoryId = normalizeCategoryId(cspCategoryId);
  return {
    categoryId: effectiveCspCategoryId || sourceCategoryId,
    categorySource: effectiveCspCategoryId ? "csp_bidding" : "product_page",
    sourceCategoryId: sourceCategoryId || null,
  };
};

export async function scrapeProduct(productId, options = {}) {
  const id = String(productId || "").trim();
  if (!id) {
    throw new HttpError(400, "MISSING_PRODUCT_ID", "请提供必须的商品 ID 参数 (id 或 productId)");
  }

  const includeCsp = options.includeCsp !== false;
  const alternate = options.mainProductId ?? "";
  if (typeof alternate !== "string" || (alternate.trim() && !/^\d{10,20}$/.test(alternate.trim()))) {
    throw new HttpError(400, "INVALID_MAIN_PRODUCT_ID", "主站商品 ID 须为 10 到 20 位数字字符串");
  }
  const mainProductId = alternate.trim() || id;

  const pool = getTabPoolStatus();
  if (pool.activeTabs >= pool.maxConcurrentTabs) {
    console.log(
      `[TabPool] 并发已满 (${pool.activeTabs}/${pool.maxConcurrentTabs})，商品 ${id} 进入等待队列`
    );
  }

  await acquireTabSlot(options.signal);

  try {
    console.log(`[Scrape] Start product ${id} (mainProductId=${mainProductId}, includeCsp=${includeCsp})`);

    let productData = null;
    let cspData = null;

    // One acquired slot owns at most one page, including when MAX_CONCURRENT_TABS=1.
    productData = await scrapeWithTab(mainProductId, { reviewsCount: 10 });
    if (!String(productData?.title ?? "").trim()) {
      throw new HttpError(422, "SCRAPE_TITLE_EMPTY", `主站商品 ${mainProductId} 未返回有效标题`);
    }
    if (mainProductId !== id) {
      const returnedId = productData.productId;
      if ((typeof returnedId !== "string" && !Number.isSafeInteger(returnedId)) || String(returnedId) !== mainProductId) {
        throw new HttpError(422, "MAIN_PRODUCT_ID_MISMATCH", `主站返回的商品 ID 与填写的 ${mainProductId} 不符`);
      }
      productData.mainProductId = mainProductId;
      productData.productId = id;
    }
    if (includeCsp) {
      try {
          const cspMeta = await fetchCspUrlByProductId(id);
          const { attrs, raw, categoryIdList, categoryId, categoryChain, mainImage, referenceSkus } = await scrapeCspProductAttrs(cspMeta.cspUrl);
          cspData = {
            success: true,
            cspUrl: cspMeta.cspUrl,
            periodName: cspMeta.periodName,
            activityId: cspMeta.activityId,
            taskId: cspMeta.taskId,
            ...(mainImage?.productId === id && mainImage.url && { mainImage }),
            ...(mainProductId !== id && { requiredSkus: readRequiredSkus(referenceSkus, id) }),
            productAttrs: attrs,
            attrsCount: Object.keys(attrs).length,
            rawKeyAttributes: raw,
            categoryIdList: categoryIdList || [],
            categoryId: categoryId || "",
            categoryChain: categoryChain || "",
          };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw mapVerificationFailure(error, "csp") || mapCspFailureToHttpError(id, error?.message || "CSP 页面未能抓取属性");
      }
    }

    if (includeCsp && cspData) {
      const resolvedCategory = resolveEffectiveCategory(productData.categoryId, cspData.categoryId);
      productData.categoryId = resolvedCategory.categoryId;
      productData.categorySource = resolvedCategory.categorySource;
      productData.sourceCategoryId = resolvedCategory.sourceCategoryId;
      productData.cspInfo = cspData;
      productData.cspProductAttrs = cspData.productAttrs;
      // 共享采集库把主站属性保存在原始 specs 数组。
      const specAttributes = Object.create(null);
      for (const spec of Array.isArray(productData.specs) ? productData.specs : []) {
        const name = spec?.attrName ?? spec?.name;
        const value = spec?.attrValue ?? spec?.value;
        if (typeof name === "string" && name && value != null && value !== "") {
          specAttributes[name] = value;
        }
      }
      productData.attributes = {
        ...specAttributes,
        ...(productData.attributes || {}),
        ...cspData.productAttrs,
      };
    } else {
      productData.categorySource = "product_page";
      productData.sourceCategoryId = productData.categoryId || null;
      productData.cspInfo = null;
      productData.cspProductAttrs = {};
    }

    return productData;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const verificationError = mapVerificationFailure(err);
    if (verificationError) throw verificationError;
    if (err.message?.startsWith("SCRAPE_DATA_TIMEOUT:")) {
      throw new HttpError(504, "SCRAPE_DATA_TIMEOUT", err.message);
    }
    if (isCookieExpiredOrBlockedError(err)) {
      throw new HttpError(
        401,
        "COOKIE_EXPIRED_OR_BLOCKED",
        "速卖通会话已失效、触发人机验证或转跳登录，请在 crawler 管理的 Chrome 窗口重新登录或完成验证后重试",
        { action_required: "RELOGIN", details: err.message }
      );
    }
    throw new HttpError(500, "SCRAPE_FAILED", err.message || "抓取商品数据失败");
  } finally {
    releaseTabSlot();
  }
}

export async function scrapeCspAttrs({ productId, cspUrl, imageOnly = false, requiredSkusOnly = false }, signal) {
  if (typeof requiredSkusOnly !== "boolean" || (requiredSkusOnly && (imageOnly || typeof productId !== "string" || !/^\d{10,20}$/.test(productId)))) {
    throw new HttpError(400, "CSP_SKU_REQUEST_INVALID", "查询必报 SKU 需单独提供原商品 ID（10 到 20 位数字）");
  }
  if (typeof imageOnly !== "boolean" || (imageOnly && (typeof productId !== "string" || !/^\d{10,20}$/.test(productId)))) {
    throw new HttpError(400, "CSP_IMAGE_REQUEST_INVALID", "按主图搜同款需提供原商品 ID（10 到 20 位数字）");
  }
  if (!productId && !cspUrl) {
    throw new HttpError(
      400,
      "MISSING_PARAMS",
      "请提供 productId（商品ID，自动查最新期 URL）或 cspUrl（直接传竞价报名页链接）"
    );
  }

  let resolvedCspUrl = cspUrl;
  let resolvedMeta = {};
  if (productId) {
    try {
      const result = await fetchCspUrlByProductId(String(productId).trim());
      resolvedCspUrl = result.cspUrl;
      resolvedMeta = {
        period_name: result.periodName,
        activity_id: result.activityId,
        task_id: result.taskId,
      };
    } catch (error) {
      throw new HttpError(
        502,
        "FLASK_CSP_URL_FAILED",
        `无法从竞价数据库查出商品 ${productId} 的 CSP URL：${error.message}`,
        { productId }
      );
    }
  }

  await acquireTabSlot(signal);
  try {
    const { attrs, raw, mainImage, referenceSkus } = await scrapeCspProductAttrs(resolvedCspUrl, undefined, { imageOnly, requiredSkusOnly });
    if (requiredSkusOnly) return { productId, requiredSkus: readRequiredSkus(referenceSkus, productId) };
    if (imageOnly) {
      if (mainImage?.productId && mainImage.productId !== productId) {
        throw new HttpError(422, "CSP_IMAGE_PRODUCT_MISMATCH", "竞价页面返回的主图不属于当前商品");
      }
      if (!mainImage?.url || mainImage.productId !== productId) {
        throw new HttpError(422, "CSP_MAIN_IMAGE_MISSING", "该商品的 CSP 竞价页面未返回可核对的主图");
      }
      return { productId, mainImage };
    }
    return {
      productId: productId || null,
      cspUrl: resolvedCspUrl,
      ...resolvedMeta,
      productAttrs: attrs,
      attrs_count: Object.keys(attrs).length,
      raw_key_attributes: raw,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const verificationError = mapVerificationFailure(error, "csp");
    if (verificationError) throw verificationError;
    throw new HttpError(500, "CSP_SCRAPE_FAILED", error.message, {
      productId: productId || null,
      cspUrl: resolvedCspUrl,
    });
  } finally {
    releaseTabSlot();
  }
}
