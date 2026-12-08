// services/extServices.service.js — external digital marketing services.
// Every money / state decision is a SQL function (see ext_services_stage1.sql); this file validates input,
// maps errors, and sends notifications after the commit.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { getIO } from "../socket/io.js";
import { notifyUser, notifyAdmins } from "./notifications.service.js";
import { notifyIfWalletJustBlocked } from "./walletNotifications.service.js";
import { sendOrderUpdateWhatsApp } from "./whatsapp.service.js";
import { BANNER_BUCKET, detectImage, publicUrl, removeObjects } from "./bannerImages.service.js";

export class ExtError extends Error {
    constructor(status, message, code, details = null) {
        super(message); this.name = "ExtError"; this.status = status; this.code = code || "EXT_ERROR"; this.details = details;
    }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const inr = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const when = (d) => new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true });
const clean = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const arr = (v) => (Array.isArray(v) ? v : []);
const uniq = (a) => [...new Set(a)];
const bad = (m, code = "INVALID_BRIEF") => new ExtError(400, m, code);
const assertUuid = (id, what = "order") => { if (!UUID_RE.test(String(id || ""))) throw new ExtError(400, `Invalid ${what}.`, "BAD_REQUEST"); };

/* what sellers can choose for targeting (also sent to the screen, so both sides agree) */
export const TARGETING = {
    locations: [["city", "My city"], ["state", "My state"], ["selected_states", "Selected states"], ["all_india", "All India"]],
    buyerTypes: [["retailers", "Retailers"], ["wholesalers", "Wholesalers"], ["distributors", "Distributors"], ["manufacturers", "Manufacturers"],
    ["institutions", "Hotels / Restaurants / Institutions"], ["contractors", "Contractors"], ["resellers", "Resellers"]],
    sizes: [["small", "Small shop"], ["medium", "Medium business"], ["large", "Large business"]],
    languages: [["hindi", "Hindi"], ["english", "English"], ["gujarati", "Gujarati"], ["hinglish", "Hinglish"]],
    genders: [["all", "All"], ["male", "Men"], ["female", "Women"]],
};
const keys = (list) => list.map(([k]) => k);

const RPC_ERRORS = {
    SERVICE_UNAVAILABLE: [404, "This service isn't available right now."],
    INVALID_QTY: [400, "That duration or quantity isn't allowed for this package."],
    CAPACITY_FULL: [409, "Our team is fully booked right now, so we can't take new orders yet."],
    TERMS_CHANGED: [409, "The terms were updated. Please read and accept them again."],
    INVALID_BRIEF: [400, "Please check your brief and try again."],
    PRODUCT_NOT_ELIGIBLE: [400, "Choose one of your live products that has a good picture."],
    RESTRICTED_BLOCKED: [422, "We can't promote this kind of product or offer."],
    INVALID_TRANSITION: [409, "This step isn't allowed for the order right now."],
    CREATIVE_REQUIRED: [400, "Add at least one creative before asking the seller to approve."],
    REPORT_REQUIRED: [400, "Add the final report before sending it to the seller."],
    REASON_REQUIRED: [400, "Please give a reason (at least 5 characters)."],
    ORDER_NOT_FOUND: [404, "Order not found."],
    NOT_CANCELLABLE: [409, "This order can't be cancelled any more."],
    INVALID_REFUND: [400, "That refund amount isn't allowed."],
    INVALID_MESSAGE: [400, "Write a message of up to 1000 characters."],
    INVALID_CREATIVE: [400, "A creative needs a secure (https) link."],
    INVALID_REPORT: [400, "Invalid report type."],
    BAD_REQUEST: [400, "Invalid request."],
};

function rpcFail(error, label) {
    const msg = String(error?.message || "").trim();
    const [code, arg] = msg.split(":");
    if (code === "INSUFFICIENT_CREDITS") {
        const shortfall = Math.ceil(Number(arg) || 0);
        throw new ExtError(402, `You need ${inr(shortfall)} more credits to buy this.`, code, { shortfall });
    }
    if (code === "PRICE_CHANGED") throw new ExtError(409, "The price changed. Please review the new price.", code, { currentTotal: Number(arg) });
    if (error?.code === "23514") throw new ExtError(400, "Those values aren't allowed. Check the numbers and try again.", "BAD_REQUEST");
    const m = RPC_ERRORS[code];
    if (m) throw new ExtError(m[0], m[1], code);
    console.error(`[ext] ${label} failed:`, error?.message || error);
    throw new ExtError(500, "Something went wrong. Please try again.", "EXT_ERROR");
}
async function call(fn, args, label = fn) {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) rpcFail(error, label);
    return data;
}

function broadcast(userId) {
    try { if (userId) getIO().to(`user:${userId}`).emit("ext_order_changed", { t: Date.now() }); } catch { /* sockets optional */ }
}

/* ------------------------------------------------------------------ settings + catalog */

export async function getSettings() {
    const { data, error } = await supabase.from("ext_settings").select("*").eq("id", true).single();
    if (error) rpcFail(error, "getSettings");
    return data;
}
const gstPercent = async () => {
    const { data } = await supabase.from("ad_settings").select("gst_percent").eq("id", true).single();
    return Number(data?.gst_percent) || 18;
};
const BACKLOG = ["paid", "contacted", "brief_confirmed", "creative_in_progress"];

