// controllers/adminWhatsapp.controller.js
// Admin-only (mounted behind requireAuth + requireAdmin). Shows what is waiting to be sent on WhatsApp,
// what was sent, what was never sent (failed / skipped / read before sending) and lets an admin resend.
// All dates are Asia/Kolkata calendar days, same as the Finance page.
import { supabaseAdmin as db } from "../config/supabase.js";
import { queueWhatsAppText, getQueueStats } from "../services/whatsapp.service.js";

const TABLE = "whatsapp_messages";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VIEWS = ["sent", "read", "failed", "all"];
const MAX_RANGE_DAYS = 366;
const STUCK_MINUTES = 30; // queued/sending for longer than this = the server most likely restarted and lost it
const GROUP_SHOWN = 30;

// Columns for list views (no full message text, no raw provider response, no grouped items: keeps pages light).
const LIST_COLS =
    "id, kind, status, to_number, recipient_user_id, recipient_name, task_id, task_title, attempts, error, skip_reason, " +
    "provider_message_id, group_count, queued_at, started_at, finished_at, queue_wait_ms, send_ms, read_at, " +
    "resend_of, resent_as, resent_at";

const addDays = (d, n) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const todayIST = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const validDay = (s) => typeof s === "string" && ISO_DAY.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

function parseRange(query) {
    const to = validDay(query.to) ? query.to : todayIST();
    const from = validDay(query.from) ? query.from : addDays(to, -6);
    if (from > to) return { error: "The start date must be on or before the end date." };
    const span = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000 + 1;
    if (span > MAX_RANGE_DAYS) return { error: `Pick a range of at most ${MAX_RANGE_DAYS} days.` };
    return { from, to, fromTs: `${from}T00:00:00+05:30`, toTs: `${addDays(to, 1)}T00:00:00+05:30` };
}

const fail = (res, e, label) => {
    console.error(`[adminWhatsapp] ${label}:`, e?.message || e);
    return res.status(500).json({ success: false, message: "Couldn't load WhatsApp data. Please try again." });
};

const stuckBeforeIso = () => new Date(Date.now() - STUCK_MINUTES * 60000).toISOString();
const isStuck = (r) =>
    (r.status === "queued" || r.status === "sending") && Date.parse(r.queued_at) < Date.now() - STUCK_MINUTES * 60000;

// A group item is "seen" when the recipient last opened the task after it was written.
const withSeen = (items, lastReadAt) => {
    const readMs = lastReadAt ? Date.parse(lastReadAt) : null;
    return (Array.isArray(items) ? items : []).slice(-GROUP_SHOWN).map((i) => ({
        id: i.id, author: i.author, body: i.body, at: i.at, seen: readMs != null && Date.parse(i.at) <= readMs,
    }));
};

const mapRow = (r, readByKey) => {
    const lastOpen = r.task_id && r.recipient_user_id ? readByKey?.get(`${r.task_id}:${r.recipient_user_id}`) || null : null;
    const opened = r.status === "sent" && lastOpen && r.finished_at && Date.parse(lastOpen) > Date.parse(r.finished_at);
    return {
        id: r.id,
        kind: r.kind,
        status: isStuck(r) ? "stuck" : r.status,
        toNumber: r.to_number,
        recipientId: r.recipient_user_id,
        recipientName: r.recipient_name,
        taskId: r.task_id,
        taskTitle: r.task_title,
        attempts: r.attempts,
        error: r.error,
        skipReason: r.skip_reason,
        providerMessageId: r.provider_message_id,
        groupCount: r.group_count,
        queuedAt: r.queued_at,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        queueWaitMs: r.queue_wait_ms,
        sendMs: r.send_ms,
        readAt: r.read_at,
        resendOf: r.resend_of,
        resentAs: r.resent_as,
        resentAt: r.resent_at,
        recipientLastOpenedAt: lastOpen,
        openedAfterSend: Boolean(opened),
    };
};

