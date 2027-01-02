// src/services/salesHandover.service.js
// Moves sales enquiries from one salesperson to another of the same team.
// History is untouched: the SQL function only changes the owner and adds one system line per thread.
//
// sql/sales_enquiry_transfers.sql adds: choosing enquiries (moveEnquiries), the record of every transfer, and the
// previous owner's read-only access up to the moment of transfer (formerAccess / formerThreads).
// Until it has been run, transfersReady() is false and only the older "everything to one person" flow is used.
import { supabaseAdmin as db } from "../config/supabase.js";
import { bumpVer, cacheSet, cached, getVer } from "./cache.service.js";
import { emitToUser, notifyUser } from "./realtimeBroadcast.js";
import { companyAdmins, forgetThread, salespeopleAmong } from "./salesChat.service.js";
import { ping } from "./salesThreads.service.js";
import { logActivity } from "./team.service.js";

export const MOVE_MAX = 1000;   // enquiries per request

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

/* ------------------------------ choosing enquiries, records, read-only access ------------------------------ */
const ready = { ok: false, until: 0 };
export async function transfersReady() {
    if (ready.ok || ready.until > Date.now()) return ready.ok;
    const { error } = await db.from("sales_enquiry_transfers").select("id").limit(1);
    ready.ok = !error;
    ready.until = Date.now() + 60_000;
    return ready.ok;
}

// Who created each enquiry, for the ones that changed hands since: Map(enquiryId -> name).
export async function creatorsOf(ids) {
    const out = new Map();
    if (!ids.length || !(await transfersReady())) return out;
    const { data, error } = await db.from("sales_enquiry_transfers").select("enquiry_id, from_name")
        .in("enquiry_id", ids).order("transferred_at", { ascending: true }).limit(1000);
    if (error) console.error("[sales handover] creators failed:", error.message);
    for (const t of data || []) if (!out.has(t.enquiry_id)) out.set(t.enquiry_id, t.from_name);
    return out;
}

// Open enquiries per person, so the admin can share the work fairly.
export async function withOpenCounts(companyId, people) {
    const counts = await Promise.all(people.map((p) => db.from("rfq_enquiries").select("id", { count: "exact", head: true })
        .eq("buyer_id", companyId).eq("source", "sales").eq("created_by_actor_id", p.userId).neq("status", "closed")));
    return people.map((p, i) => ({ ...p, open: counts[i].error ? null : counts[i].count || 0 }));
}

const plural = (n) => `${n} enquir${n === 1 ? "y" : "ies"}`;
const customersLine = (rows) => {
    const names = [...new Set(rows.map((r) => r.customer))];
    return names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ");
};

// One summary per person, however many enquiries moved.
async function announce({ toId, moved, toName, byName, notifyPrevious }) {
    const from = new Map();
    for (const m of moved) if (m.from) from.set(m.from, [...(from.get(m.from) || []), m]);
    const fromNames = [...from.values()].map((l) => l[0].from_name);
    const source = fromNames.length ? ` from ${fromNames.join(", ")}` : "";
    const jobs = [notifyUser(toId, {
        type: "enquiry_transfer",
        title: moved.length === 1 ? "An enquiry was transferred to you" : `${plural(moved.length)} were transferred to you`,
        body: `Ownership moved${source} to you by ${byName}. ${moved.length === 1 ? "Customer" : "Customers"}: ${customersLine(moved)}.`,
        link: moved.length === 1 ? `/sales/enquiries/${moved[0].id}` : "/sales/enquiries",
    })];
    if (notifyPrevious) {
        const sales = await salespeopleAmong([...from.keys()]);
        for (const [userId, rows] of from) {
            const base = sales.has(userId) ? "/sales/enquiries" : "";
            jobs.push(notifyUser(userId, {
                type: "enquiry_transfer",
                title: rows.length === 1 ? `Your enquiry was transferred to ${toName}` : `${plural(rows.length)} of yours were transferred to ${toName}`,
                body: `Ownership moved from you to ${toName} by ${byName}. ${rows.length === 1 ? "Customer" : "Customers"}: ${customersLine(rows)}. You can still read everything up to the transfer.`,
                link: rows.length === 1 ? (base ? `${base}/${rows[0].id}` : `/home?enquiry=${rows[0].id}`) : (base ? `${base}?status=transferred` : "/home"),
            }));
        }
    }
    await Promise.allSettled(jobs);
}

