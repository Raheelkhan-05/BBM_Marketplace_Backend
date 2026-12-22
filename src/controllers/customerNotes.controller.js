// controllers/customerNotes.controller.js
// One handler set, two entry doors:
//   salesNotes : /api/sales/customers/:id/notes          -> only the salesperson the customer is assigned to now
//   adminNotes : /api/seller/customers/:id/notes         -> anyone with access to Grow > Customers (any customer of the seller)
import { cached } from "../services/cache.service.js";
import { loadSalesperson } from "../services/salespersonCopy.service.js";
import { getTeamContext } from "../services/team.service.js";
import { str } from "../services/salesThreads.service.js";
import { isUuid } from "../services/rfqValidation.js";
import * as svc from "../services/customerNotes.service.js";

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const oops = (res, e, where) => { console.error(`[customer notes] ${where}:`, e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };

const nameOf = async (id, fallback) => {
    try {
        const me = await cached(`spn:${id}`, 600, async () => {
            const p = await loadSalesperson(id);
            return { name: p?.name || "", email: p?.email || "" };
        });
        return me?.name || fallback;
    } catch { return fallback; }
};

async function salesCtx(req, res) {
    const s = req.sales || {};
    if (!s.sellerId || !s.actorId) { fail(res, 409, "Your company isn't set up to sell yet."); return null; }
    const customer = await svc.loadCustomer(s.sellerId, req.params.id);
    if (!customer || String(customer.assigned_to) !== String(s.actorId)) { fail(res, 404, "Customer not found."); return null; }
    return { sellerId: s.sellerId, customer, actorId: s.actorId, actorName: await nameOf(s.actorId, "Salesperson"), isAdmin: false, companyId: s.companyId };
}

// Anyone who can reach Grow > Customers can read and add notes. Admin status only affects deleting.
async function adminCtx(req, res) {
    const actorId = req.actor?.id || req.user.id;
    const team = await getTeamContext(actorId);
    const customer = await svc.loadCustomer(req.sellerId, req.params.id);
    if (!customer) { fail(res, 404, "Customer not found."); return null; }
    return { sellerId: req.sellerId, customer, actorId, actorName: await nameOf(actorId, "Team member"), isAdmin: !!team?.isAdmin, companyId: req.user.id };
}

function make(resolve) {
    const viewerOf = (c) => ({ actorId: c.actorId, isAdmin: c.isAdmin });
    return {
        async list(req, res) {
            try {
                res.set("Cache-Control", "no-store");
                const c = await resolve(req, res); if (!c) return;
                const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || svc.PAGE, 1), svc.PAGE_MAX);
                const before = req.query.before ? String(req.query.before) : "";
                const beforeId = isUuid(req.query.beforeId) ? String(req.query.beforeId) : "";
                if (before && !svc.TS_RE.test(before)) return fail(res, 400, "Invalid cursor.");
                const out = await svc.listNotes({ customerId: c.customer.id, limit, before, beforeId, viewer: viewerOf(c) });
                res.json({ success: true, ...out, total: Number(c.customer.notes_count) || 0 });
            } catch (e) { oops(res, e, "list"); }
        },
        async add(req, res) {
            try {
                const c = await resolve(req, res); if (!c) return;
                const body = str(req.body?.body, svc.NOTE_MAX);
                const attachments = svc.cleanAttachments(req.body?.attachments, c.customer.id);
                if (attachments === null) return fail(res, 400, "Attachments are invalid.");
                if (!body && !attachments.length) return fail(res, 400, "Write a note or attach a file.");
                const out = await svc.createNote({ customer: c.customer, sellerId: c.sellerId, actorId: c.actorId, actorName: c.actorName, body, attachments, viewer: viewerOf(c) });
                res.json({ success: true, entry: out.entry, notesCount: out.notesCount });
                svc.notifyChanged({ customer: c.customer, actorId: c.actorId, companyId: c.companyId });
            } catch (e) { oops(res, e, "add"); }
        },
        async sign(req, res) {
            try {
                const c = await resolve(req, res); if (!c) return;
                const out = await svc.signUpload({ customerId: c.customer.id, name: str(req.body?.name, 150), size: Number(req.body?.size) });
                if (out.status) return fail(res, out.status, out.message);
                res.json({ success: true, ...out });
            } catch (e) { oops(res, e, "sign"); }
        },
        async remove(req, res) {
            try {
                const c = await resolve(req, res); if (!c) return;
                const out = await svc.deleteNote({ customer: c.customer, noteId: req.params.noteId, actorId: c.actorId, isAdmin: c.isAdmin });
                if (out.status) return fail(res, out.status, out.message);
                res.json({ success: true, notesCount: out.notesCount });
                svc.notifyChanged({ customer: c.customer, actorId: c.actorId, companyId: c.companyId });
            } catch (e) { oops(res, e, "remove"); }
        },
    };
}

export const salesNotes = make(salesCtx);
export const adminNotes = make(adminCtx);