import { Router } from "express";
import { imageSearchController } from "../controllers/imageSearch.controller.js";
import { scrapeCspAttrsController, scrapeProductController } from "../controllers/scrape.controller.js";

export const scrapeRoutes = Router();

scrapeRoutes.get("/scrape", scrapeProductController);
scrapeRoutes.post("/scrape", scrapeProductController);
scrapeRoutes.post("/scrape/csp-attrs", scrapeCspAttrsController);
scrapeRoutes.post("/image-search", imageSearchController);