const optOut = (o) => ({
    id: o.id, key: o.key, name: o.name, badge: o.badge, description: o.description,
    serviceFee: Number(o.service_fee), unitBudget: Number(o.unit_budget), qtyLabel: o.qty_label,
    qtyChoices: o.qty_choices, defaultQty: o.default_qty, minUnitBudget: Number(o.min_unit_budget),
    deliverables: o.deliverables || [], estimates: o.estimates || null,
});

export async function getCatalog() {
    const [svc, gst, cfg, backlog] = await Promise.all([
        supabase.from("ext_services").select("*, options:ext_options(*)").or("is_active.eq.true,coming_soon.eq.true").order("sort_order"),
        gstPercent(), getSettings(),
        supabase.from("ext_orders").select("id", { count: "exact", head: true }).in("status", BACKLOG),
    ]);
    if (svc.error) rpcFail(svc.error, "getCatalog");
    const today = new Date(Date.now() + 19800000).toISOString().slice(0, 10);
    const paused = cfg.capacity_paused_until && cfg.capacity_paused_until > today;
    return {
        gstPercent: gst,
        accepting: !paused && (backlog.count || 0) < cfg.backlog_cap,
        nextAvailable: cfg.capacity_paused_until && cfg.capacity_paused_until >= today ? cfg.capacity_paused_until : null,
        terms: { version: cfg.terms_version, items: cfg.terms },
        freeRevisions: cfg.free_revisions,
        targeting: TARGETING,
        services: (svc.data || []).map((s) => ({
            id: s.id, key: s.key, group: s.grp, name: s.name, tagline: s.tagline, description: s.description,
            needs: s.needs, hasTargeting: s.has_targeting, sellable: s.is_active, comingSoon: !s.is_active,
            options: (s.options || []).filter((o) => o.is_active).sort((a, b) => a.sort_order - b.sort_order).map(optOut),
        })),
    };
}

async function loadOption(optionId) {
    assertUuid(optionId, "package");
    const { data, error } = await supabase.from("ext_options").select("*, service:ext_services(*)").eq("id", optionId).maybeSingle();
    if (error) rpcFail(error, "loadOption");
    if (!data || !data.is_active || !data.service?.is_active) throw new ExtError(404, RPC_ERRORS.SERVICE_UNAVAILABLE[1], "SERVICE_UNAVAILABLE");
    return { option: data, service: data.service };
}

async function walletBalance(sellerId) {
    const { data } = await supabase.rpc("wallet_get_status", { p_seller_id: sellerId }).single();
    return Number(data?.balance_due) || 0;
}

// Same wallet block as the Promote quote, so the existing review/top-up UI can be reused.
export async function quote({ sellerId, optionId, qty }) {
    assertUuid(optionId, "package");
    const n = Number(qty);
    if (!Number.isInteger(n)) throw new ExtError(400, RPC_ERRORS.INVALID_QTY[1], "INVALID_QTY");
    const data = await call("ext_quote", { p_option: optionId, p_qty: n }, "quote");
    const out = { ...data };
    if (sellerId && data?.total != null) {
        const [balance, ads] = await Promise.all([walletBalance(sellerId), supabase.from("ad_settings").select("min_wallet_reserve").eq("id", true).single()]);
        const reserve = Number(ads.data?.min_wallet_reserve) || 0;
        out.wallet = {
            balance, reserve,
            balanceAfter: Math.round((balance - Number(data.total)) * 100) / 100,
            shortfall: Math.max(0, Math.ceil(Number(data.total) + reserve - balance)),
        };
        out.affordable = out.wallet.shortfall === 0;
    }
    return out;
}

/* ------------------------------------------------------------------ uploads */

export async function uploadImages(files, prefix) {
    if (!files?.length) throw new ExtError(400, "Choose an image first.", "BAD_REQUEST");
    const done = [];
    for (const [i, f] of files.entries()) {
        const t = detectImage(f.buffer);
        if (!t) { await removeObjects(done.map((d) => d.path)); throw new ExtError(400, "Only JPEG, PNG or WebP images are allowed.", "BAD_REQUEST"); }
        const path = `${prefix}/${Date.now()}-${i}.${t.ext}`;
        const { error } = await supabaseAdmin.storage.from(BANNER_BUCKET)
            .upload(path, f.buffer, { contentType: t.mime, cacheControl: "31536000", upsert: false });
        if (error) {
            console.error("[ext] upload failed:", error.message);
            await removeObjects(done.map((d) => d.path));
            throw new ExtError(500, "Couldn't upload the image.", "EXT_ERROR");
        }
        done.push({ path, url: publicUrl(path) });
    }
    return done.map((d) => d.url);
}
export const sellerUploadPrefix = (sellerId) => `ext/${sellerId}`;

/* ------------------------------------------------------------------ brief */

