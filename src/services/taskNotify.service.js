// src/services/taskNotify.service.js: task WhatsApp messages and typing indicator
import { supabaseAdmin as db } from "../config/supabase.js";
import { sendWhatsAppText } from "./whatsapp.service.js";
import { insertLog } from "./whatsappLog.service.js";
import { companyPeople } from "./tasks.service.js";
import { APP_URL } from "./salesThreads.service.js";
import { isUuid } from "./rfqValidation.js";

const linkFor = (role, taskId) => `${APP_URL}${role === "salesperson" ? "/sales/tasks" : role === "admin" ? "/sales/monitor/tasks" : "/sell/dashboard/tasks"}/${taskId}`;
const clean = (v) => String(v || "").replace(/[*\r\n]+/g, " ").trim();

// Task alerts that are NOT "unread messages" (new task, status change) cover no unread messages,
// so they must not be grouped or skipped by the read-before-send check. They are still logged for the admin page.
const NO_GROUP = { items: [], count: 0 };

/**
 * `grouped: true` is for the unread-messages alert only: the delivery log then records which unread
 * messages were combined, and the alert is skipped if the person opens the task while it waits in the queue.
 */
async function send(userId, companyId, taskId, kind, head, lines, { taskTitle = null, grouped = false } = {}) {
    const [{ data: p }, people] = await Promise.all([
        db.from("profiles").select("name, phone").eq("id", userId).maybeSingle(),
        companyPeople(companyId),
    ]);
    const role = people.find((x) => x.userId === String(userId))?.role;
    const meta = { taskId, userId, userName: p?.name || null, taskTitle, ...(grouped ? {} : { group: NO_GROUP }) };

    if (!role || !p?.phone) {
        const reason = !role ? "Not a member of this company's team" : "No mobile number on file";
        console.warn(`[task wa] skipped task=${taskId} user=${userId}: ${reason}`);
        // Record it so the admin WhatsApp Delivery page shows it (a person without a number is otherwise invisible).
        await insertLog({
            kind, status: "skipped", skip_reason: reason, error: reason.toLowerCase(),
            recipient_user_id: userId, recipient_name: p?.name || null, task_id: taskId, task_title: taskTitle,
            message: role ? buildMessage(p, head, lines, role, taskId) : "",
            finished_at: new Date().toISOString(),
        });
        return;
    }
    await sendWhatsAppText({ to: p.phone, message: buildMessage(p, head, lines, role, taskId), kind, meta });
}

const buildMessage = (p, head, lines, role, taskId) =>
    [`*${head}*`, "", `Hello ${clean(p?.name).split(" ")[0] || "there"},`, "", ...lines.filter(Boolean), "", `Open task: ${linkFor(role, taskId)}`, "", "_BBM Marketplace_"].join("\n");

// Instant message when a task is created for, assigned to, or shared with someone. Never blocks the request.
export function notifyTaskPeople(task, userIds, c) {
    for (const uid of new Set(userIds.map(String))) {
        const self = uid === c.actorId;
        const assigned = !self && uid === String(task.assigned_to);
        const head = self ? "NEW TASK FOR YOU" : assigned ? "NEW TASK ASSIGNED TO YOU" : "ADDED TO A TASK";
        const first = self
            ? "You created a task for yourself."
            : assigned
                ? `*${clean(c.name)}* assigned a task to you.`
                : `*${clean(c.name)}* added you to a task.`;
        send(uid, task.company_id, task.id, "task_added", head, [
            first,
            `*Task:* ${clean(task.title)}`,
            `*Priority:* ${task.priority}`,
            task.due_date && `*Due:* ${task.due_date.split("-").reverse().join("-")}`,
        ], { taskTitle: task.title }).catch((e) => console.error("[task wa] added failed:", e.message));
    }
}

// Instant message for a status change (accepted, submitted, completed, sent back, reopened).
// Never messages the person who made the change. Never blocks the request.
export function notifyTaskEvent(task, userIds, c, { head, line, kind = "task_event" }) {
    for (const uid of new Set(userIds.filter(Boolean).map(String))) {
        if (uid === c.actorId) continue;
        send(uid, task.company_id, task.id, kind, head, [
            line,
            `*Task:* ${clean(task.title)}`,
        ], { taskTitle: task.title }).catch((e) => console.error("[task wa] event failed:", e.message));
    }
}

// Unread messages: the database decides who is due and claims them, so two servers never send twice.
let running = false;
async function tick() {
    if (running) return;
    running = true;
    try {
        const { data, error } = await db.rpc("claim_task_whatsapp");
        if (error) throw error;
        for (const r of data || []) {
            // ONE WhatsApp per unread streak: the 1-hour "reminder" is never sent.
            if (r.n_kind === "reminder") continue;
            const many = r.n_unread > 1;
            send(r.n_user_id, r.n_company_id, r.n_task_id, `task_${r.n_kind}`, "NEW TASK MESSAGE", [
                `You have *${r.n_unread} unread message${many ? "s" : ""}* in *${clean(r.n_title)}*${r.n_mentions ? ", and you were tagged" : ""}.`,
                `Latest from ${clean(r.n_from)}: "${clean(r.n_preview)}"`,
            ], { taskTitle: r.n_title, grouped: true }).catch((e) => console.error("[task wa] unread failed:", e.message));
        }
    } catch (e) { console.error("[task wa] scheduler:", e.message); }
    finally { running = false; }
}
export const startTaskWhatsappScheduler = () => setInterval(tick, 15000);

// Typing indicator
const cache = new Map();
async function writersOf(taskId) {
    const hit = cache.get(taskId);
    if (hit && hit.exp > Date.now()) return hit.map;
    const [{ data: task }, { data: parts }] = await Promise.all([
        db.from("tasks").select("company_id, state").eq("id", taskId).maybeSingle(),
        db.from("task_participants").select("user_id, user_name, accepted_at").eq("task_id", taskId),
    ]);
    if (!task) return new Map();
    const admins = (await companyPeople(task.company_id)).filter((p) => p.role === "admin");
    // userId -> { name, canType }
    const map = new Map(admins.map((p) => [p.userId, { name: p.name, canType: task.state !== "completed" }]));
    (parts || []).forEach((p) => map.set(String(p.user_id), { name: p.user_name, canType: !!p.accepted_at && task.state !== "completed" }));
    if (cache.size > 2000) cache.clear();
    cache.set(taskId, { map, exp: Date.now() + 10_000 });
    return map;
}

export function registerTaskSocket(io) {
    io.on("connection", (socket) => {
        const uid = socket.userId && String(socket.userId);
        if (!uid) return;
        socket.on("task:typing", async (p) => {
            try {
                if (!isUuid(p?.taskId)) return;
                const people = await writersOf(p.taskId);
                const me = people.get(uid);
                if (!me?.canType) return;
                const rooms = [...people.keys()].filter((id) => id !== uid).map((id) => `user:${id}`);
                if (rooms.length) io.to(rooms).except(`user:${uid}`).emit("task:typing", { taskId: p.taskId, userId: uid, name: String(me.name || "").split(" ")[0], typing: p.typing !== false });
            } catch { /* best effort */ }
        });
    });
}