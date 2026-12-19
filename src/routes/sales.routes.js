// routes/sales.routes.js
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireSalesperson } from "../middleware/requireSalesperson.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import salesActivityLogger from "../middleware/salesActivityLogger.js";
import {
    getSummary, listMyCustomers, lookupCustomer, addCustomer,
    addCustomerContact, updateCustomerContact, deleteCustomerContact, setCustomerCity,
    attachCustomerGst,
} from "../controllers/sales.controller.js";
import { listSalesEnquiries, createSalesEnquiry, updateSalesEnquiry, closeSalesEnquiry } from "../controllers/salesEnquiries.controller.js";
import { gstAddress } from "../controllers/orderBook.controller.js";
import { salesNotes } from "../controllers/customerNotes.controller.js";
import salesThreadRoutes from "./salesThreads.routes.js";
import salesListRoutes from "./salesLists.routes.js";
import orderBookSalesRoutes from "./orderBookSales.routes.js";

const router = Router();
// The logger records each successful salesperson write for the admin's Sales monitor.
router.use(requireAuth, requireSalesperson, salesActivityLogger);
router.get("/summary", getSummary);
router.get("/customers", listMyCustomers);
router.post("/customers/lookup", lookupCustomer);
router.post("/customers", authWriteLimiter, addCustomer);
router.patch("/customers/:id/gst", authWriteLimiter, attachCustomerGst);

// Manual city for a customer whose GST records have none (the GST city always wins when present).
router.patch("/customers/:id/city", authWriteLimiter, setCustomerCity);

// Several contacts per customer (name optional; a mobile number or an email is required).
router.post("/customers/:id/contacts", authWriteLimiter, addCustomerContact);
router.patch("/customers/:id/contacts/:contactId", authWriteLimiter, updateCustomerContact);
router.delete("/customers/:id/contacts/:contactId", authWriteLimiter, deleteCustomerContact);

// Customer notes: a running thread (text, files, photos, voice notes) that stays with the customer
// even when it is reassigned to another salesperson.
router.get("/customers/:id/notes", salesNotes.list);
router.post("/customers/:id/notes", authWriteLimiter, salesNotes.add);
router.post("/customers/:id/notes/attachments/sign", authWriteLimiter, salesNotes.sign);
router.delete("/customers/:id/notes/:noteId", authWriteLimiter, salesNotes.remove);

// Full buyer address from a GST number (used by the Punch order sheet).
router.post("/gst-address", authWriteLimiter, gstAddress);

router.get("/enquiries", listSalesEnquiries);
router.post("/enquiries", authWriteLimiter, createSalesEnquiry);
router.patch("/enquiries/:id", authWriteLimiter, updateSalesEnquiry);
router.post("/enquiries/:id/close", authWriteLimiter, closeSalesEnquiry);

router.use("/threads", salesThreadRoutes);
router.use("/lists", salesListRoutes);     // private lists + groups for the salesperson's own enquiries
router.use("/order-book", orderBookSalesRoutes);
export default router;