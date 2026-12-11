// routes/salesLists.routes.js  (mounted in sales.routes.js: inherits requireAuth + requireSalesperson)
// Salespeople only READ the company's lists and tag their own enquiries. Creating / changing lists is admin-only
// (see salesMonitor.routes.js).
import { Router } from "express";
import { getOverview, applyLists } from "../controllers/salesLists.controller.js";

const router = Router();
router.get("/", getOverview);
// Not behind the write limiter: capped (100 enquiries, 20 lists) and must feel instant.
router.post("/apply", applyLists);
export default router;