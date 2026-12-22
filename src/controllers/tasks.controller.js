// controllers/tasks.controller.js
// Tasks: anyone in the company can create them; people see tasks they own / are assigned / collaborate on.
// Admins can also see (and chat in) every task of the company ("all" scope).
import { randomUUID } from "node:crypto";
import { supabaseAdmin as db } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";
import { isUuid } from "../services/rfqValidation.js";
import * as T from "../services/tasks.service.js";
import { notifyTaskPeople, notifyTaskEvent } from "../services/taskNotify.service.js";
import { emitToUser } from "../services/realtimeBroadcast.js";

const { str, text, isDate, todayIST, addInterval, fmtDay } = T;
const NIL = "00000000-0000-0000-0000-000000000000";
// "open" = still to be worked on: neither submitted for review nor completed
const TABS = ["active", "open", "unread", "pending", "review", "submitted", "overdue", "completed"];
const TS_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}(:?\d{2})?)$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const PAGE_MAX = 100;

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const oops = (res, e) => { console.error("[tasks]", e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };
const safeSearch = (q) => String(q || "").replace(/[%_,()\\*]/g, " ").trim().slice(0, 80);

/* ------------------------------ context ------------------------------ */
export async function taskContext(req, res, next) {
    try {
        const ctx = await getTeamContext(req.user.id);
        const people = await T.companyPeople(ctx.companyId);
        const me = people.find((p) => p.userId === String(ctx.actorId));
        req.tctx = {
            actorId: String(ctx.actorId), companyId: String(ctx.companyId), isAdmin: !!ctx.isAdmin,
            role: me?.role || ctx.role, name: me?.name || "Teammate", people,
        };
        next();
    } catch (e) { console.error("[tasks] context failed:", e?.message || e); fail(res, 500, "Couldn't load your workspace."); }
}

const draftPrefix = (c) => `tasks/drafts/${c.companyId}/${c.actorId}/`;
const actorOf = (c) => ({ id: c.actorId, name: c.name });
const person = (c, id) => c.people.find((p) => p.userId === String(id));

/* ------------------------------ meta + types / statuses ------------------------------ */
const catDto = (r) => ({ id: r.id, name: r.name, color: r.color });

export async function getMeta(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx;
        const [types, statuses] = await Promise.all([
            db.from("task_types").select("*").eq("company_id", c.companyId).order("created_at"),
            db.from("task_statuses").select("*").eq("company_id", c.companyId).order("created_at"),
        ]);
        if (types.error) throw types.error;
        if (statuses.error) throw statuses.error;
        res.json({
            success: true,
            me: { id: c.actorId, name: c.name, isAdmin: c.isAdmin, role: c.role },
            people: c.people, types: (types.data || []).map(catDto), statuses: (statuses.data || []).map(catDto),
        });
    } catch (e) { oops(res, e); }
}

const catalog = (table, label) => ({
    create: async (req, res) => {
        try {
            const c = req.tctx;
            if (!c.isAdmin) return fail(res, 403, `Only your company admin can create ${label}s.`);
            const name = str(req.body?.name, 40);
            if (!name) return fail(res, 400, "Enter a name.");
            const color = COLOR_RE.test(req.body?.color || "") ? req.body.color : "#114072";
            const { count } = await db.from(table).select("id", { count: "exact", head: true }).eq("company_id", c.companyId);
            if ((count || 0) >= 60) return fail(res, 409, `You can have up to 60 ${label}s.`);
            const { data, error } = await db.from(table).insert({ company_id: c.companyId, name, color, created_by: c.actorId }).select("*").single();
            if (error) return error.code === "23505" ? fail(res, 409, `A ${label} named “${name}” already exists.`) : oops(res, error);
            T.broadcastMeta(c.companyId);
            res.json({ success: true, item: catDto(data) });
        } catch (e) { oops(res, e); }
    },
    patch: async (req, res) => {
        try {
            const c = req.tctx;
            if (!c.isAdmin) return fail(res, 403, `Only your company admin can change ${label}s.`);
            if (!isUuid(req.params.id)) return fail(res, 404, "Not found.");
            const patch = {};
            if ("name" in (req.body || {})) { patch.name = str(req.body.name, 40); if (!patch.name) return fail(res, 400, "Enter a name."); }
            if ("color" in (req.body || {})) { if (!COLOR_RE.test(req.body.color || "")) return fail(res, 400, "Invalid colour."); patch.color = req.body.color; }
            if (!Object.keys(patch).length) return fail(res, 400, "Nothing to update.");
            const { data, error } = await db.from(table).update(patch).eq("id", req.params.id).eq("company_id", c.companyId).select("*").maybeSingle();
            if (error) return error.code === "23505" ? fail(res, 409, `A ${label} with this name already exists.`) : oops(res, error);
            if (!data) return fail(res, 404, "Not found.");
            T.broadcastMeta(c.companyId);
            res.json({ success: true, item: catDto(data) });
        } catch (e) { oops(res, e); }
    },
    remove: async (req, res) => {
        try {
            const c = req.tctx;
            if (!c.isAdmin) return fail(res, 403, `Only your company admin can delete ${label}s.`);
            if (!isUuid(req.params.id)) return fail(res, 404, "Not found.");
            const { error } = await db.from(table).delete().eq("id", req.params.id).eq("company_id", c.companyId);
            if (error) throw error;
            T.broadcastMeta(c.companyId);
            res.json({ success: true });
        } catch (e) { oops(res, e); }
    },
});
export const types = catalog("task_types", "type");
export const statuses = catalog("task_statuses", "status");