function buildTargeting(t, seller) {
    const x = t || {};
    const location = keys(TARGETING.locations).includes(x.location) ? x.location : null;
    if (!location) throw bad("Choose where your buyers are.");
    let locationText = "All India", states = [];
    if (location === "city") { if (!seller.city) throw bad("Add your city in your shop profile first."); locationText = seller.city; }
    if (location === "state") { if (!seller.state) throw bad("Add your state in your shop profile first."); locationText = seller.state; }
    if (location === "selected_states") {
        states = uniq(arr(x.states).map((s) => clean(s, 40)).filter(Boolean)).slice(0, 10);
        if (!states.length) throw bad("Choose at least one state.");
        locationText = states.join(", ");
    }
    const buyerTypes = uniq(arr(x.buyerTypes).filter((v) => keys(TARGETING.buyerTypes).includes(v)));
    if (!buyerTypes.length) throw bad("Choose at least one type of buyer.");
    const languages = uniq(arr(x.languages).filter((v) => keys(TARGETING.languages).includes(v)));
    if (!languages.length) throw bad("Choose at least one language.");
    const size = keys(TARGETING.sizes).includes(x.businessSize) ? x.businessSize : "small";
    const gender = keys(TARGETING.genders).includes(x.gender) ? x.gender : "all";
    const ageMin = Math.min(65, Math.max(18, Math.trunc(Number(x.ageMin) || 25)));
    const ageMax = Math.min(65, Math.max(18, Math.trunc(Number(x.ageMax) || 55)));
    if (ageMin > ageMax) throw bad("The youngest age can't be above the oldest age.");
    return {
        location, location_text: locationText, states, buyer_types: buyerTypes, business_size: size, languages, gender,
        age_min: ageMin, age_max: ageMax,
    };
}

async function buildBrief({ sellerId, service, input }) {
    const b = input || {};
    const contact = String(b.contact || "").replace(/[^\d+()\- ]/g, "").trim();
    if (!/^[\d+()\- ]{8,20}$/.test(contact)) throw bad("Enter a phone number where our team can reach you.");

    const { data: seller } = await supabase.from("seller_profiles").select("display_name, shop_slug, city, state").eq("id", sellerId).maybeSingle();
    if (!seller) throw bad("Your shop was not found.");

    const out = { contact, notes: clean(b.notes, 500) || null, goal: service.key };

    let target = null;
    if (service.needs === "shop") target = "shop";
    else if (service.needs === "product") target = "product";
    else if (service.needs === "shop_or_product") target = b.target === "product" ? "product" : "shop";
    if (target === "shop") {
        if (!seller.shop_slug) throw bad("Your shop link isn't set up yet.");
        out.target = "shop"; out.promote_name = seller.display_name || "Your shop"; out.shop_slug = seller.shop_slug;
    } else if (target === "product") {
        const id = String(b.submissionId || "");
        if (!UUID_RE.test(id)) throw bad("Choose one of your products to promote.");
        const { data: sub } = await supabase.from("seller_product_submissions").select("id, generic_product_brand_id").eq("id", id).eq("seller_id", sellerId).maybeSingle();
        if (!sub) throw bad("That product isn't yours.");
        const { data: item } = await supabase.from("hs_generic_product_brands").select("name, brand_name").eq("id", sub.generic_product_brand_id).maybeSingle();
        out.target = "product"; out.submission_id = sub.id; out.promote_name = item?.name || "Your product";
        out.brand_name = item?.brand_name || null; out.shop_slug = seller.shop_slug || null;
    }

    if (service.needs !== "none") {
        out.offer = clean(b.offer, 200);
        if (out.offer.length < 5) throw bad("Write your offer in one short line (at least 5 characters).");
    } else if (!out.notes || out.notes.length < 5) {
        throw bad("Tell us in a few words what you need.");
    }

    if (service.has_targeting) {
        Object.assign(out, { targeting: buildTargeting(b.targeting, seller) });
        out.category_names = uniq(arr(b.targeting?.categories).map((s) => clean(s, 60)).filter(Boolean)).slice(0, 10);
        out.targeting.category_interests = out.category_names;
    }

    const prefix = publicUrl(`${sellerUploadPrefix(sellerId)}/`);
    out.images = arr(b.images).filter((u) => typeof u === "string" && u.startsWith(prefix)).slice(0, 5);
    return out;
}

/* ------------------------------------------------------------------ notifications */

async function sellerContact(sellerId) {
    const { data: sp } = await supabase.from("seller_profiles").select("user_id").eq("id", sellerId).maybeSingle();
    if (!sp?.user_id) return null;
    const { data: pr } = await supabase.from("profiles").select("name, phone").eq("id", sp.user_id).maybeSingle();
    return { userId: sp.user_id, name: pr?.name, phone: pr?.phone };
}
const SELLER_LINK = (id) => `/sell/ads?tab=external&order=${id}`;
const ADMIN_LINK = (id) => `/ads?tab=external&order=${id}`;

async function tellSeller(sellerId, orderId, { type, title, body, whatsapp = false }) {
    try {
        const c = await sellerContact(sellerId);
        if (!c) return;
        await notifyUser({ userId: c.userId, type, title, body, link: SELLER_LINK(orderId) });
        broadcast(c.userId);
        if (whatsapp && c.phone) {
            await sendOrderUpdateWhatsApp({ to: c.phone, name: c.name, headline: title, detail: body, footer: "Open Promote in the BBM app to see your order." });
        }
    } catch (e) { console.error("[ext] seller notify failed:", e?.message || e); }
}

async function tellOps(orderId, { title, body, type = "ext_order" }, assignedTo = undefined) {
    try {
        let assignee = assignedTo;
        if (assignee === undefined) {
            const { data } = await supabase.from("ext_orders").select("assigned_to").eq("id", orderId).maybeSingle();
            assignee = data?.assigned_to || null;
        }
        if (assignee) await notifyUser({ userId: assignee, type, title, body, link: ADMIN_LINK(orderId) });
        else await notifyAdmins({ type, title, body, link: ADMIN_LINK(orderId) });
    } catch (e) { console.error("[ext] ops notify failed:", e?.message || e); }
}

