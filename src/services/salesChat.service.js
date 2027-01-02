// src/services/salesChat.service.js
// Group chat on a sales enquiry: who is in it, who must be told, realtime fan-out, WhatsApp helpers, typing.
//
// Model: a message is a normal sales_thread_entries "note" row. The salesperson's own entries have
// author_id = rfq_enquiries.created_by_actor_id; everyone else's are the chat. Participants live in
// sales_thread_participants (last_read_at drives unread counts and the WhatsApp nudges).
// Company admins can always open any thread; they become participants when they post or are added.
//
// WHATSAPP NUDGES are NOT sent from here any more. services/salesChatReminder.service.js sends them:
//   - "new message"  ~1 minute after a post, only if the person still hasn't read it (one per unread streak)
//   - "unread"       1 hour after, if it is still unread, with the grouped count
// This file only sends the one-off "you were added to the chat" WhatsApp (notifyAdded).
import { supabaseAdmin as db } from "../config/supabase.js";
import { emitToUser } from "./realtimeBroadcast.js";
import { getIO } from "../socket/io.js";
import { isUuid } from "./rfqValidation.js";
import { APP_URL, hydrateEntries, ping } from "./salesThreads.service.js";
import { syncThreadViews } from "./salesThreadSync.service.js";
import { sendSalesChatWhatsApp } from "./whatsapp.service.js";

const GENERIC = new Set(["", "salesperson", "sales person", "sales", "user", "unnamed", "unknown", "team member"]);
export const realName = (v) => { const s = String(v || "").trim(); return s && !GENERIC.has(s.toLowerCase()) ? s : ""; };
export const firstName = (n) => String(n || "Someone").trim().split(/\s+/)[0];

/* ------------------------------ people ------------------------------ */
export async function namesOf(ids) {
    const uniq = [...new Set((ids || []).filter(Boolean).map(String))];
    const out = new Map();
    if (!uniq.length) return out;
    const { data, error } = await db.from("profiles").select("id, name, email, phone").in("id", uniq);
    if (error) { console.error("[sales chat] names failed:", error.message); return out; }
    for (const p of data || []) out.set(p.id, { name: realName(p.name) || p.email || p.phone || "Teammate", phone: p.phone || null });
    return out;
}

const adminsCache = new Map();
export async function companyAdmins(companyId) {
    const hit = adminsCache.get(companyId);
    if (hit && hit.exp > Date.now()) return hit.ids;
    const ids = [String(companyId)];
    const { data: team } = await db.from("teams").select("id").eq("owner_id", companyId).maybeSingle();
    if (team) {
        const { data } = await db.from("team_members").select("user_id").eq("team_id", team.id).eq("role", "admin");
        (data || []).forEach((m) => ids.push(String(m.user_id)));
    }
    const uniq = [...new Set(ids)];
    if (adminsCache.size > 500) adminsCache.clear();
    adminsCache.set(companyId, { ids: uniq, exp: Date.now() + 60_000 });
    return uniq;
}

const teamCache = new Map();
async function teamMemberIds(companyId) {
    const hit = teamCache.get(companyId);
    if (hit && hit.exp > Date.now()) return hit.ids;
    const { data: team } = await db.from("teams").select("id").eq("owner_id", companyId).maybeSingle();
    const { data } = team ? await db.from("team_members").select("user_id").eq("team_id", team.id) : { data: [] };
    const ids = (data || []).map((m) => String(m.user_id));
    if (teamCache.size > 500) teamCache.clear();
    teamCache.set(companyId, { ids, exp: Date.now() + 60_000 });
    return ids;
}

// Sends a live event to the people on a thread and to nobody else. Every team member's socket also sits in the
// company's room, so members who are not on the thread (a previous owner, for example) are left out by name.
export async function emitToAudience(audience, companyId, event, payload, exceptId = null) {
    const people = new Set([...audience].map(String));
    const outside = (await teamMemberIds(String(companyId))).filter((id) => !people.has(id));
    if (exceptId) { people.delete(String(exceptId)); outside.push(String(exceptId)); }
    if (!people.size) return;
    try { getIO().to([...people].map((id) => `user:${id}`)).except(outside.map((id) => `user:${id}`)).emit(event, payload); }
    catch (e) { console.error("[sales chat] emit failed:", e?.message || e); }
}

async function participantIds(enquiryId) {
    const { data } = await db.from("sales_thread_participants").select("user_id").eq("enquiry_id", enquiryId);
    return (data || []).map((r) => String(r.user_id));
}

// Everyone who may see / hear about this thread right now.
export async function audienceOf(row, companyId) {
    const [parts, admins] = await Promise.all([participantIds(row.id), companyAdmins(companyId)]);
    return new Set([row.created_by_actor_id, ...parts, ...admins].filter(Boolean).map(String));
}

