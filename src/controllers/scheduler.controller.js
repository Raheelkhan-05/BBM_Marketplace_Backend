// controllers/scheduler.controller.js
// GET /api/scheduler: every task and enquiry reminder in one list. Upcoming first (soonest on top), then the past ones (latest on top).
// Everyone sees the reminders they are part of. Admins see the reminders of the whole company.
// Runs after taskContext (req.tctx). Reminders are changed through the task / enquiry reminder routes, not here.
//   ?state=upcoming|past &kind=task|enquiry &person=<userId> &from=&to= (YYYY-MM-DD, IST) &q= &limit= &offset=
import { supabaseAdmin as db } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { isDate } from "../services/tasks.service.js";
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
        parents: (ids, c) => db.from("tasks").select("id, title, state, priority, due_date").in("id", ids).eq("company_id", c.companyId),
        mine: async (ids, c) => new Set((await byIds(ids, (x) => db.from("task_participants").select("task_id").eq("user_id", c.actorId).in("task_id", x))).map((r) => r.task_id)),
        view: (t) => ({ title: t.title, subtitle: t.due_date ? `Due ${t.due_date.split("-").reverse().join("-")}` : "", closed: t.state === "completed" }),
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
            id: r.id, kind, parentId: r[K.parent], ...p, remindAt: r.remind_at, note: r.note || "",
            byId: by, byName: nameOf.get(by) || r.created_by_name || "Teammate",
            userIds: r.ids, names: r.ids.map((u) => nameOf.get(u) || "Teammate"),
            state: !p.closed && new Date(r.remind_at).getTime() > now ? "upcoming" : "past",
        };
    });
}

export async function listSchedule(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const c = req.tctx, f = req.query;
        const limit = Math.min(Math.max(parseInt(f.limit, 10) || 30, 1), 200);
        const offset = Math.max(parseInt(f.offset, 10) || 0, 0);
        const range = {
            from: isDate(f.from) ? new Date(`${f.from}T00:00:00+05:30`).toISOString() : "",
            to: isDate(f.to) ? new Date(Date.parse(`${f.to}T00:00:00+05:30`) + 864e5).toISOString() : "",
        };
        // a custom role without Tasks must not see tasks here either
        const kinds = (await memberCan(c.actorId, "sell.tasks")) ? ["task", "enquiry"] : ["enquiry"];
        const rows = (await Promise.all(kinds.map((k) => load(k, c, range)))).flat();

        const seen = new Map();
        rows.forEach((r) => r.userIds.forEach((id, i) => seen.set(id, r.names[i])));
        // admins can pick anyone in the company; a picked person stays listed even when the dates leave them no reminders
        c.people.forEach((p) => { if (c.isAdmin || p.userId === f.person) seen.set(p.userId, p.name); });

        const words = String(f.q || "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
        const hit = rows.filter((r) => {
            if (KINDS[f.kind] && r.kind !== f.kind) return false;
            if (isUuid(f.person) && !r.userIds.includes(f.person)) return false;
            const text = `${r.title} ${r.subtitle} ${r.note} ${r.byName} ${r.names.join(" ")}`.toLowerCase();
            return words.every((w) => text.includes(w));
        });
        const time = (r) => new Date(r.remindAt).getTime();
        const upcoming = hit.filter((r) => r.state === "upcoming").sort((a, b) => time(a) - time(b) || (a.id < b.id ? -1 : 1));
        const past = hit.filter((r) => r.state === "past").sort((a, b) => time(b) - time(a) || (a.id < b.id ? -1 : 1));
        const list = f.state === "upcoming" ? upcoming : f.state === "past" ? past : [...upcoming, ...past];

        res.json({
            success: true, me: { id: c.actorId, role: c.role, isAdmin: c.isAdmin },
            items: list.slice(offset, offset + limit), total: list.length, hasMore: offset + limit < list.length,
            counts: { all: hit.length, upcoming: upcoming.length, past: past.length },
            people: [...seen].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
        });
    } catch (e) {
        console.error("[scheduler]", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't load the scheduler. Please try again." });
    }
}
