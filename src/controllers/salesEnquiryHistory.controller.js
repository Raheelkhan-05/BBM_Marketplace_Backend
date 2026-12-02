// controllers/salesEnquiryHistory.controller.js
//  GET  /api/sales/threads/history?gstin=&name=&limit=   past enquiries of one customer (newest first)
//  duplicateGuard                                         runs before POST /api/sales/threads: if the customer already has an
//                                                         open (or recent) enquiry for the same product, answers 409 { code: "duplicate" }
//                                                         unless the request carries confirmDuplicate: true.
import { getSalesActor } from "../services/salesThreads.service.js";
import {
    sharedThreadIds, customerKey, productKey, fetchRows, histDto, findDuplicates, DUP_DAYS,
} from "../services/enquiryHistory.service.js";

const KIND_COLD = "cold_call";

export async function listCustomerHistory(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const { actorId, ownerId } = getSalesActor(req);
        const customer = customerKey(req.query.gstin, req.query.name);
        if (!customer) return res.status(400).json({ success: false, message: "Choose a customer first." });

        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
        const shared = await sharedThreadIds(actorId, ownerId);
        const { rows, total } = await fetchRows({ ownerId, actorId, shared, customer, limit, count: true });

        res.json({ success: true, items: rows.map(histDto), total, hasMore: total > rows.length });
    } catch (e) {
        console.error("[enquiry history] list failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't load the past enquiries." });
    }
}

export async function duplicateGuard(req, res, next) {
    try {
        const b = req.body || {};
        if (b.kind === KIND_COLD || b.confirmDuplicate === true) return next();   // cold calls have no product; "Create anyway" skips the check

        const customer = customerKey(b.customerGstin, b.customerName);
        const product = productKey(b.productSubmissionId, b.productName);
        if (!customer || !product) return next();                                  // createThread reports missing / invalid fields itself

        const { actorId, ownerId } = getSalesActor(req);
        const dups = await findDuplicates({ ownerId, actorId, customer, product });
        if (!dups.length) return next();

        return res.status(409).json({
            success: false,
            code: "duplicate",
            message: `This customer already has an enquiry for this product (open, or created in the last ${DUP_DAYS} days).`,
            existing: dups.slice(0, 3).map(histDto),
        });
    } catch (e) {
        console.error("[enquiry history] duplicate check failed:", e?.message || e);
        next();   // never block creating an enquiry because the check itself failed
    }
}