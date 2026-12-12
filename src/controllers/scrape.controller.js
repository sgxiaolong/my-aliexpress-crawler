import { scrapeCspAttrs, scrapeProduct } from "../services/scrape.service.js";
import { sendError } from "../utils/httpError.js";

async function sendScrapeResponse(res, run) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  res.once("close", cancel);
  try {
    if (res.destroyed) return;
    const payload = await run(controller.signal);
    if (!controller.signal.aborted) return res.status(200).json(payload);
  } catch (error) {
    if (!controller.signal.aborted) return sendError(res, error);
  } finally {
    res.off("close", cancel);
  }
}

export const scrapeProductController = (req, res) =>
  sendScrapeResponse(res, async (signal) => {
    const id = req.query.id || req.body?.id || req.body?.productId;
    const includeCsp = req.query.includeCsp !== "false" && req.body?.includeCsp !== false;
    const mainProductId = req.query.mainProductId ?? req.body?.mainProductId;
    const data = await scrapeProduct(id, { includeCsp, mainProductId, signal });
    return {
      success: true,
      mode: "Browser-Tab-Pool (Plan A)",
      timestamp: new Date().toISOString(),
      data,
    };
  });

export const scrapeCspAttrsController = (req, res) =>
  sendScrapeResponse(res, async (signal) => {
    const result = await scrapeCspAttrs(req.body || {}, signal);
    return { success: true, ...result };
  });
