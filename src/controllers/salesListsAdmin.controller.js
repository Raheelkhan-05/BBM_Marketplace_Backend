// controllers/salesListsAdmin.controller.js
// Company admins / the owner manage the company's lists + groups (create, rename, recolour, regroup, delete)
// and read the full history. Mounted under /api/sales-monitor/lists behind requireSalesMonitorAdmin,
// which sets req.salesMonitor = { companyId, actorId }.
// Replaces controllers/salesMonitorTags.controller.js.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { cached } from "../services/cache.service.js";
import { getTeamContext } from "../services/team.service.js";
import {
    LIMITS, PALETTE, cleanName, cleanColor, listDto, groupDto, overviewOf,
    addHistory, historyPage, notifyListsChanged,
} from "../services/salesLists.service.js";

const db = supabaseAdmin || supabase;
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const oops = (res, e, where) => { console.error(`[sales lists admin] ${where}:`, e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };

async function ctxOf(req, res) {
    const s = req.salesMonitor || {};
    if (!s.companyId || !s.actorId) { fail(res, 403, "Only company admins can manage lists."); return null; }
    const team = await cached(`slt:${s.actorId}`, 300, async () => {
        const t = await getTeamContext(s.actorId);
        return { teamId: t?.teamId || null };
    });
    return { companyId: s.companyId, actorId: s.actorId, teamId: team?.teamId || null };
}

const nameOf = async (id) => {
    const p = await cached(`spn-a:${id}`, 600, async () => {
        const { data } = await db.from("profiles").select("name, email").eq("id", id).maybeSingle();
        return { name: data?.name || "", email: data?.email || "" };
    });
    return p?.name || p?.email || "Admin";
};

const hist = (ctx, actorName, action, extra = {}) => ({
    company_id: ctx.companyId, owner_id: ctx.actorId, actor_id: ctx.actorId, actor_name: actorName, action, ...extra,
});

const groupOf = async (companyId, id) => {
    if (!isUuid(id)) return null;
    const { data, error } = await db.from("sales_list_groups").select("*").eq("id", id).eq("company_id", companyId).maybeSingle();
    if (error) throw error;
    return data || null;
};
const listOf = async (companyId, id) => {
    if (!isUuid(id)) return null;
    const { data, error } = await db.from("sales_lists").select("*").eq("id", id).eq("company_id", companyId).maybeSingle();
    if (error) throw error;
    return data || null;
};
const countWhere = async (table, col, id) => {
    const { count, error } = await db.from(table).select(col, { count: "exact", head: true }).eq(col, id);
    if (error) throw error;
    return count || 0;
};
const nextPos = async (table, companyId) => {
    const { data } = await db.from(table).select("position").eq("company_id", companyId).order("position", { ascending: false }).limit(1).maybeSingle();
    return (data?.position ?? -1) + 1;
};
const dupMessage = (e, what) =>
    /one_per_group/.test(`${e?.message} ${e?.details}`)
        ? "Some enquiries in this list are already in another list of that group. Move or remove them first."
        : `Your company already has a ${what} with this name.`;

/* ------------------------------ read ------------------------------ */
// GET /api/sales-monitor/lists?actorId=   (actorId optional: counts for one employee, else the whole company)
export async function adminOverview(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const actorId = String(req.query.actorId || "");
        res.json({ success: true, ...(await overviewOf(ctx.companyId, isUuid(actorId) ? actorId : null)) });
    } catch (e) { oops(res, e, "overview"); }
}

// GET /api/sales-monitor/lists/history?actorId=&listId=&limit=&before=
export async function adminHistory(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const actorId = String(req.query.actorId || "");
        res.json({
            success: true,
            ...(await historyPage({
                companyId: ctx.companyId, ownerId: isUuid(actorId) ? actorId : null,
                listId: String(req.query.listId || ""), limit: req.query.limit, before: String(req.query.before || ""),
            })),
        });
    } catch (e) { oops(res, e, "history"); }
}

