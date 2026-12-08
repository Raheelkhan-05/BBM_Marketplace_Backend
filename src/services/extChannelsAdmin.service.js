// services/extChannelsAdmin.service.js — admin side of the owned channels:
// gets an order ready (brief confirmed -> compliance check -> campaign setup), then schedules or starts it.
import { supabase } from "../config/supabase.js";
import * as ch from "./extChannels.service.js";
import { ExtError } from "./extServices.service.js";

const FAST = ["brief_confirmed", "creative_in_progress"];
const SETUP = [...FAST, "compliance_check", "campaign_setup"];
const SHOWN = [...SETUP, "live", "on_hold"];
const same = (a, b) => String(a ?? "").replace(/\s+/g, " ").trim().toLowerCase() === String(b ?? "").replace(/\s+/g, " ").trim().toLowerCase();

async function rpc(fn, args) {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) {
        const code = String(error.message || "").split(":")[0];
        if (code === "INVALID_TRANSITION") throw new ExtError(409, "This step isn't allowed for the order right now.", code);
        if (code === "ORDER_NOT_FOUND") throw new ExtError(404, "Order not found.", code);
        console.error(`[channels-admin] ${fn} failed:`, error.message);
        throw new ExtError(500, "Something went wrong. Please try again.", "EXT_ERROR");
    }
    return data;
}

// Moves a channel order up to "campaign setup". Orders that are not at "brief confirmed" yet are refused.
export async function prepareOrder(orderId, adminId) {
    const { data: o } = await supabase.from("ext_orders").select("id, status, service_key").eq("id", orderId).maybeSingle();
    if (!o) throw new ExtError(404, "Order not found.", "ORDER_NOT_FOUND");
    if (!ch.CHANNEL_KEYS.includes(o.service_key)) throw new ExtError(400, "This order is not an owned-channel order.", "BAD_REQUEST");
    let status = o.status;
    if (FAST.includes(status)) { await rpc("ext_channel_fast_track", { p_order: orderId, p_admin: adminId }); status = "compliance_check"; }
    if (status === "compliance_check") {
        await rpc("ext_transition", { p_order: orderId, p_to: "campaign_setup", p_actor_type: "admin", p_actor: adminId, p_note: "Compliance check passed." });
        status = "campaign_setup";
    }
    if (status !== "campaign_setup") {
        throw new ExtError(409, `Confirm the brief with the seller first. This order is still at “${status.replace(/_/g, " ")}”. Open the order and move it to “Brief confirmed”.`, "INVALID_TRANSITION");
    }
}

async function noteEdit(orderId, adminId, text) {
    await supabase.rpc("ext_message", { p_order: orderId, p_actor_type: "admin", p_actor: adminId, p_text: text.slice(0, 1000), p_internal: false });
}

export async function schedulePush({ orderId, adminId, title, body, cities, categories, when }) {
    if (!process.env.WEBPUSH_PUBLIC_KEY || !process.env.WEBPUSH_PRIVATE_KEY) throw new ExtError(503, "Web push is not set up yet. Add the WEBPUSH keys on the server first.", "NOT_CONFIGURED");
    const { data: o } = await supabase.from("ext_orders").select("brief, service_key").eq("id", orderId).maybeSingle();
    if (!o || o.service_key !== "web_push") throw new ExtError(404, "Order not found.", "ORDER_NOT_FOUND");
    await prepareOrder(orderId, adminId);
    const out = await ch.adminSchedulePush({ orderId, adminId, title, body, cities, categories, when });
    const orig = o.brief?.channel || {};
    if (!same(orig.title, title) || !same(orig.body, body)) {
        await noteEdit(orderId, adminId, `We adjusted the wording so it is short and neutral.\nTitle: ${title}\nMessage: ${body}`);
    }
    return out;
}

export async function scheduleMail({ orderId, adminId, subject, preheader, body, ctaLabel, when }) {
    if (!process.env.SMTP_FROM) throw new ExtError(503, "Email is not set up (SMTP_FROM).", "NOT_CONFIGURED");
    const { data: o } = await supabase.from("ext_orders").select("brief, service_key").eq("id", orderId).maybeSingle();
    if (!o || o.service_key !== "email_campaign") throw new ExtError(404, "Order not found.", "ORDER_NOT_FOUND");
    await prepareOrder(orderId, adminId);
    const out = await ch.adminScheduleMail({ orderId, adminId, subject, preheader, body, ctaLabel, when });
    const orig = o.brief?.channel || {};
    if (!same(orig.subject, subject) || !same(orig.body, body)) {
        await noteEdit(orderId, adminId, `We adjusted the wording of your email.\nSubject: ${subject}`);
    }
    return out;
}

export async function waStart({ orderId, adminId }) {
    await prepareOrder(orderId, adminId);
    return ch.adminWaStart({ orderId, adminId });
}

// Every slot of the issue must be ready, otherwise a seller would pay for a slot that never goes out.
export async function prepareIssue(issueId, adminId) {
    const { data: slots, error } = await supabase.from("ext_newsletter_slots")
        .select("order:ext_orders(id, order_no, status)").eq("issue_id", issueId);
    if (error) throw new ExtError(500, "Something went wrong. Please try again.", "EXT_ERROR");
    const orders = (slots || []).map((s) => s.order).filter(Boolean);
    const notReady = orders.filter((o) => !SETUP.includes(o.status));
    if (notReady.length) {
        throw new ExtError(409, `${notReady.length} slot${notReady.length > 1 ? "s are" : " is"} not ready: ${notReady.map((o) => o.order_no).join(", ")}. Confirm their briefs with the sellers, or cancel and refund those orders.`, "INVALID_TRANSITION");
    }
    for (const o of orders) await prepareOrder(o.id, adminId);
}
export async function testIssue({ id, adminId }) { await prepareIssue(id, adminId); return ch.adminTestIssue({ id, adminId }); }
export async function sendIssue({ id, adminId, when }) { await prepareIssue(id, adminId); return ch.adminSendIssue({ id, adminId, when }); }

export async function overview() {
    const [orders, audience, issues, opts] = await Promise.all([
        supabase.from("ext_orders")
            .select("id, order_no, service_key, service_name, option_name, status, qty, amount, ad_budget, brief, assigned_to, created_at, seller:seller_profiles(id, display_name), option:ext_options(estimates, unit_budget)")
            .in("service_key", ["web_push", "email_campaign", "whatsapp_broadcast"]).in("status", SHOWN).order("created_at"),
        ch.audienceOptions().catch(() => null),
        supabase.from("ext_newsletter_issues")
            .select("*, slots:ext_newsletter_slots(id, slot_no, headline, blurb, image_url, included, clicks, order:ext_orders(id, order_no, status, seller:seller_profiles(display_name)))")
            .order("issue_date", { ascending: false }).limit(30),
        supabase.from("ext_options").select("id, key, name, service_fee, estimates, qty_label, is_active, service:ext_services(key, name)").order("sort_order"),
    ]);
    if (orders.error) { console.error("[channels-admin] overview failed:", orders.error.message); throw new ExtError(500, "Something went wrong. Please try again.", "EXT_ERROR"); }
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
        options: (opts.data || []).filter((o) => ch.CHANNEL_KEYS.includes(o.service?.key)),
        stats: audience?.totals || { profiles: 0, push: 0 },
        config: { webpush: !!(process.env.WEBPUSH_PUBLIC_KEY && process.env.WEBPUSH_PRIVATE_KEY), email: !!process.env.SMTP_FROM, apiUrl: !!process.env.API_PUBLIC_URL, siteUrl: !!process.env.SITE_URL },
    };
}