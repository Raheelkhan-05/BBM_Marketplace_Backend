// services/taskReminderScheduler.service.js: sends due task reminders in the app and on WhatsApp.
import { supabaseAdmin as db } from "../config/supabase.js";
import { notifyUser, emitToUser } from "./realtimeBroadcast.js";
import { sendWhatsAppText } from "./whatsapp.service.js";
import { companyPeople } from "./tasks.service.js";
import { APP_URL } from "./salesThreads.service.js";

const clean = (v) => String(v || "").replace(/[*\r\n]+/g, " ").trim();

async function deliver(r) {
    const [{ data: p }, people] = await Promise.all([
        db.from("profiles").select("name, phone").eq("id", r.n_user).maybeSingle(),
        companyPeople(r.n_company),
    ]);
    const role = people.find((x) => x.userId === String(r.n_user))?.role;
    if (!role) return;   // no longer part of the company
    const base = role === "salesperson" ? "/sales/tasks" : role === "admin" ? "/sales/monitor/tasks" : "/sell/dashboard/tasks";
    const path = `${base}/${r.n_task}`;
    const title = clean(r.n_title);

    emitToUser(r.n_user, "taskReminder:changed", { threadId: r.n_task });
    emitToUser(r.n_user, "tasks:changed", { taskId: r.n_task, reason: "reminder" });
    await Promise.allSettled([
        notifyUser(r.n_user, { type: "task", title: `Reminder: ${title}`, body: clean(r.n_note) || "Follow up on this task.", link: path }),
        p?.phone && sendWhatsAppText({
            to: p.phone, kind: "task_user_reminder",
            meta: { taskId: r.n_task, userId: r.n_user, userName: p.name, taskTitle: r.n_title, group: { items: [], count: 0 } },
            message: ["*TASK REMINDER*", "", `Hello ${clean(p.name).split(" ")[0] || "there"},`, "", `*Task:* ${title}`,
                r.n_note && `*To do:* ${clean(r.n_note)}`, r.n_by !== r.n_user && `Set by ${clean(r.n_by_name)}`, "",
                `Open task: ${APP_URL}${path}`, "", "_BBM Marketplace_"].filter((x) => x === "" || x).join("\n"),
        }),
    ]);
}

let running = false, timer = null;
async function tick() {
    if (running) return;
    running = true;
    try {
        const { data, error } = await db.rpc("claim_task_reminders");
        if (error) throw error;
        // not awaited: the WhatsApp queue must not delay the next reminders
        (data || []).forEach((r) => deliver(r).catch((e) => console.error("[task reminders] send failed:", e.message)));
    } catch (e) { console.error("[task reminders] scheduler:", e.message); }
    finally { running = false; }
}
export const startTaskReminderScheduler = () => { timer ||= setInterval(tick, 15000); };