/** task_participants.last_read_at for every (task, recipient) pair in the rows, keyed "taskId:userId". */
async function readMap(rows) {
    const pairs = rows.filter((r) => r.task_id && r.recipient_user_id);
    if (!pairs.length) return new Map();
    const { data, error } = await db
        .from("task_participants")
        .select("task_id, user_id, last_read_at")
        .in("task_id", [...new Set(pairs.map((r) => r.task_id))])
        .in("user_id", [...new Set(pairs.map((r) => r.recipient_user_id))]);
    if (error) throw error;
    return new Map((data || []).map((p) => [`${p.task_id}:${p.user_id}`, p.last_read_at]));
}

// GET /api/admin/whatsapp/summary?from=&to=
export async function getSummary(req, res) {
    const range = parseRange(req.query);
    if (range.error) return res.status(400).json({ success: false, message: range.error });
    try {
        const cutoff = stuckBeforeIso();
        const inRange = (status) =>
            db.from(TABLE).select("id", { count: "exact", head: true }).eq("status", status)
                .gte("queued_at", range.fromTs).lt("queued_at", range.toTs);
        const [sent, failed, skipped, read, live, stuck, upcoming] = await Promise.all([
            inRange("sent"), inRange("failed"), inRange("skipped"), inRange("read_before_send"),
            db.from(TABLE).select("id", { count: "exact", head: true }).in("status", ["queued", "sending"]).gte("queued_at", cutoff),
            db.from(TABLE).select("id", { count: "exact", head: true }).in("status", ["queued", "sending"]).lt("queued_at", cutoff),
            db.rpc("admin_whatsapp_upcoming"),
        ]);
        for (const r of [sent, failed, skipped, read, live, stuck, upcoming]) if (r.error) throw r.error;

        res.json({
            success: true,
            range: { from: range.from, to: range.to },
            counts: {
                sent: sent.count || 0,
                failed: failed.count || 0,
                skipped: skipped.count || 0,
                readBeforeSend: read.count || 0,
                inQueue: live.count || 0,
                stuck: stuck.count || 0,
                waitingForScheduler: (upcoming.data || []).length,
            },
            server: getQueueStats(),
            generatedAt: new Date().toISOString(),
        });
    } catch (e) { return fail(res, e, "summary"); }
}

// GET /api/admin/whatsapp/upcoming
// queue    = already handed to the send queue (sending one at a time)
// upcoming = unread task messages the scheduler will pick up (grouped into one WhatsApp per person per task)
export async function getUpcoming(req, res) {
    try {
        const [q, up] = await Promise.all([
            db.from(TABLE).select(`${LIST_COLS}, group_items`).in("status", ["queued", "sending"])
                .gte("queued_at", stuckBeforeIso()).order("queued_at", { ascending: true }).limit(200),
            db.rpc("admin_whatsapp_upcoming"),
        ]);
        if (q.error) throw q.error;
        if (up.error) throw up.error;

        const queueRows = q.data || [];
        const reads = await readMap(queueRows);

        res.json({
            success: true,
            now: new Date().toISOString(),
            server: getQueueStats(),
            queue: queueRows.map((r) => ({
                ...mapRow(r, reads),
                items: withSeen(r.group_items, reads.get(`${r.task_id}:${r.recipient_user_id}`)),
            })),
            upcoming: (up.data || []).map((r) => ({
                taskId: r.o_task_id, taskTitle: r.o_task_title, userId: r.o_user_id, userName: r.o_user_name,
                unread: r.o_unread, mentions: r.o_mentions,
                firstUnreadAt: r.o_first_unread, newestAt: r.o_newest,
                lastReadAt: r.o_last_read_at, lastAlertAt: r.o_wa_notified_at,
                dueAt: r.o_due_at, state: r.o_state, hasPhone: r.o_has_phone, renotify: r.o_renotify,
                items: (Array.isArray(r.o_items) ? r.o_items : []).slice(-GROUP_SHOWN),
            })),
        });
    } catch (e) { return fail(res, e, "upcoming"); }
}

