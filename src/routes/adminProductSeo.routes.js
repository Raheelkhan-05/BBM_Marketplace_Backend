// routes/adminProductSeo.routes.js
// Admin "Product SEO" page: product details in batches, review, publish, undo and redo, Search Console numbers.
import express from "express";
import rateLimit from "express-rate-limit";

import { discard, drafts, generate, history, list, paste, prompt, publish, result, save, searchConsole, undo } from "../controllers/adminProductSeo.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAdmin } from "../middleware/adminAuth.middleware.js";

const router = express.Router();

router.use(requireAuth);
router.use(requireAdmin);

// Every generation costs money at the AI provider.
const generateLimiter = rateLimit({
    windowMs: 60 * 60_000, max: 60, standardHeaders: true, legacyHeaders: false,
    message: { success: false, message: "That is a lot of generating for one hour. Try again later, or use Copy prompt." },
});

router.get("/products", list);                       // ?view=todo|draft|live|all&q=&brand=&type=&everything=1&page=
router.post("/prompt", prompt);                      // { ids } -> the prompt to copy
router.post("/paste", paste);                        // { text } the AI's reply -> suggestions to review
router.post("/generate", generateLimiter, generate); // { ids } at most 3: the AI on our server writes them
router.get("/drafts", drafts);                       // suggestions waiting for review, ?ids=a,b
router.put("/drafts/:id", save);                     // { content, use, newPlaceOk }
router.post("/drafts/discard", discard);             // { ids }
router.post("/publish", publish);                    // { ids, release } one batch
router.get("/history", history);                     // ?page=
router.post("/history/:batch/undo", undo);           // { redo?, product? }
router.get("/history/:batch/result", result);        // clicks before and after
router.get("/search-console", searchConsole);        // ?days=7|28|90

export default router;
