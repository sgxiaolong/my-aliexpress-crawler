import { openImageSearch } from "../services/imageSearch.service.js";
import { sendError } from "../utils/httpError.js";

export const imageSearchController = async (req, res) => {
  try {
    const searchUrl = await openImageSearch(req.body?.imageUrl);
    return res.status(200).json({ success: true, searchUrl });
  } catch (error) {
    return sendError(res, error);
  }
};
