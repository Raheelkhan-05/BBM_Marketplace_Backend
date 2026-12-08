// services/extChannels.service.js — Web Push, Buyer Newsletter, Email Campaign, WhatsApp Broadcast.
// Money and state decisions are SQL (ext_channels_stage5.sql). This file validates input, builds briefs, runs the senders
// (called by the cron endpoint), and notifies people after each commit.
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const webpush = require("web-push");
import { supabase } from "../config/supabase.js";
import { resend } from "../config/mailer.js";
import { getIO } from "../socket/io.js";
import { notifyUser, notifyAdmins } from "./notifications.service.js";
import { notifyIfWalletJustBlocked } from "./walletNotifications.service.js";
import { publicUrl } from "./bannerImages.service.js";
import { ExtError } from "./extServices.service.js";
import { norm, normList, siteUrl, apiUrl, destPath, buyerUnsubToken, emailUnsubToken } from "./promo.service.js";

export const CHANNEL_KEYS = ["web_push", "buyer_newsletter", "whatsapp_broadcast", "email_campaign"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const arr = (v) => (Array.isArray(v) ? v : []);
const bad = (m, code = "INVALID_BRIEF") => new ExtError(400, m, code);
const assertUuid = (id, what = "order") => { if (!UUID_RE.test(String(id || ""))) throw new ExtError(400, `Invalid ${what}.`, "BAD_REQUEST"); };
const inr = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const istToday = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const addDays = (key, n) => new Date(Date.parse(`${key}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const inWindowNow = () => { const h = new Date(Date.now() + 19800000).getUTCHours(); return h >= 9 && h < 21; };
async function mapLimit(items, limit, fn) {
    const out = new Array(items.length); let i = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
    return out;
}

const RPC_ERRORS = {
    SERVICE_UNAVAILABLE: [404, "This service isn't available right now."],
    INVALID_QTY: [400, "That quantity isn't allowed for this package."],
    CAPACITY_FULL: [409, "Our team is fully booked right now, so we can't take new orders yet."],
    TERMS_CHANGED: [409, "The terms were updated. Please read and accept them again."],
    INVALID_BRIEF: [400, "Please check your brief and try again."],
    PRODUCT_NOT_ELIGIBLE: [400, "Choose one of your live products that has a good picture."],
    RESTRICTED_BLOCKED: [422, "We can't promote this kind of product or offer."],
    ISSUE_NOT_FOUND: [404, "That newsletter issue was not found."],
    ISSUE_CLOSED: [409, "That newsletter issue is closed for new slots. Please choose another."],
    ISSUE_FULL: [409, "All the slots in that issue were just taken. Please choose another."],
    LIST_INVALID: [400, "Your contact list could not be used. Please upload it again."],
    LIST_TOO_BIG: [400, "Your list is bigger than this package allows. Choose a bigger package."],
    INVALID_TRANSITION: [409, "This step isn't allowed for the order right now."],
    INVALID_MESSAGE: [400, "Check the text lengths and try again."],
    NO_READY_SLOTS: [409, "No newsletter slot is ready. A slot's order must be at the Campaign setup stage."],
    ORDER_NOT_FOUND: [404, "Order not found."],
    REASON_REQUIRED: [400, "Please give a reason (at least 5 characters)."],
    INVALID_REFUND: [400, "That amount isn't allowed."],
    BAD_REQUEST: [400, "Invalid request."],
};
function rpcFail(error, label) {
    const [code, arg] = String(error?.message || "").trim().split(":");
    if (code === "INSUFFICIENT_CREDITS") { const s = Math.ceil(Number(arg) || 0); throw new ExtError(402, `You need ${inr(s)} more credits to buy this.`, code, { shortfall: s }); }
    if (code === "PRICE_CHANGED") throw new ExtError(409, "The price changed. Please review the new price.", code, { currentTotal: Number(arg) });
    if (error?.code === "23514" || error?.code === "23505") throw new ExtError(409, "That could not be saved. Please check the values.", "BAD_REQUEST");
    const m = RPC_ERRORS[code];
    if (m) throw new ExtError(m[0], m[1], code);
    console.error(`[channels] ${label} failed:`, error?.message || error);
    const dev = process.env.NODE_ENV !== "production" ? ` [${label}: ${error?.message || error}]` : "";
    throw new ExtError(500, `Something went wrong. Please try again.${dev}`, "EXT_ERROR");
}
async function call(fn, args, label = fn) { const { data, error } = await supabase.rpc(fn, args); if (error) rpcFail(error, label); return data; }

/* ---------------- notifications ---------------- */
async function sellerUser(sellerId) { const { data } = await supabase.from("seller_profiles").select("user_id").eq("id", sellerId).maybeSingle(); return data?.user_id || null; }
async function tellSeller(sellerId, orderId, { title, body, type = "ext_order_status" }) {
    try {
        const userId = await sellerUser(sellerId);
        if (!userId) return;
        await notifyUser({ userId, type, title, body, link: `/sell/ads?tab=external&order=${orderId}` });
        try { getIO().to(`user:${userId}`).emit("ext_order_changed", { t: Date.now() }); } catch { /* sockets optional */ }
    } catch (e) { console.error("[channels] seller notify failed:", e?.message || e); }
}
async function tellOps(orderId, { title, body }, assignedTo) {
    try {
        const link = `/ads?tab=external&order=${orderId}`;
        if (assignedTo) await notifyUser({ userId: assignedTo, type: "ext_order", title, body, link });
        else await notifyAdmins({ type: "ext_order", title, body, link });
    } catch (e) { console.error("[channels] ops notify failed:", e?.message || e); }
}

/* ====================================================================== seller: contact lists */

const EMAIL_RE = /^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i;
const MAX_LIST = 5000;
function phoneOf(s) {
    let d = String(s).replace(/\D/g, "");
    if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
    if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
    return d.length === 10 && /^[6-9]/.test(d) ? `91${d}` : null;
}
export function parseContacts(text, channel) {
    const seen = new Set(), rows = [];
    let total = 0, dup = 0, invalid = 0;
    for (const raw of String(text || "").split(/\r?\n/).slice(0, 15000)) {
        const line = raw.trim();
        if (!line || /^(name|email|e-mail|phone|mobile|contact)\b/i.test(line)) continue;
        total += 1;
        const parts = line.split(/[,;\t|]/).map((p) => p.trim()).filter(Boolean);
        let id = null, name = null;
        if (channel === "email") {
            const e = parts.find((p) => EMAIL_RE.test(p) && p.length <= 254);
            id = e ? e.toLowerCase() : null;
            name = parts.find((p) => p !== e && !/^[\d\s+()-]+$/.test(p) && !p.includes("@")) || null;
        } else {
            for (const p of parts) { const ph = phoneOf(p); if (ph) { id = ph; break; } }
            name = parts.find((p) => !/^[\d\s+()-]+$/.test(p)) || null;
        }
        if (!id) { invalid += 1; continue; }
        if (seen.has(id)) { dup += 1; continue; }
        seen.add(id);
        rows.push(channel === "email" ? { n: name ? name.slice(0, 80) : null, e: id, p: null } : { n: name ? name.slice(0, 80) : null, e: null, p: id });
    }
    return { rows, total, dup, invalid };
}
const mask = (r) => (r.e ? r.e.replace(/^(.{2}).*(@.*)$/, "$1•••$2") : `${String(r.p).slice(0, 4)}••••${String(r.p).slice(-2)}`);

export const CONSENT_TEXT = "I declare that every person on this list has agreed to receive messages from my business, and that I am allowed to share these details with BBM for this campaign. I understand BBM will add an unsubscribe or stop option and delete the list when the campaign ends.";

export async function createStaging({ sellerId, channel, text, consent }) {
    if (!["email", "whatsapp"].includes(channel)) throw bad("Invalid channel.", "BAD_REQUEST");
    if (consent !== true) throw new ExtError(400, "Please accept the consent declaration first.", "CONSENT_REQUIRED");
    const p = parseContacts(text, channel);
    if (!p.rows.length) throw bad(channel === "email" ? "We found no valid email addresses. Use one contact per line, for example: Ravi, ravi@shop.com" : "We found no valid Indian mobile numbers. Use one contact per line, for example: Ravi, 98765 43210");
    if (p.rows.length > MAX_LIST) throw bad(`Your list has more than ${MAX_LIST.toLocaleString("en-IN")} contacts. Please split it.`, "LIST_TOO_BIG");

    // remove anyone who already asked not to be contacted
    const ids = p.rows.map((r) => r.e || r.p), blocked = new Set();
    for (let i = 0; i < ids.length; i += 200) {
        const { data } = await supabase.from("promo_suppressions").select("identifier").in("identifier", ids.slice(i, i + 200));
        for (const r of data || []) blocked.add(r.identifier);
    }
    const rows = p.rows.filter((r) => !blocked.has(r.e || r.p));
    if (!rows.length) throw bad("Everyone on this list has asked not to be contacted.");

    supabase.from("ext_contact_staging").delete().lt("created_at", new Date(Date.now() - 86400000).toISOString()).is("used_order", null).then(() => { }, () => { });
    const { data, error } = await supabase.from("ext_contact_staging").insert({
        seller_id: sellerId, channel, contacts: rows, total: p.total, valid: rows.length, dup: p.dup, invalid: p.invalid,
        suppressed: p.rows.length - rows.length, consent: true, consent_text: CONSENT_TEXT, consent_at: new Date().toISOString(),
    }).select("id, total, valid, dup, invalid, suppressed").single();
    if (error) rpcFail(error, "createStaging");
    return { id: data.id, total: data.total, valid: data.valid, dup: data.dup, invalid: data.invalid, suppressed: data.suppressed, sample: rows.slice(0, 3).map(mask) };
}

/* ====================================================================== seller: audience, issues */

let audCache = { at: 0, data: null };
export async function audienceOptions() {
    if (audCache.data && Date.now() - audCache.at < 60000) return audCache.data;
    const data = await call("ext_push_audience_options", {}, "audience");
    audCache = { at: Date.now(), data };
    return data;
}
export async function reach({ cities, categories }) {
    return call("ext_push_reach", { p_cities: normList(cities, 10), p_categories: normList(categories, 10) }, "reach");
}
export async function openIssues() {
    const { data, error } = await supabase.from("ext_newsletter_issues")
        .select("id, issue_date, slots, taken:ext_newsletter_slots(count)")
        .eq("status", "open").gte("issue_date", addDays(istToday(), 3)).order("issue_date").limit(12);
    if (error) rpcFail(error, "openIssues");
    return (data || []).map((i) => ({ id: i.id, date: i.issue_date, slots: i.slots, free: Math.max(0, i.slots - (i.taken?.[0]?.count || 0)) }));
}

/* ====================================================================== seller: brief + purchase */

export async function isChannelOption(optionId) {
    if (!UUID_RE.test(String(optionId || ""))) return false;
    const { data } = await supabase.from("ext_options").select("service:ext_services(key)").eq("id", optionId).maybeSingle();
    return CHANNEL_KEYS.includes(data?.service?.key);
}

async function loadStaging(sellerId, id, channel) {
    if (!UUID_RE.test(String(id || ""))) throw bad("Upload your contact list first.");
    const { data } = await supabase.from("ext_contact_staging").select("id, channel, valid, used_order, created_at").eq("id", id).eq("seller_id", sellerId).maybeSingle();
    if (!data || data.channel !== channel || data.used_order || new Date(data.created_at).getTime() < Date.now() - 86400000) {
        throw new ExtError(400, "Your contact list expired. Please upload it again.", "LIST_INVALID");
    }
    return data;
}

async function buildChannelBrief({ sellerId, option, service, qty, input }) {
    const b = input || {}, ch = b.channel || {};
    const contact = String(b.contact || "").replace(/[^\d+()\- ]/g, "").trim();
    if (!/^[\d+()\- ]{8,20}$/.test(contact)) throw bad("Enter a phone number where our team can reach you.");
    const { data: seller } = await supabase.from("seller_profiles").select("display_name, shop_slug").eq("id", sellerId).maybeSingle();
    if (!seller) throw bad("Your shop was not found.");

    const out = { contact, notes: clean(b.notes, 500) || null, goal: service.key };
    if (service.needs !== "none") {
        if (b.target === "product") {
            const id = String(b.submissionId || "");
            if (!UUID_RE.test(id)) throw bad("Choose one of your products to promote.");
            const { data: sub } = await supabase.from("seller_product_submissions").select("id, generic_product_brand_id").eq("id", id).eq("seller_id", sellerId).maybeSingle();
            if (!sub) throw bad("That product isn't yours.");
            const { data: item } = await supabase.from("hs_generic_product_brands").select("name, brand_name").eq("id", sub.generic_product_brand_id).maybeSingle();
            Object.assign(out, { target: "product", submission_id: sub.id, promote_name: item?.name || "Your product", brand_name: item?.brand_name || null, shop_slug: seller.shop_slug || null });
        } else {
            if (!seller.shop_slug) throw bad("Your shop link isn't set up yet.");
            Object.assign(out, { target: "shop", promote_name: seller.display_name || "Your shop", shop_slug: seller.shop_slug });
        }
    } else {
        out.promote_name = seller.display_name || "Your shop";
    }
    const prefix = publicUrl(`ext/${sellerId}/`);
    out.images = arr(b.images).filter((u) => typeof u === "string" && u.startsWith(prefix)).slice(0, 5);

    // out.offer is the text the restricted-word check reads, so it holds everything the buyers will see
    if (service.key === "web_push") {
        const title = clean(ch.title, 50), body = clean(ch.body, 120);
        if (title.length < 3 || body.length < 5) throw bad("Write a title (at least 3 letters) and a message (at least 5 letters).");
        const cities = normList(ch.cities, 10), categories = normList(ch.categories, 10);
        const r = await reach({ cities, categories });
        if (!Number(r.matched)) throw bad("No buyers match this city and category yet. Choose a wider audience.");
        out.channel = { title, body, cities, categories, timing: ["asap", "morning", "afternoon", "evening"].includes(ch.timing) ? ch.timing : "asap" };
        out.reach_estimate = r; out.offer = `${title}. ${body}`; out.category_names = categories;
    } else if (service.key === "buyer_newsletter") {
        const headline = clean(ch.headline, 60), blurb = clean(ch.blurb, 200);
        if (headline.length < 5 || blurb.length < 10) throw bad("Write a headline (at least 5 letters) and a short text (at least 10 letters).");
        if (!UUID_RE.test(String(ch.issueId || ""))) throw bad("Choose the newsletter issue.");
        out.channel = { issue_id: ch.issueId, headline, blurb, image_url: out.images[0] || null };
        out.offer = `${headline}. ${blurb}`;
    } else if (service.key === "email_campaign") {
        const subject = clean(ch.subject, 80), preheader = clean(ch.preheader, 100), body = String(ch.emailBody || "").replace(/\r/g, "").trim().slice(0, 1500);
        if (subject.length < 5 || body.length < 20) throw bad("Write a subject (at least 5 letters) and a message (at least 20 letters).");
        const st = await loadStaging(sellerId, ch.stagingId, "email");
        out.channel = { staging_id: st.id, subject, preheader, body, cta_label: clean(ch.ctaLabel, 24) || "View on BBM", contacts: st.valid };
        out.offer = `${subject}. ${body}`;
    } else if (service.key === "whatsapp_broadcast") {
        const offer = clean(ch.waOffer, 150);
        if (offer.length < 10) throw bad("Write your offer in one short line (at least 10 letters).");
        const st = await loadStaging(sellerId, ch.stagingId, "whatsapp");
        if (st.valid > qty) throw new ExtError(400, `Your list has ${st.valid} contacts. Choose at least ${st.valid} messages.`, "LIST_TOO_BIG");
        out.channel = { staging_id: st.id, offer, contacts: st.valid };
        out.offer = offer; out.notes = out.notes || offer;
    }
    return out;
}

export async function purchaseChannel({ sellerId, userId, optionId, qty, expectedTotal, brief, termsVersion, idempotencyKey, quoteFn }) {
    if (!/^[\w-]{8,80}$/.test(String(idempotencyKey || ""))) throw new ExtError(400, "Missing request id. Please try again.", "BAD_REQUEST");
    const total = Number(expectedTotal), n = Number(qty);
    if (!Number.isFinite(total) || total < 0) throw new ExtError(400, "Missing the price you confirmed.", "BAD_REQUEST");
    if (!Number.isInteger(n)) throw new ExtError(400, RPC_ERRORS.INVALID_QTY[1], "INVALID_QTY");

    const { data: option } = await supabase.from("ext_options").select("id, is_active, service:ext_services(id, key, needs, is_active)").eq("id", optionId).maybeSingle();
    if (!option?.is_active || !option.service?.is_active) throw new ExtError(404, RPC_ERRORS.SERVICE_UNAVAILABLE[1], "SERVICE_UNAVAILABLE");

    const normalized = await buildChannelBrief({ sellerId, option, service: option.service, qty: n, input: brief });
    const { data, error } = await supabase.rpc("ext_purchase", {
        p_seller: sellerId, p_option: optionId, p_qty: n, p_expected_total: total, p_brief: normalized,
        p_terms: String(termsVersion || ""), p_idem: idempotencyKey, p_renew_of: null,
    });
    if (error) {
        if (String(error.message || "").startsWith("PRICE_CHANGED")) {
            const fresh = await quoteFn({ sellerId, optionId, qty: n }).catch(() => null);
            try { rpcFail(error, "purchase"); } catch (e) { if (e instanceof ExtError) e.details = { ...e.details, quote: fresh }; throw e; }
        }
        rpcFail(error, "purchase");
    }
    if (!data?.replayed) {
        notifyUser({
            userId, type: "ext_order_paid", title: "Order placed",
            body: `${data.service} · ${data.option}: ${inr(data.amount)} was taken from your credits. Our team will contact you soon.`,
            link: `/sell/ads?tab=external&order=${data.order_id}`
        }).catch(() => { });
        tellOps(data.order_id, { title: `New order ${data.order_no}`, body: `${data.service} · ${data.option} (${inr(data.amount)})${data.needs_review ? ". Flagged: check restricted words." : ""}` }, data.assigned_to || null);
        notifyIfWalletJustBlocked({ sellerId, sellerUserId: userId }).catch(() => { });
        try { getIO().to(`user:${userId}`).emit("ext_order_changed", { t: Date.now() }); } catch { /* sockets optional */ }
    }
    return data;
}

/* ====================================================================== message building (email, newsletter) */

const FROM = () => process.env.SMTP_FROM;
const COMPANY = "Brand Brigade Marketing Pvt Ltd";

function shell({ preheader, inner, footer }) {
    return `<!doctype html><html><body style="margin:0;padding:0;background:#f4f6f7;font-family:Arial,Helvetica,sans-serif;color:#141b22">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader || "")}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f7"><tr><td align="center" style="padding:20px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="padding:14px 22px;background:#0b5563;color:#ffffff;font-size:15px;font-weight:bold">BBM Marketplace</td></tr>
<tr><td style="padding:22px">${inner}</td></tr>
<tr><td style="padding:16px 22px;background:#f4f6f7;color:#5b6672;font-size:12px;line-height:1.5">${footer}</td></tr>
</table></td></tr></table></body></html>`;
}
const paragraphs = (t) => String(t).split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px;font-size:15px;line-height:1.6">${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
const button = (label, url) => `<a href="${esc(url)}" style="display:inline-block;background:#de3207;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:12px 22px;border-radius:10px">${esc(label)}</a>`;

function campaignEmail({ shop, phone, mail, token, email }) {
    const unsub = apiUrl(`/api/promo/u/${emailUnsubToken(email)}`);
    return {
        unsub,
        html: shell({
            preheader: mail.preheader,
            inner: `<h1 style="margin:0 0 14px;font-size:20px;line-height:1.3">${esc(mail.subject)}</h1>${paragraphs(mail.body)}<p style="margin:18px 0 0">${button(mail.cta_label || "View on BBM", apiUrl(`/api/promo/e/${token}`))}</p>`,
            footer: `You are receiving this because ${esc(shop)} believes you agreed to hear from them. Sent by ${COMPANY} on behalf of ${esc(shop)}.${phone ? ` Questions? Call ${esc(phone)}.` : ""}<br><a href="${esc(unsub)}" style="color:#5b6672">Unsubscribe</a>`,
        }),
    };
}
function newsletterEmail({ intro, slots, userId }) {
    const unsub = apiUrl(`/api/promo/u/${buyerUnsubToken(userId)}`);
    const cards = slots.map((s) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;border:1px solid #e3e8ea;border-radius:12px;overflow:hidden">
${s.image_url ? `<tr><td><img src="${esc(s.image_url)}" alt="" width="516" style="display:block;width:100%;height:auto"></td></tr>` : ""}
<tr><td style="padding:14px 16px"><div style="font-size:11px;color:#5b6672;font-weight:bold;text-transform:uppercase;letter-spacing:.05em">${esc(s.shop)}</div>
<div style="margin:4px 0 6px;font-size:17px;font-weight:bold">${esc(s.headline)}</div>
<div style="margin:0 0 12px;font-size:14px;line-height:1.5;color:#34414a">${esc(s.blurb)}</div>
${button("See it on BBM", apiUrl(`/api/promo/n/${s.token}`))}</td></tr></table>`).join("");
    return {
        unsub,
        html: shell({
            preheader: intro,
            inner: `${intro ? paragraphs(intro) : ""}${cards}`,
            footer: `You are receiving the BBM Buyer Newsletter because you have a BBM account. Sent by ${COMPANY}. Offers are from the shops shown.<br><a href="${esc(unsub)}" style="color:#5b6672">Unsubscribe from promotional emails</a>`,
        }),
    };
}

