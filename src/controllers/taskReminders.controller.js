// controllers/taskReminders.controller.js
// Reminders on a task. Open to the person who set it, the people it notifies and company admins (who can also change it).
// Every change also adds a log line to the thread, so everyone on the task sees that a reminder was set (never its note).
// Runs after taskContext (req.tctx).
import { supabaseAdmin as db } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { emitToUser } from "../services/realtimeBroadcast.js";
import { addSystem, bump, broadcast } from "../services/tasks.service.js";
import { when, setLine, changeLine, deleteLine } from "../services/reminderLog.js";

const fail = (res, s, message) => res.status(s).json({ success: false, message });
const ok = ({ error, data }) => { if (error) throw error; return data; };

// access: anyone on the task, or a company admin
const guard = (fn) => async (req, res) => {
    try {
        res.set("Cache-Control", "no-store");
        const t = req.tctx;
        if (!isUuid(req.params.id)) return fail(res, 404, "Task not found.");
        const [task, parts] = await Promise.all([
            db.from("tasks").select("id, state, created_by").eq("id", req.params.id).eq("company_id", t.companyId).maybeSingle().then(ok),
            db.from("task_participants").select("user_id, user_name").eq("task_id", req.params.id).then(ok),
        ]);
        if (!task || (!t.isAdmin && !parts.some((p) => String(p.user_id) === t.actorId))) return fail(res, 404, "Task not found.");
        await fn(req, res, {
            me: t.actorId, name: t.name, task, company: t.people, companyId: t.companyId, isAdmin: t.isAdmin,
            people: parts.map((p) => ({ userId: String(p.user_id), name: p.user_name })),
            canAssign: t.isAdmin || String(task.created_by) === t.actorId,
            closed: task.state === "completed",
        });
    } catch (e) {
        console.error("[task reminders]", e?.message || e);
        fail(res, 500, "Something went wrong. Please try again.");
    }
};

const log = async (id, name, detail) => ok(await db.from("task_reminder_log").insert({ reminder_id: id, actor_name: name, detail }));
// The log line in the task thread. Best effort: the reminder itself is already saved.
async function thread(c, line) {
    try {
        const actor = { id: c.me, name: c.name };
        await bump(c.task.id, actor, line);
        const entries = await addSystem(c.task.id, actor, [`${c.name} ${line}`]);
        await broadcast(c.task.id, c.companyId, { reason: "reminder", entries });
    } catch (e) { console.error("[task reminders] thread log failed:", e?.message || e); }
}
const namer = (c) => (u) => c.company.find((p) => p.userId === u)?.name || "a teammate";
const tell = (ids, c) => {
    new Set(ids).forEach((u) => {
        emitToUser(u, "taskReminder:changed", { threadId: c.task.id });
        emitToUser(u, "tasks:changed", { taskId: c.task.id, reason: "reminder" });
    });
    const admins = c.company.filter((p) => p.role === "admin").map((p) => p.userId);
    new Set([...ids, ...admins]).forEach((u) => emitToUser(u, "scheduler:changed", {}));
};

async function mine(c, reminderId) {
    if (!isUuid(reminderId)) return null;
    const r = ok(await db.from("task_reminders").select("*, task_reminder_targets(user_id)")
        .eq("id", reminderId).eq("task_id", c.task.id).is("deleted_at", null).maybeSingle());
    const ids = r?.task_reminder_targets.map((t) => t.user_id) || [];
    return r && (r.created_by === c.me || ids.includes(c.me) || c.isAdmin) ? { ...r, ids } : null;
}

// validates time, note and people for both create and edit
function read(body, c, old) {
    const owner = old?.created_by || c.me;   // an admin editing someone's reminder doesn't become part of it
    const at = new Date(body?.remindAt || "").getTime();
    // 14 minutes allows for network delay; an unchanged time on edit is still accepted
    const unchanged = old && at === new Date(old.remind_at).getTime() && at > Date.now();
    if (!unchanged && !(at >= Date.now() + 14 * 60000)) return { error: "Pick a time at least 15 minutes from now." };
    if (at > Date.now() + 366 * 864e5) return { error: "Reminders can be set up to a year ahead." };
    const allowed = new Set([c.me, ...c.people.map((p) => p.userId), ...(old?.ids || [])]);
    const picked = Array.isArray(body.userIds) ? body.userIds.map(String).filter((u) => allowed.has(u)) : [];
    const extra = c.canAssign ? picked : old?.ids || [];
    return { at: new Date(at).toISOString(), note: String(body.note || "").trim().slice(0, 300), ids: [...new Set([owner, ...extra])] };
}