// [{ userId, name, role: salesperson | admin | member, isOwner }], salesperson first.
export async function participantsOf(row, ctx) {
    const parts = await participantIds(row.id);
    const ids = [...new Set([row.created_by_actor_id, ...parts].filter(Boolean).map(String))];
    const roles = new Map();
    if (ctx.teamId && ids.length) {
        const { data } = await db.from("team_members").select("user_id, role").eq("team_id", ctx.teamId).in("user_id", ids);
        (data || []).forEach((m) => roles.set(String(m.user_id), m.role));
    }
    const names = await namesOf(ids);
    const creator = String(row.created_by_actor_id);
    const rank = { salesperson: 0, admin: 1, member: 2 };
    const roleOf = (id) => {
        if (id === creator) return "salesperson";
        if (id === String(ctx.companyId) || roles.get(id) === "admin") return "admin";
        return roles.get(id) === "salesperson" ? "salesperson" : "member";
    };
    return ids.map((id) => ({
        userId: id,
        name: names.get(id)?.name || "Teammate",
        role: roleOf(id),
        isOwner: id === String(ctx.companyId),   // company owner
        isCreator: id === creator,               // the salesperson who owns this enquiry
    })).sort((a, b) => (Number(b.isCreator) - Number(a.isCreator)) || rank[a.role] - rank[b.role] || a.name.localeCompare(b.name));
}

// Inserts missing participants. Returns the ids that were newly added.
export async function ensureParticipants(row, extra = [], addedBy = null) {
    const ids = [...new Set([row.created_by_actor_id, ...extra].filter(Boolean).map(String))];
    const have = new Set(await participantIds(row.id));
    let missing = ids.filter((i) => !have.has(i));
    if (missing.includes(String(row.created_by_actor_id))) {
        // The owner is always in the chat, so this row may be from before a transfer: never add the previous owner back.
        const { data: now } = await db.from("rfq_enquiries").select("created_by_actor_id").eq("id", row.id).maybeSingle();
        if (now && String(now.created_by_actor_id) !== String(row.created_by_actor_id)) {
            missing = missing.filter((i) => i !== String(row.created_by_actor_id));
        }
    }
    if (missing.length) {
        const { error } = await db.from("sales_thread_participants")
            .upsert(missing.map((user_id) => ({ enquiry_id: row.id, user_id, added_by: addedBy })), { onConflict: "enquiry_id,user_id", ignoreDuplicates: true });
        if (error) console.error("[sales chat] ensure participants failed:", error.message);
    }
    return missing;
}

// Only people already in the chat can be tagged.
export async function cleanMentions(raw, row, senderId) {
    if (!Array.isArray(raw)) return [];
    const ids = [...new Set(raw.filter(isUuid).map(String))].filter((i) => i !== String(senderId)).slice(0, 10);
    if (!ids.length) return [];
    const ok = new Set(await participantIds(row.id));
    if (row.created_by_actor_id) ok.add(String(row.created_by_actor_id));
    return ids.filter((i) => ok.has(i));
}

export async function markRead(enquiryId, userId) {
    // The database stamps the time (never this server's clock), so clock differences can't leave a message "unread".
    const { data, error } = await db.rpc("mark_sales_chat_read", { p_enquiry: enquiryId, p_user: userId });
    if (error) { console.error("[sales chat] mark read failed:", error.message); return false; }
    if (data > 0) emitToUser(userId, "salesChat:read", { threadId: enquiryId });   // other tabs / badges: only when something changed
    return data >= 0;
}

/* ------------------------------ realtime ------------------------------ */
const metaCache = new Map();   // threadId -> { audience:Set, exp }
export const forgetThread = (id) => metaCache.delete(id);

export async function threadAudience(threadId) {
    const hit = metaCache.get(threadId);
    if (hit && hit.exp > Date.now()) return hit.audience;
    const { data: row } = await db.from("rfq_enquiries").select("id, buyer_id, created_by_actor_id")
        .eq("id", threadId).eq("source", "sales").maybeSingle();
    if (!row) return null;
    const audience = await audienceOf(row, row.buyer_id);
    audience.companyId = String(row.buyer_id);
    if (metaCache.size > 2000) metaCache.clear();
    metaCache.set(threadId, { audience, exp: Date.now() + 30_000 });
    return audience;
}

export async function emitParticipantsChanged(row, companyId, extraUsers = []) {
    forgetThread(row.id);
    const audience = await audienceOf(row, companyId);
    extraUsers.forEach((u) => audience.add(String(u)));
    await emitToAudience(audience, companyId, "salesChat:participants", { threadId: row.id });
}