async function sendEmails(payloads) {
    if (!FROM()) throw new Error("SMTP_FROM is not set");
    const withFrom = payloads.map((p) => ({ from: FROM(), ...p }));
    if (typeof resend.batch?.send === "function") {
        try {
            const r = await resend.batch.send(withFrom);
            if (!r?.error) return withFrom.map(() => ({ ok: true }));
        } catch (e) { return withFrom.map(() => ({ ok: false, error: e?.message || "send failed" })); }
    }
    const out = [];
    for (const p of withFrom) {          // slow path: Resend allows about 2 requests a second
        try { const r = await resend.emails.send(p); out.push(r?.error ? { ok: false, error: r.error.message } : { ok: true }); }
        catch (e) { out.push({ ok: false, error: e?.message || "send failed" }); }
        await sleep(550);
    }
    return out;
}
const headersFor = (unsub) => ({ "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });

/* ====================================================================== web push sender */

let vapidReady = false;
function initPush() {
    if (vapidReady) return true;
    const pub = process.env.WEBPUSH_PUBLIC_KEY, priv = process.env.WEBPUSH_PRIVATE_KEY;
    if (!pub || !priv) return false;
    webpush.setVapidDetails(process.env.WEBPUSH_SUBJECT || "mailto:support@bbm.business", pub, priv);
    vapidReady = true;
    return true;
}
async function pushToUser(userId, payload) {
    const { data: subs } = await supabase.from("push_subscriptions").select("id, endpoint, p256dh, auth").eq("user_id", userId).is("disabled_at", null);
    if (!subs?.length) return { ok: false, error: "no device" };
    let ok = false, error = null; const dead = [];
    for (const s of subs) {
        try {
            await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 6 * 3600, urgency: "normal" });
            ok = true;
        } catch (e) {
            console.error("[push] send failed:", e?.statusCode, e?.body || e?.message);
            if (e?.statusCode === 404 || e?.statusCode === 410) dead.push(s.id);
            else error = `${e?.statusCode || ""} ${String(e?.body || e?.message || "push failed").slice(0, 160)}`.trim();
        }
    }
    if (dead.length) await supabase.from("push_subscriptions").update({ disabled_at: new Date().toISOString() }).in("id", dead);
    return { ok, error: ok ? null : error || "device expired" };
}

