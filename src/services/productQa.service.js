// src/services/productQa.service.js
// Who to tell, and how, when a product question, answer or comment happens.
//
// Recipients (same first rule for both sides):
//   1) the company's ACTIVE order-book dispatchers that have a phone number (all of them)
//   2) otherwise the business phone (seller_profiles.whatsapp_number)
//   3) otherwise the account phone (profiles.phone)
//   4) buyers only, last resort: contact_phone of their default saved address
// A company can be identified by several ids (profiles.id, seller_profiles.id, seller_profiles.user_id), so
// every lookup searches all of them. In-app alerts always go to the id that exists in `profiles`.
// WhatsApp is throttled per thread and side (WA_GAP_MS) so a back-and-forth can't flood anyone.
//
// Who is told what
//   new question                  -> seller (in-app + WhatsApp)
//   seller replies                -> the asker (in-app + WhatsApp); a DIFFERENT buyer whose comment was
//                                    answered gets an in-app alert
//   asker follows up              -> seller (in-app + WhatsApp)
//   another buyer comments        -> seller (in-app + WhatsApp), the asker (in-app only)
import { supabaseAdmin as db } from "../config/supabase.js";
import { notifyUser } from "./notifications.service.js";
import { emitToUser } from "./realtimeBroadcast.js";
import { sendProductQaWhatsApp } from "./whatsapp.service.js";
import { APP_URL } from "./salesThreads.service.js";

const WA_GAP_MS = 5 * 60 * 1000;
const CACHE_MS = 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE = APP_URL || process.env.APP_URL || "";

// The ONE place that sends an in-app notification.
const inApp = (userId, { type, title, body, link }) => notifyUser({ userId, type, title, body, link });

// 10 digits, or a number that already has a country code. Anything else is unusable.
function cleanPhone(v) {
    const d = String(v ?? "").replace(/\D/g, "");
    return d.length >= 10 && d.length <= 15 ? d : null;
}
const tail10 = (p) => p.slice(-10);
const pick = (row, keys) => { for (const k of keys) { const n = String(row?.[k] || "").trim(); if (n) return n; } return ""; };

const cache = new Map();
async function tryQuery(label, fn) {
    try { const r = await fn(); if (r?.error) { console.error(`[product qa] ${label} failed:`, r.error.message); return null; } return r?.data ?? null; }
    catch (e) { console.error(`[product qa] ${label} threw:`, e?.message || e); return null; }
}

// Every id that can identify one company, plus its seller profile row.
async function identity(id) {
    const rows = await tryQuery("seller profile", () => db.from("seller_profiles")
        .select("id, user_id, display_name, whatsapp_number")
        .or(`user_id.eq.${id},id.eq.${id}`).is("deleted_at", null).limit(1));
    const seller = rows?.[0] || null;
    const ids = [...new Set([id, seller?.id, seller?.user_id].filter(Boolean).map(String))];
    return { seller, ids };
}

async function dispatcherContacts(ids) {
    const rows = await tryQuery("dispatchers", () => db.from("order_book_dispatchers")
        .select("name, phone, active").in("company_id", ids));
    const seen = new Set();
    const out = [];
    for (const r of rows || []) {
        if (r.active === false) continue;
        const phone = cleanPhone(r.phone);
        if (!phone || seen.has(tail10(phone))) continue;
        seen.add(tail10(phone));
        out.push({ phone, name: String(r.name || "").trim() });
    }
    return out;
}

async function businessProfileRow(ids) {
    const rows = await tryQuery("business profile", () => db.from("business_profiles")
        .select("display_name, trade_name, legal_name").in("user_id", ids).limit(1));
    return rows?.[0] || null;
}

async function accountProfile(ids) {
    const rows = await tryQuery("account profile", () => db.from("profiles")
        .select("id, name, phone").in("id", ids).limit(1));
    return rows?.[0] || null;
}

async function defaultAddressPhone(companyId) {
    const rows = await tryQuery("default address", () => db.from("buyer_addresses").select("contact_phone")
        .eq("user_id", companyId).order("is_default", { ascending: false }).order("created_at", { ascending: false }).limit(5));
    for (const r of rows || []) { const p = cleanPhone(r.contact_phone); if (p) return p; }
    return null;
}

// -> { name, userId, source: "dispatchers" | "business_profile" | "account" | "address" | null, contacts: [{ phone, name }] }
export async function resolveContacts(companyId, role) {
    if (!UUID_RE.test(String(companyId))) return { name: "", userId: null, source: null, contacts: [] };
    const key = `${role}:${companyId}`;
    const hit = cache.get(key);
    if (hit && hit.exp > Date.now()) return hit.v;

    const { seller, ids } = await identity(companyId);
    const [dispatchers, biz, acct] = await Promise.all([
        dispatcherContacts(ids), businessProfileRow(ids), accountProfile(ids),
    ]);

    const sellerName = pick(seller, ["display_name"]);
    const bizName = pick(biz, ["display_name", "trade_name", "legal_name"]);
    const name = (role === "seller" ? sellerName || bizName : bizName || sellerName)
        || String(acct?.name || "").trim()
        || (role === "seller" ? "the seller" : "A buyer");
    const userId = acct?.id || seller?.user_id || null;   // an id that really exists in profiles

    let v;
    if (dispatchers.length) {
        v = { name, userId, source: "dispatchers", contacts: dispatchers };
    } else {
        const bizPhone = cleanPhone(seller?.whatsapp_number);
        const acctPhone = cleanPhone(acct?.phone);
        if (bizPhone) v = { name, userId, source: "business_profile", contacts: [{ phone: bizPhone, name }] };
        else if (acctPhone) v = { name, userId, source: "account", contacts: [{ phone: acctPhone, name }] };
        else {
            const addr = role === "buyer" ? await defaultAddressPhone(userId || companyId) : null;
            v = addr ? { name, userId, source: "address", contacts: [{ phone: addr, name }] } : { name, userId, source: null, contacts: [] };
        }
    }
    console.log(`[product qa] contacts role=${role} ids=${ids.length} dispatchers=${dispatchers.length} source=${v.source}`);
    if (cache.size > 500) cache.clear();
    cache.set(key, { v, exp: Date.now() + CACHE_MS });
    return v;
}