// Moves the chosen enquiries ([{ id, ownerId }], ownerId = the owner the admin saw) or everything `fromId` owns.
// All or nothing in the database; an enquiry whose owner changed meanwhile is skipped. Returns { moved: [ids], toName }.
// Throws { code: "BAD_RECEIVER" } when `toId` is not a salesperson of this company.
export async function moveEnquiries({ companyId, teamId, toId, byId, items = null, fromId = null, notifyPrevious = true, ip = null }) {
    const { data, error } = await db.rpc("sales_transfer_enquiries", {
        p_company: companyId, p_to: toId, p_by: byId,
        p_ids: items ? items.map((i) => i.id) : null,
        p_expected: items ? items.map((i) => i.ownerId || null) : null,
        p_from: items ? null : fromId,
    });
    if (error) {
        if (/TO_NOT_SALESPERSON/.test(error.message || "")) throw Object.assign(new Error("receiver is not a salesperson"), { code: "BAD_RECEIVER" });
        throw error;
    }
    const moved = data?.moved || [];
    if (!moved.length) return { moved: [], toName: "" };

    const ids = moved.map((m) => m.id);
    const people = [...new Set([toId, ...moved.map((m) => m.from)].filter(Boolean).map(String))];
    // The transfer is saved: nothing below may turn it into an error.
    try {
        for (let i = 0; i < ids.length; i += 100) {
            await Promise.all(ids.slice(i, i + 100).map(async (id) => {
                forgetThread(id);
                await bumpVer(`st:${id}`);
                await cacheSet(`stcr:${id}`, String(toId), 3600);   // the remembered owner used by salesThreadSync
            }));
        }
        await bumpVer(...people.map((u) => `sa:${u}`), `sm:${companyId}`);
        // ids only, nothing readable: open pages load again through their normal access check
        const live = { threadIds: ids };
        [...new Set([String(companyId), ...people])].forEach((u) => emitToUser(u, "salesChat:transferred", live));
        ping([companyId, ...people], {});
        const byFrom = [...new Set(moved.map((m) => m.from_name).filter(Boolean))].join(", ");
        await Promise.all([
            announce({ toId, moved, toName: data.to_name, byName: data.by_name, notifyPrevious }),
            logActivity({
                teamId, actorId: byId, actorRole: "admin", category: "sales", action: "sales.enquiries_transferred",
                label: `Moved ${plural(ids.length)}${byFrom ? ` from ${byFrom}` : ""} to ${data.to_name}`,
                entityType: "member", entityId: toId, meta: { count: ids.length, to: toId }, ip,
            }),
        ]);
    } catch (e) {
        console.error("[sales handover] after-transfer work failed:", e?.message || e);
    }
    return { moved: ids, toName: data.to_name };
}

// Takes the person out of the team (role null) or changes their role, only while they own no enquiry.
// Returns { status: "ok" | "owned" | "missing", count }.
export async function releaseMember({ companyId, teamId, userId, role = null }) {
    const { data, error } = await db.rpc("sales_release_member", { p_company: companyId, p_team: teamId, p_user: userId, p_role: role });
    if (error) throw error;
    return data;
}

// Somebody who owned this enquiry before: { at, toName, byName, snapshot }, else null.
// Only ask after checking that the person is not the owner, an admin or a participant now.
export async function formerAccess(enquiryId, userId) {
    if (!(await transfersReady())) return null;
    const ver = await getVer(`st:${enquiryId}`);
    return cached(`stfo:${enquiryId}:${userId}:${ver}`, 60, async () => {
        const { data, error } = await db.from("sales_enquiry_transfers").select("transferred_at, to_name, by_name, snapshot")
            .eq("enquiry_id", enquiryId).eq("from_user", userId).order("transferred_at", { ascending: false }).limit(1).maybeSingle();
        if (error) throw error;
        return data ? { at: data.transferred_at, toName: data.to_name || "", byName: data.by_name || "", snapshot: data.snapshot } : null;
    });
}

export const readOnlyDto = (f) => ({ at: f.at, toName: f.toName, byName: f.byName });
export const READ_ONLY_MESSAGE = "This enquiry was transferred to another salesperson. You can read it up to the transfer, but you can't change it.";
export const refuseReadOnly = (res) => res.status(403).json({ success: false, code: "READ_ONLY", message: READ_ONLY_MESSAGE });

// The enquiries somebody used to own, as they were at the transfer: { rows: [{ row, readOnly }], total }.
export async function formerThreads({ companyId, userId, words = [], limit = 15, offset = 0 }) {
    if (!(await transfersReady())) return { rows: [], total: 0 };
    const { data, error } = await db.rpc("sales_former_threads", {
        p_user: userId, p_company: companyId, p_words: words, p_limit: limit, p_offset: offset,
    });
    if (error) throw error;
    return {
        rows: (data || []).map((r) => ({ row: r.n_snapshot, readOnly: { at: r.n_at, toName: r.n_to_name || "", byName: r.n_by_name || "" } })),
        total: Number(data?.[0]?.n_total || 0),
    };
}

// True when a person's only link to the enquiry is that they used to own it (no reminders or alerts for them).
export async function isFormerOnly(enquiryId, userId) {
    if (!(await formerAccess(enquiryId, userId))) return false;
    const [{ data: row }, { data: part }] = await Promise.all([
        db.from("rfq_enquiries").select("buyer_id, created_by_actor_id").eq("id", enquiryId).maybeSingle(),
        db.from("sales_thread_participants").select("user_id").eq("enquiry_id", enquiryId).eq("user_id", userId).maybeSingle(),
    ]);
    if (!row) return true;
    if (part || String(row.created_by_actor_id) === String(userId)) return false;
    return !(await companyAdmins(row.buyer_id)).includes(String(userId));
}