const report = ({ reach: r = 0, clicks = 0, label = "clicks", summary, recommendation }) => ({
    reach: r, clicks, chats: 0, visits: clicks, results: clicks, result_label: label, spend: 0, cost_per_result: null, summary, recommendation,
});
const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : 0);

async function pushCycle(deadline) {
    const r = { started: 0, claimed: 0, finished: 0 };
    const s = await supabase.rpc("ext_push_start_due");
    if (s.error) console.error("[channels] push start failed:", s.error.message); else r.started = s.data?.length || 0;

    if (initPush()) {
        while (Date.now() < deadline) {
            const { data: batch, error } = await supabase.rpc("ext_push_claim", { p_limit: 100 });
            if (error) { console.error("[channels] push claim failed:", error.message); break; }
            if (!batch?.length) break;
            r.claimed += batch.length;
            await mapLimit(batch, 20, async (d) => {
                const res = await pushToUser(d.out_user, { title: d.out_title, body: d.out_body, url: apiUrl(`/api/promo/c/${d.out_token}`), tag: `promo-${d.out_campaign}` });
                await supabase.rpc("ext_push_mark", { p_delivery: d.out_delivery, p_ok: res.ok, p_error: res.error });
            });
        }
    }
    const f = await supabase.rpc("ext_push_finish");
    if (f.error) { console.error("[channels] push finish failed:", f.error.message); return r; }
    for (const x of f.data || []) { await finishPush(x).catch((e) => console.error("[channels] finishPush failed:", e?.message || e)); r.finished += 1; }
    return r;
}
async function finishPush({ campaign_id, order_id }) {
    const { data: c } = await supabase.from("ext_push_campaigns").select("*").eq("id", campaign_id).maybeSingle();
    const { data: o } = await supabase.from("ext_orders").select("seller_id, assigned_to, order_no").eq("id", order_id).maybeSingle();
    if (!c || !o) return;
    const rate = pct(c.clicked, c.sent);
    const summary = `Your notification was sent to ${c.sent} buyers' devices${c.inapp ? ` and shown in the BBM Console for ${c.inapp} buyers` : ""}. ${c.clicked} buyers tapped it${c.sent ? ` (${rate}% of those who got it)` : ""}.` +
        `${c.skipped_cap ? ` ${c.skipped_cap} buyers were not sent the push because they had reached their limit of promotional notifications (1 a day, 3 a week) or had turned them off.` : ""}` +
        `${c.failed ? ` ${c.failed} devices could not be reached.` : ""}`;
    const recommendation = rate < 2 && c.sent > 0
        ? "Try a shorter first line with a clear offer or deadline, and test a different send time."
        : "Good response. Run it again with a fresh offer while buyers still remember you.";
    await call("ext_channel_complete", { p_order: order_id, p_admin: null, p_spend: 0, p_report: report({ reach: c.sent, clicks: c.clicked, label: "taps", summary, recommendation }) }, "finishPush");
    await tellSeller(o.seller_id, order_id, { title: "Your push notification went out", body: `${c.sent} buyers received it and ${c.clicked} tapped it. Your report is coming.` });
    await tellOps(order_id, { title: `Push finished: ${o.order_no}`, body: "Review the report and send it to the seller." }, o.assigned_to);
}