const STATUS_COPY = {
    contacted: () => ({ title: "We have started on your order", body: "Our team is in touch. Please keep your phone and WhatsApp handy." }),
    brief_confirmed: () => ({ title: "Your brief is confirmed", body: "We will now create your ad." }),
    creative_in_progress: () => ({ title: "We are working on your creative", body: "You will be asked to approve it before anything goes live." }),
    awaiting_approval: () => ({ title: "Please approve your ad", body: "Your creative is ready. Check it and approve within 48 hours. Nothing goes live until you approve.", whatsapp: true }),
    campaign_setup: () => ({ title: "Your campaign is being set up", body: "It will go live soon." }),
    live: (o) => ({ title: "Your campaign is live", body: o.ends_at ? `It runs until ${when(o.ends_at)}.` : "It has started.", whatsapp: true }),
    on_hold: (o, note) => ({ title: "Your order is on hold", body: note ? `Reason: ${note}` : "Please check your order." }),
    completed: () => ({ title: "Your campaign has ended", body: "We are preparing your results report." }),
    report_sent: () => ({ title: "Your results report is ready", body: "Open your order to see reach, clicks and our next-step advice.", whatsapp: true }),
};

async function afterTransition(out, note) {
    const make = STATUS_COPY[out.to];
    const resumed = out.from === "on_hold";
    const copy = resumed && out.to !== "on_hold"
        ? { title: "Your order is active again", body: "We have resumed your order.", whatsapp: out.to === "live" }
        : make?.({ ends_at: out.ends_at }, note);
    if (copy) await tellSeller(out.seller_id, out.order_id, { type: "ext_order_status", ...copy });
}

/* ------------------------------------------------------------------ seller: purchase */

export async function purchase({ sellerId, userId, optionId, qty, expectedTotal, brief, termsVersion, idempotencyKey, reuseBriefFrom }) {
    if (!/^[\w-]{8,80}$/.test(String(idempotencyKey || ""))) throw new ExtError(400, "Missing request id. Please try again.", "BAD_REQUEST");
    const total = Number(expectedTotal);
    if (!Number.isFinite(total) || total < 0) throw new ExtError(400, "Missing the price you confirmed.", "BAD_REQUEST");
    const n = Number(qty);
    if (!Number.isInteger(n)) throw new ExtError(400, RPC_ERRORS.INVALID_QTY[1], "INVALID_QTY");

    const { service } = await loadOption(optionId);

    let normalized, renewOf = null;
    if (reuseBriefFrom) {
        assertUuid(reuseBriefFrom, "order");
        const { data: prev } = await supabase.from("ext_orders").select("id, service_id, brief, status").eq("id", reuseBriefFrom).eq("seller_id", sellerId).maybeSingle();
        if (!prev || prev.service_id !== service.id) throw new ExtError(400, "That earlier order can't be renewed here.", "BAD_REQUEST");
        normalized = prev.brief; renewOf = prev.id;   // the database re-checks the product is still live
    } else {
        normalized = await buildBrief({ sellerId, service, input: brief });
    }

    const { data, error } = await supabase.rpc("ext_purchase", {
        p_seller: sellerId, p_option: optionId, p_qty: n, p_expected_total: total, p_brief: normalized,
        p_terms: String(termsVersion || ""), p_idem: idempotencyKey, p_renew_of: renewOf,
    });
    if (error) {
        if (String(error.message || "").startsWith("PRICE_CHANGED")) {
            const fresh = await quote({ sellerId, optionId, qty: n }).catch(() => null);
            try { rpcFail(error, "purchase"); } catch (e) { if (e instanceof ExtError) e.details = { ...e.details, quote: fresh }; throw e; }
        }
        rpcFail(error, "purchase");
    }

    if (!data?.replayed) {
        notifyUser({
            userId, type: "ext_order_paid", title: "Order placed",
            body: `${data.service} · ${data.option}: ${inr(data.amount)} was taken from your credits. Our team will contact you soon.`,
            link: SELLER_LINK(data.order_id),
        }).catch(() => { });
        tellOps(data.order_id, {
            title: `New order ${data.order_no}`, type: "ext_order_new",
            body: `${data.service} · ${data.option} (${inr(data.amount)})${data.needs_review ? ". Flagged: check restricted words." : ""}`,
        }, data.assigned_to || null);
        notifyIfWalletJustBlocked({ sellerId, sellerUserId: userId }).catch(() => { });
        broadcast(userId);
    }
    return data;
}

/* ------------------------------------------------------------------ seller: read + act */

const SELLER_COLS = "id, order_no, service_key, service_name, option_name, qty, qty_label, ad_budget, service_fee, subtotal, gst_percent, gst_amount, amount, refund_amount, spent_amount, status, held_from, hold_reason, brief, creatives, approved_version, revisions_used, go_live_at, ends_at, completed_at, report_sent_at, cancel_reason, estimates, created_at, updated_at";
const CANCEL_OK = ["paid", "contacted", "brief_confirmed"];
const flags = (o) => ({
    ...o,
    canApprove: o.status === "awaiting_approval",
    canCancel: CANCEL_OK.includes(o.status) || (o.status === "on_hold" && CANCEL_OK.includes(o.held_from)),
    canRenew: ["live", "completed", "report_sent", "closed"].includes(o.status) && o.qty_label === "day",
});

