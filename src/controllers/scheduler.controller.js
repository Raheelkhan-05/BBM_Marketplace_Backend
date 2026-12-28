// controllers/scheduler.controller.js
// GET /api/scheduler: task deadlines plus task and enquiry reminders in one list.
// One entry per task / enquiry: its next reminder, or the due date when no reminder is coming up (see onePerParent).
// Overdue deadlines first (oldest on top), then upcoming (soonest on top), then the past reminders (latest on top).
// Everyone sees the tasks they are on and the reminders they are part of. Admins see those of the whole company.
// Runs after taskContext (req.tctx). Nothing is changed here: the task and reminder routes do that.
//   ?state=overdue|upcoming|past &kind=task|enquiry (reminders) |deadline &person=<userId> &from=&to= (YYYY-MM-DD, IST) &q= &limit= &offset=
import { supabaseAdmin as db } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { isDate, todayIST } from "../services/tasks.service.js";
import { memberCan } from "../middleware/rolePermissions.js";

const STEP = 1000, CAP = 5000, CHUNK = 150;
const ok = ({ error, data }) => { if (error) throw error; return data || []; };

async function allPages(build) {
    const out = [];
    for (let i = 0; i < CAP; i += STEP) {
        const rows = ok(await build().range(i, i + STEP - 1));
        out.push(...rows);
        if (rows.length < STEP) break;
    }
    return out;
}
async function byIds(ids, run) {
    const uniq = [...new Set(ids)], jobs = [];
    for (let i = 0; i < uniq.length; i += CHUNK) jobs.push(run(uniq.slice(i, i + CHUNK)).then(ok));
    return (await Promise.all(jobs)).flat();
}

const KINDS = {
    task: {
        table: "task_reminders", targets: "task_reminder_targets", parent: "task_id",
        parents: (ids, c) => db.from("tasks").select("id, title, state, priority, frequency, due_date, next_review_at").in("id", ids).eq("company_id", c.companyId),
        mine: async (ids, c) => new Set((await byIds(ids, (x) => db.from("task_participants").select("task_id").eq("user_id", c.actorId).in("task_id", x))).map((r) => r.task_id)),
        view: (t) => {
            const review = t.frequency !== "one_time", date = review ? t.next_review_at : t.due_date;
            return {
                title: t.title, subtitle: "", closed: t.state === "completed", submitted: t.state === "submitted",
                priority: t.priority, frequency: t.frequency, review, dueDate: date || "", late: t.state === "open" && !!date && date < todayIST(),
            };
        },
    },
    enquiry: {
        table: "sales_reminders", targets: "sales_reminder_targets", parent: "enquiry_id",
        parents: (ids, c) => db.from("rfq_enquiries").select("id, customer_name, customer_gstin, product_name, quantity, unit, status, created_by_actor_id")
            .in("id", ids).eq("source", "sales").eq("buyer_id", c.companyId),
        mine: async (ids, c, rows) => new Set([
            ...rows.filter((r) => String(r.created_by_actor_id) === c.actorId).map((r) => r.id),
            ...(await byIds(ids, (x) => db.from("sales_thread_participants").select("enquiry_id").eq("user_id", c.actorId).in("enquiry_id", x))).map((r) => r.enquiry_id),
        ]),
        view: (e) => ({
            title: e.customer_name || (e.customer_gstin ? `GSTIN ${e.customer_gstin}` : "Customer"),
            subtitle: [e.product_name, e.unit && Number(e.quantity) > 0 ? `${Number(e.quantity)} ${e.unit}` : ""].filter(Boolean).join(" · "),
            closed: e.status === "closed",
        }),
    },
};

