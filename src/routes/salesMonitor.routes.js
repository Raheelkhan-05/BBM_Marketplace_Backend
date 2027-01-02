// src/routes/salesMonitor.routes.js   (mount: app.use("/api/sales-monitor", salesMonitorRoutes))
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import { getPeople, getFeed, getThreadView } from "../controllers/salesMonitor.controller.js";
import {
    requireSalesMonitorAdmin,
    listMonitorEnquiries,
    listMonitorOrders,
    deleteMonitorEnquiry,
    listReceivers,
    listOwnedEnquiries,
    transferMonitorEnquiries,
} from "../controllers/salesMonitorLists.controller.js";
import {
    adminOverview, adminHistory, createList, updateList, deleteList, createGroup, updateGroup, deleteGroup,
} from "../controllers/salesListsAdmin.controller.js";

const router = Router();
router.use(requireAuth);
router.get("/people", getPeople);
router.get("/feed", getFeed);
router.get("/threads/:id", getThreadView);

// Full-page enquiry and order lists (company admins only).
router.get("/enquiries", requireSalesMonitorAdmin, listMonitorEnquiries);
router.get("/orders", requireSalesMonitorAdmin, listMonitorOrders);

// Giving enquiries to another salesperson.
router.get("/salespeople", requireSalesMonitorAdmin, listReceivers);
router.get("/owned/:userId", requireSalesMonitorAdmin, listOwnedEnquiries);
router.post("/transfer", requireSalesMonitorAdmin, authWriteLimiter, transferMonitorEnquiries);

// The company's lists + groups: admins create and change them, everyone in the company uses them.
router.get("/lists", requireSalesMonitorAdmin, adminOverview);
router.get("/lists/history", requireSalesMonitorAdmin, adminHistory);
router.post("/lists/groups", requireSalesMonitorAdmin, authWriteLimiter, createGroup);
router.patch("/lists/groups/:id", requireSalesMonitorAdmin, authWriteLimiter, updateGroup);
router.delete("/lists/groups/:id", requireSalesMonitorAdmin, authWriteLimiter, deleteGroup);
router.delete("/enquiries/:id", requireSalesMonitorAdmin, authWriteLimiter, deleteMonitorEnquiry);
router.post("/lists", requireSalesMonitorAdmin, authWriteLimiter, createList);
router.patch("/lists/:id", requireSalesMonitorAdmin, authWriteLimiter, updateList);
router.delete("/lists/:id", requireSalesMonitorAdmin, authWriteLimiter, deleteList);
export default router;