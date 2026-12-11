// controllers/salesMonitorTags.controller.js
// Company admins can read an employee's lists and the list history. They cannot change anything.
import { isUuid } from "../services/rfqValidation.js";
import { overviewOf, historyPage } from "../services/salesLists.service.js";

const oops = (res, e, where) => {
    console.error(`[sales monitor tags] ${where}:`, e?.message || e);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};

// GET /api/sales-monitor/lists?actorId=   (lists belong to one person, so an employee must be chosen)
export async function monitorListsOverview(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const actorId = String(req.query.actorId || "");
        if (!isUuid(actorId)) return res.json({ success: true, groups: [], lists: [] });
        res.json({ success: true, ...(await overviewOf(actorId, req.salesMonitor.companyId)) });
    } catch (e) { oops(res, e, "overview"); }
}

// GET /api/sales-monitor/lists/history?actorId=&listId=&limit=&before=
export async function monitorListsHistory(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const actorId = String(req.query.actorId || "");
        const page = await historyPage({
            companyId: req.salesMonitor.companyId, ownerId: isUuid(actorId) ? actorId : null,
            listId: String(req.query.listId || ""), limit: req.query.limit, before: String(req.query.before || ""),
        });
        res.json({ success: true, ...page });
    } catch (e) { oops(res, e, "history"); }
}