// GET /api/admin/whatsapp/messages?view=sent|read|failed|all&from=&to=&kind=&q=&page=&pageSize=
export async function listMessages(req, res) {
    const range = parseRange(req.query);
    if (range.error) return res.status(400).json({ success: false, message: range.error });
    const view = VIEWS.includes(req.query.view) ? req.query.view : "all";
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 25, 1), 100);
    const kind = typeof req.query.kind === "string" && /^[a-z_]{2,40}$/.test(req.query.kind) ? req.query.kind : null;
    const q = String(req.query.q || "").replace(/[%,()\\*]/g, " ").trim().slice(0, 60);

    try {
        let query = db.from(TABLE).select(LIST_COLS, { count: "exact" })
            .gte("queued_at", range.fromTs).lt("queued_at", range.toTs);

        if (view === "sent") query = query.eq("status", "sent");
        else if (view === "read") query = query.eq("status", "read_before_send");
        else if (view === "failed") {
            // failed, skipped, or stuck in the queue for too long
            query = query.or(`status.in.(failed,skipped),and(status.in.(queued,sending),queued_at.lt.${stuckBeforeIso()})`);
        }
        if (kind) query = query.eq("kind", kind);
        if (q) query = query.or(`recipient_name.ilike.%${q}%,task_title.ilike.%${q}%,to_number.ilike.%${q}%,kind.ilike.%${q}%`);

        const { data, count, error } = await query
            .order("queued_at", { ascending: false })
            .range((page - 1) * pageSize, page * pageSize - 1);
        if (error) throw error;

        const rows = data || [];
        const reads = await readMap(rows);
        res.json({ success: true, view, page, pageSize, total: count || 0, messages: rows.map((r) => mapRow(r, reads)) });
    } catch (e) { return fail(res, e, "list"); }
}

// GET /api/admin/whatsapp/messages/:id   full trail for one message
export async function getMessage(req, res) {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: "Invalid message." });
    try {
        const { data: r, error } = await db.from(TABLE).select("*").eq("id", id).maybeSingle();
        if (error) throw error;
        if (!r) return res.status(404).json({ success: false, message: "Message not found." });

        const reads = await readMap([r]);
        const lastOpen = reads.get(`${r.task_id}:${r.recipient_user_id}`) || null;
        const m = mapRow(r, reads);

        // Linked messages: the original this one resends, and the resend of this one.
        const linkIds = [r.resend_of, r.resent_as].filter(Boolean);
        let linked = [];
        if (linkIds.length) {
            const l = await db.from(TABLE).select("id, kind, status, queued_at, finished_at").in("id", linkIds);
            if (l.error) throw l.error;
            linked = (l.data || []).map((x) => ({
                id: x.id, kind: x.kind, status: isStuck(x) ? "stuck" : x.status, at: x.finished_at || x.queued_at,
                relation: x.id === r.resend_of ? "This is a resend of" : "Resent as",
            }));
        }

        const timeline = [];
        const group = r.group_count > 1 ? `${r.group_count} unread messages were grouped into this one WhatsApp.` : null;
        timeline.push({ at: r.queued_at, label: "Added to the send queue", detail: group || "Waiting for its turn (messages go out one at a time)." });
        if (r.started_at) {
            timeline.push({ at: r.started_at, label: "Left the queue", detail: `Waited ${r.queue_wait_ms ?? 0} ms in the queue.` });
        }
        if (r.status === "read_before_send" && r.read_at) {
            timeline.push({ at: r.read_at, label: "Recipient opened the task", detail: "This happened before the WhatsApp was sent." });
        }
        if (r.finished_at) {
            const label = {
                sent: "Accepted by the WhatsApp gateway",
                failed: `Gave up after ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}`,
                skipped: "Skipped, never sent",
                read_before_send: "Not sent: already read",
            }[r.status];
            const detail = r.status === "sent" ? `Took ${r.send_ms ?? 0} ms, ${r.attempts} attempt${r.attempts === 1 ? "" : "s"}.`
                : r.status === "failed" ? r.error : r.skip_reason;
            if (label) timeline.push({ at: r.finished_at, label, detail: detail || null });
        }
        if (r.status === "sent" && lastOpen && Date.parse(lastOpen) > Date.parse(r.finished_at)) {
            timeline.push({ at: lastOpen, label: "Recipient opened the task in the app", detail: "Latest time they opened it after this was sent." });
        }
        timeline.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

        res.json({
            success: true,
            message: {
                ...m,
                text: r.message,
                providerResponse: r.provider_response,
                items: withSeen(r.group_items, lastOpen),
                itemsOmitted: Math.max((r.group_count || 0) - Math.min((r.group_items || []).length, GROUP_SHOWN), 0),
                resentBy: r.resent_by,
            },
            linked,
            timeline,
        });
    } catch (e) { return fail(res, e, "detail"); }
}