/* ====================================================================== email campaign sender */

async function mailCycle(deadline) {
    const r = { started: 0, claimed: 0, finished: 0 };
    const s = await supabase.rpc("ext_mail_start_due");
    if (s.error) console.error("[channels] mail start failed:", s.error.message); else r.started = s.data?.length || 0;

    const ctx = new Map();
    const orderCtx = async (orderId) => {
        if (ctx.has(orderId)) return ctx.get(orderId);
        const { data: o } = await supabase.from("ext_orders").select("brief, seller:seller_profiles(display_name)").eq("id", orderId).maybeSingle();
        const v = { shop: o?.seller?.display_name || "A BBM seller", phone: o?.brief?.contact || "" };
        ctx.set(orderId, v); return v;
    };
    while (Date.now() < deadline) {
        const { data: batch, error } = await supabase.rpc("ext_mail_claim", { p_limit: 100 });
        if (error) { console.error("[channels] mail claim failed:", error.message); break; }
        if (!batch?.length) break;
        r.claimed += batch.length;
        const payloads = [];
        for (const d of batch) {
            const c = await orderCtx(d.out_order);
            const m = campaignEmail({
                shop: c.shop, phone: c.phone, token: d.out_token, email: d.out_email,
                mail: { subject: d.out_subject, preheader: d.out_preheader, body: d.out_body, cta_label: d.out_cta }
            });
            payloads.push({ to: d.out_email, subject: d.out_subject, html: m.html, headers: headersFor(m.unsub) });
        }
        let results;
        try { results = await sendEmails(payloads); } catch (e) { results = payloads.map(() => ({ ok: false, error: e?.message })); }
        const okIds = [], badIds = [];
        batch.forEach((d, i) => (results[i]?.ok ? okIds : badIds).push(d.out_contact));
        if (okIds.length) await supabase.rpc("ext_mail_mark", { p_ids: okIds, p_status: "sent", p_error: null });
        if (badIds.length) await supabase.rpc("ext_mail_mark", { p_ids: badIds, p_status: "failed", p_error: results.find((x) => !x.ok)?.error || "send failed" });
    }
    const f = await supabase.rpc("ext_mail_finish");
    if (f.error) { console.error("[channels] mail finish failed:", f.error.message); return r; }
    for (const x of f.data || []) { await finishMail(x).catch((e) => console.error("[channels] finishMail failed:", e?.message || e)); r.finished += 1; }
    return r;
}
async function finishMail({ campaign_id, order_id }) {
    const { data: c } = await supabase.from("ext_mail_campaigns").select("*").eq("id", campaign_id).maybeSingle();
    const { data: o } = await supabase.from("ext_orders").select("seller_id, assigned_to, order_no").eq("id", order_id).maybeSingle();
    if (!c || !o) return;
    const rate = pct(c.clicked, c.sent);
    const summary = `Your email was sent to ${c.sent} people. ${c.clicked} clicked the button (${rate}%). Clicks are counted until the campaign closed.` +
        `${c.suppressed ? ` ${c.suppressed} contacts were skipped because they had asked not to be contacted.` : ""}${c.failed ? ` ${c.failed} emails could not be delivered.` : ""} Your contact list has now been deleted.`;
    const recommendation = rate < 3 && c.sent > 0
        ? "Try a clearer subject line and one clear offer in the first two lines. Test a different day for your next email."
        : "Good response. Send your next offer to the same list within a few weeks.";
    await call("ext_channel_complete", { p_order: order_id, p_admin: null, p_spend: 0, p_report: report({ reach: c.sent, clicks: c.clicked, label: "clicks", summary, recommendation }) }, "finishMail");
    await tellSeller(o.seller_id, order_id, { title: "Your email campaign went out", body: `${c.sent} people received it and ${c.clicked} clicked. Your list was deleted.` });
    await tellOps(order_id, { title: `Email finished: ${o.order_no}`, body: "Review the report and send it to the seller." }, o.assigned_to);
}