async function load(kind, c, range) {
    const K = KINDS[kind];
    const cols = `id, ${K.parent}, created_by, created_by_name, remind_at, note`;
    const base = (select) => {
        let q = db.from(K.table).select(select).is("deleted_at", null);
        if (range.from) q = q.gte("remind_at", range.from);
        if (range.to) q = q.lt("remind_at", range.to);
        return q.order("remind_at", { ascending: false }).order("id");
    };
    let rows;
    if (c.isAdmin) {
        rows = await allPages(() => base(`${cols}, ${K.targets}(user_id)`).in("created_by", c.people.map((p) => p.userId)));
        rows = rows.map((r) => ({ ...r, ids: r[K.targets].map((t) => String(t.user_id)) }));
    } else {
        rows = await allPages(() => base(`${cols}, ${K.targets}!inner(user_id)`).eq(`${K.targets}.user_id`, c.actorId));
        // the filter above also hides the other people on each reminder, so read them separately
        const people = await byIds(rows.map((r) => r.id), (x) => db.from(K.targets).select("reminder_id, user_id").in("reminder_id", x));
        const by = new Map();
        people.forEach((t) => by.set(t.reminder_id, [...(by.get(t.reminder_id) || []), String(t.user_id)]));
        rows = rows.map((r) => ({ ...r, ids: by.get(r.id) || [c.actorId] }));
    }
    if (!rows.length) return [];

    const parentIds = rows.map((r) => r[K.parent]);
    const parents = await byIds(parentIds, (x) => K.parents(x, c));
    // someone removed from a task or enquiry no longer sees it here
    const allowed = c.isAdmin ? null : await K.mine(parentIds, c, parents);
    const byId = new Map(parents.filter((p) => !allowed || allowed.has(p.id)).map((p) => [p.id, K.view(p)]));
    const nameOf = new Map(c.people.map((p) => [p.userId, p.name]));
    const now = Date.now();

    return rows.filter((r) => byId.has(r[K.parent])).map((r) => {
        const p = byId.get(r[K.parent]);
        const by = String(r.created_by);
        return {
            id: r.id, type: "reminder", kind, parentId: r[K.parent], ...p, remindAt: r.remind_at, note: r.note || "",
            byId: by, byName: nameOf.get(by) || r.created_by_name || "Teammate",
            userIds: r.ids, names: r.ids.map((u) => nameOf.get(u) || "Teammate"),
            state: !p.closed && new Date(r.remind_at).getTime() > now ? "upcoming" : "past",
        };
    });
}

// The date every unfinished task has to be looked at: the due date, or the next review date of a repeating task.
// Completed tasks have no deadline left. A submitted task is waiting for its owner, so it is never overdue (same rule as the Tasks page).
const DEADLINES = [
    { col: "due_date", states: ["open", "submitted"], freq: (q) => q.eq("frequency", "one_time") },
    { col: "next_review_at", states: ["open"], freq: (q) => q.neq("frequency", "one_time"), review: true },
];

async function loadDeadlines(c, { from, to }) {
    const today = todayIST();
    const nameOf = new Map(c.people.map((p) => [p.userId, p.name]));
    const cols = "id, title, state, priority, frequency, due_date, next_review_at, created_by, created_by_name, assigned_to, assigned_to_name";
    const lists = await Promise.all(DEADLINES.map(async ({ col, states, freq, review = false }) => {
        const rows = await allPages(() => {
            let q = freq(db.from("tasks").select(c.isAdmin ? cols : `${cols}, task_participants!inner(user_id)`)
                .eq("company_id", c.companyId).in("state", states)).not(col, "is", null);
            if (!c.isAdmin) q = q.eq("task_participants.user_id", c.actorId);
            if (from) q = q.gte(col, from);
            if (to) q = q.lte(col, to);
            return q.order(col).order("id");
        });
        return rows.map((t) => {
            const by = String(t.created_by), assignee = String(t.assigned_to), date = t[col], submitted = t.state === "submitted";
            // a review is also the owner's job, so it is on both people's schedule
            const ids = [...new Set(review ? [assignee, by] : [assignee])];
            const name = (u) => nameOf.get(u) || (u === assignee ? t.assigned_to_name : t.created_by_name) || "Teammate";
            const late = date < today && !submitted;
            return {
                id: `deadline-${t.id}`, type: "deadline", kind: "task", parentId: t.id, title: t.title, subtitle: "", note: "", closed: false,
                date, dueDate: date, late, remindAt: new Date(`${date}T00:00:00+05:30`).toISOString(), review, submitted, priority: t.priority, frequency: t.frequency,
                byId: by, byName: name(by), assigneeId: assignee, assigneeName: name(assignee), userIds: ids, names: ids.map(name),
                state: date >= today ? "upcoming" : late ? "overdue" : "past",
            };
        });
    }));
    return lists.flat();
}

