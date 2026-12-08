// Mount:  app.use("/api/ext", extRoutes);   app.use("/api/promo", promoRoutes);
//         adminExtRoutes goes under the SAME guard as /api/admin/ads:  app.use("/api/admin/ext", <guard>, adminExtRoutes);
import crypto from "node:crypto";
import { Router } from "express";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireApprovedSeller } from "../middleware/requireApprovedSeller.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import { MAX_BYTES } from "../services/bannerImages.service.js";
import * as c from "../controllers/extServices.controller.js";
import * as ch from "../controllers/extChannels.controller.js";

const readLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });

const images = (field = "files", max = 5) => {
    const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: max } }).array(field, max);
    return (req, res, next) => up(req, res, (err) => {
        if (!err) return next();
        const msg = err.code === "LIMIT_FILE_SIZE" ? "Each image must be 2 MB or smaller." : "Couldn't read the upload.";
        return res.status(400).json({ success: false, message: msg });
    });
};

// Render cron jobs send the header  x-cron-secret: <EXT_CRON_SECRET>
function requireCronSecret(req, res, next) {
    const want = process.env.EXT_CRON_SECRET || "";
    const got = String(req.headers["x-cron-secret"] || "");
    const a = Buffer.from(want), b = Buffer.from(got);
    if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ success: false, message: "Unauthorized." });
    return next();
}

const router = Router();
router.post("/cron/sweep", requireCronSecret, c.cronSweep);          // every 30 min
router.post("/cron/channels", requireCronSecret, ch.cronChannels);   // every 5 min

router.get("/services", requireAuth, requireApprovedSeller, readLimiter, c.getCatalog);
router.get("/quote", requireAuth, requireApprovedSeller, readLimiter, c.getQuote);
router.post("/uploads", requireAuth, requireApprovedSeller, authWriteLimiter, images("files", 5), c.postUpload);
router.post("/orders", requireAuth, requireApprovedSeller, authWriteLimiter, ch.postOrder);
router.get("/orders", requireAuth, requireApprovedSeller, readLimiter, c.getMyOrders);
router.get("/orders/:id", requireAuth, requireApprovedSeller, readLimiter, c.getMyOrder);
router.post("/orders/:id/approve", requireAuth, requireApprovedSeller, authWriteLimiter, c.postApprove);
router.post("/orders/:id/request-changes", requireAuth, requireApprovedSeller, authWriteLimiter, c.postChanges);
router.post("/orders/:id/cancel", requireAuth, requireApprovedSeller, authWriteLimiter, c.postCancel);
router.post("/orders/:id/message", requireAuth, requireApprovedSeller, authWriteLimiter, c.postMessage);

router.get("/channels/audience", requireAuth, requireApprovedSeller, readLimiter, ch.getAudience);
router.get("/channels/reach", requireAuth, requireApprovedSeller, readLimiter, ch.getReach);
router.get("/channels/issues", requireAuth, requireApprovedSeller, readLimiter, ch.getIssues);
router.post("/channels/lists", requireAuth, requireApprovedSeller, authWriteLimiter, ch.postList);
export default router;

export const adminExtRoutes = Router();
adminExtRoutes.get("/summary", c.adminSummary);
adminExtRoutes.get("/orders", c.adminOrders);
adminExtRoutes.get("/orders/:id", c.adminOrder);
adminExtRoutes.post("/orders/:id/transition", c.adminTransition);
adminExtRoutes.post("/orders/:id/assign", c.adminAssign);
adminExtRoutes.post("/orders/:id/message", c.adminMessage);
adminExtRoutes.post("/orders/:id/creative", images("files", 5), c.adminCreative);
adminExtRoutes.post("/orders/:id/cancel", c.adminCancel);
adminExtRoutes.post("/orders/:id/complete", c.adminComplete);
adminExtRoutes.post("/orders/:id/goodwill", c.adminGoodwill);
adminExtRoutes.post("/orders/:id/report", c.adminReport);
adminExtRoutes.post("/sweep", c.adminSweep);
adminExtRoutes.get("/catalog", c.adminCatalog);
adminExtRoutes.patch("/services/:id", c.adminPatchService);
adminExtRoutes.patch("/options/:id", c.adminPatchOption);
adminExtRoutes.patch("/settings", c.adminPatchSettings);
adminExtRoutes.get("/restricted-terms", c.adminRestricted);
adminExtRoutes.post("/restricted-terms", c.adminPostRestricted);
adminExtRoutes.delete("/restricted-terms/:id", c.adminDeleteRestricted);
adminExtRoutes.get("/staff", c.adminStaff);
adminExtRoutes.put("/staff", c.adminPutStaff);
adminExtRoutes.delete("/staff/:userId", c.adminDeleteStaff);

// channels
adminExtRoutes.get("/channels/overview", ch.adminOverview);
adminExtRoutes.post("/channels/orders/:id/push/schedule", ch.adminPushSchedule);
adminExtRoutes.post("/channels/push/test", ch.adminPushTest);
adminExtRoutes.post("/channels/orders/:id/mail/schedule", ch.adminMailSchedule);
adminExtRoutes.post("/channels/orders/:id/mail/test", ch.adminMailTest);
adminExtRoutes.get("/channels/orders/:id/whatsapp/contacts.csv", ch.adminWaCsv);
adminExtRoutes.post("/channels/orders/:id/whatsapp/start", ch.adminWaStart);
adminExtRoutes.post("/channels/orders/:id/whatsapp/finish", ch.adminWaFinish);
adminExtRoutes.post("/channels/issues", ch.adminCreateIssue);
adminExtRoutes.patch("/channels/issues/:id", ch.adminPatchIssue);
adminExtRoutes.delete("/channels/issues/:id", ch.adminDeleteIssue);
adminExtRoutes.post("/channels/issues/:id/test", ch.adminTestIssue);
adminExtRoutes.post("/channels/issues/:id/send", ch.adminSendIssue);
adminExtRoutes.patch("/channels/options/:id/audience", ch.adminSetAudience);
adminExtRoutes.post("/channels/sweep", ch.adminRunSweep);