/* ------------------------------ list ------------------------------ */
function scoped(c, all, select, opts) {
    let q = db.from("tasks").select(all ? select : `${select}, task_participants!inner(user_id, role, accepted_at)`, opts).eq("company_id", c.companyId);
    if (!all) q = q.eq("task_participants.user_id", c.actorId);
    return q;
}

function applyTab(q, tab, c, all, today, unreadIds) {
    switch (tab) {
        case "open": return q.eq("state", "open");
        case "completed": return q.eq("state", "completed");
        case "submitted": return q.eq("state", "submitted");
        case "overdue": return q.eq("state", "open").eq("frequency", "one_time").lt("due_date", today);
        case "review": {
            const r = q.eq("state", "open").neq("frequency", "one_time").lte("next_review_at", today);
            return all ? r : r.eq("created_by", c.actorId);
        }
        case "pending": return all
            ? q.eq("state", "open").is("assignee_accepted_at", null)
            : q.neq("state", "completed").is("task_participants.accepted_at", null);
        case "unread": return q.in("id", unreadIds.length ? unreadIds : [NIL]);
        default: return q.in("state", ["open", "submitted"]);
    }
}

function applyFilters(q, f) {
    if (T.PRIORITIES.includes(f.priority)) q = q.eq("priority", f.priority);
    if (f.typeId === "none") q = q.is("type_id", null); else if (isUuid(f.typeId)) q = q.eq("type_id", f.typeId);
    if (f.statusId === "none") q = q.is("status_id", null); else if (isUuid(f.statusId)) q = q.eq("status_id", f.statusId);
    if (isUuid(f.assigneeId)) q = q.eq("assigned_to", f.assigneeId);
    for (const word of safeSearch(f.q).replace(/\+91[\s-]*/g, "").split(/\s+/).filter(Boolean).slice(0, 6)) {
        q = q.ilike("task_search", `%${word}%`);
    }
    return q;
}

export async function listTasks(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx;
        const all = req.query.scope === "all" && c.isAdmin;
        const tab = TABS.includes(req.query.tab) ? req.query.tab : "active";
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), PAGE_MAX);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const today = todayIST();
        const unread = await T.unreadMap(c.actorId);
        const unreadIds = [...unread.keys()].slice(0, 500);

        let q = applyFilters(applyTab(scoped(c, all, "*", { count: "exact" }), tab, c, all, today, unreadIds), req.query);
        q = tab === "review" ? q.order("next_review_at", { ascending: true })
            : tab === "overdue" ? q.order("due_date", { ascending: true })
                : q.order("last_message_at", { ascending: false });
        q = q.order("id", { ascending: true }).range(offset, offset + limit - 1);

        const first = offset === 0;
        const [list, ...cnt] = await Promise.all([
            q,
            ...(first ? TABS.map((t) => applyFilters(applyTab(scoped(c, all, "id", { count: "exact", head: true }), t, c, all, today, unreadIds), req.query)) : []),
        ]);
        if (list.error) throw list.error;

        const ids = (list.data || []).map((r) => r.id);
        const nextReminder = new Map();
        if (ids.length) {
            const { data, error } = await db.from("task_reminders")
                .select("task_id, remind_at, task_reminder_targets!inner(user_id)")
                .in("task_id", ids).is("deleted_at", null)
                .eq("task_reminder_targets.user_id", c.actorId)
                .gt("remind_at", new Date().toISOString())
                .order("remind_at");
            if (error) console.error("[tasks] reminders failed:", error.message);   // the list still loads
            (data || []).forEach((x) => { if (!nextReminder.has(x.task_id)) nextReminder.set(x.task_id, x.remind_at); });
        }

        const items = (list.data || []).map((r) => {
            const mine = r.task_participants?.[0];
            const u = unread.get(r.id) || { unread: 0, mentions: 0 };
            return {
                ...T.taskDto(r), ...u, myRole: mine?.role || null, myPending: !!mine && !mine.accepted_at && r.state !== "completed",
                nextReminderAt: r.state === "completed" ? null : nextReminder.get(r.id) || null
            };
        });
        const body = { success: true, items, total: list.count ?? items.length, hasMore: offset + items.length < (list.count ?? 0) };
        if (first) body.counts = Object.fromEntries(TABS.map((t, i) => [t, cnt[i]?.count || 0]));
        res.json(body);
    } catch (e) { oops(res, e); }
}