// POST /api/admin/whatsapp/messages/:id/resend   body: { force?: boolean, to?: string }
export async function resendMessage(req, res) {
    const { id } = req.params;
    if (!UUID_RE.test(id)) return res.status(400).json({ success: false, message: "Invalid message." });
    const force = req.body?.force === true;

    try {
        const { data: row, error } = await db.from(TABLE).select("*").eq("id", id).maybeSingle();
        if (error) throw error;
        if (!row) return res.status(404).json({ success: false, message: "Message not found." });

        const status = isStuck(row) ? "stuck" : row.status;
        if (status === "queued" || status === "sending") {
            return res.status(409).json({ success: false, message: "This message is still in the send queue. Wait for it to finish." });
        }
        if (status === "sent" && !force) {
            return res.status(409).json({ success: false, message: "This message was already sent. Use “Send again” if you really want a duplicate." });
        }
        if (row.resent_at && !force) {
            return res.status(409).json({ success: false, message: "This message was already resent. Open the linked message to see how that went." });
        }
        if (!row.message) return res.status(400).json({ success: false, message: "There is no message text stored for this one, so it can't be resent." });

        let number = row.to_number;
        if (req.body?.to) {
            const digits = String(req.body.to).replace(/[^\d]/g, "");
            if (!/^\d{10,15}$/.test(digits)) return res.status(400).json({ success: false, message: "Enter a valid mobile number (10 digits, or with country code)." });
            number = digits;
        }
        if (!number) return res.status(400).json({ success: false, message: "No mobile number is stored for this message. Enter one to resend." });

        // Claim first so a double click can't send twice.
        let claim = db.from(TABLE).update({ resent_at: new Date().toISOString(), resent_by: req.user?.id || null }).eq("id", id);
        if (!force) claim = claim.is("resent_at", null);
        const claimed = await claim.select("id");
        if (claimed.error) throw claimed.error;
        if (!claimed.data?.length) {
            return res.status(409).json({ success: false, message: "This message was already resent." });
        }

        const queued = await queueWhatsAppText({
            to: number,
            message: row.message,
            kind: row.kind,
            meta: {
                resendOf: row.id,
                skipReadCheck: true, // an admin chose to send it
                taskId: row.task_id,
                userId: row.recipient_user_id,
                userName: row.recipient_name,
                taskTitle: row.task_title,
                group: { items: row.group_items, count: row.group_count },
            },
        });
        if (queued.logId) {
            const link = await db.from(TABLE).update({ resent_as: queued.logId }).eq("id", id);
            if (link.error) console.warn("[adminWhatsapp] couldn't link resend:", link.error.message);
        }
        queued.done.catch(() => { /* result is recorded in the log */ });

        res.json({ success: true, logId: queued.logId, message: "Queued. It goes out in a moment and will show in the list." });
    } catch (e) { return fail(res, e, "resend"); }
}