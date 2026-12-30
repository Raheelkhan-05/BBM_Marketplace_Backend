// routes/adminBrandContent.routes.js
// Admin "Brand Content" page: the text about each brand on /brand/<name>.
import express from "express";
import rateLimit from "express-rate-limit";

import { check, generate, list, read, save, unpublish } from "../controllers/adminBrandContent.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAdmin } from "../middleware/adminAuth.middleware.js";

const router = express.Router();

router.use(requireAuth);
router.use(requireAdmin);

// Every generation costs money at the AI provider.
const generateLimiter = rateLimit({
    windowMs: 60 * 60_000, max: 40, standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "That is a lot of generating for one hour. Try again later, or use Copy prompt." },
});

router.get("/", list);                              // every brand with live products, and its status
router.get("/:key", read);                          // draft or live text, and the prompt to copy
router.post("/:key/generate", generateLimiter, generate); // AI writes it; nothing is saved
router.post("/:key/check", check);                  // { text } pasted answer, or { content } the form
router.put("/:key", save);                          // { content, publish }
router.post("/:key/unpublish", unpublish);

export default router;
