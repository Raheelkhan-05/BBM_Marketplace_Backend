// services/tasks.service.js
import { supabaseAdmin as db } from "../config/supabase.js";
import { emitToUser, notifyUser } from "./realtimeBroadcast.js";
import { BUCKET } from "./salesThreads.service.js";

export const PRIORITIES = ["low", "medium", "high"];
export const FREQ_STEP = {
    one_time: null, daily: { d: 1 }, weekly: { d: 7 }, fortnightly: { d: 14 },
    monthly: { m: 1 }, quarterly: { m: 3 }, half_yearly: { m: 6 }, yearly: { m: 12 },
};
export const FREQ_KEYS = Object.keys(FREQ_STEP);
export const MAX_FILES = 10;
export const MAX_BYTES = 15 * 1024 * 1024;
export const ALLOWED_EXT = new Set([
    "jpg", "jpeg", "png", "webp", "gif", "heic", "pdf", "doc", "docx", "xls", "xlsx",
    "csv", "txt", "ppt", "pptx", "webm", "ogg", "m4a", "mp3", "wav", "aac",
]);
export { BUCKET };

export const str = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
export const text = (v, max) => String(v ?? "").replace(/\r\n/g, "\n").trim().slice(0, max);
export const isDate = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s)
    && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
export const todayIST = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
export const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function addInterval(date, freq) {
    const f = FREQ_STEP[freq];
    if (!f) return null;
    const d = new Date(`${date}T00:00:00Z`);
    if (f.d) d.setUTCDate(d.getUTCDate() + f.d); else d.setUTCMonth(d.getUTCMonth() + f.m);
    return d.toISOString().slice(0, 10);
}

/* ------------------------------ people ------------------------------ */
const peopleCache = new Map();
// Everyone in the company (owner + team members): [{ userId, name, role }]
export async function companyPeople(companyId) {
    const hit = peopleCache.get(companyId);
    if (hit && hit.exp > Date.now()) return hit.v;
    const roles = new Map([[String(companyId), "admin"]]);
    const { data: team } = await db.from("teams").select("id").eq("owner_id", companyId).maybeSingle();
    if (team) {
        const { data: m } = await db.from("team_members").select("user_id, role").eq("team_id", team.id);
        (m || []).forEach((x) => roles.set(String(x.user_id), x.role));
    }
    const { data: profs } = await db.from("profiles").select("id, name, email, phone").in("id", [...roles.keys()]);
    const byId = new Map((profs || []).map((p) => [String(p.id), p]));
    const v = [...roles].map(([userId, role]) => {
        const p = byId.get(userId);
        return { userId, role, name: p?.name?.trim() || p?.email || p?.phone || "Teammate" };
    }).sort((a, b) => a.name.localeCompare(b.name));
    if (peopleCache.size > 2000) peopleCache.clear();
    peopleCache.set(companyId, { v, exp: Date.now() + 20_000 });
    return v;
}

/* ------------------------------ dtos ------------------------------ */
export const taskDto = (r) => ({
    id: r.id, title: r.title, description: r.description || "",
    typeId: r.type_id, statusId: r.status_id, priority: r.priority, frequency: r.frequency,
    startDate: r.start_date, dueDate: r.due_date, nextReviewAt: r.next_review_at, state: r.state,
    createdById: r.created_by, createdByName: r.created_by_name,
    assigneeId: r.assigned_to, assigneeName: r.assigned_to_name, assigneeAcceptedAt: r.assignee_accepted_at,
    submittedAt: r.submitted_at, completedAt: r.completed_at,
    completionCount: r.completion_count || 0, reopenedAt: r.reopened_at || null,
    createdAt: r.created_at, lastActivityAt: r.last_activity_at, lastMessageAt: r.last_message_at,
    lastPreview: r.last_preview || "", lastUpdatedByName: r.last_updated_by_name || "",
    selfAssigned: r.created_by === r.assigned_to,
});

export const participantDto = (p, task) => ({
    userId: p.user_id, name: p.user_name, role: p.role, acceptedAt: p.accepted_at,
    isAssignee: p.user_id === task.assigned_to, isOwner: p.user_id === task.created_by,
});

export function snippetOf(r) {
    const att = r.attachments || [];
    const t = String(r.body || "").replace(/\s+/g, " ").trim().slice(0, 140);
    let kind = "text", label = t;
    if (!t && att.length) {
        const ty = att[0].type || "";
        if (ty.startsWith("audio/")) { kind = "audio"; label = "Voice note"; }
        else if (ty.startsWith("image/")) { kind = "image"; label = att.length > 1 ? `${att.length} photos` : "Photo"; }
        else { kind = "file"; label = att[0].name || "File"; }
    }
    return { id: r.id, authorId: r.author_id, authorName: r.author_name, kind, text: label, duration: kind === "audio" ? Number(att[0].duration) || null : null };
}

export const previewOf = (body, att = []) => {
    const t = String(body || "").replace(/\s+/g, " ").trim();
    if (t) return t.slice(0, 140);
    const ty = att[0]?.type || "";
    return ty.startsWith("audio/") ? "Voice note" : ty.startsWith("image/") ? (att.length > 1 ? `${att.length} photos` : "Photo") : att[0]?.name || "Update";
};