/* ------------------------------ lists ------------------------------ */
export async function createList(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const b = req.body || {};
        const name = cleanName(b.name);
        if (!name) return fail(res, 400, "Give the list a name.");

        const total = await countWhere("sales_lists", "company_id", ctx.companyId);
        if (total >= LIMITS.lists) return fail(res, 409, `Your company can have up to ${LIMITS.lists} lists.`);

        let group = null;
        if (b.groupId) {
            group = await groupOf(ctx.companyId, b.groupId);
            if (!group) return fail(res, 404, "That group doesn't exist.");
        }
        const { data, error } = await db.from("sales_lists").insert({
            company_id: ctx.companyId, created_by: ctx.actorId, group_id: group?.id || null, name,
            color: cleanColor(b.color) || PALETTE[total % PALETTE.length],
            position: await nextPos("sales_lists", ctx.companyId),
        }).select("*").single();
        if (error) { if (error.code === "23505") return fail(res, 409, dupMessage(error, "list")); throw error; }

        await addHistory(hist(ctx, await nameOf(ctx.actorId), "list_created", {
            list_id: data.id, list_name: data.name, group_id: group?.id || null, group_name: group?.name || null,
        }));
        await notifyListsChanged({ ...ctx, kind: "lists" });
        res.json({ success: true, list: listDto(data, 0) });
    } catch (e) { oops(res, e, "createList"); }
}

export async function updateList(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const cur = await listOf(ctx.companyId, req.params.id);
        if (!cur) return fail(res, 404, "List not found.");
        const b = req.body || {};
        const patch = {}, events = [];
        let group = cur.group_id ? await groupOf(ctx.companyId, cur.group_id) : null;

        if ("name" in b) {
            const name = cleanName(b.name);
            if (!name) return fail(res, 400, "Give the list a name.");
            if (name !== cur.name) { patch.name = name; events.push(["list_renamed", { from: cur.name, to: name }]); }
        }
        if ("color" in b) {
            const c = cleanColor(b.color);
            if (!c) return fail(res, 400, "Choose a valid colour.");
            if (c.toLowerCase() !== String(cur.color).toLowerCase()) { patch.color = c; events.push(["list_recolored", { from: cur.color, to: c }]); }
        }
        if ("groupId" in b) {
            const gid = b.groupId || null;
            let next = null;
            if (gid) { next = await groupOf(ctx.companyId, gid); if (!next) return fail(res, 404, "That group doesn't exist."); }
            if ((cur.group_id || null) !== (next?.id || null)) {
                patch.group_id = next?.id || null;
                events.push(["list_moved_group", { fromGroup: group?.name || null, toGroup: next?.name || null }]);
                group = next;
            }
        }

        let row = cur;
        if (Object.keys(patch).length) {
            const { data, error } = await db.from("sales_lists").update(patch).eq("id", cur.id).eq("company_id", ctx.companyId).select("*").single();
            if (error) { if (error.code === "23505") return fail(res, 409, dupMessage(error, "list")); throw error; }
            row = data;
            const actorName = await nameOf(ctx.actorId);
            await addHistory(events.map(([action, meta]) => hist(ctx, actorName, action, {
                list_id: row.id, list_name: row.name, group_id: group?.id || null, group_name: group?.name || null, meta,
            })));
            await notifyListsChanged({ ...ctx, kind: "lists" });
        }
        res.json({ success: true, list: listDto(row, await countWhere("sales_list_items", "list_id", row.id)) });
    } catch (e) { oops(res, e, "updateList"); }
}

