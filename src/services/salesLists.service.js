// services/salesLists.service.js
// Lists + groups are COMPANY-level: admins create and change them, every salesperson uses them to tag
// the enquiries they own. Shared by the salesperson routes (/api/sales/lists) and the admin routes
// (/api/sales-monitor/lists).
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { emitToUser } from "./realtimeBroadcast.js";
import { bumpVer } from "./cache.service.js";
import { pingMonitor } from "./salesMonitor.service.js";
import { isUuid } from "./rfqValidation.js";

const db = supabaseAdmin || supabase;

export const LIMITS = { lists: 150, groups: 30, enquiries: 100, perOp: 20 };
export const PALETTE = ["#114072", "#0B7285", "#12794A", "#7A3EB1", "#d2462b", "#b7791f", "#c2410c", "#be185d", "#475569"];

export const cleanName = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 40);
export const cleanColor = (v) => (/^#[0-9a-f]{6}$/i.test(String(v || "")) ? String(v) : "");

export const parseListIds = (raw, max = 30) =>
    [...new Set(String(raw || "").split(",").map((s) => s.trim()).filter((s) => isUuid(s)))].slice(0, max);

export const listDto = (r, count = 0) => ({
    id: r.id, name: r.name, color: r.color, groupId: r.group_id || null, position: r.position || 0, count: Number(count) || 0,
});
export const groupDto = (r) => ({ id: r.id, name: r.name, color: r.color, position: r.position || 0 });

// The company's groups + lists. With ownerId, counts are only that salesperson's enquiries.
export async function overviewOf(companyId, ownerId = null) {
    const { data, error } = await db.rpc("sales_lists_overview", { p_company: companyId, p_owner: ownerId });
    if (error) throw error;
    return { groups: data?.groups || [], lists: data?.lists || [] };
}

// enquiryId -> [listId]. Lists are company-wide, so the tags of a shared enquiry show too (read only).
export async function tagIdsFor(enquiryIds) {
    const out = new Map();
    const ids = [...new Set((enquiryIds || []).filter(Boolean))];
    if (!ids.length) return out;
    const { data, error } = await db.from("sales_list_items").select("enquiry_id, list_id").in("enquiry_id", ids);
    if (error) { console.error("[sales lists] tags lookup failed:", error.message); return out; }
    for (const r of data || []) {
        const arr = out.get(r.enquiry_id) || [];
        arr.push(r.list_id);
        out.set(r.enquiry_id, arr);
    }
    return out;
}

// enquiryId -> [{ id, name, color, groupName }] (admin monitor rows).
export async function tagDefsFor(enquiryIds) {
    const out = new Map();
    const ids = [...new Set((enquiryIds || []).filter(Boolean))];
    if (!ids.length) return out;
    const { data, error } = await db.from("sales_list_items")
        .select("enquiry_id, sales_lists(id, name, color, group:sales_list_groups(name))").in("enquiry_id", ids);
    if (error) { console.error("[sales lists] tag defs failed:", error.message); return out; }
    for (const r of data || []) {
        const l = r.sales_lists; if (!l) continue;
        const arr = out.get(r.enquiry_id) || [];
        arr.push({ id: l.id, name: l.name, color: l.color, groupName: l.group?.name || null });
        out.set(r.enquiry_id, arr);
    }
    for (const arr of out.values()) arr.sort((a, b) => a.name.localeCompare(b.name));
    return out;
}

export async function addHistory(rows) {
    const list = (Array.isArray(rows) ? rows : [rows]).filter(Boolean);
    if (!list.length) return;
    const { error } = await db.from("sales_list_history").insert(list);
    if (error) console.error("[sales lists] history insert failed:", error.message);
}

const historyDto = (r) => ({
    id: String(r.id), action: r.action, actorId: r.actor_id || null, actorName: r.actor_name || "",
    listId: r.list_id || null, listName: r.list_name || "", groupId: r.group_id || null, groupName: r.group_name || "",
    enquiryId: r.enquiry_id || null, enquiryLabel: r.enquiry_label || "",
    fromListName: r.from_list_name || "", meta: r.meta || {}, createdAt: r.created_at,
});

// ownerId narrows to one salesperson's tag activity (the admin's employee filter).
export async function historyPage({ companyId, ownerId = null, listId = "", enquiryId = "", limit = 30, before = "" }) {
    const lim = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 60);
    let q = db.from("sales_list_history").select("*").eq("company_id", companyId);
    if (ownerId) q = q.eq("owner_id", ownerId);
    if (isUuid(listId)) q = q.eq("list_id", listId);
    if (isUuid(enquiryId)) q = q.eq("enquiry_id", enquiryId);
    if (/^\d{1,18}$/.test(String(before))) q = q.lt("id", before);
    const { data, error } = await q.order("id", { ascending: false }).limit(lim + 1);
    if (error) throw error;
    const rows = data || [];
    const page = rows.slice(0, lim).map(historyDto);
    return { events: page, hasMore: rows.length > lim, next: page.length ? page[page.length - 1].id : null };
}

// Everyone in the company (owner + every team member), cached for a minute.
const memberCache = new Map();
async function companyUserIds(companyId, teamId) {
    const hit = memberCache.get(companyId);
    if (hit && hit.exp > Date.now()) return hit.ids;
    const ids = new Set([String(companyId)]);
    if (teamId) {
        const { data, error } = await db.from("team_members").select("user_id").eq("team_id", teamId);
        if (error) console.error("[sales lists] members lookup failed:", error.message);
        (data || []).forEach((m) => m.user_id && ids.add(String(m.user_id)));
    }
    if (memberCache.size > 2000) memberCache.clear();
    const out = [...ids];
    memberCache.set(companyId, { ids: out, exp: Date.now() + 60_000 });
    return out;
}

// kind "lists": an admin changed the lists, so EVERY person in the company refreshes.
// kind "tags":  a salesperson tagged their enquiries, so their other tabs/devices and the admins refresh.
export async function notifyListsChanged({ companyId, teamId = null, actorId = null, enquiryIds = [], kind = "tags" }) {
    try {
        const payload = { kind, enquiryIds: enquiryIds.slice(0, 100), at: Date.now() };
        const targets = kind === "lists" ? await companyUserIds(companyId, teamId) : [String(actorId)].filter(Boolean);
        await Promise.all(targets.map((id) => bumpVer(`sa:${id}`).catch(() => { /* best effort */ })));
        targets.forEach((id) => emitToUser(id, "salesLists:changed", payload));
        pingMonitor(companyId, teamId);
    } catch (e) {
        console.error("[sales lists] notify failed:", e?.message || e);
    }
}