export async function listMyOrders(sellerId) {
    const { data, error } = await supabase.from("ext_orders").select(SELLER_COLS).eq("seller_id", sellerId).order("created_at", { ascending: false }).limit(100);
    if (error) rpcFail(error, "listMyOrders");
    return (data || []).map(flags);
}

export async function getMyOrder(sellerId, id) {
    assertUuid(id);
    const [o, ev, rp, cfg] = await Promise.all([
        supabase.from("ext_orders").select(SELLER_COLS).eq("id", id).eq("seller_id", sellerId).maybeSingle(),
        supabase.from("ext_order_events").select("id, at, actor_type, kind, from_status, to_status, note, data").eq("order_id", id).eq("visible", true).order("at").order("id"),
        supabase.from("ext_order_reports").select("id, kind, data, created_at").eq("order_id", id).order("created_at"),
        getSettings(),
    ]);
    if (o.error) rpcFail(o.error, "getMyOrder");
    if (!o.data) throw new ExtError(404, RPC_ERRORS.ORDER_NOT_FOUND[1], "ORDER_NOT_FOUND");
    return {
        order: { ...flags(o.data), revisionsLeft: Math.max(0, cfg.free_revisions - o.data.revisions_used) },
        events: ev.data || [], reports: rp.data || [],
    };
}

async function ownOrder(sellerId, id) {
    assertUuid(id);
    const { data } = await supabase.from("ext_orders").select("id, order_no, status, held_from, seller_id, service_name, assigned_to").eq("id", id).eq("seller_id", sellerId).maybeSingle();
    if (!data) throw new ExtError(404, RPC_ERRORS.ORDER_NOT_FOUND[1], "ORDER_NOT_FOUND");
    return data;
}

export async function sellerApprove({ sellerId, id }) {
    const o = await ownOrder(sellerId, id);
    if (o.status !== "awaiting_approval") throw new ExtError(409, "There is nothing to approve right now.", "INVALID_TRANSITION");
    const out = await call("ext_transition", { p_order: id, p_to: "compliance_check", p_actor_type: "seller", p_actor: null, p_note: "The seller approved the creative." });
    tellOps(id, { title: `Creative approved: ${o.order_no}`, body: "Ready for the compliance check." }, o.assigned_to);
    return out;
}

export async function sellerRequestChanges({ sellerId, id, note }) {
    const o = await ownOrder(sellerId, id);
    if (o.status !== "awaiting_approval") throw new ExtError(409, "There is nothing to change right now.", "INVALID_TRANSITION");
    const out = await call("ext_transition", { p_order: id, p_to: "creative_in_progress", p_actor_type: "seller", p_actor: null, p_note: clean(note, 500) });
    tellOps(id, { title: `Changes requested: ${o.order_no}`, body: clean(note, 200) }, o.assigned_to);
    return out;
}

export async function sellerCancel({ sellerId, id, reason }) {
    const o = await ownOrder(sellerId, id);
    const ok = CANCEL_OK.includes(o.status) || (o.status === "on_hold" && CANCEL_OK.includes(o.held_from));
    if (!ok) throw new ExtError(409, "Work has already started on this order. Please message our team to cancel it.", "NOT_CANCELLABLE");
    const out = await call("ext_cancel_refund", { p_order: id, p_actor_type: "seller", p_actor: null, p_reason: clean(reason, 300) || "Cancelled by the seller.", p_mode: "auto" });
    tellOps(id, { title: `Order cancelled by seller: ${o.order_no}`, body: `${inr(out.refund)} refunded.` }, o.assigned_to);
    broadcast((await sellerContact(sellerId))?.userId);
    return out;
}

export async function sellerMessage({ sellerId, id, text }) {
    const o = await ownOrder(sellerId, id);
    const out = await call("ext_message", { p_order: id, p_actor_type: "seller", p_actor: null, p_text: text, p_internal: false });
    tellOps(id, { title: `Message from seller: ${o.order_no}`, body: clean(text, 200) }, o.assigned_to);
    return out;
}

/* ------------------------------------------------------------------ admin: read */

const ADMIN_LIST = "id, order_no, service_key, service_name, option_name, qty, qty_label, amount, refund_amount, status, held_from, needs_review, assigned_to, sla_due_at, go_live_at, ends_at, created_at, updated_at, seller:seller_profiles(id, display_name, shop_slug), assignee:profiles!ext_orders_assigned_to_fkey(id, name)";

