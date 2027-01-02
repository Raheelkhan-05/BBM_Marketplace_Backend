// controllers/salesReminders.controller.js
// Reminders on an enquiry. Open to the person who set it, the people it notifies and company admins (who can also change it).
// Every change also adds a log line to the thread, so everyone on the enquiry sees that a reminder was set (never its note).
import { supabaseAdmin as db } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";
import { isUuid } from "../services/rfqValidation.js";
import { participantsOf, namesOf, companyAdmins, addSystemLine, firstName } from "../services/salesChat.service.js";
import { when, setLine, changeLine, deleteLine } from "../services/reminderLog.js";
import { emitToUser } from "../services/realtimeBroadcast.js";
import { formerAccess, isFormerOnly, refuseReadOnly } from "../services/salesHandover.service.js";

const fail = (res, s, message) => res.status(s).json({ success: false, message });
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
        if (!owner && !ctx.isAdmin && !people.some((p) => p.userId === me)) {
            return (await formerAccess(row.id, me)) ? refuseReadOnly(res) : fail(res, 404, "Enquiry not found.");
        }
        const name = (await namesOf([me])).get(me)?.name || "Teammate";
        await fn(req, res, { me, name, row, people, owner, canAssign: owner || ctx.isAdmin, isAdmin: ctx.isAdmin, companyId: ctx.companyId });
    } catch (e) {
        console.error("[sales reminders]", e?.message || e);
        fail(res, 500, "Something went wrong. Please try again.");
    }
};

const log = async (id, name, detail) => ok(await db.from("sales_reminder_log").insert({ reminder_id: id, actor_name: name, detail }));
const thread = (c, line) => addSystemLine({ row: c.row, companyId: c.companyId, actorId: c.me, actorName: c.name, body: `${firstName(c.name)} ${line}` });
const namer = async (c, ids) => { const names = await namesOf(ids); return (u) => names.get(u)?.name || "a teammate"; };
const tell = (ids, c) => {
    new Set(ids).forEach((u) => emitToUser(u, "salesReminder:changed", { threadId: c.row.id }));
    companyAdmins(c.companyId).then((admins) => new Set([...ids, ...admins]).forEach((u) => emitToUser(u, "scheduler:changed", {})))
        .catch((e) => console.error("[sales reminders] live update failed:", e?.message || e));
};

// People on a reminder who lost the enquiry in a transfer. A reminder set by one of them belongs to the new owner now.
const goneOf = async (c, ids) => {
    const out = new Set();
    for (const u of new Set(ids)) if (!c.people.some((p) => p.userId === u) && await isFormerOnly(c.row.id, u)) out.add(u);
    return out;
};
const canChange = (c, r, gone) => r.created_by === c.me || c.isAdmin || (c.owner && gone.has(r.created_by));

async function mine(c, reminderId) {
    if (!isUuid(reminderId)) return null;
    const r = ok(await db.from("sales_reminders").select("*, sales_reminder_targets(user_id, sent_at)")
        .eq("id", reminderId).eq("enquiry_id", c.row.id).is("deleted_at", null).maybeSingle());
    const ids = r?.sales_reminder_targets.map((t) => t.user_id) || [];
    if (!r || !(r.created_by === c.me || ids.includes(c.me) || c.isAdmin || c.owner)) return null;
    const gone = await goneOf(c, [r.created_by, ...ids]);
    if (!ids.includes(c.me) && !canChange(c, r, gone)) return null;
    return { ...r, ids, gone };
}

// validates time, note and people for both create and edit
function read(body, c, old) {
    const gone = old?.gone || new Set();
    // an admin editing someone's reminder doesn't become part of it; if its setter lost the enquiry, the current owner takes their place
    const owner = !old ? c.me : gone.has(old.created_by) ? String(c.row.created_by_actor_id) : old.created_by;
    const at = new Date(body?.remindAt || "").getTime();
    // 14 minutes allows for network delay; an unchanged time on edit is still accepted
    const unchanged = old && at === new Date(old.remind_at).getTime() && at > Date.now();
    if (!unchanged && !(at >= Date.now() + 14 * 60000)) return { error: "Pick a time at least 15 minutes from now." };
    if (at > Date.now() + 366 * 864e5) return { error: "Reminders can be set up to a year ahead." };
    const allowed = new Set([owner, c.me, ...(c.canAssign ? c.people.map((p) => p.userId) : []), ...(old?.ids || [])].filter((u) => !gone.has(u)));
    const extra = c.canAssign && Array.isArray(body.userIds) ? body.userIds.map(String).filter((u) => allowed.has(u)) : [];
    const ids = [...new Set([owner, ...extra])];
    return { at: new Date(at).toISOString(), note: String(body.note || "").trim().slice(0, 300), ids };
}