/* ====================================================================== newsletter sender */

async function includedSlots(issueId) {
    const { data } = await supabase.from("ext_newsletter_slots")
        .select("id, slot_no, headline, blurb, image_url, token, clicks, order_id, order:ext_orders(id, seller_id, assigned_to, order_no, status, seller:seller_profiles(display_name))")
        .eq("issue_id", issueId).eq("included", true).order("slot_no");
    return (data || []).map((s) => ({ ...s, shop: s.order?.seller?.display_name || "A BBM seller" }));
}

async function newsCycle(deadline) {
    const r = { sent: 0, issues: 0, finalized: 0 };
    const { data: issues } = await supabase.from("ext_newsletter_issues").select("*").eq("status", "sending").lte("send_at", new Date().toISOString()).order("send_at").limit(2);
    for (const iss of issues || []) {
        if (!inWindowNow() || Date.now() > deadline) break;
        r.issues += 1;
        r.sent += await newsStep(iss, deadline).catch((e) => { console.error("[channels] newsStep failed:", e?.message || e); return 0; });
    }
    const { data: due } = await supabase.from("ext_newsletter_issues").select("*").eq("status", "sent").is("finalized_at", null)
        .lte("finished_at", new Date(Date.now() - 72 * 3600000).toISOString()).limit(3);
    for (const iss of due || []) { await finalizeIssue(iss).catch((e) => console.error("[channels] finalize failed:", e?.message || e)); r.finalized += 1; }
    return r;
}