export async function adminListOrders({ status, serviceKey, assignedTo, q, overdue, limit = 50, offset = 0 }) {
    let query = supabase.from("ext_orders").select(ADMIN_LIST, { count: "exact" })
        .order("created_at", { ascending: false }).range(offset, offset + Math.min(limit, 100) - 1);
    if (status === "open") query = query.not("status", "in", "(closed,cancelled)");
    else if (status) query = query.eq("status", String(status));
    if (serviceKey) query = query.eq("service_key", String(serviceKey));
    if (assignedTo === "none") query = query.is("assigned_to", null);
    else if (UUID_RE.test(assignedTo || "")) query = query.eq("assigned_to", assignedTo);
    const qq = String(q || "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 20);
    if (qq) query = query.ilike("order_no", `%${qq}%`);
    if (overdue) query = query.lt("sla_due_at", new Date().toISOString()).neq("status", "awaiting_approval");
    const { data, error, count } = await query;
    if (error) rpcFail(error, "adminListOrders");
    return { orders: data || [], total: count ?? 0 };
}

export async function adminGetOrder(id) {
    assertUuid(id);
    const [o, ev, rp] = await Promise.all([
        supabase.from("ext_orders").select("*, seller:seller_profiles(id, user_id, display_name, shop_slug, whatsapp_number, contact_person, city, state), assignee:profiles!ext_orders_assigned_to_fkey(id, name)").eq("id", id).maybeSingle(),
        supabase.from("ext_order_events").select("*").eq("order_id", id).order("at").order("id"),
        supabase.from("ext_order_reports").select("*").eq("order_id", id).order("created_at"),
    ]);
    if (o.error) rpcFail(o.error, "adminGetOrder");
    if (!o.data) throw new ExtError(404, RPC_ERRORS.ORDER_NOT_FOUND[1], "ORDER_NOT_FOUND");
    return { order: o.data, events: ev.data || [], reports: rp.data || [] };
}

export const adminSummary = () => call("ext_summary", {}, "summary");

/* ------------------------------------------------------------------ admin: act */

export async function adminTransition({ id, adminId, to, note }) {
    assertUuid(id);
    const n = note ? clean(note, 500) : null;
    const out = await call("ext_transition", { p_order: id, p_to: String(to || ""), p_actor_type: "admin", p_actor: adminId, p_note: n });
    await afterTransition(out, n);
    return out;
}

export async function adminAssign({ id, adminId, to }) {
    assertUuid(id);
    if (to && !UUID_RE.test(String(to))) throw new ExtError(400, "Invalid person.", "BAD_REQUEST");
    const out = await call("ext_assign", { p_order: id, p_admin: adminId, p_to: to || null });
    if (to) notifyUser({ userId: to, type: "ext_order_assigned", title: `Order assigned: ${out.order_no}`, body: "Open it to start.", link: ADMIN_LINK(id) }).catch(() => { });
    return out;
}

export async function adminMessage({ id, adminId, text, internal }) {
    assertUuid(id);
    const out = await call("ext_message", { p_order: id, p_actor_type: "admin", p_actor: adminId, p_text: text, p_internal: !!internal });
    if (!internal) await tellSeller(out.seller_id, id, { type: "ext_order_message", title: `New message about ${out.order_no}`, body: clean(text, 200) });
    return out;
}

export async function adminAddCreative({ id, adminId, files, url, kind, note }) {
    assertUuid(id);
    const items = [];
    const n = clean(note, 300) || null;
    if (files?.length) {
        for (const u of await uploadImages(files, `ext-creatives/${id}`)) items.push({ url: u, kind: "image", note: n });
    }
    if (url) {
        const u = String(url).trim();
        if (!/^https:\/\/\S{4,500}$/.test(u)) throw new ExtError(400, "Use a secure link that starts with https://", "INVALID_CREATIVE");
        items.push({ url: u, kind: ["video", "link", "image"].includes(kind) ? kind : "link", note: n });
    }
    if (!items.length) throw new ExtError(400, "Upload a picture or paste a link.", "BAD_REQUEST");
    let last;
    for (const item of items) last = await call("ext_add_creative", { p_order: id, p_admin: adminId, p_item: item });
    return last;
}

export async function adminCancel({ id, adminId, reason, mode = "auto", amount = null, workPercent = null }) {
    assertUuid(id);
    const out = await call("ext_cancel_refund", {
        p_order: id, p_actor_type: "admin", p_actor: adminId, p_reason: clean(reason, 300), p_mode: String(mode),
        p_amount: amount == null || amount === "" ? null : Number(amount),
        p_work_percent: workPercent == null || workPercent === "" ? null : Number(workPercent),
    });
    await tellSeller(out.seller_id, id, {
        type: "ext_order_cancelled", title: "Your order was cancelled",
        body: `${out.service_name}: ${Number(out.refund) > 0 ? `${inr(out.refund)} was returned to your credits.` : "No money was returned."} Reason: ${clean(reason, 200)}`,
    });
    notifyIfWalletJustBlocked({ sellerId: out.seller_id, sellerUserId: (await sellerContact(out.seller_id))?.userId }).catch(() => { });
    return out;
}

export async function adminComplete({ id, adminId, spend }) {
    assertUuid(id);
    const out = await call("ext_complete", { p_order: id, p_admin: adminId, p_spend: Number(spend) });
    await tellSeller(out.seller_id, id, {
        type: "ext_order_status", title: "Your campaign has ended",
        body: Number(out.refund) > 0 ? `Unspent ad budget of ${inr(out.refund)} was returned to your credits. Your report is coming.` : "We are preparing your results report.",
    });
    return out;
}

export async function adminGoodwill({ id, adminId, amount, reason }) {
    assertUuid(id);
    const out = await call("ext_goodwill", { p_order: id, p_admin: adminId, p_amount: Number(amount), p_reason: clean(reason, 300) });
    await tellSeller(out.seller_id, id, { type: "ext_order_goodwill", title: "Credit added", body: `${inr(out.amount)} was added to your credits for ${out.order_no}.` });
    return out;
}

const nonNeg = (v, what) => { const n = Number(v ?? 0); if (!Number.isFinite(n) || n < 0) throw new ExtError(400, `Invalid ${what}.`, "INVALID_REPORT"); return n; };
export async function adminAddReport({ id, adminId, kind, data }) {
    assertUuid(id);
    const d = data || {};
    const spend = nonNeg(d.spend, "spend"), results = nonNeg(d.results, "results");
    const report = {
        reach: nonNeg(d.reach, "reach"), clicks: nonNeg(d.clicks, "clicks"), chats: nonNeg(d.chats, "chats"),
        visits: nonNeg(d.visits, "visits"), results, result_label: clean(d.resultLabel, 40) || "results", spend,
        cost_per_result: results > 0 ? Math.round((spend / results) * 100) / 100 : null,
        summary: clean(d.summary, 1000), recommendation: clean(d.recommendation, 1000),
    };
    if (kind === "final" && (report.summary.length < 10 || report.recommendation.length < 10)) {
        throw new ExtError(400, "Add a short summary and a next-step recommendation.", "INVALID_REPORT");
    }
    return call("ext_add_report", { p_order: id, p_admin: adminId, p_kind: String(kind), p_data: report });
}

/* ------------------------------------------------------------------ admin: catalog, settings, staff */

const num = (v, min, max, what) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new ExtError(400, `Invalid ${what}.`, "BAD_REQUEST");
    return n;
};

