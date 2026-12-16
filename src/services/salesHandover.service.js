// src/services/salesHandover.service.js
// Moves the sales enquiries owned by a salesperson to another salesperson of the same team.
// History is untouched: the SQL function only changes the owner and adds one system line per thread.
import { supabaseAdmin as db } from "../config/supabase.js";
import { bumpVer } from "./cache.service.js";
import { forgetThread } from "./salesChat.service.js";
import { ping } from "./salesThreads.service.js";

export async function ownedEnquiryCount(companyId, userId) {
    const base = () => db.from("rfq_enquiries").select("id", { count: "exact", head: true })
        .eq("buyer_id", companyId).eq("source", "sales").eq("created_by_actor_id", userId);
    const [all, open] = await Promise.all([base(), base().neq("status", "closed")]);
    if (all.error) throw all.error;
    if (open.error) throw open.error;
    return { total: all.count || 0, open: open.count || 0 };
}

// Current salespeople of the team (except `excludeId`), with names.
export async function salespersonCandidates(teamId, excludeId) {
    if (!teamId) return [];
    const { data, error } = await db.from("team_members").select("user_id").eq("team_id", teamId).eq("role", "salesperson");
    if (error) throw error;
    const ids = (data || []).map((m) => String(m.user_id)).filter((id) => id !== String(excludeId));
    if (!ids.length) return [];
    const { data: profs, error: pErr } = await db.from("profiles").select("id, name, email, phone").in("id", ids).is("deleted_at", null);
    if (pErr) throw pErr;
    return (profs || [])
        .map((p) => ({ userId: String(p.id), name: p.name?.trim() || p.email || p.phone || "Teammate" }))
        .sort((a, b) => a.name.localeCompare(b.name));
}

// Returns the ids of the enquiries that were moved. Throws on failure (nothing is moved then).
export async function transferEnquiries({ companyId, fromId, toId, byId, purge = false }) {
    const { data, error } = await db.rpc("transfer_sales_enquiries", {
        p_company: companyId, p_from: fromId, p_to: toId, p_by: byId, p_purge: purge,
    });
    if (error) throw error;
    const ids = (data || []).map((r) => r.n_enquiry_id).filter(Boolean);

    // fresh reads for everyone involved (best effort, never fails the transfer)
    try {
        for (let i = 0; i < ids.length; i += 100) {
            await Promise.all(ids.slice(i, i + 100).map((id) => { forgetThread(id); return bumpVer(`st:${id}`, null); }));
        }
        await Promise.all([bumpVer(`sa:${fromId}`, null), bumpVer(`sa:${toId}`, null)]);
        ping([companyId, fromId, toId], {});
    } catch (e) {
        console.error("[sales handover] cache refresh failed:", e?.message || e);
    }
    return ids;
}