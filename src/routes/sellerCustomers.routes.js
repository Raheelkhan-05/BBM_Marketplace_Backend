// app.use("/api/seller/customers", sellerCustomersRoutes);

import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { requireApprovedSeller } from "../middleware/requireApprovedSeller.js";
import { authWriteLimiter } from "../middleware/rateLimiter.js";
import {
    lookupCustomer, addCustomer, bulkAddCustomers, markInvited, removeCustomer, listSalespeople, assignCustomer,
    attachCustomerGst,
} from "../controllers/sellerCustomers.controller.js";
import {
    listCustomers, updateCustomerDetails, addContact, editContact, removeContact,
} from "../controllers/sellerCustomerDirectory.controller.js";
import { adminNotes } from "../controllers/customerNotes.controller.js";

const router = Router();
router.use(requireAuth, requireApprovedSeller);
router.get("/", listCustomers);
router.post("/lookup", lookupCustomer);
router.post("/", authWriteLimiter, addCustomer);
router.post("/bulk", authWriteLimiter, bulkAddCustomers);
router.post("/:id/invite", authWriteLimiter, markInvited);
router.get("/salespeople", listSalespeople);
router.put("/:id/assign", authWriteLimiter, assignCustomer);
router.patch("/:id/gst", authWriteLimiter, attachCustomerGst);

// Company name / city, editable only while the customer has no GST number
router.patch("/:id", authWriteLimiter, updateCustomerDetails);

// Contacts (salespeople use /api/sales/customers/:id/contacts)
router.post("/:id/contacts", authWriteLimiter, addContact);
router.patch("/:id/contacts/:contactId", authWriteLimiter, editContact);
router.delete("/:id/contacts/:contactId", authWriteLimiter, removeContact);

// Customer notes (anyone with access to Grow > Customers; salespeople use /api/sales/customers/:id/notes)
router.get("/:id/notes", adminNotes.list);
router.post("/:id/notes", authWriteLimiter, adminNotes.add);
router.post("/:id/notes/attachments/sign", authWriteLimiter, adminNotes.sign);
router.delete("/:id/notes/:noteId", authWriteLimiter, adminNotes.remove);

router.delete("/:id", authWriteLimiter, removeCustomer);
export default router;