export async function adminCatalog() {
    const { data, error } = await supabase.from("ext_services").select("*, options:ext_options(*)").order("sort_order");
    if (error) rpcFail(error, "adminCatalog");
    return (data || []).map((s) => ({ ...s, options: (s.options || []).sort((a, b) => a.sort_order - b.sort_order) }));
}

export async function adminUpdateService(id, b) {
    assertUuid(id, "service");
    const p = { updated_at: new Date().toISOString() };
    if (b.name !== undefined) p.name = clean(b.name, 80) || (() => { throw new ExtError(400, "Name required.", "BAD_REQUEST"); })();
    if (b.tagline !== undefined) p.tagline = clean(b.tagline, 200);
    if (b.description !== undefined) p.description = clean(b.description, 600) || null;
    if (b.isActive !== undefined) p.is_active = !!b.isActive;
    if (b.comingSoon !== undefined) p.coming_soon = !!b.comingSoon;
    const { data, error } = await supabase.from("ext_services").update(p).eq("id", id).select().maybeSingle();
    if (error) rpcFail(error, "adminUpdateService");
    if (!data) throw new ExtError(404, "Service not found.", "NOT_FOUND");
    return data;
}

export async function adminUpdateOption(id, b) {
    assertUuid(id, "package");
    const p = { updated_at: new Date().toISOString() };
    if (b.name !== undefined) p.name = clean(b.name, 80) || (() => { throw new ExtError(400, "Name required.", "BAD_REQUEST"); })();
    if (b.badge !== undefined) p.badge = clean(b.badge, 30) || null;
    if (b.description !== undefined) p.description = clean(b.description, 400) || null;
    if (b.serviceFee !== undefined) p.service_fee = num(b.serviceFee, 0, 1e6, "service fee");
    if (b.unitBudget !== undefined) p.unit_budget = num(b.unitBudget, 0, 1e6, "budget per unit");
    if (b.minUnitBudget !== undefined) p.min_unit_budget = num(b.minUnitBudget, 0, 1e6, "minimum budget");
    if (b.qtyChoices !== undefined) {
        const a = uniq(arr(b.qtyChoices).map(Number)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 365).sort((x, y) => x - y);
        if (!a.length) throw new ExtError(400, "Add at least one allowed quantity.", "BAD_REQUEST");
        p.qty_choices = a;
    }
    if (b.defaultQty !== undefined) p.default_qty = Math.trunc(num(b.defaultQty, 1, 365, "default quantity"));
    if (b.deliverables !== undefined) p.deliverables = arr(b.deliverables).map((s) => clean(s, 120)).filter(Boolean).slice(0, 10);
    if (b.isActive !== undefined) p.is_active = !!b.isActive;
    const { data, error } = await supabase.from("ext_options").update(p).eq("id", id).select().maybeSingle();
    if (error) rpcFail(error, "adminUpdateOption");
    if (!data) throw new ExtError(404, "Package not found.", "NOT_FOUND");
    return data;   // existing orders keep the price they paid (snapshot on the order)
}

export async function adminUpdateSettings(b, adminId) {
    const p = { updated_at: new Date().toISOString(), updated_by: adminId };
    if (b.backlogCap !== undefined) p.backlog_cap = Math.trunc(num(b.backlogCap, 1, 1000, "backlog cap"));
    if (b.capacityPausedUntil !== undefined) {
        if (b.capacityPausedUntil && !/^\d{4}-\d{2}-\d{2}$/.test(b.capacityPausedUntil)) throw new ExtError(400, "Invalid date.", "BAD_REQUEST");
        p.capacity_paused_until = b.capacityPausedUntil || null;
    }
    if (b.processingFee !== undefined) p.processing_fee = num(b.processingFee, 0, 100000, "processing fee");
    if (b.workDonePercent !== undefined) p.work_done_percent = num(b.workDonePercent, 0, 100, "work done percent");
    if (b.freeRevisions !== undefined) p.free_revisions = Math.trunc(num(b.freeRevisions, 0, 20, "free revisions"));
    if (b.terms !== undefined) {
        const items = arr(b.terms).map((s) => clean(s, 600)).filter(Boolean).slice(0, 20);
        if (!items.length) throw new ExtError(400, "Add at least one term.", "BAD_REQUEST");
        const cur = await getSettings();
        if (JSON.stringify(items) !== JSON.stringify(cur.terms)) {   // changed wording means sellers must accept again
            p.terms = items;
            p.terms_version = `v${new Date().toISOString().slice(0, 10)}-${Math.random().toString(36).slice(2, 6)}`;
        }
    }
    const { data, error } = await supabase.from("ext_settings").update(p).eq("id", true).select().single();
    if (error) rpcFail(error, "adminUpdateSettings");
    return data;
}

