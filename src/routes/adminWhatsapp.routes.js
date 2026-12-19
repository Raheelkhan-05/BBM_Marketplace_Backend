// routes/adminWhatsapp.routes.js
// Admin WhatsApp Delivery routes. Admin-only. Nothing here sends a message
// except POST /messages/:id/resend, which re-queues one stored message.

import express from "express";

import {
    getSummary,
    getUpcoming,
    listMessages,
    getMessage,
    resendMessage,
} from "../controllers/adminWhatsapp.controller.js";

import { requireAuth } from "../middleware/auth.middleware.js";
import { requireAdmin } from "../middleware/adminAuth.middleware.js";

const router = express.Router();

// Protect every endpoint with authentication and admin authorization.
router.use(requireAuth);
router.use(requireAdmin);

router.get("/summary", getSummary);              // counters for the top of the page
router.get("/upcoming", getUpcoming);            // in the send queue now + waiting for the scheduler
router.get("/messages", listMessages);           // sent / read before send / failed / all
router.get("/messages/:id", getMessage);         // full trail for one message
router.post("/messages/:id/resend", resendMessage);

export default router;