// A task due today is due by the end of the day, so it comes after the timed reminders of that day.
const time = (r) => new Date(r.remindAt).getTime() + (r.type === "deadline" ? 864e5 - 1 : 0);

// The next reminder stands for the task / enquiry. Without one the due date does, so unfinished work never hides behind
// a reminder that has passed. Only then the latest passed reminder.
const rank = (r) => (r.type === "reminder" ? (r.state === "upcoming" ? 0 : 2) : r.state === "past" ? 3 : 1);
function onePerParent(rows) {
    const best = new Map(), coming = new Map();
    for (const r of rows) {
        const k = `${r.kind}:${r.parentId}`, b = best.get(k);
        if (rank(r) === 0) coming.set(k, (coming.get(k) || 0) + 1);
        const d = b ? rank(r) - rank(b) || (r.state === "past" ? time(b) - time(r) : time(r) - time(b)) : -1;
        if (d < 0) best.set(k, r);
    }
    return [...best].map(([k, r]) => ({ ...r, more: Math.max((coming.get(k) || 0) - 1, 0) }));   // more: other reminders still to come
}

export async function listSchedule(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx, f = req.query;
        const limit = Math.min(Math.max(parseInt(f.limit, 10) || 30, 1), 200);
        const offset = Math.max(parseInt(f.offset, 10) || 0, 0);
        const days = { from: isDate(f.from) ? f.from : "", to: isDate(f.to) ? f.to : "" };
        const range = {
            from: isDate(f.from) ? new Date(`${f.from}T00:00:00+05:30`).toISOString() : "",
            to: isDate(f.to) ? new Date(Date.parse(`${f.to}T00:00:00+05:30`) + 864e5).toISOString() : "",
        };
        // a custom role without Tasks must not see tasks here either
        const tasks = await memberCan(c.actorId, "sell.tasks");
        const rows = (await Promise.all([
            load("enquiry", c, range),
            ...(tasks ? [load("task", c, range), loadDeadlines(c, days)] : []),
        ])).flat();

        const seen = new Map();
        rows.forEach((r) => r.userIds.forEach((id, i) => seen.set(id, r.names[i])));
        // admins can pick anyone in the company; a picked person stays listed even when the dates leave them no reminders
        c.people.forEach((p) => { if (c.isAdmin || p.userId === f.person) seen.set(p.userId, p.name); });

        const words = String(f.q || "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
        // merged after filtering: a person or type filter still finds the entry that matches it
        const hit = onePerParent(rows.filter((r) => {
            if (f.kind === "deadline" ? r.type !== "deadline" : KINDS[f.kind] && (r.type !== "reminder" || r.kind !== f.kind)) return false;
            if (isUuid(f.person) && !r.userIds.includes(f.person)) return false;
            const text = `${r.title} ${r.subtitle} ${r.note} ${r.byName} ${r.names.join(" ")}`.toLowerCase();
            return words.every((w) => text.includes(w));
        }));
        const pick = (state, dir) => hit.filter((r) => r.state === state).sort((a, b) => dir * (time(a) - time(b)) || (a.id < b.id ? -1 : 1));
        const groups = { overdue: pick("overdue", 1), upcoming: pick("upcoming", 1), past: pick("past", -1) };
        const all = [...groups.overdue, ...groups.upcoming, ...groups.past];
        const late = all.filter((r) => r.late);   // includes overdue tasks listed by their next reminder
        const list = f.state === "overdue" ? late : groups[f.state] || all;

        res.json({
            success: true, me: { id: c.actorId, role: c.role, isAdmin: c.isAdmin },
            items: list.slice(offset, offset + limit), total: list.length, hasMore: offset + limit < list.length,
            counts: { all: hit.length, overdue: late.length, upcoming: groups.upcoming.length, past: groups.past.length },
            people: [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
        });
    } catch (e) {
        console.error("[scheduler]", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't load the scheduler. Please try again." });
    }
}
