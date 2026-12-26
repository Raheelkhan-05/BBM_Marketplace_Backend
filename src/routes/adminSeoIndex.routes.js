// routes/adminSeoIndex.routes.js
// Admin "Google Indexing" page: which products may appear in Google, released in daily batches.
import express from "express";

import { change, check, overview, products, release, settings, sitemap } from "../controllers/adminSeoIndex.controller.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAdmin } from "../middleware/adminAuth.middleware.js";

const router = express.Router();

router.use(requireAuth);
router.use(requireAdmin);

router.get("/overview", overview);              // counters, today's limit, next batch, past batches
router.get("/products", products);              // ?view=released|queue|issues|held|notlive&q=&batch=&page=
router.post("/release", release);               // { ids }
router.post("/products/:id/action", change);    // { action: pin|unpin|hold|unhold|withdraw }
router.put("/settings", settings);              // { batchSize, dailyLimit }
router.post("/check", check);                   // { ids? } asks Google Search Console
router.post("/sitemap", sitemap);               // rebuild, and send to Google when connected

export default router;
