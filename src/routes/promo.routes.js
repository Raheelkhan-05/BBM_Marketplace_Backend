// Mount:  app.use("/api/promo", promoRoutes);
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { requireAuth } from "../middleware/auth.middleware.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import * as c from "../controllers/promo.controller.js";

const publicLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false });
const router = Router();

router.get("/push/key", publicLimiter, c.getKey);
router.put("/profile", requireAuth, authWriteLimiter, c.putProfile);
router.get("/prefs", requireAuth, publicLimiter, c.getPrefs);
router.put("/prefs", requireAuth, authWriteLimiter, c.putPrefs);
router.post("/push/subscribe", requireAuth, authWriteLimiter, c.postSubscribe);
router.post("/push/unsubscribe", requireAuth, authWriteLimiter, c.postUnsubscribePush);

router.get("/c/:token", publicLimiter, c.clickPush);
router.get("/e/:token", publicLimiter, c.clickMail);
router.get("/n/:token", publicLimiter, c.clickNews);
router.get("/u/:token", publicLimiter, c.unsubPage);
router.post("/u/:token", publicLimiter, c.unsubDo);
export default router;