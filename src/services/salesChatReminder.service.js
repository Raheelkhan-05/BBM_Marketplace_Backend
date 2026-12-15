// src/services/salesChatReminder.service.js
// ONE WhatsApp per unread streak for enquiry chats. There are NO reminders.
// Runs every 30 seconds and claims the people who are due in ONE atomic SQL call
// (FOR UPDATE SKIP LOCKED), so it is safe on several server instances and never double-sends.
//
// HOW IT WORKS
//   When someone posts in an enquiry chat, each other person who has not read it gets ONE WhatsApp
//   about SALES_CHAT_NEW_DELAY_SEC (default 60s) later. Several quick messages become ONE WhatsApp.
//   Nothing is sent again while the same unread streak continues. A streak ends when the person
//   opens the chat. (SQL: claim_sales_chat_new_nudges)
//   The old 1-hour "unread reminder" has been removed on purpose.
//
// RELIABILITY
//   - Every send result is checked. SENT / FAILED / SKIPPED is logged with the enquiry and user ids.
//   - A claim is stamped in SQL BEFORE sending. If the send FAILS (the WhatsApp service has already
//     retried), the claim is released so the next run tries the same message again, up to
//     MAX_RELEASES times; then it gives up and logs it. This never produces a second message after a success.
//   - Sends go one at a time through the shared WhatsApp queue.
//
// ENV (all optional)
//   SALES_CHAT_NEW_NUDGE        set to "off" to disable chat WhatsApps completely (default: ON)
//   SALES_CHAT_NEW_DELAY_SEC    60   unread this long before the WhatsApp (use 0 for "as soon as possible")
//   SALES_CHAT_NEW_WINDOW_MIN   15   a message older than this is never announced
//   SALES_CHAT_NUDGE_EVERY_SEC  30   how often the scheduler runs
//
// NOTE: afterMessage() in salesChat.service.js sends no WhatsApp, so nobody gets the message twice.
import { supabaseAdmin as db } from "../config/supabase.js";
import { namesOf, firstName, salesLinkFor, salespeopleAmong } from "./salesChat.service.js";
import { sendSalesChatWhatsApp } from "./whatsapp.service.js";

const OFF = new Set(["off", "false", "0", "no"]);
const ENABLED = !OFF.has(String(process.env.SALES_CHAT_NEW_NUDGE || "").trim().toLowerCase());
const NEW_DELAY_SEC = Number.isFinite(Number(process.env.SALES_CHAT_NEW_DELAY_SEC)) && process.env.SALES_CHAT_NEW_DELAY_SEC !== undefined && process.env.SALES_CHAT_NEW_DELAY_SEC !== ""
    ? Math.max(0, Number(process.env.SALES_CHAT_NEW_DELAY_SEC))
    : 60;
const NEW_WINDOW_MIN = Number(process.env.SALES_CHAT_NEW_WINDOW_MIN) || 15;
const EVERY_MS = (Number(process.env.SALES_CHAT_NUDGE_EVERY_SEC) || 30) * 1000;

const BATCH = 50;
const MAX_RELEASES = 3;
const KIND = "new";
const RPC = "claim_sales_chat_new_nudges";
const STAMP_COLUMN = "last_new_notified_at";

let timer = null;
let running = false;
const releases = new Map();   // "enquiry:user" -> how many times the claim was released after a FAILED send

// Un-claims a failed send so the next run retries it (a few times only).
async function release(row, tag) {
    const key = `${row.n_enquiry_id}:${row.n_user_id}`;
    const n = (releases.get(key) || 0) + 1;
    if (n >= MAX_RELEASES) {
        releases.delete(key);
        console.error(`[sales chat] GAVE UP ${tag} after ${MAX_RELEASES} failed rounds`);
        return;
    }
    releases.set(key, n);
    if (releases.size > 2000) releases.clear();   // never grow without bound

    const { error } = await db.from("sales_thread_participants")
        .update({ [STAMP_COLUMN]: null })
        .eq("enquiry_id", row.n_enquiry_id).eq("user_id", row.n_user_id);
    if (error) console.error(`[sales chat] release failed ${tag}:`, error.message);
}

async function claimAndDeliver() {
    const { data, error } = await db.rpc(RPC, {
        p_limit: BATCH,
        p_delay: `${NEW_DELAY_SEC} seconds`,
        p_window: `${NEW_WINDOW_MIN} minutes`,
    });
    if (error) { console.error(`[sales chat] claim failed:`, error.message); return; }
    if (!data?.length) return;

    const people = await namesOf([...data.map((r) => r.n_user_id), ...data.map((r) => r.n_last_author_id)]);
    const sales = await salespeopleAmong(data.map((r) => r.n_user_id));
    let sent = 0, failed = 0, skipped = 0;

    for (const r of data) {
        const tag = `kind=${KIND} enquiry=${r.n_enquiry_id} user=${r.n_user_id} unread=${r.n_unread}`;
        try {
            const me = people.get(String(r.n_user_id));
            if (!me?.phone) {
                skipped++;
                console.warn(`[sales chat] SKIPPED ${tag}: no mobile number on file`);
                continue;
            }

            const result = await sendSalesChatWhatsApp({
                to: me.phone, name: firstName(me.name), kind: KIND,
                customer: r.n_customer || "a customer", product: r.n_product || "",
                from: people.get(String(r.n_last_author_id))?.name || "", preview: r.n_last_body || "",
                unread: r.n_unread || 1, mentioned: (r.n_mentions || 0) > 0,
                link: salesLinkFor(r.n_enquiry_id, !!r.n_is_creator || sales.has(String(r.n_user_id))),
            });

            if (result?.success) {
                sent++;
                releases.delete(`${r.n_enquiry_id}:${r.n_user_id}`);
            } else if (result?.skipped) {
                // invalid number or gateway not configured: retrying would not help
                skipped++;
                console.warn(`[sales chat] SKIPPED ${tag}: ${result.error || "not sendable"}`);
            } else {
                failed++;
                console.error(`[sales chat] FAILED ${tag}: ${result?.error || "unknown error"}`);
                await release(r, tag);
            }
        } catch (e) {
            failed++;
            console.error(`[sales chat] FAILED ${tag}:`, e?.message || e);
            await release(r, tag);
        }
    }

    const line = `[sales chat] run: ${sent} sent, ${failed} failed, ${skipped} skipped (of ${data.length})`;
    if (failed) console.error(line); else console.log(line);
}

// Export name kept so existing imports keep working.
export async function runSalesChatReminders() {
    if (running || !ENABLED) return;
    running = true;
    try {
        await claimAndDeliver();
    } catch (e) {
        console.error("[sales chat] run failed:", e?.message || e);
    } finally {
        running = false;
    }
}

export function startSalesChatReminderScheduler() {
    if (timer) return;
    console.log(
        `[sales chat] scheduler started: ONE WhatsApp per unread streak ${ENABLED ? `ON (after ${NEW_DELAY_SEC}s)` : "OFF"}, no reminders, every ${EVERY_MS / 1000}s`
    );
    if (!ENABLED) return;
    timer = setInterval(runSalesChatReminders, EVERY_MS);
    timer.unref?.();
    setTimeout(runSalesChatReminders, 20_000);   // catch up after a deploy / restart
}