export async function adminListRestricted() {
    const { data, error } = await supabase.from("ext_restricted_terms").select("*").order("mode").order("term");
    if (error) rpcFail(error, "adminListRestricted");
    return data || [];
}
export async function adminAddRestricted({ term, mode, note }) {
    const t = String(term || "").toLowerCase().trim();
    if (!/^[a-z0-9 ]{2,40}$/.test(t)) throw new ExtError(400, "Use 2 to 40 letters or numbers.", "BAD_REQUEST");
    if (!["block", "review"].includes(mode)) throw new ExtError(400, "Choose block or review.", "BAD_REQUEST");
    const { data, error } = await supabase.from("ext_restricted_terms").upsert({ term: t, mode, note: clean(note, 200) || null }, { onConflict: "term" }).select().single();
    if (error) rpcFail(error, "adminAddRestricted");
    return data;
}
export async function adminDeleteRestricted(id) {
    assertUuid(id, "word");
    const { error } = await supabase.from("ext_restricted_terms").delete().eq("id", id);
    if (error) rpcFail(error, "adminDeleteRestricted");
}

export async function adminListStaff() {
    const [staff, admins] = await Promise.all([
        supabase.from("ext_staff").select("*"),
        supabase.from("profiles").select("id, name, email").eq("role", "admin"),
    ]);
    if (staff.error) rpcFail(staff.error, "adminListStaff");
    const by = new Map((staff.data || []).map((s) => [s.user_id, s]));
    return (admins.data || []).map((a) => ({ ...a, staff: by.get(a.id) || null }));
}
export async function adminUpsertStaff({ userId, role = "executive", onDuty = true }) {
    assertUuid(userId, "person");
    if (!["executive", "lead"].includes(role)) throw new ExtError(400, "Invalid role.", "BAD_REQUEST");
    const { data, error } = await supabase.from("ext_staff").upsert({ user_id: userId, role, on_duty: !!onDuty }, { onConflict: "user_id" }).select().single();
    if (error) rpcFail(error, "adminUpsertStaff");
    return data;
}
export async function adminRemoveStaff(userId) {
    assertUuid(userId, "person");
    const { error } = await supabase.from("ext_staff").delete().eq("user_id", userId);
    if (error) rpcFail(error, "adminRemoveStaff");
}

/* ------------------------------------------------------------------ sweep (called by cron) */

export async function runSweep() {
    const actions = await call("ext_sweep", {}, "sweep");
    if (!actions?.length) return { actions: 0 };
    const ids = uniq(actions.map((a) => a.order_id));
    const { data: rows } = await supabase.from("ext_orders").select("id, order_no, service_name, seller_id, assigned_to").in("id", ids);
    const by = new Map((rows || []).map((r) => [r.id, r]));

    const breaches = [];
    for (const a of actions) {
        const o = by.get(a.order_id);
        if (!o) continue;
        switch (a.action) {
            case "held_no_response":
                await tellSeller(o.seller_id, o.id, { type: "ext_order_status", title: "Your order is on hold", body: "We could not reach you for 5 days. Please reply so we can continue." }); break;
            case "held_no_approval":
                await tellSeller(o.seller_id, o.id, { type: "ext_order_status", title: "Your order is on hold", body: "Your creative was not approved within 7 days. Open your order to continue." }); break;
            case "approval_reminder":
                await tellSeller(o.seller_id, o.id, { type: "ext_order_reminder", title: "Please approve your ad", body: `Your creative has been waiting for ${a.hours} hours.`, whatsapp: a.hours === 48 }); break;
            case "cancelled_timeout":
                await tellSeller(o.seller_id, o.id, { type: "ext_order_cancelled", title: "Your order was cancelled", body: `We could not reach you for 10 days. ${inr(a.refund)} was returned to your credits.` });
                await tellOps(o.id, { title: `Auto-cancelled: ${o.order_no}`, body: "No seller response for 10 days." }, o.assigned_to); break;
            case "paused_product":
                await tellSeller(o.seller_id, o.id, { type: "ext_order_status", title: "Your campaign was paused", body: "The promoted product is out of stock or not published. Choose another product or extend the end date." });
                await tellOps(o.id, { title: `Paused (product): ${o.order_no}`, body: "Offer the seller a different product." }, o.assigned_to); break;
            case "mid_check":
                await tellOps(o.id, { title: `Day ${a.day} check due: ${o.order_no}`, body: "Review delivery and adjust audience or creative if it is weak." }, o.assigned_to); break;
            case "sla_breach": breaches.push(o); break;
            default: break;
        }
    }
    if (breaches.length) {
        await notifyAdmins({
            type: "ext_sla_breach", title: `${breaches.length} order${breaches.length > 1 ? "s" : ""} past the target time`,
            body: breaches.slice(0, 5).map((b) => b.order_no).join(", ") + (breaches.length > 5 ? " and more" : ""), link: "/ads?tab=external&overdue=1",
        }).catch(() => { });
    }
    return { actions: actions.length };
}