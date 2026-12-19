// services/whatsappLog.service.js
//
// Writes the delivery log that the admin "WhatsApp Delivery" page reads (table: whatsapp_messages).
// Logging must never break sending: every function here catches its own errors and returns a safe value.
import { supabaseAdmin as db } from "../config/supabase.js";

const TABLE = "whatsapp_messages";
const GROUP_KEEP = 30;          // grouped messages stored per WhatsApp (the latest ones)
const DAY_MS = 24 * 60 * 60 * 1000;

const warn = (what, error) => console.warn(`[whatsapp-log] ${what}:`, error?.message || error);

/** Inserts a log row. Returns its id, or null if logging failed. */
export async function insertLog(row) {
    try {
        const { data, error } = await db.from(TABLE).insert(row).select("id").single();
        if (error) throw error;
        return data.id;
    } catch (error) {
        warn("insert failed", error);
        return null;
    }
}

/** Updates a log row. Silent no-op when there is no id. */
export async function updateLog(id, patch) {
    if (!id) return;
    try {
        const { error } = await db.from(TABLE).update(patch).eq("id", id);
        if (error) throw error;
    } catch (error) {
        warn(`update ${id} failed`, error);
    }
}

/** When the person last opened this task (ms since epoch), or null if unknown. */
export async function lastReadMs(taskId, userId) {
    try {
        const { data, error } = await db
            .from("task_participants")
            .select("last_read_at")
            .eq("task_id", taskId)
            .eq("user_id", userId)
            .maybeSingle();
        if (error) throw error;
        return data?.last_read_at ? Date.parse(data.last_read_at) : null;
    } catch (error) {
        warn("read check failed", error);
        return null;
    }
}

/**
 * The unread messages one task WhatsApp is about to cover: notes written by other people
 * after the recipient last opened the task (same rules as claim_task_whatsapp, last 24 hours).
 * Returns { taskTitle, userName, count, items, newestMs } or null.
 */
export async function snapshotGroup(taskId, userId) {
    try {
        const [part, task] = await Promise.all([
            db.from("task_participants").select("last_read_at, user_name").eq("task_id", taskId).eq("user_id", userId).maybeSingle(),
            db.from("tasks").select("title").eq("id", taskId).maybeSingle(),
        ]);
        if (part.error) throw part.error;
        if (task.error) throw task.error;
        if (!part.data) return null;

        // Use the exact stored timestamp (microseconds) unless the 24-hour limit is later.
        const dayAgo = new Date(Date.now() - DAY_MS).toISOString();
        const readStr = part.data.last_read_at;
        const since = readStr && Date.parse(readStr) > Date.parse(dayAgo) ? readStr : dayAgo;

        const { data: rows, error } = await db
            .from("task_entries")
            .select("id, author_name, body, created_at")
            .eq("task_id", taskId)
            .eq("kind", "note")
            .neq("author_id", userId)
            .gt("created_at", since)
            .order("created_at", { ascending: true })
            .limit(200);
        if (error) throw error;

        const all = rows || [];
        const items = all.slice(-GROUP_KEEP).map((r) => ({
            id: r.id,
            author: r.author_name || "Someone",
            body: String(r.body || "").trim().slice(0, 160) || "Attachment",
            at: r.created_at,
        }));

        return {
            taskTitle: task.data?.title || null,
            userName: part.data.user_name || null,
            count: all.length,
            items,
            newestMs: all.length ? Date.parse(all[all.length - 1].created_at) : null,
        };
    } catch (error) {
        warn("group snapshot failed", error);
        return null;
    }
}