export const entryDto = (r, urls = new Map(), refs = new Map()) => ({
    id: r.id, kind: r.kind, authorId: r.author_id, authorName: r.author_name, body: r.body || "",
    attachments: (r.attachments || []).map((a) => ({ ...a, url: urls.get(a.path) || null })),
    mentions: r.mentions || [], replyTo: r.reply_to_id ? refs.get(r.reply_to_id) || null : null, createdAt: r.created_at,
});

export async function hydrateEntries(rows) {
    if (!rows.length) return [];
    const paths = [...new Set(rows.flatMap((r) => (r.attachments || []).map((a) => a.path)))];
    const urls = new Map();
    if (paths.length) {
        const { data } = await db.storage.from(BUCKET).createSignedUrls(paths, 3600);
        (data || []).forEach((d) => { if (d.signedUrl) urls.set(d.path, d.signedUrl); });
    }
    const refIds = [...new Set(rows.map((r) => r.reply_to_id).filter(Boolean))];
    const refs = new Map();
    if (refIds.length) {
        const { data } = await db.from("task_entries").select("id, author_id, author_name, body, attachments").in("id", refIds);
        (data || []).forEach((r) => refs.set(r.id, snippetOf(r)));
    }
    return rows.map((r) => entryDto(r, urls, refs));
}

/* ------------------------------ writes ------------------------------ */
export async function addSystem(taskId, actor, lines) {
    if (!lines.length) return [];
    const t0 = Date.now();
    const rows = lines.map((body, i) => ({
        task_id: taskId, author_id: actor.id, author_name: actor.name, kind: "system", body, created_at: new Date(t0 + i).toISOString(),
    }));
    const { data, error } = await db.from("task_entries").insert(rows).select("*");
    if (error) throw error;
    return (data || []).sort((a, b) => (a.created_at < b.created_at ? -1 : 1)).map((r) => entryDto(r));
}

export async function bump(taskId, actor, preview, extra = {}) {
    const now = new Date().toISOString();
    const { data, error } = await db.from("tasks").update({
        ...extra, last_activity_at: now, last_message_at: now, last_preview: String(preview || "").slice(0, 140),
        last_updated_by: actor.id, last_updated_by_name: actor.name, updated_at: now,
    }).eq("id", taskId).select("*").single();
    if (error) throw error;
    return data;
}

/* ------------------------------ realtime + notifications ------------------------------ */
// Tells everyone on the task + every admin of the company. `extra` = ids that must hear it too (e.g. someone just removed).
export async function broadcast(taskId, companyId, payload = {}, extra = []) {
    try {
        const [{ data: parts }, people] = await Promise.all([
            db.from("task_participants").select("user_id").eq("task_id", taskId),
            companyPeople(companyId),
        ]);
        const ids = new Set([...(parts || []).map((p) => String(p.user_id)), ...people.filter((p) => p.role === "admin").map((p) => p.userId), ...extra.map(String)]);
        ids.forEach((id) => { try { emitToUser(id, "tasks:changed", { taskId, ...payload }); } catch { /* best effort */ } });
    } catch (e) { console.error("[tasks] broadcast failed:", e?.message || e); }
}

export async function broadcastMeta(companyId) {
    try {
        (await companyPeople(companyId)).forEach((p) => { try { emitToUser(p.userId, "tasks:meta", {}); } catch { /* best effort */ } });
    } catch (e) { console.error("[tasks] meta broadcast failed:", e?.message || e); }
}

export function tell(people, userIds, taskId, title, body) {
    [...new Set(userIds.filter(Boolean).map(String))].forEach((uid) => {
        const role = people.find((p) => p.userId === uid)?.role;
        const link = role === "salesperson" ? `/sales/tasks/${taskId}`
            : role === "admin" ? `/sales/monitor/tasks/${taskId}`
                : `/sell/dashboard/tasks/${taskId}`;
        Promise.resolve(notifyUser(uid, { type: "task", title, body, link })).catch(() => { /* best effort */ });
    });
}

export async function unreadMap(userId) {
    const m = new Map();
    const { data, error } = await db.rpc("task_unread", { p_user: userId });
    if (error) { console.error("[tasks] unread failed:", error.message); return m; }
    for (const r of data || []) m.set(r.n_task_id, { unread: r.n_unread || 0, mentions: r.n_mentions || 0 });
    return m;
}

/* ------------------------------ permissions ------------------------------ */
export function permsOf(task, mine, c) {
    const isOwner = task.created_by === c.actorId;
    const isAssignee = task.assigned_to === c.actorId;
    const one = task.frequency === "one_time";
    const open = task.state === "open";
    const done = task.state === "completed";
    return {
        isOwner, isAssignee, isAdmin: c.isAdmin, isParticipant: !!mine,
        canManage: isOwner || c.isAdmin,
        canSetStatus: isOwner || c.isAdmin,
        canAddPeople: !done && (isOwner || isAssignee || c.isAdmin),
        // canPost: !done && (!!mine || c.isAdmin),
        canPost: !done && (mine ? !!mine.accepted_at : c.isAdmin),
        canAccept: !!mine && !mine.accepted_at && !done,
        canSubmit: isAssignee && !isOwner && one && open && !!task.assignee_accepted_at,
        canComplete: isOwner && !done,
        canSendBack: isOwner && task.state === "submitted",
        canReopen: isOwner && done,
        canSetReview: isOwner && !one && open,
    };
}