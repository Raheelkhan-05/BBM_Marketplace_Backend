// services/customerNotes.service.js
// Notes / files / voice notes that belong to a CUSTOMER (seller_customers row).
// Who may see them is decided by the controller (currently assigned salesperson, or a team admin),
// so reassigning a customer hands the whole history over untouched.
import { randomUUID } from "node:crypto";
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { emitToUser } from "./realtimeBroadcast.js";
import { pingCustomersChanged } from "./salesSync.service.js";
import { isUuid } from "./rfqValidation.js";
import { BUCKET, str } from "./salesThreads.service.js";

const db = supabaseAdmin || supabase;
const T = "seller_customer_notes";

export const NOTE_MAX = 8000;
export const MAX_FILES = 10;
export const MAX_BYTES = 15 * 1024 * 1024;
export const PAGE = 20;
export const PAGE_MAX = 50;
export const TS_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}(:?\d{2})?)$/;

const ALLOWED_EXT = new Set([
    "jpg", "jpeg", "png", "webp", "gif", "heic",
    "pdf", "doc", "docx", "xls", "xlsx", "csv", "txt", "ppt", "pptx",
    "webm", "ogg", "m4a", "mp3", "wav", "aac",
]);

export async function loadCustomer(sellerId, id) {
    if (!sellerId || !isUuid(id)) return null;
    const { data, error } = await db.from("seller_customers")
        .select("id, seller_id, business_name, gstin, assigned_to, notes_count")
        .eq("id", id).eq("seller_id", sellerId).maybeSingle();
    if (error) throw error;
    return data || null;
}

export function cleanAttachments(list, customerId) {
    if (list == null) return [];
    if (!Array.isArray(list) || list.length > MAX_FILES) return null;
    const out = [];
    for (const a of list) {
        const path = typeof a?.path === "string" ? a.path : "";
        if (!path.startsWith(`customers/${customerId}/`) || path.includes("..") || path.length > 200) return null;
        const w = Math.round(Number(a.width)), h = Math.round(Number(a.height));
        out.push({
            path,
            name: str(a.name, 150) || "file",
            type: str(a.type, 100),
            size: Math.max(0, Math.min(Number(a.size) || 0, MAX_BYTES)),
            ...(Number(a.duration) > 0 ? { duration: Math.min(Math.round(Number(a.duration)), 900) } : {}),
            ...(w > 0 && h > 0 && w <= 30000 && h <= 30000 ? { width: w, height: h } : {}),
        });
    }
    return out;
}

async function hydrate(rows, { actorId, isAdmin }) {
    const paths = [...new Set(rows.flatMap((r) => (r.attachments || []).map((a) => a.path)).filter(Boolean))];
    let urls = new Map();
    if (paths.length) {
        const { data, error } = await db.storage.from(BUCKET).createSignedUrls(paths, 3600);
        if (error) console.error("[customer notes] sign urls failed:", error.message);
        urls = new Map((data || []).map((u) => [u.path, u.signedUrl]));
    }
    return rows.map((r) => ({
        id: r.id, kind: "note", body: r.body || "",
        attachments: (r.attachments || []).map((a) => ({ ...a, url: urls.get(a.path) || null })),
        authorId: r.author_id || null, authorName: r.author_name || "",
        createdAt: r.created_at,
        mine: !!r.author_id && String(r.author_id) === String(actorId),
        canDelete: !!isAdmin || (!!r.author_id && String(r.author_id) === String(actorId)),
    }));
}

export async function listNotes({ customerId, limit, before, beforeId, viewer }) {
    let q = db.from(T).select("*").eq("customer_id", customerId)
        .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
    if (before) {
        q = beforeId
            ? q.or(`created_at.lt.${before},and(created_at.eq.${before},id.lt.${beforeId})`)
            : q.lt("created_at", before);
    }
    const { data, error } = await q;
    if (error) throw error;
    const rows = data || [];
    return { hasOlder: rows.length > limit, entries: await hydrate(rows.slice(0, limit).reverse(), viewer) };
}

const countOf = async (customerId) => {
    const { data } = await db.from("seller_customers").select("notes_count").eq("id", customerId).maybeSingle();
    return Number(data?.notes_count) || 0;
};

export async function createNote({ customer, sellerId, actorId, actorName, body, attachments, viewer }) {
    const { data, error } = await db.from(T).insert({
        seller_id: sellerId, customer_id: customer.id, author_id: actorId, author_name: actorName, body, attachments,
    }).select("*").single();
    if (error) throw error;
    const [entry] = await hydrate([data], viewer);
    return { entry, notesCount: await countOf(customer.id) };
}

export async function deleteNote({ customer, noteId, actorId, isAdmin }) {
    if (!isUuid(noteId)) return { status: 404, message: "Note not found." };
    const { data: row, error } = await db.from(T).select("*").eq("id", noteId).eq("customer_id", customer.id).maybeSingle();
    if (error) throw error;
    if (!row) return { status: 404, message: "Note not found." };
    if (!isAdmin && String(row.author_id) !== String(actorId)) return { status: 403, message: "You can only delete your own notes." };
    const { error: dErr } = await db.from(T).delete().eq("id", row.id);
    if (dErr) throw dErr;
    const paths = (row.attachments || []).map((a) => a.path).filter(Boolean);
    if (paths.length) db.storage.from(BUCKET).remove(paths).catch(() => { /* best effort */ });
    return { ok: true, notesCount: await countOf(customer.id) };
}

export async function signUpload({ customerId, name, size }) {
    const ext = (String(name || "").split(".").pop() || "").toLowerCase();
    if (!name || !ALLOWED_EXT.has(ext)) {
        return { status: 400, message: "This file type isn't supported. Use photos, PDF, Word, Excel, PowerPoint, CSV, text or audio files." };
    }
    if (!(size > 0) || size > MAX_BYTES) return { status: 400, message: "Files can be up to 15 MB." };
    const path = `customers/${customerId}/${randomUUID()}.${ext}`;
    const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
    if (error) throw error;
    return { uploadUrl: data.signedUrl, path };
}

// Tell the people who can see this customer: the assignee, the actor and the company owner.
export function notifyChanged({ customer, actorId, companyId }) {
    try {
        const ids = [...new Set([actorId, customer.assigned_to, companyId].filter(Boolean).map(String))];
        ids.forEach((id) => emitToUser(id, "customerNotes:changed", { customerId: customer.id, at: Date.now() }));
        Promise.resolve(pingCustomersChanged(companyId, ids)).catch(() => { /* best effort */ });
    } catch (e) {
        console.error("[customer notes] notify failed:", e?.message || e);
    }
}