// ---- WhatsApp fan-out with per-thread throttle ----
async function whatsapp({ q, side, kind, resolved, product, brand, from, preview, link }) {
    const col = side === "seller" ? "seller_wa_at" : "buyer_wa_at";
    const last = q[col] ? Date.parse(q[col]) : 0;
    if (last && Date.now() - last < WA_GAP_MS) return;
    if (!resolved.contacts.length) {
        console.warn(`[product qa] SKIPPED WhatsApp question=${q.id} side=${side}: no phone (dispatchers, business profile, account, address)`);
        return;
    }
    console.log(`[product qa] WhatsApp question=${q.id} side=${side} via ${resolved.source} to ${resolved.contacts.length} contact(s)`);
    for (const c of resolved.contacts) {
        await sendProductQaWhatsApp({ to: c.phone, name: c.name, kind, product, brand, from, preview, link });
    }
    await tryQuery("wa stamp", () => db.from("product_questions").update({ [col]: new Date().toISOString() }).eq("id", q.id));
}

const clip = (s, n = 140) => { const t = String(s || "").replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const sellerLink = (q) => `/sell/questions?open=${q.id}`;
const buyerLink = (q) => `/brand-item/${q.brand_item_id}/sellers?qa=${q.submission_id}&question=${q.id}`;
const productOf = (listing) => listing?.product_name || "a product";
const ping = (ids, q) => [...new Set(ids.filter(Boolean).map(String))].forEach((id) => emitToUser(id, "productQa:changed", { submissionId: q.submission_id, questionId: q.id }));

// A buyer asked a new question.
export async function notifyNewQuestion({ question: q, listing }) {
    ping([q.seller_id, q.buyer_id], q);
    const [seller, buyer] = await Promise.all([resolveContacts(q.seller_id, "seller"), resolveContacts(q.buyer_id, "buyer")]);
    await tryQuery("in-app (new question)", () => inApp(seller.userId || q.seller_id, {
        type: "product_question",
        title: `New question on ${productOf(listing)}`, body: clip(q.body), link: sellerLink(q),
    }));
    await whatsapp({
        q, side: "seller", kind: "question", resolved: seller, product: productOf(listing), brand: listing?.brand_name,
        from: buyer.name, preview: clip(q.body, 200), link: `${BASE}${sellerLink(q)}`,
    });
}

// Someone replied. role = who wrote it ("seller" | "buyer").
//   authorId       = the buyer who wrote it (role "buyer"); may be the asker or another buyer
//   parentAuthorId = the buyer who wrote the message this one answers (only when that was a buyer)
// Replies on a quietly hidden question never alert the seller.
export async function notifyReply({ question: q, listing, reply, role, authorId, parentAuthorId }) {
    ping([q.seller_id, q.buyer_id, authorId, parentAuthorId], q);
    const product = productOf(listing);
    const [seller, asker] = await Promise.all([resolveContacts(q.seller_id, "seller"), resolveContacts(q.buyer_id, "buyer")]);

    if (role === "seller") {
        await tryQuery("in-app (answer)", () => inApp(asker.userId || q.buyer_id, {
            type: "product_answer",
            title: `${seller.name} replied about ${product}`, body: clip(reply.body), link: buyerLink(q),
        }));
        await whatsapp({
            q, side: "buyer", kind: "answer", resolved: asker, product, brand: listing?.brand_name,
            from: seller.name, preview: clip(reply.body, 200), link: `${BASE}${buyerLink(q)}`,
        });
        // Another buyer's comment was answered: tell them in-app (no WhatsApp, so the asker's throttle is untouched).
        if (parentAuthorId && String(parentAuthorId) !== String(q.buyer_id)) {
            const other = await resolveContacts(parentAuthorId, "buyer");
            await tryQuery("in-app (answer to comment)", () => inApp(other.userId || parentAuthorId, {
                type: "product_answer",
                title: `${seller.name} replied to your comment on ${product}`, body: clip(reply.body), link: buyerLink(q),
            }));
        }
        return;
    }

    if (q.is_hidden) return;   // quiet: no alert at all
    const isAsker = !authorId || String(authorId) === String(q.buyer_id);
    const who = isAsker ? asker : await resolveContacts(authorId, "buyer");

    await tryQuery("in-app (buyer message)", () => inApp(seller.userId || q.seller_id, {
        type: "product_question",
        title: isAsker ? `${who.name} replied on ${product}` : `${who.name} commented on ${product}`,
        body: clip(reply.body), link: sellerLink(q),
    }));
    await whatsapp({
        q, side: "seller", kind: isAsker ? "followup" : "comment", resolved: seller, product, brand: listing?.brand_name,
        from: who.name, preview: clip(reply.body, 200), link: `${BASE}${sellerLink(q)}`,
    });
    if (!isAsker) {
        await tryQuery("in-app (comment on your question)", () => inApp(asker.userId || q.buyer_id, {
            type: "product_answer",
            title: `A buyer commented on your question about ${product}`, body: clip(reply.body), link: buyerLink(q),
        }));
    }
}

export const pingQuestion = (q) => ping([q.seller_id, q.buyer_id], q);
export { cleanPhone };