async function newsStep(iss, deadline) {
    const slots = await includedSlots(iss.id);
    if (!slots.length) { await supabase.from("ext_newsletter_issues").update({ status: "sent", finished_at: new Date().toISOString() }).eq("id", iss.id); return 0; }
    let cursor = iss.cursor_id || null, sentTotal = 0;
    while (Date.now() < deadline && inWindowNow()) {
        let q = supabase.from("profiles").select("id, email").neq("role", "admin").not("email", "is", null).order("id").limit(100);
        if (cursor) q = q.gt("id", cursor);
        const { data: page, error } = await q;
        if (error) throw error;
        if (!page?.length) { await finishIssue(iss, slots); return sentTotal; }

        const last = page[page.length - 1].id;     // take the page first, so two workers never send the same one
        let cas = supabase.from("ext_newsletter_issues").update({ cursor_id: last }).eq("id", iss.id).eq("status", "sending");
        cas = cursor ? cas.eq("cursor_id", cursor) : cas.is("cursor_id", null);
        const { data: won } = await cas.select("id");
        if (!won?.length) return sentTotal;
        cursor = last;

        const [off, supp] = await Promise.all([
            supabase.from("buyer_promo_profiles").select("user_id").in("user_id", page.map((p) => p.id)).eq("email_enabled", false),
            supabase.from("promo_suppressions").select("identifier").in("identifier", page.map((p) => String(p.email).toLowerCase())),
        ]);
        const skipIds = new Set((off.data || []).map((x) => x.user_id)), skipMail = new Set((supp.data || []).map((x) => x.identifier));
        const to = page.filter((p) => EMAIL_RE.test(p.email) && !skipIds.has(p.id) && !skipMail.has(String(p.email).toLowerCase()));
        if (!to.length) continue;
        const payloads = to.map((p) => { const m = newsletterEmail({ intro: iss.intro, slots, userId: p.id }); return { to: p.email, subject: iss.subject, html: m.html, headers: headersFor(m.unsub) }; });
        let results;
        try { results = await sendEmails(payloads); } catch (e) { results = payloads.map(() => ({ ok: false })); }
        const ok = results.filter((x) => x.ok).length;
        await supabase.rpc("ext_news_add", { p_issue: iss.id, p_sent: ok, p_failed: results.length - ok });
        sentTotal += ok;
    }
    return sentTotal;
}
async function finishIssue(iss, slots) {
    const { error } = await supabase.from("ext_newsletter_issues").update({ status: "sent", finished_at: new Date().toISOString() }).eq("id", iss.id).eq("status", "sending");
    if (error) return;
    for (const s of slots) {
        if (!s.order) continue;
        await tellSeller(s.order.seller_id, s.order.id, { title: "Your newsletter slot went out", body: "Your offer was sent to our buyers. We will send your results in 3 days." });
    }
}
async function finalizeIssue(iss) {
    const slots = await includedSlots(iss.id);
    for (const s of slots) {
        if (s.order?.status !== "live") continue;
        const rate = pct(s.clicks, iss.sent);
        const summary = `Your offer was in the BBM Buyer Newsletter sent to ${iss.sent} buyers. ${s.clicks} clicked it${iss.sent ? ` (${rate}%)` : ""}. Clicks are counted for 3 days after sending.`;
        const recommendation = rate < 1 && iss.sent > 0
            ? "Try a more specific headline with one clear offer, and book the next issue with a fresh picture."
            : "Good response. Book the next issue to stay in front of the same buyers.";
        try {
            await call("ext_channel_complete", { p_order: s.order.id, p_admin: null, p_spend: 0, p_report: report({ reach: iss.sent, clicks: s.clicks, label: "clicks", summary, recommendation }) }, "finalizeIssue");
            await tellSeller(s.order.seller_id, s.order.id, { title: "Your newsletter results are ready", body: `${s.clicks} buyers clicked your offer.` });
            await tellOps(s.order.id, { title: `Newsletter finished: ${s.order.order_no}`, body: "Review the report and send it to the seller." }, s.order.assigned_to);
        } catch (e) { console.error("[channels] slot complete failed:", e?.message || e); }
    }
    await supabase.from("ext_newsletter_issues").update({ finalized_at: new Date().toISOString() }).eq("id", iss.id);
}

/* ====================================================================== cron entry */

let running = false;
export async function runChannelSweep({ budgetMs = 40000 } = {}) {
    if (running) return { skipped: true };
    running = true;
    const deadline = Date.now() + budgetMs, out = {};
    try {
        for (const [k, fn] of [["push", pushCycle], ["mail", mailCycle], ["news", newsCycle]]) {
            try { out[k] = await fn(deadline); } catch (e) { console.error(`[channels] ${k} cycle failed:`, e?.message || e); out[k] = { error: true }; }
        }
        supabase.from("ext_contact_staging").delete().lt("created_at", new Date(Date.now() - 86400000).toISOString()).is("used_order", null).then(() => { }, () => { });
    } finally { running = false; }
    return out;
}

/* ====================================================================== admin */

export async function adminOverview() {
    const [orders, audience, issues, opts] = await Promise.all([
        supabase.from("ext_orders")
            .select("id, order_no, service_key, service_name, option_name, status, qty, amount, ad_budget, brief, assigned_to, created_at, seller:seller_profiles(id, display_name), option:ext_options(estimates, unit_budget)")
            .in("service_key", ["web_push", "email_campaign", "whatsapp_broadcast"]).in("status", ["compliance_check", "campaign_setup", "live", "on_hold"]).order("created_at"),
        audienceOptions().catch(() => null),
        supabase.from("ext_newsletter_issues")
            .select("*, slots:ext_newsletter_slots(id, slot_no, headline, blurb, image_url, included, clicks, order:ext_orders(id, order_no, status, seller:seller_profiles(display_name)))")
            .order("issue_date", { ascending: false }).limit(30),
        supabase.from("ext_options").select("id, key, name, service_fee, estimates, qty_label, is_active, service:ext_services(key, name)").order("sort_order"),
    ]);
    if (orders.error) rpcFail(orders.error, "adminOverview");
    const ids = (orders.data || []).map((o) => o.id);
    const [push, mail, lists] = ids.length ? await Promise.all([
        supabase.from("ext_push_campaigns").select("*").in("order_id", ids),
        supabase.from("ext_mail_campaigns").select("*").in("order_id", ids),
        supabase.from("ext_contact_lists").select("order_id, channel, total, valid, dup, invalid, suppressed, deleted_at").in("order_id", ids),
    ]) : [{ data: [] }, { data: [] }, { data: [] }];
    const by = (rows) => Object.fromEntries((rows || []).map((r) => [r.order_id, r]));
    return {
        orders: orders.data || [], push: by(push.data), mail: by(mail.data), lists: by(lists.data),
        issues: issues.data || [],
        options: (opts.data || []).filter((o) => CHANNEL_KEYS.includes(o.service?.key)),
        stats: audience?.totals || { profiles: 0, push: 0 },
        config: { webpush: !!(process.env.WEBPUSH_PUBLIC_KEY && process.env.WEBPUSH_PRIVATE_KEY), email: !!FROM(), apiUrl: !!process.env.API_PUBLIC_URL, siteUrl: !!process.env.SITE_URL },
    };
}

async function orderFor(orderId, key) {
    assertUuid(orderId);
    const { data } = await supabase.from("ext_orders").select("id, seller_id, brief, service_key, assigned_to, order_no").eq("id", orderId).maybeSingle();
    if (!data) throw new ExtError(404, RPC_ERRORS.ORDER_NOT_FOUND[1], "ORDER_NOT_FOUND");
    if (key && data.service_key !== key) throw new ExtError(400, "Wrong service for this action.", "BAD_REQUEST");
    return data;
}
const whenOf = (v) => { const d = v ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };

