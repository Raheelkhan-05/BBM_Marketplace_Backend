// services/salesReminderScheduler.service.js: sends due reminders in the app and on WhatsApp.
import { supabaseAdmin as db } from "../config/supabase.js";
import { notifyUser, emitToUser } from "./realtimeBroadcast.js";
import { sendWhatsAppText } from "./whatsapp.service.js";
import { APP_URL } from "./salesThreads.service.js";
import { isFormerOnly } from "./salesHandover.service.js";

const clean = (v) => String(v || "").replace(/[*\r\n]+/g, " ").trim();

async function deliver(r) {
    if (await isFormerOnly(r.n_enquiry, r.n_user)) return;   // transferred away: the new owner is reminded instead
    const [{ data: p }, { data: m }] = await Promise.all([
        db.from("profiles").select("name, phone").eq("id", r.n_user).maybeSingle(),
        db.from("team_members").select("role").eq("user_id", r.n_user).maybeSingle(),
    ]);
    const path = m?.role === "salesperson" ? `/sales/enquiries/${r.n_enquiry}`
        : m?.role === "admin" || r.n_user === r.n_company ? `/sales/monitor/enquiries/${r.n_enquiry}`
            : `/home?enquiry=${r.n_enquiry}`;
    const customer = clean(r.n_customer) || "a customer";
    const by = r.n_by === r.n_user ? "" : `Set by ${clean(r.n_by_name)}`;

    emitToUser(r.n_user, "salesReminder:changed", { threadId: r.n_enquiry });
    await Promise.allSettled([
        notifyUser(r.n_user, { type: "sales_reminder", title: `Reminder: ${customer}`, body: clean(r.n_note) || "Follow up on this enquiry.", link: path }),
        p?.phone && sendWhatsAppText({
            to: p.phone, kind: "sales_reminder",
            message: ["*REMINDER*", "", `Hello ${clean(p.name).split(" ")[0] || "there"},`, "", `*Customer:* ${customer}`,
                r.n_product && `*Product:* ${clean(r.n_product)}`, r.n_note && `*To do:* ${clean(r.n_note)}`, by, "",
                `Open enquiry: ${APP_URL}${path}`, "", "_BBM Marketplace_"].filter((x) => x === "" || x).join("\n"),
        }),
    ]);
}

let running = false, timer = null;
async function tick() {
    if (running) return;
    running = true;
    try {
        const { data, error } = await db.rpc("claim_sales_reminders");
        if (error) throw error;
        // not awaited: the WhatsApp queue must not delay the next reminders
        (data || []).forEach((r) => deliver(r).catch((e) => console.error("[sales reminders] send failed:", e.message)));
    } catch (e) { console.error("[sales reminders] scheduler:", e.message); }
    finally { running = false; }
}
export const startSalesReminderScheduler = () => { timer ||= setInterval(tick, 15000); };