// ?focus=<id>: one reminder with its own history, for the Scheduler. Admins may open anyone's.
export const listReminders = guard(async (req, res, c) => {
    const focus = req.query.focus ? await mine(c, req.query.focus) : null;
    if (req.query.focus && !focus) return fail(res, 404, "This reminder was deleted.");
    let q = db.from("task_reminders")
        .select("*, task_reminder_targets(user_id), task_reminder_log(id, actor_name, detail, created_at)")
        .eq("task_id", c.task.id);
    if (focus) q = q.eq("id", focus.id);
    const rows = ok(await q.order("remind_at", { ascending: false }).limit(100)).reverse();
    const owner = focus?.created_by || c.me;
    const visible = rows.filter((r) => (focus ? r.id === focus.id : r.created_by === c.me || r.task_reminder_targets.some((t) => t.user_id === c.me)));
    const names = new Map(c.company.map((p) => [p.userId, p.name]));
    res.json({
        success: true, me: c.me, canAssign: c.canAssign, closed: c.closed,
        people: c.canAssign ? c.people.filter((p) => p.userId !== owner) : [],
        items: visible.filter((r) => !r.deleted_at).map((r) => ({
            id: r.id, remindAt: r.remind_at, note: r.note, mine: r.created_by === c.me, canEdit: r.created_by === c.me || c.isAdmin,
            byId: r.created_by, byName: r.created_by_name,
            userIds: r.task_reminder_targets.map((t) => t.user_id),
            names: r.task_reminder_targets.map((t) => (t.user_id === c.me ? "You" : names.get(t.user_id) || "Teammate")),
        })),
        history: visible.flatMap((r) => r.task_reminder_log).sort((a, b) => b.id - a.id).slice(0, 40),
    });
});

export const createReminder = guard(async (req, res, c) => {
    if (c.closed) return fail(res, 409, "Reopen this task to set a reminder.");
    const v = read(req.body, c);
    if (v.error) return fail(res, 400, v.error);
    const r = ok(await db.from("task_reminders").insert({ task_id: c.task.id, created_by: c.me, created_by_name: c.name, remind_at: v.at, note: v.note }).select("id").single());
    const { error } = await db.from("task_reminder_targets").insert(v.ids.map((user_id) => ({ reminder_id: r.id, user_id })));
    if (error) { await db.from("task_reminders").delete().eq("id", r.id); throw error; }
    await log(r.id, c.name, `set a reminder for ${when(v.at)}${v.note ? `: ${v.note}` : ""}`);
    await thread(c, setLine(v.at, v.ids.filter((u) => u !== c.me).map(await namer(c, v.ids))));
    tell(v.ids, c);
    res.json({ success: true });
});

export const updateReminder = guard(async (req, res, c) => {
    if (c.closed) return fail(res, 409, "Reopen this task to change its reminders.");
    const old = await mine(c, req.params.reminderId);
    if (!old || (old.created_by !== c.me && !c.isAdmin)) return fail(res, 403, "Only the person who set this reminder can edit it.");
    const v = read(req.body, c, old);
    if (v.error) return fail(res, 400, v.error);
    const line = changeLine(old, v, await namer(c, [...v.ids, ...old.ids]), old.created_by === c.me ? "" : old.created_by_name);
    if (!line) return res.json({ success: true });
    ok(await db.from("task_reminders").update({ remind_at: v.at, note: v.note }).eq("id", old.id));
    // a new time re-arms everyone; otherwise only newly added people are waiting
    const moved = new Date(v.at).getTime() !== new Date(old.remind_at).getTime();
    const arm = moved ? v.ids : v.ids.filter((u) => !old.ids.includes(u));
    if (arm.length) ok(await db.from("task_reminder_targets").upsert(arm.map((user_id) => ({ reminder_id: old.id, user_id, sent_at: null })), { onConflict: "reminder_id,user_id" }));
    const gone = old.ids.filter((u) => !v.ids.includes(u));
    if (gone.length) ok(await db.from("task_reminder_targets").delete().eq("reminder_id", old.id).in("user_id", gone));
    await log(old.id, c.name, `${when(v.at) === when(old.remind_at) ? "updated it" : `changed it from ${when(old.remind_at)} to ${when(v.at)}`}${v.note !== (old.note || "") ? `, note: ${v.note || "removed"}` : ""}`);
    await thread(c, line);
    tell([...v.ids, ...old.ids], c);
    res.json({ success: true });
});

export const deleteReminder = guard(async (req, res, c) => {
    const old = await mine(c, req.params.reminderId);
    if (!old) return fail(res, 404, "Reminder not found.");
    // nobody can switch off a reminder for themselves: everyone on it is reminded until its setter or an admin deletes it
    if (old.created_by !== c.me && !c.isAdmin) return fail(res, 403, "Only the person who set this reminder or an admin can delete it.");
    ok(await db.from("task_reminders").update({ deleted_at: new Date().toISOString() }).eq("id", old.id));
    await log(old.id, c.name, `deleted the reminder of ${when(old.remind_at)}`);
    await thread(c, deleteLine(old, old.created_by === c.me ? "" : old.created_by_name));
    tell([...old.ids, old.created_by], c);
    res.json({ success: true });
});