export async function adminSchedulePush({ orderId, adminId, title, body, cities, categories, when: at }) {
    if (!initPush()) throw new ExtError(503, "Web push is not set up yet. Add the WEBPUSH keys on the server first.", "NOT_CONFIGURED");
    const o = await orderFor(orderId, "web_push");
    const out = await call("ext_push_schedule", {
        p_order: orderId, p_admin: adminId, p_title: clean(title, 50), p_body: clean(body, 120),
        p_cities: normList(cities, 10), p_categories: normList(categories, 10), p_when: whenOf(at), p_inapp_link: destPath(o.brief),
    }, "schedulePush");
    await tellSeller(o.seller_id, orderId, { title: "Your push notification is scheduled", body: `It goes out ${when(out.scheduled_for)}. Notifications are only sent between 9 am and 9 pm.` });
    return out;
}
export async function adminTestPush({ adminId, title, body }) {
    if (!initPush()) throw new ExtError(503, "Web push is not set up yet. Add the WEBPUSH keys on the server first.", "NOT_CONFIGURED");

    // Your admin and buyer logins are different accounts that share one email.
    // Test pushes go to every account with the admin's own email, so no SQL juggling is needed.
    const ids = new Set([adminId]);
    const { data: me } = await supabase.from("profiles").select("email").eq("id", adminId).maybeSingle();
    if (me?.email) {
        const safe = String(me.email).replace(/[%_\\]/g, "\\$&");
        const { data: same } = await supabase.from("profiles").select("id").ilike("email", safe).is("deleted_at", null);
        for (const p of same || []) ids.add(p.id);
    }

    let devices = 0; const reasons = [];
    for (const id of ids) {
        const r = await pushToUser(id, { title: `[TEST] ${clean(title, 50)}`, body: clean(body, 120), url: siteUrl("/") });
        if (r.ok) devices += 1; else if (r.error) reasons.push(r.error);
    }
    if (!devices) throw new ExtError(400, reasons.length ? `Push failed: ${reasons[0]}` : "No device is subscribed for your account or any account with your email. Open BBM, allow notifications, and try again.", "NO_DEVICE");
    return { sent: true, devices };
}

export async function adminScheduleMail({ orderId, adminId, subject, preheader, body, ctaLabel, when: at }) {
    if (!FROM()) throw new ExtError(503, "Email is not set up (SMTP_FROM).", "NOT_CONFIGURED");
    const o = await orderFor(orderId, "email_campaign");
    const out = await call("ext_mail_schedule", {
        p_order: orderId, p_admin: adminId, p_subject: clean(subject, 80), p_preheader: clean(preheader, 100),
        p_body: String(body || "").slice(0, 1500), p_cta: clean(ctaLabel, 24), p_when: whenOf(at),
    }, "scheduleMail");
    await tellSeller(o.seller_id, orderId, { title: "Your email campaign is scheduled", body: `It goes out ${when(out.scheduled_for)} to ${out.recipients} people. Emails are only sent between 9 am and 9 pm.` });
    return out;
}
export async function adminTestMail({ orderId, adminId, subject, preheader, body, ctaLabel }) {
    if (!FROM()) throw new ExtError(503, "Email is not set up (SMTP_FROM).", "NOT_CONFIGURED");
    const o = await orderFor(orderId, "email_campaign");
    const { data: me } = await supabase.from("profiles").select("email").eq("id", adminId).maybeSingle();
    if (!me?.email) throw new ExtError(400, "Your account has no email address.", "BAD_REQUEST");
    const { data: s } = await supabase.from("seller_profiles").select("display_name").eq("id", o.seller_id).maybeSingle();
    const m = campaignEmail({
        shop: s?.display_name || "A BBM seller", phone: o.brief?.contact, token: "test", email: me.email,
        mail: { subject: clean(subject, 80), preheader: clean(preheader, 100), body: String(body || "").slice(0, 1500), cta_label: clean(ctaLabel, 24) || "View on BBM" }
    });
    const [r] = await sendEmails([{ to: me.email, subject: `[TEST] ${clean(subject, 80)}`, html: m.html, headers: headersFor(m.unsub) }]);
    if (!r.ok) throw new ExtError(502, `The test email failed: ${r.error || "unknown error"}`, "SEND_FAILED");
    return { to: me.email };
}

export async function adminWaCsv(orderId) {
    const o = await orderFor(orderId, "whatsapp_broadcast");
    const { data: list } = await supabase.from("ext_contact_lists").select("id").eq("order_id", o.id).is("deleted_at", null).maybeSingle();
    if (!list) throw new ExtError(404, "The list was already deleted or never uploaded.", "LIST_INVALID");
    const rows = [];
    for (let from = 0; ; from += 1000) {
        const { data } = await supabase.from("ext_contacts").select("name, phone").eq("list_id", list.id).order("id").range(from, from + 999);
        rows.push(...(data || []));
        if (!data || data.length < 1000) break;
    }
    const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    return { name: `${o.order_no}-whatsapp.csv`, csv: ["name,phone", ...rows.map((r) => `${cell(r.name)},${cell(r.phone)}`)].join("\n") };
}
export async function adminWaStart({ orderId, adminId }) {
    const o = await orderFor(orderId, "whatsapp_broadcast");
    const out = await call("ext_channel_go_live", { p_order: orderId, p_admin: adminId, p_note: "WhatsApp broadcast started." }, "waStart");
    await tellSeller(o.seller_id, orderId, { title: "Your WhatsApp broadcast has started", body: "We are sending your message to your customers now." });
    return out;
}
export async function adminWaFinish({ orderId, adminId, sent, failed }) {
    const { data: o } = await supabase.from("ext_orders").select("id, seller_id, assigned_to, order_no, service_key, ad_budget, option:ext_options(unit_budget)").eq("id", orderId).maybeSingle();
    if (!o || o.service_key !== "whatsapp_broadcast") throw new ExtError(404, RPC_ERRORS.ORDER_NOT_FOUND[1], "ORDER_NOT_FOUND");
    const { data: list } = await supabase.from("ext_contact_lists").select("valid").eq("order_id", orderId).maybeSingle();
    const s = Math.trunc(Number(sent)), f = Math.trunc(Number(failed) || 0);
    if (!Number.isFinite(s) || s < 0 || f < 0 || s + f > (list?.valid ?? 0)) throw new ExtError(400, `Sent plus failed can't be more than the ${list?.valid ?? 0} contacts on the list.`, "INVALID_REFUND");
    const spend = Math.min(Number(o.ad_budget), Math.round(s * Number(o.option?.unit_budget || 0) * 100) / 100);
    const summary = `Your WhatsApp message was sent to ${s} of your customers${f ? ` (${f} numbers could not be reached)` : ""}. You were charged for the ${s} messages sent. Your contact list has now been deleted.`;
    const out = await call("ext_channel_complete", {
        p_order: orderId, p_admin: adminId, p_spend: spend,
        p_report: report({ reach: s, clicks: 0, label: "messages", summary, recommendation: "Reply to every customer who answers within a few hours. Fast replies turn WhatsApp messages into orders." })
    }, "waFinish");
    await tellSeller(o.seller_id, orderId, { title: "Your WhatsApp broadcast is done", body: `${s} messages were sent.${Number(out.refund) > 0 ? ` ${inr(out.refund)} of unused budget was returned to your credits.` : ""}` });
    return out;
}

