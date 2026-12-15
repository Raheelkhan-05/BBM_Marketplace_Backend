// src/routes/productQa.routes.js   (mount: app.use("/api/product-qa", productQaRoutes))
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { optionalAuth } from "../middleware/optionalAuth.middleware.js";
import { optionalSellerProfile } from "../middleware/optionalSellerProfile.middleware.js";
import { requireApprovedSeller } from "../middleware/requireApprovedSeller.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import { getCounts, listQuestions, postQuestion, postReply, hideQuestion, listInbox, inboxCount } from "../controllers/productQa.controller.js";

const router = Router();

router.get("/counts", getCounts);
router.get("/listings/:submissionId/questions", optionalAuth, optionalSellerProfile, listQuestions);
router.post("/listings/:submissionId/questions", requireAuth, optionalSellerProfile, authWriteLimiter, postQuestion);
router.post("/questions/:id/replies", requireAuth, optionalSellerProfile, authWriteLimiter, postReply);
router.patch("/questions/:id/hide", requireAuth, optionalSellerProfile, authWriteLimiter, hideQuestion);

router.get("/inbox", requireAuth, requireApprovedSeller, listInbox);
router.get("/inbox/count", requireAuth, requireApprovedSeller, inboxCount);

export default router;