// Small, uncached numbers for the dot on the Tasks tab.
export async function unreadSummary(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx;
        const today = todayIST();
        const map = await T.unreadMap(c.actorId);
        let unread = 0, mentions = 0;
        for (const v of map.values()) { unread += v.unread; mentions += v.mentions; }
        const [pend, rev] = await Promise.all([
            db.from("task_participants").select("task_id, tasks!inner(state, company_id)", { count: "exact", head: true })
                .eq("user_id", c.actorId).is("accepted_at", null).neq("tasks.state", "completed").eq("tasks.company_id", c.companyId),
            db.from("tasks").select("id", { count: "exact", head: true }).eq("company_id", c.companyId).eq("created_by", c.actorId)
                .eq("state", "open").neq("frequency", "one_time").lte("next_review_at", today),
        ]);
        res.json({ success: true, threads: map.size, unread, mentions, pending: pend.count || 0, reviews: rev.count || 0 });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ create ------------------------------ */
async function ownedCatalogRow(table, id, companyId) {
    if (!id) return null;
    if (!isUuid(id)) return false;
    const { data } = await db.from(table).select("id, name").eq("id", id).eq("company_id", companyId).maybeSingle();
    return data || false;
}

export async function createTask(req, res) {
    try {
        const c = req.tctx, b = req.body || {};
        const title = str(b.title, 120);
        if (title.length < 2) return fail(res, 400, "Give the task a title (at least 2 characters).");
        const description = text(b.description, 4000);
        const priority = T.PRIORITIES.includes(b.priority) ? b.priority : "medium";
        const frequency = T.FREQ_KEYS.includes(b.frequency) ? b.frequency : "one_time";
        const one = frequency === "one_time";
        const today = todayIST();
        // const start = b.startDate ? b.startDate : today;
        const start = today; // set by the system, never taken from the request
        if (!isDate(start)) return fail(res, 400, "Choose a valid start date.");
        if (start < today) return fail(res, 400, "The start date can't be in the past.");
        let due = null;
        if (one) {
            if (!isDate(b.dueDate)) return fail(res, 400, "Choose the due date for this one-time task.");
            if (b.dueDate < start) return fail(res, 400, "The due date can't be before the start date.");
            due = b.dueDate;
        }
        const type = await ownedCatalogRow("task_types", b.typeId || null, c.companyId);
        if (type === false) return fail(res, 400, "The selected task type isn't valid.");
        if (!type) {
            const { count } = await db.from("task_types").select("id", { count: "exact", head: true }).eq("company_id", c.companyId);
            if (count > 0) return fail(res, 400, "Choose a task type.");
        }
        const assignee = person(c, b.assignedTo || c.actorId);
        if (!assignee) return fail(res, 400, "Choose who this task is assigned to.");
        const collabs = [...new Set((Array.isArray(b.collaborators) ? b.collaborators : []).map(String))]
            .map((id) => person(c, id)).filter((p) => p && p.userId !== c.actorId && p.userId !== assignee.userId).slice(0, 20);

        const attachments = cleanAttachments(b.attachments, null, (p) => p.startsWith(draftPrefix(c)));
        if (!attachments) return fail(res, 400, "Attachments are invalid.");

        const now = new Date().toISOString();
        const self = assignee.userId === c.actorId;
        const { data: task, error } = await db.from("tasks").insert({
            company_id: c.companyId, title, description, attachments, type_id: type?.id || null, priority, frequency,
            start_date: start, due_date: due, next_review_at: one ? null : addInterval(start, frequency),
            state: "open", created_by: c.actorId, created_by_name: c.name,
            assigned_to: assignee.userId, assigned_to_name: assignee.name, assignee_accepted_at: self ? now : null,
            last_activity_at: now, last_message_at: now, last_preview: "Task created",
            last_updated_by: c.actorId, last_updated_by_name: c.name,
        }).select("*").single();
        if (error) throw error;

        const rows = [{ task_id: task.id, user_id: c.actorId, role: "owner", user_name: c.name, accepted_at: now, added_by: c.actorId }];
        if (!self) rows.push({ task_id: task.id, user_id: assignee.userId, role: "assignee", user_name: assignee.name, accepted_at: null, added_by: c.actorId });
        collabs.forEach((p) => rows.push({ task_id: task.id, user_id: p.userId, role: "collaborator", user_name: p.name, accepted_at: null, added_by: c.actorId }));
        const { error: pErr } = await db.from("task_participants").insert(rows);
        if (pErr) { await db.from("tasks").delete().eq("id", task.id); throw pErr; }

        const lines = [self ? `${c.name} created this task for themselves` : `${c.name} created this task and assigned it to ${assignee.name}`];
        if (collabs.length) lines.push(`${c.name} added ${collabs.map((p) => p.name).join(", ")} as collaborator${collabs.length > 1 ? "s" : ""}`);
        const entries = await T.addSystem(task.id, actorOf(c), lines);

        await T.broadcast(task.id, c.companyId, { reason: "created", entries });
        if (!self) T.tell(c.people, [assignee.userId], task.id, "New task assigned to you", `${c.name}: ${title}`);
        T.tell(c.people, collabs.map((p) => p.userId), task.id, "You were added to a task", `${c.name}: ${title}`);
        notifyTaskPeople(task, [assignee.userId, ...collabs.map((p) => p.userId)], c);
        res.json({ success: true, task: T.taskDto(task), message: "Task created." });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ load one ------------------------------ */
async function loadTask(req, res) {
    const c = req.tctx;
    if (!isUuid(req.params.id)) { fail(res, 404, "Task not found."); return null; }
    const [{ data: task, error }, { data: parts, error: pErr }] = await Promise.all([
        db.from("tasks").select("*").eq("id", req.params.id).eq("company_id", c.companyId).maybeSingle(),
        db.from("task_participants").select("*").eq("task_id", req.params.id),
    ]);
    if (error) throw error;
    if (pErr) throw pErr;
    const mine = (parts || []).find((p) => p.user_id === c.actorId) || null;
    if (!task || (!mine && !c.isAdmin)) { fail(res, 404, "Task not found."); return null; }
    return { task, parts: parts || [], mine };
}

export async function getTask(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx;
        const L = await loadTask(req, res); if (!L) return;
        const { task, parts, mine } = L;
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 50);
        const before = req.query.before ? String(req.query.before) : "";
        const beforeId = isUuid(req.query.beforeId) ? String(req.query.beforeId) : "";
        if (before && !TS_RE.test(before)) return fail(res, 400, "Invalid cursor.");

        let qy = db.from("task_entries").select("*").eq("task_id", task.id)
            .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
        if (before) qy = beforeId ? qy.or(`created_at.lt.${before},and(created_at.eq.${before},id.lt.${beforeId})`) : qy.lt("created_at", before);
        const { data, error } = await qy;
        if (error) throw error;
        const hasOlder = (data || []).length > limit;
        const page = (data || []).slice(0, limit).reverse();
        const [desc] = await T.hydrateEntries([{ attachments: task.attachments }]); // adds signed links

        res.json({
            success: true, task: T.taskDto(task), me: c.actorId,
            participants: parts.map((p) => T.participantDto(p, task)).sort((a, b) => (a.isOwner ? -1 : b.isOwner ? 1 : a.isAssignee ? -1 : b.isAssignee ? 1 : 0)),
            perms: T.permsOf(task, mine, c), entries: await T.hydrateEntries(page), hasOlder,
            attachments: desc.attachments,
        });
    } catch (e) { oops(res, e); }
}

const reply = (res, task, mine, c, entries, message) =>
    res.json({ success: true, task: T.taskDto(task), perms: T.permsOf(task, mine, c), entries, message });

/* ------------------------------ edit ------------------------------ */
export async function patchTask(req, res) {
    try {
        const c = req.tctx, b = req.body || {};
        const L = await loadTask(req, res); if (!L) return;
        const { task, parts, mine } = L;
        if (task.state === "completed") return fail(res, 409, "Reopen this task to change it.");
        if (!T.permsOf(task, mine, c).canManage) return fail(res, 403, "Only the task owner or an admin can change this.");

        const patch = {}, lines = [];
        const log = (what) => lines.push(`${c.name} ${what}`);
        const today = todayIST();
        const word = (f) => f.replace("one_time", "one time").replace("half_yearly", "half-yearly");

        if ("title" in b) {
            const t = str(b.title, 120);
            if (t.length < 2) return fail(res, 400, "Give the task a title (at least 2 characters).");
            if (t !== task.title) { patch.title = t; log(`renamed the task from “${task.title}” to “${t}”`); }
        }
        if ("description" in b) {
            const d = text(b.description, 4000);
            if (d !== task.description) {
                patch.description = d;
                const before = str(task.description, 200);
                log(before ? `updated the description. Before: “${before}${task.description.length > 200 ? "…" : ""}”` : "added a description");
            }
        }
        if ("attachments" in b) {
            const old = task.attachments || [];
            const next = cleanAttachments(b.attachments, null, (p) => p.startsWith(draftPrefix(c)) || old.some((a) => a.path === p));
            if (!next) return fail(res, 400, "Attachments are invalid.");
            const added = next.filter((a) => !old.some((o) => o.path === a.path));
            const removed = old.filter((o) => !next.some((a) => a.path === o.path));
            if (added.length || removed.length) patch.attachments = next;
            if (added.length) log(`added ${added.map((a) => a.name).join(", ")}`);
            if (removed.length) log(`removed ${removed.map((a) => a.name).join(", ")}`);
        }
        if ("priority" in b) {
            if (!T.PRIORITIES.includes(b.priority)) return fail(res, 400, "Invalid priority.");
            if (b.priority !== task.priority) { patch.priority = b.priority; log(`changed the priority from ${task.priority} to ${b.priority}`); }
        }
        for (const [key, table, col, label] of [["typeId", "task_types", "type_id", "type"], ["statusId", "task_statuses", "status_id", "status"]]) {
            if (!(key in b)) continue;
            const row = await ownedCatalogRow(table, b[key] || null, c.companyId);
            if (row === false) return fail(res, 400, `The selected ${label} isn't valid.`);
            if ((row?.id || null) === (task[col] || null)) continue;
            const old = await ownedCatalogRow(table, task[col], c.companyId);
            patch[col] = row?.id || null;
            log(`changed the ${label} from ${old ? `“${old.name}”` : "none"} to ${row ? `“${row.name}”` : "none"}`);
        }

        // schedule
        const freq = "frequency" in b ? b.frequency : task.frequency;
        if (!T.FREQ_KEYS.includes(freq)) return fail(res, 400, "Invalid frequency.");
        const start = "startDate" in b ? b.startDate : task.start_date;
        if (start !== task.start_date) {
            if (!isDate(start) || start < today) return fail(res, 400, "The new start date can't be in the past.");
            patch.start_date = start;
            log(`changed the start date from ${fmtDay(task.start_date)} to ${fmtDay(start)}`);
        }
        if (freq !== task.frequency) { patch.frequency = freq; log(`changed the frequency from ${word(task.frequency)} to ${word(freq)}`); }

        if (freq === "one_time") {
            const due = "dueDate" in b ? b.dueDate : task.due_date;
            if (!isDate(due)) return fail(res, 400, "Choose the due date.");
            if (due < start) return fail(res, 400, "The due date can't be before the start date.");
            if (due !== task.due_date) {
                patch.due_date = due;
                log(task.due_date ? `changed the due date from ${fmtDay(task.due_date)} to ${fmtDay(due)}` : `set the due date to ${fmtDay(due)}`);
            }
            if (task.next_review_at) patch.next_review_at = null;
        } else {
            if (task.due_date) { patch.due_date = null; log("removed the due date"); }
            let review = "nextReviewAt" in b ? b.nextReviewAt : task.next_review_at;
            if ("nextReviewAt" in b && review !== task.next_review_at && (!isDate(review) || review < today)) return fail(res, 400, "Choose today or a future review date.");
            if (!("nextReviewAt" in b) && (freq !== task.frequency || !review || review < start)) review = addInterval(start < today ? today : start, freq);
            if (review !== task.next_review_at) { patch.next_review_at = review; log(`set the next review to ${fmtDay(review)}`); }
            if (task.state === "submitted") { patch.state = "open"; patch.submitted_at = null; }
        }

        // assignee goes last, so nothing is written to participants if a check above fails
        let newAssignee = null;
        if ("assignedTo" in b && String(b.assignedTo) !== task.assigned_to) {
            const np = person(c, b.assignedTo);
            if (!np) return fail(res, 400, "Choose a valid assignee.");
            const now = new Date().toISOString();
            const toSelf = np.userId === task.created_by;
            newAssignee = np.userId;
            patch.assigned_to = np.userId; patch.assigned_to_name = np.name;
            patch.assignee_accepted_at = toSelf ? now : null;
            if (task.state === "submitted") { patch.state = "open"; patch.submitted_at = null; }
            log(`reassigned the task from ${task.assigned_to_name} to ${np.name}`);
            const old = parts.find((p) => p.user_id === task.assigned_to);
            if (old && old.role === "assignee") {
                const { error } = await db.from("task_participants").update({ role: "collaborator" }).eq("task_id", task.id).eq("user_id", old.user_id);
                if (error) throw error;
            }
            const ex = parts.find((p) => p.user_id === np.userId);
            const { error } = ex
                ? await db.from("task_participants").update({ role: toSelf ? "owner" : "assignee", accepted_at: toSelf ? (ex.accepted_at || now) : null }).eq("task_id", task.id).eq("user_id", np.userId)
                : await db.from("task_participants").insert({ task_id: task.id, user_id: np.userId, role: "assignee", user_name: np.name, accepted_at: null, added_by: c.actorId });
            if (error) throw error;
            notifyTaskPeople({ ...task, title: patch.title || task.title, assigned_to: np.userId }, [np.userId], c);
        }
        if (!lines.length) return fail(res, 400, "Nothing to update.");

        const updated = await T.bump(task.id, actorOf(c), lines[lines.length - 1].replace(`${c.name} `, ""), patch);
        const entries = await T.addSystem(task.id, actorOf(c), lines);
        await T.broadcast(task.id, c.companyId, { reason: "updated", entries });

        const title = patch.title || task.title;
        if (newAssignee && newAssignee !== c.actorId) T.tell(c.people, [newAssignee], task.id, "A task was assigned to you", `${c.name}: ${title}`);
        const others = [task.created_by, ...parts.map((p) => p.user_id)].filter((id) => id !== c.actorId && id !== newAssignee);
        T.tell(c.people, others, task.id, "Task updated", `${c.name}: ${title}`);
        reply(res, updated, mine, c, entries, "Task updated.");
    } catch (e) { oops(res, e); }
}

/* ------------------------------ actions ------------------------------ */
export async function actTask(req, res) {
    try {
        const c = req.tctx, action = req.body?.action;
        const L = await loadTask(req, res); if (!L) return;
        const { task, mine } = L;
        const perms = T.permsOf(task, mine, c);
        const now = new Date().toISOString();
        const people = c.people;
        const taskLabel = `${c.name}: ${task.title}`;
        let patch = {}, line = "", preview = "", mineAfter = mine;
        let wa = null; // WhatsApp alert sent after the change is saved: { to: [userIds], head, line }
        const deny = (m, s = 403) => fail(res, s, m);

        switch (action) {
            case "accept": {
                if (!perms.canAccept) return deny("There's nothing to accept.", 409);
                const { error: aErr } = await db.from("task_participants").update({ accepted_at: now }).eq("task_id", task.id).eq("user_id", c.actorId);
                if (aErr) throw aErr;
                mineAfter = { ...mine, accepted_at: now };
                if (task.assigned_to === c.actorId) {
                    patch.assignee_accepted_at = now;
                    line = `${c.name} accepted the task and started working on it`;
                    wa = { to: [task.created_by], head: "TASK ACCEPTED", line: `*${c.name}* accepted your task and started working on it.` };
                } else {
                    line = `${c.name} joined the task as a collaborator`;
                    wa = { to: [task.created_by], head: "TASK JOINED", line: `*${c.name}* joined your task as a collaborator.` };
                }
                T.tell(people, [task.created_by], task.id, "Task accepted", taskLabel);
                break;
            }
            case "submit":
                if (!perms.canSubmit) return deny("This task can't be submitted right now.", 409);
                patch = { state: "submitted", submitted_at: now };
                line = `${c.name} submitted the task for review`;
                T.tell(people, [task.created_by], task.id, "Task submitted for your review", taskLabel);
                wa = { to: [task.created_by], head: "TASK SUBMITTED FOR REVIEW", line: `*${c.name}* submitted a task for your review.` };
                break;
            case "complete":
                if (!perms.canComplete) return deny("Only the task owner can mark it completed.");
                patch = { state: "completed", completed_at: now, completed_by: c.actorId };
                line = task.state === "submitted" ? `${c.name} reviewed the submission and marked the task as completed` : `${c.name} marked the task as completed`;
                if (task.assigned_to !== c.actorId) T.tell(people, [task.assigned_to], task.id, "Task completed", taskLabel);
                wa = { to: [task.assigned_to], head: "TASK COMPLETED", line: `*${c.name}* marked a task as completed.` };
                break;
            case "send_back":
                if (!perms.canSendBack) return deny("There's no submission to send back.", 409);
                patch = { state: "open", submitted_at: null };
                line = `${c.name} sent the task back for more work`;
                T.tell(people, [task.assigned_to], task.id, "Task sent back to you", taskLabel);
                wa = { to: [task.assigned_to], head: "TASK SENT BACK", line: `*${c.name}* sent a task back to you for more work.` };
                break;
            case "reopen": {
                if (!perms.canReopen) return deny("Only the owner can reopen a completed task.");
                patch = { state: "open", completed_at: null, completed_by: null, submitted_at: null };
                if (task.frequency !== "one_time" && (!task.next_review_at || task.next_review_at < todayIST())) patch.next_review_at = addInterval(todayIST(), task.frequency);
                line = `${c.name} reopened the task`;
                if (task.assigned_to !== c.actorId) T.tell(people, [task.assigned_to], task.id, "Task reopened", taskLabel);
                wa = { to: [task.assigned_to], head: "TASK REOPENED", line: `*${c.name}* reopened a task.` };
                break;
            }
            case "review": {
                if (!perms.canSetReview) return deny("Only the owner can set the next review of a repeating task.");
                const d = req.body?.date;
                const today = todayIST();
                if (!isDate(d) || d < today) return fail(res, 400, "Choose today or a future date.");
                const max = new Date(Date.now() + 19800000 + 731 * 864e5).toISOString().slice(0, 10);
                if (d > max) return fail(res, 400, "The next review can be at most 2 years ahead.");
                patch = { next_review_at: d };
                line = `${c.name} set the next review for ${fmtDay(d)}`;
                break;
            }
            default: return fail(res, 400, "Unknown action.");
        }

        preview = line.replace(`${c.name} `, "");
        const updated = await T.bump(task.id, actorOf(c), preview, patch);
        const entries = await T.addSystem(task.id, actorOf(c), [line]);
        await T.broadcast(task.id, c.companyId, { reason: action, entries });
        if (wa) notifyTaskEvent(task, wa.to, c, { head: wa.head, line: wa.line, kind: `task_${action}` });
        reply(res, updated, mineAfter, c, entries, action === "accept" ? "You're on it." : "Done.");
    } catch (e) { oops(res, e); }
}

/* ------------------------------ people ------------------------------ */
export async function addParticipant(req, res) {
    try {
        const c = req.tctx;
        const L = await loadTask(req, res); if (!L) return;
        const { task, parts, mine } = L;
        if (!T.permsOf(task, mine, c).canAddPeople) return fail(res, 403, "You can't add people to this task.");
        const p = person(c, req.body?.userId);
        if (!p) return fail(res, 400, "Choose a teammate from your company.");
        if (parts.some((x) => x.user_id === p.userId)) return fail(res, 409, `${p.name} is already on this task.`);
        if (parts.length >= 30) return fail(res, 409, "A task can have up to 30 people.");
        const { error } = await db.from("task_participants").insert({ task_id: task.id, user_id: p.userId, role: "collaborator", user_name: p.name, accepted_at: null, added_by: c.actorId });
        if (error) throw error;
        await T.bump(task.id, actorOf(c), `added ${p.name} as a collaborator`);
        const entries = await T.addSystem(task.id, actorOf(c), [`${c.name} added ${p.name} as a collaborator`]);
        await T.broadcast(task.id, c.companyId, { reason: "people", entries });
        T.tell(c.people, [p.userId], task.id, "You were added to a task", `${c.name}: ${task.title}`);
        const { data: fresh } = await db.from("task_participants").select("*").eq("task_id", task.id);
        notifyTaskPeople(task, [p.userId], c);
        res.json({ success: true, participants: (fresh || []).map((x) => T.participantDto(x, task)) });
    } catch (e) { oops(res, e); }
}

export async function removeParticipant(req, res) {
    try {
        const c = req.tctx;
        const L = await loadTask(req, res); if (!L) return;
        const { task, parts, mine } = L;
        const uid = String(req.params.userId);
        const target = parts.find((x) => x.user_id === uid);
        if (!target) return fail(res, 404, "That person isn't on this task.");
        if (target.role !== "collaborator") return fail(res, 409, "The owner and the assignee can't be removed. Reassign the task instead.");
        const self = uid === c.actorId;
        if (!self && !T.permsOf(task, mine, c).canManage) return fail(res, 403, "Only the task owner or an admin can remove people.");
        const { error } = await db.from("task_participants").delete().eq("task_id", task.id).eq("user_id", uid);
        if (error) throw error;
        await T.bump(task.id, actorOf(c), self ? `${target.user_name} left the task` : `removed ${target.user_name}`);
        const entries = await T.addSystem(task.id, actorOf(c), [self ? `${c.name} left the task` : `${c.name} removed ${target.user_name} from the task`]);
        await T.broadcast(task.id, c.companyId, { reason: "people", entries }, [uid]);
        const { data: fresh } = await db.from("task_participants").select("*").eq("task_id", task.id);
        res.json({ success: true, participants: (fresh || []).map((x) => T.participantDto(x, task)) });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ chat ------------------------------ */
async function signUpload(req, res, prefix) {
    const name = str(req.body?.name, 150), size = Number(req.body?.size);
    const ext = (name.split(".").pop() || "").toLowerCase();
    if (!name || !T.ALLOWED_EXT.has(ext)) return fail(res, 400, "This file type isn't supported.");
    if (!(size > 0) || size > T.MAX_BYTES) return fail(res, 400, "Files can be up to 15 MB.");
    const path = `${prefix}${randomUUID()}.${ext}`;
    const { data, error } = await db.storage.from(T.BUCKET).createSignedUploadUrl(path);
    if (error) throw error;
    res.json({ success: true, uploadUrl: data.signedUrl, path });
}

export async function signAttachment(req, res) {
    try {
        const L = await loadTask(req, res); if (!L) return;
        if (!T.permsOf(L.task, L.mine, req.tctx).canPost) return fail(res, 403, "You can't add files to this task.");
        await signUpload(req, res, `tasks/${L.task.id}/`);
    } catch (e) { oops(res, e); }
}

export async function signDraftAttachment(req, res) {
    try { await signUpload(req, res, draftPrefix(req.tctx)); } catch (e) { oops(res, e); }
}

function cleanAttachments(list, taskId, allowed = (p) => p.startsWith(`tasks/${taskId}/`)) {
    if (list == null) return [];
    if (!Array.isArray(list) || list.length > T.MAX_FILES) return null;
    const out = [];
    for (const a of list) {
        const path = typeof a?.path === "string" ? a.path : "";
        // `allowed` already limits the folder (the task's own, a draft, or a file already on the task)
        if (!allowed(path) || path.includes("..") || path.length > 200) return null;
        const w = Math.round(Number(a.width)), h = Math.round(Number(a.height));
        out.push({
            path, name: str(a.name, 150) || "file", type: str(a.type, 100), size: Math.max(0, Math.min(Number(a.size) || 0, T.MAX_BYTES)),
            ...(Number(a.duration) > 0 ? { duration: Math.min(Math.round(Number(a.duration)), 900) } : {}),
            ...(w > 0 && h > 0 && w <= 30000 && h <= 30000 ? { width: w, height: h } : {}),
        });
    }
    return out;
}

export async function addEntry(req, res) {
    try {
        const c = req.tctx;
        const L = await loadTask(req, res); if (!L) return;
        const { task, parts, mine } = L;
        const perms = T.permsOf(task, mine, c);
        if (task.state === "completed") return fail(res, 409, "This task is completed. The owner can reopen it to continue.");
        // if (!perms.canPost) return fail(res, 403, "You can't post in this task.");
        if (!perms.canPost) return fail(res, 403, perms.canAccept ? "Accept the task before writing in this thread." : "You can't post in this task.");
        const body = text(req.body?.body, 4000);
        const attachments = cleanAttachments(req.body?.attachments, task.id);
        if (attachments === null) return fail(res, 400, "Attachments are invalid.");
        if (!body && !attachments.length) return fail(res, 400, "Write an update or attach a file.");

        const inTask = new Set(parts.map((p) => p.user_id));
        const mentions = [...new Set((Array.isArray(req.body?.mentions) ? req.body.mentions : []).map(String))].filter((id) => inTask.has(id) && id !== c.actorId).slice(0, 20);
        let replyTo = null;
        if (isUuid(req.body?.replyTo)) {
            const { data: ref } = await db.from("task_entries").select("id").eq("id", req.body.replyTo).eq("task_id", task.id).maybeSingle();
            replyTo = ref?.id || null;
        }
        const { data, error } = await db.from("task_entries").insert({
            task_id: task.id, author_id: c.actorId, author_name: c.name, kind: "note", body, attachments, mentions, reply_to_id: replyTo,
        }).select("*").single();
        if (error) throw error;

        const preview = T.previewOf(body, attachments);
        await T.bump(task.id, actorOf(c), preview);
        const [entry] = await T.hydrateEntries([data]);
        await T.broadcast(task.id, c.companyId, { reason: "message", entries: [entry] });
        if (mentions.length) T.tell(c.people, mentions, task.id, `${c.name} mentioned you`, task.title);
        res.json({ success: true, entry });
    } catch (e) { oops(res, e); }
}

export async function markRead(req, res) {
    try {
        const c = req.tctx;
        if (!isUuid(req.params.id)) return fail(res, 404, "Task not found.");
        const { data, error } = await db.rpc("mark_task_read", { p_task: req.params.id, p_user: c.actorId });
        if (error) throw error;
        if (data > 0) emitToUser(c.actorId, "tasks:changed", { taskId: req.params.id, reason: "read" });
        res.json({ success: true });
    } catch (e) { oops(res, e); }
}