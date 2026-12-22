// controllers/salesReminders.controller.js
// Personal reminders on an enquiry. Seen only by the person who set it and the people it notifies.
import { supabaseAdmin as db } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";
import { isUuid } from "../services/rfqValidation.js";
import { participantsOf, namesOf } from "../services/salesChat.service.js";
import { emitToUser } from "../services/realtimeBroadcast.js";

const fail = (res, s, message) => res.status(s).json({ success: false, message });
const when = (v) => new Date(v).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
const ok = ({ error, data }) => { if (error) throw error; return data; };

// wraps every handler with the access check: thread owner, company admin or participant
const guard = (fn) => async (req, res) => {
    try {
        res.set("Cache-Control", "no-store");
        const me = String(req.actor?.id || req.user.id);
        if (!isUuid(req.params.id)) return fail(res, 404, "Enquiry not found.");
        const ctx = await getTeamContext(me);
        const row = ok(await db.from("rfq_enquiries").select("*").eq("id", req.params.id)
            .eq("source", "sales").eq("buyer_id", ctx.companyId).maybeSingle());
        if (!row) return fail(res, 404, "Enquiry not found.");
        const people = await participantsOf(row, ctx);
        const owner = String(row.created_by_actor_id) === me;
        if (!owner && !ctx.isAdmin && !people.some((p) => p.userId === me)) return fail(res, 404, "Enquiry not found.");
        const name = (await namesOf([me])).get(me)?.name || "Teammate";
        await fn(req, res, { me, name, row, people, canAssign: owner || ctx.isAdmin });
    } catch (e) {
        console.error("[sales reminders]", e?.message || e);
        fail(res, 500, "Something went wrong. Please try again.");
    }
};

const log = async (id, name, detail) => ok(await db.from("sales_reminder_log").insert({ reminder_id: id, actor_name: name, detail }));
const tell = (ids, enquiryId) => new Set(ids).forEach((u) => emitToUser(u, "salesReminder:changed", { threadId: enquiryId }));

async function mine(c, reminderId) {
    if (!isUuid(reminderId)) return null;
    const r = ok(await db.from("sales_reminders").select("*, sales_reminder_targets(user_id, sent_at)")
        .eq("id", reminderId).eq("enquiry_id", c.row.id).is("deleted_at", null).maybeSingle());
    const ids = r?.sales_reminder_targets.map((t) => t.user_id) || [];
    return r && (r.created_by === c.me || ids.includes(c.me)) ? { ...r, ids } : null;
}

// validates time, note and people for both create and edit
function read(body, c, old) {
    const at = new Date(body?.remindAt || "").getTime();
    // 14 minutes allows for network delay; an unchanged time on edit is still accepted
    const unchanged = old && at === new Date(old.remind_at).getTime() && at > Date.now();
    if (!unchanged && !(at >= Date.now() + 14 * 60000)) return { error: "Pick a time at least 15 minutes from now." };
    if (at > Date.now() + 366 * 864e5) return { error: "Reminders can be set up to a year ahead." };
    const allowed = new Set([c.me, ...(c.canAssign ? c.people.map((p) => p.userId) : []), ...(old?.ids || [])]);
    const extra = c.canAssign && Array.isArray(body.userIds) ? body.userIds.map(String).filter((u) => allowed.has(u)) : [];
    const ids = [...new Set([c.me, ...extra])];
    return { at: new Date(at).toISOString(), note: String(body.note || "").trim().slice(0, 300), ids };
}

export const listReminders = guard(async (req, res, c) => {
    const rows = ok(await db.from("sales_reminders")
        .select("*, sales_reminder_targets(user_id), sales_reminder_log(id, actor_name, detail, created_at)")
        .eq("enquiry_id", c.row.id).order("remind_at", { ascending: true }).limit(100));
    const visible = rows.filter((r) => r.created_by === c.me || r.sales_reminder_targets.some((t) => t.user_id === c.me));
    const names = await namesOf(visible.flatMap((r) => r.sales_reminder_targets.map((t) => t.user_id)));
    res.json({
        success: true, me: c.me, canAssign: c.canAssign, closed: c.row.status === "closed",
        people: c.canAssign ? c.people.filter((p) => p.userId !== c.me).map((p) => ({ userId: p.userId, name: p.name })) : [],
        items: visible.filter((r) => !r.deleted_at).map((r) => ({
            id: r.id, remindAt: r.remind_at, note: r.note, mine: r.created_by === c.me, byName: r.created_by_name,
            userIds: r.sales_reminder_targets.map((t) => t.user_id),
            names: r.sales_reminder_targets.map((t) => (t.user_id === c.me ? "You" : names.get(t.user_id)?.name || "Teammate")),
        })),
        history: visible.flatMap((r) => r.sales_reminder_log).sort((a, b) => b.id - a.id).slice(0, 40),
    });
});

export const createReminder = guard(async (req, res, c) => {
    if (c.row.status === "closed") return fail(res, 409, "Reopen this enquiry to set a reminder.");
    const v = read(req.body, c);
    if (v.error) return fail(res, 400, v.error);
    const r = ok(await db.from("sales_reminders").insert({ enquiry_id: c.row.id, created_by: c.me, created_by_name: c.name, remind_at: v.at, note: v.note }).select("id").single());
    const { error } = await db.from("sales_reminder_targets").insert(v.ids.map((user_id) => ({ reminder_id: r.id, user_id })));
    if (error) { await db.from("sales_reminders").delete().eq("id", r.id); throw error; }
    await log(r.id, c.name, `set a reminder for ${when(v.at)}${v.note ? `: ${v.note}` : ""}`);
    tell(v.ids, c.row.id);
    res.json({ success: true });
});

export const updateReminder = guard(async (req, res, c) => {
    const old = await mine(c, req.params.reminderId);
    if (!old || old.created_by !== c.me) return fail(res, 403, "Only the person who set this reminder can edit it.");
    const v = read(req.body, c, old);
    if (v.error) return fail(res, 400, v.error);
    ok(await db.from("sales_reminders").update({ remind_at: v.at, note: v.note }).eq("id", old.id));
    // re-arm everyone, then drop the people who were unticked
    ok(await db.from("sales_reminder_targets").upsert(v.ids.map((user_id) => ({ reminder_id: old.id, user_id, sent_at: null }))));
    const gone = old.ids.filter((u) => !v.ids.includes(u));
    if (gone.length) ok(await db.from("sales_reminder_targets").delete().eq("reminder_id", old.id).in("user_id", gone));
    await log(old.id, c.name, `changed it from ${when(old.remind_at)} to ${when(v.at)}${v.note !== old.note ? `, note: ${v.note || "removed"}` : ""}`);
    tell([...v.ids, ...old.ids], c.row.id);
    res.json({ success: true });
});

export const deleteReminder = guard(async (req, res, c) => {
    const old = await mine(c, req.params.reminderId);
    if (!old) return fail(res, 404, "Reminder not found.");
    if (old.created_by === c.me) {
        ok(await db.from("sales_reminders").update({ deleted_at: new Date().toISOString() }).eq("id", old.id));
        await log(old.id, c.name, `deleted the reminder of ${when(old.remind_at)}`);
    } else {
        ok(await db.from("sales_reminder_targets").delete().eq("reminder_id", old.id).eq("user_id", c.me));
        await log(old.id, c.name, "removed themselves from this reminder");
    }
    tell([...old.ids, old.created_by], c.row.id);
    res.json({ success: true });
});