// services/promo.service.js — buyer promo profile, push subscriptions, preferences, tracked links, unsubscribe.
import crypto from "node:crypto";
import { supabase } from "../config/supabase.js";

export const fail = (status, message) => Object.assign(new Error(message), { status });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ---------------- text + links ---------------- */
export const norm = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60);
export const normList = (a, max = 10) => [...new Set((Array.isArray(a) ? a : []).map(norm).filter(Boolean))].slice(0, max);

export const siteUrl = (path = "/") => `${(process.env.SITE_URL || "https://bbm.business").replace(/\/$/, "")}${path.startsWith("/") ? path : `/${path}`}`;
export const apiUrl = (path) => `${(process.env.API_PUBLIC_URL || "").replace(/\/$/, "")}${path}`;

// Where a tap goes: the seller's BBM shop or the promoted product. Set the two templates to match your site routes.
export function destPath(brief) {
    const b = brief || {};
    if (b.target === "product" && (b.brand_item_id || b.submission_id)) {
        return (process.env.PRODUCT_PATH_TEMPLATE || "/product/{brandItemId}")
            .replace("{brandItemId}", encodeURIComponent(b.brand_item_id || ""))
            .replace("{submissionId}", encodeURIComponent(b.submission_id || ""));
    }
    if (b.shop_slug) return (process.env.SHOP_PATH_TEMPLATE || "/shop/{slug}").replace("{slug}", encodeURIComponent(b.shop_slug));
    return "/";
}

/* ---------------- signed tokens (no database needed, so unsubscribe keeps working after a list is deleted) ---------------- */
const secret = () => process.env.PROMO_TOKEN_SECRET || process.env.AUTH_JWT_SECRET || "";
const sign = (s) => crypto.createHmac("sha256", secret()).update(s).digest("base64url").slice(0, 22);
const eq = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };

export const buyerUnsubToken = (userId) => `b.${userId}.${sign(`b.${userId}`)}`;
export const emailUnsubToken = (email) => { const e = Buffer.from(String(email).toLowerCase()).toString("base64url"); return `c.${e}.${sign(`c.${e}`)}`; };

function readToken(tok) {
    const [kind, body, sig] = String(tok || "").split(".");
    if (!kind || !body || !sig || !secret() || !eq(sig, sign(`${kind}.${body}`))) return null;
    if (kind === "b" && UUID_RE.test(body)) return { kind, userId: body };
    if (kind === "c") { try { return { kind, email: Buffer.from(body, "base64url").toString("utf8") }; } catch { return null; } }
    return null;
}
export async function unsubscribeByToken(tok) {
    const t = readToken(tok);
    if (!t) return false;
    if (t.kind === "b") {
        const { error } = await supabase.from("buyer_promo_profiles").upsert({ user_id: t.userId, email_enabled: false, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
        return !error;
    }
    const { error } = await supabase.from("promo_suppressions").upsert({ identifier: t.email.toLowerCase(), channel: "email", reason: "unsubscribed" }, { onConflict: "identifier" });
    return !error;
}
export const validUnsubToken = (tok) => !!readToken(tok);

/* ---------------- buyer: profile, prefs, push ---------------- */
export async function syncProfile(userId, body) {
    const row = {
        user_id: userId, updated_at: new Date().toISOString(),
        city: norm(body?.city) || null, state: norm(body?.state) || null,
        categories: normList(body?.categories, 20),
    };
    const { error } = await supabase.from("buyer_promo_profiles").upsert(row, { onConflict: "user_id" });
    if (error) { console.error("[promo] sync failed:", error.message); throw fail(500, "Couldn't save."); }
}

export async function getPrefs(userId) {
    const { data } = await supabase.from("buyer_promo_profiles").select("push_enabled, inapp_enabled, email_enabled").eq("user_id", userId).maybeSingle();
    return data || { push_enabled: true, inapp_enabled: true, email_enabled: true };
}
export async function setPrefs(userId, body) {
    const row = { user_id: userId, updated_at: new Date().toISOString() };
    for (const [k, col] of [["push", "push_enabled"], ["inapp", "inapp_enabled"], ["email", "email_enabled"]]) if (body?.[k] !== undefined) row[col] = !!body[k];
    const { error } = await supabase.from("buyer_promo_profiles").upsert(row, { onConflict: "user_id" });
    if (error) throw fail(500, "Couldn't save.");
    return getPrefs(userId);
}

export const vapidKey = () => {
    const k = process.env.WEBPUSH_PUBLIC_KEY;
    if (!k) throw fail(503, "Notifications are not available yet.");
    return k;
};

export async function subscribe(userId, body, userAgent) {
    const s = body?.subscription;
    const endpoint = String(s?.endpoint || ""), p256dh = String(s?.keys?.p256dh || ""), auth = String(s?.keys?.auth || "");
    if (!/^https:\/\/\S{10,900}$/.test(endpoint) || !p256dh || !auth) throw fail(400, "Invalid subscription.");
    const platform = ["ios", "android", "desktop"].includes(body?.platform) ? body.platform : "other";
    const now = new Date().toISOString();
    const { error } = await supabase.from("push_subscriptions").upsert(
        { user_id: userId, endpoint, p256dh, auth, platform, user_agent: String(userAgent || "").slice(0, 200), last_seen_at: now, failed_count: 0, disabled_at: null },
        { onConflict: "endpoint" });
    if (error) { console.error("[promo] subscribe failed:", error.message); throw fail(500, "Couldn't save."); }
    await supabase.from("buyer_promo_profiles").upsert({ user_id: userId, push_enabled: true, updated_at: now }, { onConflict: "user_id" });
}
export async function unsubscribePush(userId, endpoint) {
    if (endpoint) await supabase.from("push_subscriptions").delete().eq("user_id", userId).eq("endpoint", String(endpoint));
    else await supabase.from("push_subscriptions").delete().eq("user_id", userId);
}

/* ---------------- tracked links (public) ---------------- */
async function destForOrder(orderId) {
    const { data } = await supabase.from("ext_orders").select("brief").eq("id", orderId).maybeSingle();
    return siteUrl(destPath(data?.brief));
}
const track = (rpcName) => async (token) => {
    const t = String(token || "");
    if (!/^[a-f0-9]{20,64}$/.test(t)) return siteUrl("/");
    const { data } = await supabase.rpc(rpcName, { p_token: t });
    return data?.order_id ? destForOrder(data.order_id) : siteUrl("/");
};
export const resolvePushClick = track("ext_push_click");
export const resolveMailClick = track("ext_mail_click");
export const resolveNewsClick = track("ext_news_click");