// Typing indicators. Client: socket.emit("salesChat:typing", { threadId, typing }).
export function registerSalesChatSocket(io) {
    io.on("connection", (socket) => {
        const uid = socket.userId && String(socket.userId);
        if (!uid) return;
        socket.join(`user:${uid}`);          // idempotent: the room every notification already uses
        const lastAt = new Map();
        socket.on("salesChat:typing", async (p) => {
            try {
                const threadId = p?.threadId;
                if (!isUuid(threadId)) return;
                const on = p.typing !== false;
                const now = Date.now();
                if (on && now - (lastAt.get(threadId) || 0) < 1200) return;
                lastAt.set(threadId, on ? now : 0);
                const audience = await threadAudience(threadId);
                if (!audience || !audience.has(uid) || audience.size < 2) return;
                const name = firstName((await namesOf([uid])).get(uid)?.name);
                await emitToAudience(audience, audience.companyId, "salesChat:typing", { threadId, userId: uid, name, typing: on }, uid);
            } catch { /* typing is best effort */ }
        });
    });
}


// Salespeople work in /sales; admins and other team members use the home inbox.
export const salesLinkFor = (enquiryId, isSalesperson) =>
    isSalesperson ? `${APP_URL}/sales/enquiries/${enquiryId}` : `${APP_URL}/home?enquiry=${enquiryId}`;

// Which of these users are salespeople (one query for a whole batch).
export async function salespeopleAmong(ids) {
    const uniq = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!uniq.length) return new Set();
    const { data, error } = await db.from("team_members").select("user_id").eq("role", "salesperson").in("user_id", uniq);
    if (error) { console.error("[sales chat] role lookup failed:", error.message); return new Set(); }
    return new Set((data || []).map((m) => String(m.user_id)));
}

/* ------------------------------ WhatsApp ------------------------------ */

// One-off message when someone is added to the chat. Sent through the retrying WhatsApp queue; the result is logged.
export async function notifyAdded({ row, userId, byName }) {
    try {
        const me = (await namesOf([userId])).get(userId);
        if (!me?.phone) {
            console.warn(`[sales chat] SKIPPED added-notice enquiry=${row.id} user=${userId}: no mobile number on file`);
            return;
        }
        const sales = await salespeopleAmong([userId]);
        const link = salesLinkFor(row.id, String(userId) === String(row.created_by_actor_id) || sales.has(String(userId)));
        const r = await sendSalesChatWhatsApp({
            to: me.phone, name: firstName(me.name), kind: "added", customer: row.customer_name || "a customer",
            product: row.product_name || "", from: byName, link,
        });
        if (!r?.success) console.error(`[sales chat] FAILED added-notice enquiry=${row.id} user=${userId}: ${r?.error || "unknown error"}`);
    } catch (e) { console.error("[sales chat] added WhatsApp failed:", e?.message || e); }
}

// A grey log line in the thread ("Rahul set a reminder for ..."), shown live to everyone on it.
// Best effort: the change it describes is already saved, so a failure here is only logged.
export async function addSystemLine({ row, companyId, actorId, actorName, body }) {
    try {
        const { data, error } = await db.from("sales_thread_entries")
            .insert({ enquiry_id: row.id, author_id: actorId, author_name: actorName, kind: "system", body }).select("*").single();
        if (error) throw error;
        const [entry] = await hydrateEntries([data]);
        await syncThreadViews({ enquiryId: row.id, creatorId: row.created_by_actor_id, userIds: [actorId] });
        const audience = await audienceOf(row, companyId);
        audience.add(String(actorId));
        await emitToAudience(audience, companyId, "salesChat:message", { threadId: row.id, entry, senderId: actorId, senderName: actorName, preview: "" });
    } catch (e) { console.error("[sales chat] system line failed:", e?.message || e); }
}

/* ------------------------------ after a message is saved ------------------------------ */
// touch:true  -> also bumps last_activity / preview (used for teammates' messages; the salesperson's own
//                addEntry already does that through its own touch()).
// No WhatsApp is sent here: the scheduler (salesChatReminder.service.js) announces the message about a minute later
// if the person still hasn't read it, and reminds again after an hour.
export async function afterMessage({ row, companyId, entry, senderId, senderName, preview, touch = true }) {
    const now = new Date().toISOString();
    senderId = String(senderId);
    const added = await ensureParticipants(row, [senderId], senderId);
    // the stored author name can be a generic tag ("Salesperson"): always show the real name
    senderName = (await namesOf([senderId])).get(senderId)?.name || senderName;

    const jobs = [markRead(row.id, senderId)];
    if (touch) {
        jobs.push(db.from("rfq_enquiries").update({
            last_activity_at: now, last_entry_preview: `${firstName(senderName)}: ${preview}`.slice(0, 120),
        }).eq("id", row.id));
    }
    await Promise.all(jobs);
    await syncThreadViews({ enquiryId: row.id, creatorId: row.created_by_actor_id, userIds: [senderId] });
    ping([companyId], { enquiryId: row.id });

    if (added.some((i) => i !== String(row.created_by_actor_id))) await emitParticipantsChanged(row, companyId);
    const audience = await audienceOf(row, companyId);
    const payload = { threadId: row.id, entry, senderId, senderName, preview };
    await emitToAudience(audience, companyId, "salesChat:message", payload, senderId);
}