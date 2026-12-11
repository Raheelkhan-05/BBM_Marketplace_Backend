// controllers/salesLists.controller.js
// Salesperson side. The company's lists are READ ONLY here (admins manage them in the Sales monitor).
// A salesperson can put the enquiries they OWN into those lists. Groups are exclusive: one list per group.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { cached } from "../services/cache.service.js";
import { loadSalesperson } from "../services/salespersonCopy.service.js";
import { LIMITS, overviewOf, tagIdsFor, notifyListsChanged } from "../services/salesLists.service.js";

const db = supabaseAdmin || supabase;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const oops = (res, e, where) => { console.error(`[sales lists] ${where}:`, e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };

function ctxOf(req, res) {
    const s = req.sales || {};
    if (!s.actorId || !s.companyId) { fail(res, 409, "Your company account isn't ready yet."); return null; }
    return { actorId: s.actorId, companyId: s.companyId, teamId: s.teamId || null };
}

const nameOf = async (actorId) => {
    const me = await cached(`spn:${actorId}`, 600, async () => {
        const p = await loadSalesperson(actorId);
        return { name: p?.name || "", email: p?.email || "" };
    });
    return me?.name || "Salesperson";
};

// GET /api/sales/lists  -> the company's groups + lists, counts = my enquiries in each list
export async function getOverview(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const ctx = ctxOf(req, res); if (!ctx) return;
        res.json({ success: true, ...(await overviewOf(ctx.companyId, ctx.actorId)) });
    } catch (e) { oops(res, e, "overview"); }
}

// POST /api/sales/lists/apply { enquiryIds: [], add: [listId], remove: [listId] }
export async function applyLists(req, res) {
    try {
        const ctx = ctxOf(req, res); if (!ctx) return;
        const b = req.body || {};
        const uuids = (a, max) => (Array.isArray(a) ? [...new Set(a.filter(isUuid))].slice(0, max) : []);
        const enquiryIds = uuids(b.enquiryIds, LIMITS.enquiries);
        const add = uuids(b.add, LIMITS.perOp);
        const remove = uuids(b.remove, LIMITS.perOp);
        if (!enquiryIds.length || (!add.length && !remove.length)) return fail(res, 400, "Choose at least one enquiry and one list.");
        if (add.some((x) => remove.includes(x))) return fail(res, 400, "A list can't be added and removed at once.");

        const { data, error } = await db.rpc("sales_lists_apply", {
            p_company: ctx.companyId, p_actor: ctx.actorId, p_actor_name: await nameOf(ctx.actorId),
            p_enquiries: enquiryIds, p_add: add, p_remove: remove,
        });
        if (error) {
            if (/one_per_group/.test(error.message || "")) return fail(res, 400, "You can pick only one list from each group.");
            throw error;
        }
        const matched = Number(data?.matched || 0), changed = Number(data?.changed || 0);
        if (!matched) return fail(res, 403, "Only the owner of an enquiry can add it to a list.");

        const tags = await tagIdsFor(enquiryIds);
        const out = {};
        enquiryIds.forEach((id) => { out[id] = tags.get(id) || []; });
        if (changed > 0) await notifyListsChanged({ ...ctx, enquiryIds, kind: "tags" });
        res.json({ success: true, changed, matched, skipped: enquiryIds.length - matched, tags: out });
    } catch (e) { oops(res, e, "apply"); }
}