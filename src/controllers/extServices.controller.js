// controllers/extServices.controller.js
import * as ext from "../services/extServices.service.js";

const fail = (res, e, label) => {
    if (e instanceof ext.ExtError) {
        return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
    }
    console.error(`[ext] ${label} failed:`, e);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};
const wrap = (label, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { fail(res, e, label); } };

/* seller */
export const getCatalog = wrap("catalog", async (req, res) => {
    res.set("Cache-Control", "private, max-age=15");
    res.json({ success: true, ...(await ext.getCatalog()) });
});
export const getQuote = wrap("quote", async (req, res) => {
    res.json({ success: true, quote: await ext.quote({ sellerId: req.sellerId, optionId: req.query.optionId, qty: req.query.qty }) });
});
export const postUpload = wrap("upload", async (req, res) => {
    res.json({ success: true, urls: await ext.uploadImages(req.files, ext.sellerUploadPrefix(req.sellerId)) });
});
export const postOrder = wrap("order", async (req, res) => {
    const b = req.body || {};
    const order = await ext.purchase({
        sellerId: req.sellerId, userId: req.user.id, optionId: b.optionId, qty: b.qty, expectedTotal: b.expectedTotal,
        brief: b.brief, termsVersion: b.termsVersion, idempotencyKey: b.idempotencyKey, reuseBriefFrom: b.reuseBriefFrom,
    });
    res.json({ success: true, order });
});
export const getMyOrders = wrap("myOrders", async (req, res) => res.json({ success: true, orders: await ext.listMyOrders(req.sellerId) }));
export const getMyOrder = wrap("myOrder", async (req, res) => res.json({ success: true, ...(await ext.getMyOrder(req.sellerId, req.params.id)) }));
export const postApprove = wrap("approve", async (req, res) => res.json({ success: true, result: await ext.sellerApprove({ sellerId: req.sellerId, id: req.params.id }) }));
export const postChanges = wrap("changes", async (req, res) => res.json({ success: true, result: await ext.sellerRequestChanges({ sellerId: req.sellerId, id: req.params.id, note: req.body?.note }) }));
export const postCancel = wrap("cancel", async (req, res) => res.json({ success: true, result: await ext.sellerCancel({ sellerId: req.sellerId, id: req.params.id, reason: req.body?.reason }) }));
export const postMessage = wrap("message", async (req, res) => res.json({ success: true, result: await ext.sellerMessage({ sellerId: req.sellerId, id: req.params.id, text: req.body?.text }) }));

/* cron (shared secret, no login) */
export const cronSweep = wrap("cronSweep", async (req, res) => res.json({ success: true, ...(await ext.runSweep()) }));

/* admin */
export const adminSummary = wrap("adminSummary", async (req, res) => res.json({ success: true, summary: await ext.adminSummary(), settings: await ext.getSettings() }));
export const adminOrders = wrap("adminOrders", async (req, res) => {
    const q = req.query;
    res.json({
        success: true, ...(await ext.adminListOrders({
            status: q.status, serviceKey: q.service, assignedTo: q.assignedTo, q: q.q, overdue: q.overdue === "1",
            limit: Number(q.limit) || 50, offset: Number(q.offset) || 0,
        }))
    });
});
export const adminOrder = wrap("adminOrder", async (req, res) => res.json({ success: true, ...(await ext.adminGetOrder(req.params.id)) }));
export const adminTransition = wrap("adminTransition", async (req, res) =>
    res.json({ success: true, result: await ext.adminTransition({ id: req.params.id, adminId: req.user.id, to: req.body?.to, note: req.body?.note }) }));
export const adminAssign = wrap("adminAssign", async (req, res) =>
    res.json({ success: true, result: await ext.adminAssign({ id: req.params.id, adminId: req.user.id, to: req.body?.to }) }));
export const adminMessage = wrap("adminMessage", async (req, res) =>
    res.json({ success: true, result: await ext.adminMessage({ id: req.params.id, adminId: req.user.id, text: req.body?.text, internal: !!req.body?.internal }) }));
export const adminCreative = wrap("adminCreative", async (req, res) =>
    res.json({ success: true, result: await ext.adminAddCreative({ id: req.params.id, adminId: req.user.id, files: req.files, url: req.body?.url, kind: req.body?.kind, note: req.body?.note }) }));
export const adminCancel = wrap("adminCancel", async (req, res) => {
    const b = req.body || {};
    res.json({ success: true, result: await ext.adminCancel({ id: req.params.id, adminId: req.user.id, reason: b.reason, mode: b.mode, amount: b.amount, workPercent: b.workPercent }) });
});
export const adminComplete = wrap("adminComplete", async (req, res) =>
    res.json({ success: true, result: await ext.adminComplete({ id: req.params.id, adminId: req.user.id, spend: req.body?.spend }) }));
export const adminGoodwill = wrap("adminGoodwill", async (req, res) =>
    res.json({ success: true, result: await ext.adminGoodwill({ id: req.params.id, adminId: req.user.id, amount: req.body?.amount, reason: req.body?.reason }) }));
export const adminReport = wrap("adminReport", async (req, res) =>
    res.json({ success: true, result: await ext.adminAddReport({ id: req.params.id, adminId: req.user.id, kind: req.body?.kind, data: req.body?.data }) }));
export const adminSweep = wrap("adminSweep", async (req, res) => res.json({ success: true, ...(await ext.runSweep()) }));

export const adminCatalog = wrap("adminCatalog", async (req, res) => res.json({ success: true, services: await ext.adminCatalog() }));
export const adminPatchService = wrap("adminPatchService", async (req, res) => res.json({ success: true, service: await ext.adminUpdateService(req.params.id, req.body || {}) }));
export const adminPatchOption = wrap("adminPatchOption", async (req, res) => res.json({ success: true, option: await ext.adminUpdateOption(req.params.id, req.body || {}) }));
export const adminPatchSettings = wrap("adminPatchSettings", async (req, res) => res.json({ success: true, settings: await ext.adminUpdateSettings(req.body || {}, req.user.id) }));
export const adminRestricted = wrap("adminRestricted", async (req, res) => res.json({ success: true, terms: await ext.adminListRestricted() }));
export const adminPostRestricted = wrap("adminPostRestricted", async (req, res) => res.json({ success: true, term: await ext.adminAddRestricted(req.body || {}) }));
export const adminDeleteRestricted = wrap("adminDeleteRestricted", async (req, res) => { await ext.adminDeleteRestricted(req.params.id); res.json({ success: true }); });
export const adminStaff = wrap("adminStaff", async (req, res) => res.json({ success: true, people: await ext.adminListStaff() }));
export const adminPutStaff = wrap("adminPutStaff", async (req, res) => res.json({ success: true, staff: await ext.adminUpsertStaff(req.body || {}) }));
export const adminDeleteStaff = wrap("adminDeleteStaff", async (req, res) => { await ext.adminRemoveStaff(req.params.userId); res.json({ success: true }); });