// ?focus=<id>: one reminder with its own history, for the Scheduler. Admins may open anyone's.
export const listReminders = guard(async (req, res, c) => {
    const focus = req.query.focus ? await mine(c, req.query.focus) : null;
    if (req.query.focus && !focus) return fail(res, 404, "This reminder was deleted.");
    let q = db.from("sales_reminders")
        .select("*, sales_reminder_targets(user_id), sales_reminder_log(id, actor_name, detail, created_at)")
        .eq("enquiry_id", c.row.id);
    if (focus) q = q.eq("id", focus.id);
    const rows = ok(await q.order("remind_at", { ascending: true }).limit(100));
    const owner = focus?.created_by || c.me;
    const visible = rows.filter((r) => (focus ? r.id === focus.id : r.created_by === c.me || r.sales_reminder_targets.some((t) => t.user_id === c.me)));
    const gone = await goneOf(c, visible.flatMap((r) => [r.created_by, ...r.sales_reminder_targets.map((t) => t.user_id)]));
    const names = await namesOf(visible.flatMap((r) => r.sales_reminder_targets.map((t) => t.user_id)));
    res.json({
        success: true, me: c.me, canAssign: c.canAssign, closed: c.row.status === "closed",
        people: c.canAssign ? c.people.filter((p) => p.userId !== owner).map((p) => ({ userId: p.userId, name: p.name })) : [],
        items: visible.filter((r) => !r.deleted_at).map((r) => ({
            id: r.id, remindAt: r.remind_at, note: r.note, mine: r.created_by === c.me, canEdit: canChange(c, r, gone),
            byId: r.created_by, byName: r.created_by_name,
            userIds: r.sales_reminder_targets.map((t) => t.user_id).filter((u) => !gone.has(u)),
            names: r.sales_reminder_targets.filter((t) => !gone.has(t.user_id)).map((t) => (t.user_id === c.me ? "You" : names.get(t.user_id)?.name || "Teammate")),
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
    await thread(c, setLine(v.at, v.ids.filter((u) => u !== c.me).map(await namer(c, v.ids))));
    tell(v.ids, c);
    res.json({ success: true });
});

export const updateReminder = guard(async (req, res, c) => {
    const old = await mine(c, req.params.reminderId);
    if (!old || !canChange(c, old, old.gone)) return fail(res, 403, "Only the person who set this reminder can edit it.");
    const v = read(req.body, c, old);
    if (v.error) return fail(res, 400, v.error);
    const line = changeLine(old, v, await namer(c, [...v.ids, ...old.ids]), old.created_by === c.me ? "" : old.created_by_name);
    if (!line) return res.json({ success: true });
    ok(await db.from("sales_reminders").update({ remind_at: v.at, note: v.note }).eq("id", old.id));
    // re-arm everyone, then drop the people who were unticked
    ok(await db.from("sales_reminder_targets").upsert(v.ids.map((user_id) => ({ reminder_id: old.id, user_id, sent_at: null }))));
    const dropped = old.ids.filter((u) => !v.ids.includes(u));
    if (dropped.length) ok(await db.from("sales_reminder_targets").delete().eq("reminder_id", old.id).in("user_id", dropped));
    await log(old.id, c.name, `${when(v.at) === when(old.remind_at) ? "updated it" : `changed it from ${when(old.remind_at)} to ${when(v.at)}`}${v.note !== (old.note || "") ? `, note: ${v.note || "removed"}` : ""}`);
    await thread(c, line);
    tell([...v.ids, ...old.ids.filter((u) => !old.gone.has(u))], c);
    res.json({ success: true });
});

export const deleteReminder = guard(async (req, res, c) => {
    const old = await mine(c, req.params.reminderId);
    if (!old) return fail(res, 404, "Reminder not found.");
    // nobody can switch off a reminder for themselves: everyone on it is reminded until its setter or an admin deletes it
    if (!canChange(c, old, old.gone)) return fail(res, 403, "Only the person who set this reminder or an admin can delete it.");
    ok(await db.from("sales_reminders").update({ deleted_at: new Date().toISOString() }).eq("id", old.id));
    await log(old.id, c.name, `deleted the reminder of ${when(old.remind_at)}`);
    await thread(c, deleteLine(old, old.created_by === c.me ? "" : old.created_by_name));
    tell([...old.ids, old.created_by].filter((u) => !old.gone.has(u)), c);
    res.json({ success: true });
});