export async function deleteList(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const cur = await listOf(ctx.companyId, req.params.id);
        if (!cur) return fail(res, 404, "List not found.");
        const [n, group] = await Promise.all([
            countWhere("sales_list_items", "list_id", cur.id),
            cur.group_id ? groupOf(ctx.companyId, cur.group_id) : null,
        ]);
        const { error } = await db.from("sales_lists").delete().eq("id", cur.id).eq("company_id", ctx.companyId);
        if (error) throw error;
        await addHistory(hist(ctx, await nameOf(ctx.actorId), "list_deleted", {
            list_id: cur.id, list_name: cur.name, group_id: cur.group_id, group_name: group?.name || null, meta: { enquiries: n },
        }));
        await notifyListsChanged({ ...ctx, kind: "lists" });
        res.json({ success: true });
    } catch (e) { oops(res, e, "deleteList"); }
}

/* ------------------------------ groups ------------------------------ */
export async function createGroup(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const b = req.body || {};
        const name = cleanName(b.name);
        if (!name) return fail(res, 400, "Give the group a name.");
        const total = await countWhere("sales_list_groups", "company_id", ctx.companyId);
        if (total >= LIMITS.groups) return fail(res, 409, `Your company can have up to ${LIMITS.groups} groups.`);

        const { data, error } = await db.from("sales_list_groups").insert({
            company_id: ctx.companyId, created_by: ctx.actorId, name,
            color: cleanColor(b.color) || PALETTE[total % PALETTE.length],
            position: await nextPos("sales_list_groups", ctx.companyId),
        }).select("*").single();
        if (error) { if (error.code === "23505") return fail(res, 409, dupMessage(error, "group")); throw error; }

        await addHistory(hist(ctx, await nameOf(ctx.actorId), "group_created", { group_id: data.id, group_name: data.name }));
        await notifyListsChanged({ ...ctx, kind: "lists" });
        res.json({ success: true, group: groupDto(data) });
    } catch (e) { oops(res, e, "createGroup"); }
}

export async function updateGroup(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const cur = await groupOf(ctx.companyId, req.params.id);
        if (!cur) return fail(res, 404, "Group not found.");
        const b = req.body || {};
        const patch = {}; let renamed = null;
        if ("name" in b) {
            const name = cleanName(b.name);
            if (!name) return fail(res, 400, "Give the group a name.");
            if (name !== cur.name) { patch.name = name; renamed = { from: cur.name, to: name }; }
        }
        if ("color" in b) {
            const c = cleanColor(b.color);
            if (!c) return fail(res, 400, "Choose a valid colour.");
            patch.color = c;
        }
        let row = cur;
        if (Object.keys(patch).length) {
            const { data, error } = await db.from("sales_list_groups").update(patch).eq("id", cur.id).eq("company_id", ctx.companyId).select("*").single();
            if (error) { if (error.code === "23505") return fail(res, 409, dupMessage(error, "group")); throw error; }
            row = data;
            if (renamed) await addHistory(hist(ctx, await nameOf(ctx.actorId), "group_renamed", { group_id: row.id, group_name: row.name, meta: renamed }));
            await notifyListsChanged({ ...ctx, kind: "lists" });
        }
        res.json({ success: true, group: groupDto(row) });
    } catch (e) { oops(res, e, "updateGroup"); }
}

// The lists inside stay (they become ungrouped); the DB trigger frees their enquiries from the group rule.
export async function deleteGroup(req, res) {
    try {
        const ctx = await ctxOf(req, res); if (!ctx) return;
        const cur = await groupOf(ctx.companyId, req.params.id);
        if (!cur) return fail(res, 404, "Group not found.");
        const n = await countWhere("sales_lists", "group_id", cur.id);
        const { error } = await db.from("sales_list_groups").delete().eq("id", cur.id).eq("company_id", ctx.companyId);
        if (error) throw error;
        await addHistory(hist(ctx, await nameOf(ctx.actorId), "group_deleted", { group_id: cur.id, group_name: cur.name, meta: { lists: n } }));
        await notifyListsChanged({ ...ctx, kind: "lists" });
        res.json({ success: true });
    } catch (e) { oops(res, e, "deleteGroup"); }
}