/* ---- newsletter issues ---- */
const issueBody = (b, partial = false) => {
    const p = {};
    if (!partial || b.issueDate !== undefined) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.issueDate || ""))) throw new ExtError(400, "Choose the issue date.", "BAD_REQUEST");
        if (b.issueDate < addDays(istToday(), 3)) throw new ExtError(400, "An issue needs at least 3 days notice so slots can be checked.", "BAD_REQUEST");
        p.issue_date = b.issueDate;
    }
    if (!partial || b.slots !== undefined) {
        const n = Math.trunc(Number(b.slots));
        if (!(n >= 1 && n <= 20)) throw new ExtError(400, "Slots must be between 1 and 20.", "BAD_REQUEST");
        p.slots = n;
    }
    if (b.subject !== undefined) p.subject = clean(b.subject, 100) || null;
    if (b.intro !== undefined) p.intro = String(b.intro || "").slice(0, 600).trim() || null;
    return p;
};
export async function adminCreateIssue(b, adminId) {
    const { data, error } = await supabase.from("ext_newsletter_issues").insert({ ...issueBody(b), created_by: adminId }).select().single();
    if (error) { if (error.code === "23505") throw new ExtError(409, "There is already an issue on that date.", "BAD_REQUEST"); rpcFail(error, "createIssue"); }
    return data;
}
export async function adminPatchIssue(id, b) {
    assertUuid(id, "issue");
    const { data: cur } = await supabase.from("ext_newsletter_issues").select("status, slots:ext_newsletter_slots(count)").eq("id", id).maybeSingle();
    if (!cur) throw new ExtError(404, RPC_ERRORS.ISSUE_NOT_FOUND[1], "ISSUE_NOT_FOUND");
    if (cur.status !== "open") throw new ExtError(409, RPC_ERRORS.INVALID_TRANSITION[1], "INVALID_TRANSITION");
    const p = issueBody(b, true);
    if (p.slots !== undefined && p.slots < (cur.slots?.[0]?.count || 0)) throw new ExtError(400, "There are already more slots sold than that.", "BAD_REQUEST");
    const { data, error } = await supabase.from("ext_newsletter_issues").update(p).eq("id", id).select().single();
    if (error) { if (error.code === "23505") throw new ExtError(409, "There is already an issue on that date.", "BAD_REQUEST"); rpcFail(error, "patchIssue"); }
    return data;
}
export async function adminDeleteIssue(id) {
    assertUuid(id, "issue");
    const { data: cur } = await supabase.from("ext_newsletter_issues").select("status, slots:ext_newsletter_slots(count)").eq("id", id).maybeSingle();
    if (!cur) throw new ExtError(404, RPC_ERRORS.ISSUE_NOT_FOUND[1], "ISSUE_NOT_FOUND");
    if (cur.status !== "open" || (cur.slots?.[0]?.count || 0) > 0) throw new ExtError(409, "Only an empty, unsent issue can be deleted. Cancel and refund its orders first.", "INVALID_TRANSITION");
    await supabase.from("ext_newsletter_issues").delete().eq("id", id);
}
export async function adminTestIssue({ id, adminId }) {
    assertUuid(id, "issue");
    if (!FROM()) throw new ExtError(503, "Email is not set up (SMTP_FROM).", "NOT_CONFIGURED");
    const { data: iss } = await supabase.from("ext_newsletter_issues").select("*").eq("id", id).maybeSingle();
    if (!iss) throw new ExtError(404, RPC_ERRORS.ISSUE_NOT_FOUND[1], "ISSUE_NOT_FOUND");
    const { data: all } = await supabase.from("ext_newsletter_slots")
        .select("slot_no, headline, blurb, image_url, token, order:ext_orders(status, seller:seller_profiles(display_name))").eq("issue_id", id).order("slot_no");
    const slots = (all || []).filter((s) => ["campaign_setup", "live"].includes(s.order?.status)).map((s) => ({ ...s, shop: s.order?.seller?.display_name || "A BBM seller" }));
    if (!slots.length) throw new ExtError(409, RPC_ERRORS.NO_READY_SLOTS[1], "NO_READY_SLOTS");
    const { data: me } = await supabase.from("profiles").select("email").eq("id", adminId).maybeSingle();
    if (!me?.email) throw new ExtError(400, "Your account has no email address.", "BAD_REQUEST");
    const m = newsletterEmail({ intro: iss.intro, slots, userId: adminId });
    const [r] = await sendEmails([{ to: me.email, subject: `[TEST] ${iss.subject || "BBM Buyer Newsletter"}`, html: m.html, headers: headersFor(m.unsub) }]);
    if (!r.ok) throw new ExtError(502, `The test email failed: ${r.error || "unknown error"}`, "SEND_FAILED");
    return { to: me.email, slots: slots.length };
}
export async function adminSendIssue({ id, adminId, when: at }) {
    assertUuid(id, "issue");
    if (!FROM()) throw new ExtError(503, "Email is not set up (SMTP_FROM).", "NOT_CONFIGURED");
    return call("ext_news_start", { p_issue: id, p_admin: adminId, p_when: whenOf(at) }, "sendIssue");
}

export async function adminSetAudience(optionId, maxAudience) {
    assertUuid(optionId, "package");
    const n = Math.trunc(Number(maxAudience));
    if (!(n >= 1 && n <= 100000)) throw new ExtError(400, "Enter a number between 1 and 100000.", "BAD_REQUEST");
    const { data: cur } = await supabase.from("ext_options").select("estimates, service:ext_services(key)").eq("id", optionId).maybeSingle();
    if (!cur || !["web_push", "email_campaign"].includes(cur.service?.key)) throw new ExtError(404, "Package not found.", "NOT_FOUND");
    const { data, error } = await supabase.from("ext_options").update({ estimates: { ...(cur.estimates || {}), max_audience: n } }).eq("id", optionId).select("id, estimates").single();
    if (error) rpcFail(error, "setAudience");
    return data;
}