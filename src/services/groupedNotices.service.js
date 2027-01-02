// services/groupedNotices.service.js
// Sends a notification at once, and collects more of the same kind for the same person shortly after into ONE
// message. The notification list only holds the latest 30, so a flood would push order updates out of it.
import { notifyUser } from "./realtimeBroadcast.js";

const MAX_WAIT_MS = 30 * 60_000;
const windows = new Map(); // "type:who" -> { items, since, timer }

async function send(kind, userIdOf, items) {
    try {
        const userId = typeof userIdOf === "function" ? await userIdOf() : userIdOf;
        if (!userId) return;
        await notifyUser(userId, { type: kind.type, ...(items.length === 1 ? kind.one(items[0]) : kind.many(items.length)) });
    } catch (e) {
        console.error(`[groupedNotices] ${kind.type} failed:`, e?.message || e);
    }
}

function arm(key, kind, userIdOf, w, ms) {
    clearTimeout(w.timer);
    w.timer = setTimeout(() => {
        if (!w.items.length) { windows.delete(key); return; }
        const items = w.items;
        w.items = []; w.since = 0;
        arm(key, kind, userIdOf, w, kind.quietMs);
        void send(kind, userIdOf, items);
    }, ms);
    w.timer.unref?.();
}

// kind:     { type, quietMs, one(item) -> { title, body, link }, many(count) -> { title, body, link } }
// who:      what the messages are grouped by (a user or seller id)
// userIdOf: the login user id, or a function that looks it up (default: who)
// Never throws.
export async function groupedNotice(kind, who, items, userIdOf = who) {
    if (!who || !items?.length) return;
    const key = `${kind.type}:${who}`;
    const open = windows.get(key);
    if (!open) {
        const w = { items: [], since: 0, timer: null };
        windows.set(key, w);
        arm(key, kind, userIdOf, w, kind.quietMs);
        await send(kind, userIdOf, items);
        return;
    }
    open.items.push(...items);
    if (!open.since) open.since = Date.now();
    arm(key, kind, userIdOf, open, Math.max(0, Math.min(kind.quietMs, open.since + MAX_WAIT_MS - Date.now())));
}
