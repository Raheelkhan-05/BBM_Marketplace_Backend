// controllers/orderBook.controller.js
// ORDER BOOK: a standalone CRM log. A salesperson punches an order taken for a customer; the company's team
// (admin / members) then moves it  placed -> processed -> shipped (LR + bill, both optional) -> completed.
// It never touches the marketplace orders, wallet or stock. Prices on the order are logged as entered, but, exactly like a
// quotation, the catalog prices also become the customer's custom price (by GST number): set at once when the customer
// is on BBM, and applied automatically when they join with that GST number. The salesperson can switch this off per order.
// Catalog products are ordered in whole packs or master packs (never single units).
// RECIPIENTS: the salesperson chooses WHICH of the customer's contacts get the order updates (at least one, each with a
// mobile number and/or an email). They are stored on the order (order_book_orders.recipients) and every one of them is
// messaged (email + WhatsApp) when the order is placed and on EVERY status change: processed, shipped, completed, cancelled.
// Contacts typed here are saved on the customer too.
// The buyer address is filled from the GST number (editable) and is also saved on the customer when it has none.
// An optional Purchase Order (PO) number can be added to an order; it is searchable in the Order Book.
// LIST FILTERS: search, status (placed / processed / shipped / completed / cancelled, or "pending" = the first three),
// from / to (YYYY-MM-DD, India time) and, on the team side only, salesperson (user id).
// DATES MEAN "WHAT HAPPENED IN THE PERIOD", and every order is counted once, at its LATEST stage:
//   completed / cancelled -> inside the range by their completed / cancelled date
//   placed / processed / shipped -> any order that reached that stage before the end of the range (it keeps rolling forward until completed)
// This is done by two columns the database keeps itself: stage_at and stage_from (see the migration).
import multer from "multer";
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { isUuid, RFQ_UNITS } from "../services/rfqValidation.js";
import { resolveGstin, addOne } from "./sellerCustomers.controller.js";
import { validateGSTIN, fetchGstinDetails } from "../services/gst.service.js";
import { logActivity, getTeamContext } from "../services/team.service.js";
import { pingCustomersChanged } from "../services/salesSync.service.js";
import { notifyUser } from "../services/realtimeBroadcast.js";
import { getSalesActor, str, safeSearch, cleanGstin, round2, GSTIN_RE } from "../services/salesThreads.service.js";
import { BUCKET, STATUSES, LIST_COLS, orderDto, eventDto, signDocs, broadcast } from "../services/orderBook.service.js";
import { notifyOrderPlaced, notifyOrderStatus } from "../services/orderBookNotify.service.js";
import { productDetails } from "../services/orderBookProduct.service.js";
import { saveContactsForCustomer } from "../services/sellerCustomerContact.service.js";
import { parseContact, parseContactList } from "../services/customerContacts.service.js";
import { applyOrderCustomPrices } from "../services/salesQuotePricing.service.js";
import { notifyDispatchersOrderPlaced } from "../services/dispatcherNotify.service.js";
import { loadSalesperson } from "../services/salespersonCopy.service.js";

const MAX_LINES = 20;
const MAX_RECIPIENTS = 10;
const NO_SELLER = "Your company's seller account isn't approved yet, so products can't be added.";
const NO_CONTACT = "Choose at least one contact (a mobile number or an email) to send the order updates to.";
const SUB_SELECT = "*, hs_generic_product_brands!inner(id, name, brand_name, image, images, description, manufacturer, model_no, specifications, deleted_at)";
const ALLOWED_EXT = new Set(["jpg", "jpeg", "png", "webp", "gif", "heic", "pdf", "doc", "docx", "xls", "xlsx", "csv", "txt"]);
const PINCODE_RE = /^\d{6}$/;
const round4 = (x) => Math.round(x * 1e4) / 1e4;
const NO_PRICING = { status: "none", buyerName: null, applied: [], removed: [], unchanged: [], skipped: [] };
const OPEN = ["placed", "processed", "shipped"];

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const oops = (res, e) => { console.error("[order book]", e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };
const flatSub = ({ hs_generic_product_brands, ...rest }) => ({ ...rest, brand: hs_generic_product_brands || null });

// The shared orderDto plus the optional PO number and who the updates go to.
const dtoOf = (row, docs) => ({
    ...orderDto(row, docs),
    poNumber: row?.po_number || null,
    recipients: Array.isArray(row?.recipients) ? row.recipients : [],
});

/* ------------------------------ who is calling ------------------------------ */
function salesScope(req) {
    const a = getSalesActor(req);
    return { companyId: a.ownerId, sellerId: a.sellerId, actorId: a.actorId, actorName: a.actorName, salespersonId: a.actorId, teamId: req.sales?.teamId || null };
}
function teamScope(req) {
    const actorId = req.actor?.id || req.user.id;
    return {
        companyId: req.user.id, sellerId: req.sellerId, actorId,
        actorName: String(req.actor?.name || req.user?.name || "Team member").trim().slice(0, 120),
        salespersonId: null, teamId: req.obTeam?.teamId || null,
    };
}

// After requireAuth + requireApprovedSeller: keeps salespeople out of the team-side endpoints.
export async function requireOrderBookTeam(req, res, next) {
    try {
        const ctx = await getTeamContext(req.actor?.id || req.user.id);
        if (ctx.isMember && ctx.role === "salesperson") return fail(res, 403, "Not available for salespeople.");
        req.obTeam = ctx;
        next();
    } catch (e) { oops(res, e); }
}

/* ------------------------------ customer helpers (same rules as enquiries) ------------------------------ */
async function canonicalCustomerName({ sellerId, companyId, gstin }) {
    if (!gstin || !GSTIN_RE.test(gstin)) return "";
    try {
        if (sellerId) {
            const { data } = await supabase.from("seller_customers").select("business_name")
                .eq("seller_id", sellerId).eq("gstin", gstin).limit(1).maybeSingle();
            if (data?.business_name) return String(data.business_name).slice(0, 160);
        }
        const r = await resolveGstin(gstin, companyId);
        if ((r?.state === "registered" || r?.state === "unregistered") && r.name) return String(r.name).slice(0, 160);
    } catch (e) { console.error("[order book] gst lookup failed:", e?.message || e); }
    return "";
}

// Keeps the customer in the salesperson's customer list, WITH the contacts used on the order. Never fails the order.
//  - new customer (GST number given): added with all the contacts and the address.
//  - customer already in the list (picked, or the same GST typed again): contacts that are not saved yet are ADDED next to
//    the existing ones (the same number / email is never saved twice), and an empty address is filled in.
async function ensureCustomer({ s, customerId, gstin, contacts, address }) {
    try {
        let result = null;
        if (gstin) {
            const out = await addOne(s.sellerId, s.companyId, gstin, "gst", {
                assigned_to: s.actorId, assigned_by: s.actorId, assigned_kind: "self", assigned_at: new Date().toISOString(),
                contacts, addr: address,
            });
            result = out?.result || null;
            if (result === "added" || result === "invited") {
                Promise.resolve(pingCustomersChanged(s.companyId, [s.actorId])).catch(() => { /* best effort */ });
            }
        }
        if (result !== "added" && result !== "invited") {
            await saveContactsForCustomer({ sellerId: s.sellerId, companyId: s.companyId, actorId: s.actorId, customerId, gstin, contacts, address });
        }
    } catch (e) { console.error("[order book] add customer failed:", e?.message || e); }
}

// POST /api/sales/gst-address { gstin } -> { name, address, city, state, pincode }
// Registered BBM buyers: their saved business profile first. Otherwise (or if it has no address) the GST provider
// (fetchGstinDetails has a short cache, so repeat lookups don't cost another credit).
export async function gstAddress(req, res) {
    try {
        const v = validateGSTIN(req.body?.gstin);
        if (!v.valid) return fail(res, 400, v.reason || "Enter a valid GST number.");
        const gstin = v.gstin;
        let name = "", address = "", city = "", state = "", pincode = "";

        try {
            const { data, error } = await supabaseAdmin.from("business_profiles")
                .select("legal_name, trade_name, display_name, registered_address, district, state, pincode")
                .eq("gstin", gstin).limit(1);
            if (error) throw error;
            const bp = data?.[0];
            if (bp) {
                name = (bp.display_name || bp.trade_name || bp.legal_name || "").trim();
                address = (bp.registered_address || "").trim();
                city = (bp.district || "").trim();
                state = (bp.state || "").trim();
                pincode = (bp.pincode || "").trim();
            }
        } catch (e) { console.error("[order book] profile address lookup failed:", e?.message || e); }

        if (!address) {
            const g = await fetchGstinDetails(gstin);
            const m = g?.mapped;
            if (m) {
                name = name || (m.trade_name || m.legal_name || "").trim();
                address = (m.registered_address || "").trim();
                city = city || (m.district || "").trim();
                state = state || (m.state || "").trim();
                pincode = pincode || (m.pincode || "").trim();
            }
        }
        res.json({ success: true, found: !!(name || address), gstin, name, address, city, state, pincode });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ lines ------------------------------ */
// Catalog product: sold in whole packs or master packs. The pack sizes come from the listing in the database, never from
// the browser. Typed-name product (no pack data): quantity + unit, as before.
//   unit      "Pack" | "Master Pack" (catalog)  or the typed unit (manual)
//   quantity  number of packs / master packs     unitPrice  per pack / master pack (GST included)
//   baseUnit, unitsPerSaleUnit, totalUnits, perUnitPrice  (catalog only) the same line in the listing's own unit
// Returns { items, subsById } - subsById (the catalog listings read here) is reused for the custom-price step.
async function buildItems(raw, sellerId) {
    if (!Array.isArray(raw) || !raw.length || raw.length > MAX_LINES) return { status: 400, error: `Add between 1 and ${MAX_LINES} products.` };
    const ids = raw.map((i) => i?.productSubmissionId).filter(Boolean);
    if (ids.some((id) => !isUuid(id)) || new Set(ids).size !== ids.length) return { status: 400, error: "The product list is invalid." };

    const byId = new Map();
    if (ids.length) {
        const { data, error } = await supabase.from("seller_product_submissions").select(SUB_SELECT)
            .eq("seller_id", sellerId).in("id", ids).neq("review_status", "rejected")
            .is("hs_generic_product_brands.deleted_at", null);
        if (error) throw error;
        (data || []).forEach((r) => { const s = flatSub(r); byId.set(s.id, s); });
    }

    const items = [];
    for (const r of raw) {
        let sub = null;
        if (r.productSubmissionId) {
            sub = byId.get(r.productSubmissionId);
            if (!sub) return { status: 404, error: "One of the products isn't in your company's catalog." };
        }
        const name = sub ? (sub.brand?.name || sub.product_name) : str(r.productName, 200);
        if (name.length < 2) return { status: 400, error: "Enter the product name." };
        const quantity = Number(r.quantity), unitPrice = Number(r.unitPrice);
        if (!(quantity > 0) || quantity > 1e9) return { status: 400, error: `Enter a valid quantity for ${name}.` };
        if (!(unitPrice > 0) || unitPrice > 1e8) return { status: 400, error: `Enter a valid price for ${name}.` };

        if (!sub) {
            const unit = r.unit;
            if (!RFQ_UNITS.includes(unit)) return { status: 400, error: `Select a unit for ${name}.` };
            const q = Math.round(quantity * 1e4) / 1e4;
            items.push({
                submissionId: null, productName: name, brandName: "", image: null,
                unit, quantity: q, unitPrice: round4(unitPrice), lineTotal: round2(q * unitPrice), details: null,
            });
            continue;
        }

        const pack = Number(sub.pack_size) > 0 ? Number(sub.pack_size) : 1;
        const per = Number(sub.units_per_master_pack) > 1 ? Number(sub.units_per_master_pack) : 0;
        const basis = r.basis === "per_pack" || r.basis === "per_master_pack" ? r.basis : (per ? "per_master_pack" : "per_pack");
        if (basis === "per_master_pack" && !per) return { status: 400, error: `${name} isn't sold in master packs. Choose packs.` };
        const word = basis === "per_master_pack" ? "master packs" : "packs";
        if (!Number.isInteger(quantity)) return { status: 400, error: `Enter a whole number of ${word} for ${name}.` };

        const unitsPerSaleUnit = basis === "per_master_pack" ? pack * per : pack;
        items.push({
            submissionId: sub.id, productName: name,
            brandName: sub.brand?.brand_name || sub.brand_name || "",
            image: sub.image || sub.brand?.image || null,
            basis, unit: basis === "per_master_pack" ? "Master Pack" : "Pack",
            quantity, unitPrice: round4(unitPrice), lineTotal: round2(quantity * unitPrice),
            baseUnit: sub.unit || "", unitsPerSaleUnit: round4(unitsPerSaleUnit),
            totalUnits: round4(quantity * unitsPerSaleUnit), perUnitPrice: round4(unitPrice / unitsPerSaleUnit),
            details: productDetails(sub),   // snapshot: pack sizes, HSN, specs, documents
        });
    }
    return { items, subsById: byId };
}

/* ------------------------------ shared reads ------------------------------ */
function countsOf(rows) {
    const c = { all: 0, placed: 0, processed: 0, shipped: 0, completed: 0, cancelled: 0 };
    for (const r of rows || []) { c[r.status] = Number(r.n) || 0; c.all += Number(r.n) || 0; }
    return c;
}

/* ------------------------------ list filters (date + salesperson) ------------------------------ */
// from / to arrive as plain days (YYYY-MM-DD) and are read as INDIA days (IST), because that is how the team sees dates.
// A single date is sent as from = to. Only one of them is also fine (on/after, or up to and including).
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;
function dayStart(s) {
    if (!DAY_RE.test(String(s || ""))) return null;
    const t = Date.parse(`${s}T00:00:00+05:30`);
    return Number.isNaN(t) ? null : t;
}

function parseListFilters(query, scope) {
    let a = dayStart(query.from), b = dayStart(query.to);
    if (a != null && b != null && a > b) [a, b] = [b, a];
    // The salesperson filter only exists on the team side. A salesperson is always limited to their own orders.
    const salesperson = !scope.salespersonId && isUuid(query.salesperson) ? String(query.salesperson) : "";
    return {
        fromIso: a != null ? new Date(a).toISOString() : "",
        toIso: b != null ? new Date(b + DAY_MS).toISOString() : "",   // exclusive: the start of the day after "to"
        salesperson,
    };
}

// company + salesperson + date window. Status and search are added by the caller.
// Finished orders: stage_from = stage_at = their completed / cancelled date, so both bounds apply.
// Open orders: stage_from is "infinity" (never cut off by the start), stage_at = date of their latest stage (must be before the end).
function applyListFilters(query, scope, f) {
    if (scope.salespersonId) query = query.eq("salesperson_id", scope.salespersonId);
    else if (f.salesperson) query = query.eq("salesperson_id", f.salesperson);
    if (f.fromIso) query = query.gte("stage_from", f.fromIso);
    if (f.toIso) query = query.lt("stage_at", f.toIso);
    return query;
}

/* ------------------------------ money in the list ------------------------------ */
// The same search the list uses, kept in one place so the list and its total always agree.
const applySearch = (query, q) =>
    q ? query.or(`customer_name.ilike.%${q}%,order_no.ilike.%${q}%,customer_gstin.ilike.%${q}%,po_number.ilike.%${q}%`) : query;

// Counts AND money per status for the current filters, from one SQL function with the same rules as the list.
// Also gives "pending" (placed + processed + shipped) and "all". Money is added in whole paise (no rounding drift).
function summaryOf(rows) {
    const cents = {}, n = {};
    for (const r of rows || []) { cents[r.st] = Math.round((Number(r.amt) || 0) * 100); n[r.st] = Number(r.n) || 0; }
    const money = (c) => Number((c / 100).toFixed(2));
    const counts = {}, amounts = {};
    const put = (key, list) => {
        counts[key] = list.reduce((a, s) => a + (n[s] || 0), 0);
        amounts[key] = money(list.reduce((a, s) => a + (cents[s] || 0), 0));
    };
    STATUSES.forEach((s) => put(s, [s]));
    put("pending", OPEN);
    put("all", [...new Set([...STATUSES, ...Object.keys(n)])]);
    return { counts, amounts };
}

async function listSummary(scope, f, q) {
    const { data, error } = await supabase.rpc("order_book_summary", {
        p_company: scope.companyId,
        p_salesperson: scope.salespersonId || f.salesperson || null,
        p_from: f.fromIso || null,
        p_to: f.toIso || null,
        p_q: q || null,
    });
    if (error) throw error;
    return summaryOf(data);
}

// Real names of the salespeople, read from their profiles (fixes the generic "Salesperson" label, old orders too).
async function nameMap(rows) {
    const ids = [...new Set((rows || []).map((r) => r.salesperson_id).filter(Boolean))];
    if (!ids.length) return new Map();
    const { data, error } = await supabase.from("profiles").select("id, name").in("id", ids);
    if (error) { console.error("[order book] names lookup failed:", error.message); return new Map(); }
    return new Map((data || []).filter((p) => p.name).map((p) => [p.id, String(p.name).trim()]));
}

const GENERIC = new Set(["", "salesperson", "team member", "team", "system"]);
const isReal = (n) => !!n && !GENERIC.has(String(n).trim().toLowerCase());

// One user's real name from profiles (falls back to what was passed in, if that is a real name).
async function realName(userId, fallback) {
    if (userId) {
        const { data } = await supabase.from("profiles").select("name").eq("id", userId).maybeSingle();
        if (isReal(data?.name)) return String(data.name).trim().slice(0, 120);
    }
    return isReal(fallback) ? String(fallback).trim().slice(0, 120) : String(fallback || "").trim().slice(0, 120);
}

// Names for many actors at once (event rows).
async function actorNames(events) {
    const ids = [...new Set((events || []).map((e) => e.actor_id).filter(Boolean))];
    if (!ids.length) return new Map();
    const { data, error } = await supabase.from("profiles").select("id, name").in("id", ids);
    if (error) { console.error("[order book] actor names failed:", error.message); return new Map(); }
    return new Map((data || []).filter((p) => isReal(p.name)).map((p) => [p.id, String(p.name).trim()]));
}

async function listFor(req, res, scope) {
    try {
        res.set("Cache-Control", "no-store");
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 15, 1), 100);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const q = safeSearch(req.query.q);
        const status = STATUSES.includes(req.query.status) || req.query.status === "pending" ? req.query.status : "";
        const f = parseListFilters(req.query, scope);

        // po_number is added on top of the shared column list so the PO shows in the list and can be searched.
        let query = supabase.from("order_book_orders").select(`${LIST_COLS}, po_number`, { count: "exact" }).eq("company_id", scope.companyId);
        query = applyListFilters(query, scope, f);
        if (status === "pending") query = query.in("status", OPEN);
        else if (status) query = query.eq("status", status);
        query = applySearch(query, q);
        query = query.order("last_activity_at", { ascending: false }).order("id", { ascending: true }).range(offset, offset + limit - 1);

        const first = offset === 0;
        const [list, base, searched] = await Promise.all([
            query,
            first ? listSummary(scope, f, "") : null,           // tab numbers + cards ignore the search box (as before)
            first && q ? listSummary(scope, f, q) : null,       // the "Total value" line follows the search too
        ]);
        if (list.error) throw list.error;

        const rows = list.data || [];
        const names = await nameMap(rows);
        const items = rows.map((r) => {
            const d = dtoOf(r);
            return { ...d, salespersonName: names.get(r.salesperson_id) || d.salespersonName };
        });
        const body = { success: true, items, total: list.count ?? items.length, hasMore: offset + items.length < (list.count ?? 0) };
        if (first) {
            body.counts = base.counts;
            body.amounts = base.amounts;
            body.amount = (searched || base).amounts[status || "all"];
        }
        res.json(body);
    } catch (e) { oops(res, e); }
}

async function detailFor(req, res, scope) {
    try {
        res.set("Cache-Control", "no-store");
        const { id } = req.params;
        if (!isUuid(id)) return fail(res, 404, "Order not found.");
        let q = supabase.from("order_book_orders").select("*").eq("id", id).eq("company_id", scope.companyId);
        if (scope.salespersonId) q = q.eq("salesperson_id", scope.salespersonId);
        const { data: row, error } = await q.maybeSingle();
        if (error) throw error;
        if (!row) return fail(res, 404, "Order not found.");
        const [ev, docs] = await Promise.all([
            supabase.from("order_book_events").select("*").eq("order_id", row.id).order("created_at", { ascending: true }).limit(200),
            signDocs(row),
        ]);
        if (ev.error) throw ev.error;
        const names = await nameMap([row]);
        const d = dtoOf(row, docs);
        const who = await actorNames(ev.data);
        res.json({
            success: true,
            order: { ...d, salespersonName: names.get(row.salesperson_id) || d.salespersonName },
            events: (ev.data || []).map((e) => {
                const dto = eventDto(e);
                const name = who.get(e.actor_id);
                // the old text said "Order punched by Salesperson": put the real name in
                const body = name && /^Order punched by /i.test(dto.body || "") ? `Order punched by ${name}` : dto.body;
                return { ...dto, body, actorName: name || (isReal(dto.actorName) ? dto.actorName : null) };
            }),
        });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ salesperson ------------------------------ */
export const listMine = (req, res) => listFor(req, res, salesScope(req));
export const getMine = (req, res) => detailFor(req, res, salesScope(req));

// POST /api/sales/order-book
// { customerId?, customerGstin?, customerName?, customerAddress?, customerCity?, customerState?, customerPincode?,
//   recipients: [{ name?, phone?, email? }]   the contacts who get the order updates (at least one),
//   contacts?:   [{ name?, phone?, email? }]   more new contacts to save on the customer (no updates),
//   poNumber?, setCustomPrices? (default true),
//   items:[{productSubmissionId, basis:"per_pack"|"per_master_pack", quantity, unitPrice} | {productName, unit, quantity, unitPrice}], notes? }
// The old customerPhone / customerEmail fields still work and become a single recipient.
// customerId is the picked customer's row id (so contacts can be saved even when they have no GST number).
// With a GST number, the catalog prices also become the customer's BBM prices (see applyOrderCustomPrices).
export async function createOrder(req, res) {
    try {
        const s = salesScope(req);
        if (!s.sellerId) return fail(res, 409, NO_SELLER);
        const me = await loadSalesperson(s.actorId);
        if (me?.name) s.actorName = String(me.name).trim().slice(0, 120);
        const b = req.body || {};

        let customerName = str(b.customerName, 160);
        const gstin = cleanGstin(b.customerGstin);
        if (gstin && !GSTIN_RE.test(gstin)) return fail(res, 400, "Enter a valid 15-character GST number, or leave it empty.");
        if (!customerName && !gstin) return fail(res, 400, "Enter the customer's GST number or company name.");

        // Who gets the order updates.
        let recipients = [];
        if (Array.isArray(b.recipients) && b.recipients.length) {
            const rp = parseContactList(b.recipients, MAX_RECIPIENTS);
            if (rp.error) return fail(res, 400, rp.error);
            recipients = rp.list;
        } else if (str(b.customerPhone, 20) || str(b.customerEmail, 200)) {
            const one = parseContact({ name: b.customerContactName, phone: b.customerPhone, email: b.customerEmail });
            if (one.error) return fail(res, 400, one.error);
            recipients = [one];
        }
        if (!recipients.length) return fail(res, 400, NO_CONTACT);
        if (recipients.length > MAX_RECIPIENTS) return fail(res, 400, `You can send updates to up to ${MAX_RECIPIENTS} contacts.`);

        // Everything to remember on the customer = the recipients + any other new contacts typed.
        const more = parseContactList([...(Array.isArray(b.contacts) ? b.contacts : []), ...recipients]);
        if (more.error) return fail(res, 400, more.error);
        const toSave = more.list;

        const phone = recipients.find((r) => r.phone)?.phone || "";
        const email = recipients.find((r) => r.email)?.email || "";

        const customerId = isUuid(b.customerId) ? String(b.customerId) : "";
        const poNumber = str(b.poNumber, 60);
        const setCustomPrices = b.setCustomPrices !== false;

        const address = str(b.customerAddress, 400), city = str(b.customerCity, 80), stateName = str(b.customerState, 60);
        const pincode = str(b.customerPincode, 10).replace(/\s/g, "");
        if (pincode && !PINCODE_RE.test(pincode)) return fail(res, 400, "Enter a valid 6-digit pincode, or leave it empty.");

        const built = await buildItems(b.items, s.sellerId);
        if (built.error) return fail(res, built.status, built.error);
        const items = built.items;
        const total = round2(items.reduce((a, i) => a + i.lineTotal, 0));

        if (gstin) {
            const official = await canonicalCustomerName({ sellerId: s.sellerId, companyId: s.companyId, gstin });
            if (official) customerName = official;
        }
        if (!customerName) customerName = `GSTIN ${gstin}`;

        const now = new Date().toISOString();
        const { data: row, error } = await supabase.from("order_book_orders").insert({
            company_id: s.companyId, seller_id: s.sellerId, salesperson_id: s.actorId, salesperson_name: s.actorName,
            customer_name: customerName, customer_gstin: gstin || null, customer_phone: phone || null, customer_email: email || null,
            recipients,
            customer_address: address || null, customer_city: city || null, customer_state: stateName || null, customer_pincode: pincode || null,
            po_number: poNumber || null,
            items, total_amount: total, notes: str(b.notes, 1000) || null,
            status: "placed", last_activity_at: now, updated_at: now,
        }).select("*").single();
        if (error) throw error;

        // Custom prices by GST number, started right away so it runs alongside the work below. It never throws.
        const pricingP = setCustomPrices && gstin
            ? applyOrderCustomPrices({ sellerId: s.sellerId, ownerId: s.companyId, actorId: s.actorId, gstin, items, subsById: built.subsById })
            : Promise.resolve(NO_PRICING);

        await supabase.from("order_book_events").insert({
            order_id: row.id, actor_id: s.actorId, actor_name: s.actorName, kind: "created",
            body: `Order punched by ${s.actorName}`,
        });
        // Started before the slow steps below so the contacts and address are saved right away.
        ensureCustomer({ s, customerId, gstin, contacts: toSave, address: { address, city, state: stateName, pincode } });

        try {
            await logActivity({
                teamId: s.teamId, actorId: s.actorId, actorRole: "member", category: "sales", action: "order_book.placed",
                label: `Punched order ${row.order_no} for ${customerName}`, entityType: "order_book", entityId: row.id,
                meta: { link: `/sell/order-book/${row.id}`, total },
            });
        } catch { /* best effort */ }

        // Wait for the prices BEFORE greeting the customer, so the product links in their message already show them.
        const customPricing = await pricingP;
        if (customPricing.status === "done" && (customPricing.applied.length || customPricing.removed.length)) {
            try {
                await logActivity({
                    teamId: s.teamId, actorId: s.actorId, actorRole: "member", category: "sales", action: "order_book.custom_price",
                    label: `Set order prices for ${customPricing.buyerName || customerName} (${customPricing.applied.length} product${customPricing.applied.length === 1 ? "" : "s"})`,
                    entityType: "order_book", entityId: row.id, meta: { link: "/sell/customers", orderId: row.id },
                });
            } catch { /* best effort */ }
        }

        broadcast({ companyId: s.companyId, salespersonId: s.actorId, payload: { kind: "created", orderId: row.id, orderNo: row.order_no, customer: customerName, status: "placed" } });
        notifyUser(s.companyId, {
            type: "order_book_new", title: `New order ${row.order_no}`,
            body: `${s.actorName} punched an order for ${customerName}.`, link: `/sell/order-book/${row.id}`,
        }).catch(() => { /* best effort */ });

        // Greet the chosen contacts: order received + order and billing details (email / WhatsApp). Never blocks the response.
        notifyOrderPlaced(row).catch((e) => console.error("[order book] order-placed notify failed:", e?.message || e));
        // Alert every active dispatcher (WhatsApp and/or email). Never blocks the response.
        notifyDispatchersOrderPlaced(row, { salespersonName: s.actorName })
            .catch((e) => console.error("[order book] dispatcher notify failed:", e?.message || e));

        res.json({ success: true, order: dtoOf(row), customPricing, message: "Order punched." });
    } catch (e) { oops(res, e); }
}

/* ------------------------------ team (admin / members) ------------------------------ */
export const listTeam = (req, res) => listFor(req, res, teamScope(req));
export const getTeam = (req, res) => detailFor(req, res, teamScope(req));

export async function countsTeam(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const { data, error } = await supabase.rpc("order_book_counts", { p_company: req.user.id, p_salesperson: null });
        if (error) throw error;
        res.json({ success: true, counts: countsOf(data) });
    } catch (e) { oops(res, e); }
}

// GET /api/seller/order-book/salespeople -> { salespeople: [{ id, name }] }   (feeds the Salesperson filter)
// The company's current salespeople, plus anyone who has punched an order before (even if they were removed since),
// so old orders can still be filtered by who punched them.
export async function listSalespeople(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const companyId = req.user.id;
        const ids = new Set();
        const typed = new Map();   // the name stored on the order, used only when the profile has no real name

        const teamId = req.obTeam?.teamId;
        if (teamId) {
            const { data, error } = await supabaseAdmin.from("team_members").select("user_id").eq("team_id", teamId).eq("role", "salesperson");
            if (error) throw error;
            (data || []).forEach((m) => ids.add(String(m.user_id)));
        }

        const { data: past, error: pastErr } = await supabase.from("order_book_orders").select("salesperson_id, salesperson_name")
            .eq("company_id", companyId).order("created_at", { ascending: false }).limit(1000);
        if (pastErr) throw pastErr;
        for (const r of past || []) {
            if (!r.salesperson_id) continue;
            const id = String(r.salesperson_id);
            ids.add(id);
            if (!typed.has(id) && isReal(r.salesperson_name)) typed.set(id, String(r.salesperson_name).trim());
        }

        const list = [...ids];
        const byId = new Map();
        if (list.length) {
            const { data: profs, error } = await supabase.from("profiles").select("id, name").in("id", list);
            if (error) throw error;
            (profs || []).forEach((p) => { if (isReal(p.name)) byId.set(String(p.id), String(p.name).trim()); });
        }

        const salespeople = list
            .map((id) => ({ id, name: byId.get(id) || typed.get(id) || "Salesperson" }))
            .sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
        res.json({ success: true, salespeople });
    } catch (e) { oops(res, e); }
}

async function loadTeamRow(req, res) {
    const { id } = req.params;
    if (!isUuid(id)) { fail(res, 404, "Order not found."); return null; }
    const { data, error } = await supabase.from("order_book_orders").select("*").eq("id", id).eq("company_id", req.user.id).maybeSingle();
    if (error) throw error;
    if (!data) { fail(res, 404, "Order not found."); return null; }
    return data;
}

const VERB = { processed: "Marked as processed", shipped: "Marked as shipped", completed: "Completed", cancelled: "Cancelled" };
const NOTE = { processed: "is now being processed", shipped: "has been shipped", completed: "is completed", cancelled: "was cancelled" };

// One guarded step. The UPDATE only matches while the order is still in `row.status`,
// so two people clicking at once can never double-apply or skip a step.
// On success it answers the request, then (after the response, so it never slows the step) tells the customer's chosen
// contacts by email / WhatsApp for EVERY status: processed, shipped, completed, cancelled. Because of the guarded UPDATE
// the customer is notified exactly once per change. Returns the updated row, or null when nothing was changed.
async function move(req, res, row, to, { patch = {}, eventBody }) {
    const t = teamScope(req);
    t.actorName = await realName(t.actorId, t.actorName);
    const now = new Date().toISOString();
    const { data, error } = await supabase.from("order_book_orders")
        .update({ status: to, updated_at: now, last_activity_at: now, [`${to}_at`]: now, ...patch })
        .eq("id", row.id).eq("company_id", t.companyId).eq("status", row.status).select("*").maybeSingle();
    if (error) throw error;
    if (!data) { fail(res, 409, "Someone just updated this order. Refresh to see the latest status."); return null; }

    await supabase.from("order_book_events").insert({ order_id: row.id, actor_id: t.actorId, actor_name: t.actorName, kind: to, body: eventBody });
    try {
        await logActivity({
            teamId: t.teamId, actorId: t.actorId, actorRole: req.obTeam?.role || "member", category: "sales", action: `order_book.${to}`,
            label: `${VERB[to]} order ${row.order_no}`, entityType: "order_book", entityId: row.id, meta: { link: `/sell/order-book/${row.id}` },
        });
    } catch { /* best effort */ }

    broadcast({ companyId: t.companyId, salespersonId: row.salesperson_id, payload: { kind: to, orderId: row.id, orderNo: row.order_no, customer: row.customer_name, status: to } });
    notifyUser(row.salesperson_id, {
        type: "order_book_update", title: `Order ${row.order_no} ${to}`,
        body: `${row.customer_name}: the order ${NOTE[to]}.`, link: `/sales/order-book/${row.id}`,
    }).catch(() => { /* best effort */ });

    res.json({ success: true, order: dtoOf(data) });

    // Customer + salesperson-copy notifications. `data` is the row AFTER the change, so it carries the LR number,
    // shipping notes and cancel reason. Never blocks or breaks the step; failures are logged by the notify service.
    notifyOrderStatus(data, to, { processedBy: t.actorName })
        .catch((e) => console.error(`[order book] ${row.order_no} ${to} notify failed:`, e?.message || e));

    return data;
}

export async function processOrder(req, res) {
    try {
        const row = await loadTeamRow(req, res); if (!row) return;
        if (row.status !== "placed") return fail(res, 409, "Only a placed order can be marked as processed.");
        await move(req, res, row, "processed", { eventBody: "Order marked as processed" });
    } catch (e) { oops(res, e); }
}

export async function completeOrder(req, res) {
    try {
        const row = await loadTeamRow(req, res); if (!row) return;
        if (row.status !== "shipped") return fail(res, 409, "Ship the order before completing it.");
        await move(req, res, row, "completed", { eventBody: "Order completed" });
    } catch (e) { oops(res, e); }
}

export async function cancelOrder(req, res) {
    try {
        const row = await loadTeamRow(req, res); if (!row) return;
        if (!["placed", "processed"].includes(row.status)) return fail(res, 409, "A shipped order can't be cancelled.");
        const reason = str(req.body?.reason, 300);
        await move(req, res, row, "cancelled", {
            patch: { cancel_reason: reason || null },
            eventBody: reason ? `Order cancelled: ${reason}` : "Order cancelled",
        });
    } catch (e) { oops(res, e); }
}

// POST /api/seller/order-book/:id/ship   multipart: lrNumber?, lrNotes?, lr_proof?, bill?
// The LR number, the LR document and the bill are ALL optional: the team can ship an order without any of them.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024, files: 2 } });
const parseShip = upload.fields([{ name: "lr_proof", maxCount: 1 }, { name: "bill", maxCount: 1 }]);
export const shipUpload = (req, res, next) => parseShip(req, res, (err) => (err
    ? fail(res, 400, err.code === "LIMIT_FILE_SIZE" ? "Files can be up to 10 MB." : "Couldn't read the uploaded files.")
    : next()));

const extOf = (f) => (String(f.originalname || "").split(".").pop() || "").toLowerCase();

export async function shipOrder(req, res) {
    const uploaded = [];
    try {
        const lrNumber = str(req.body?.lrNumber, 60), lrNotes = str(req.body?.lrNotes, 500);
        const lrFile = req.files?.lr_proof?.[0], billFile = req.files?.bill?.[0];
        // Only the files that were actually attached are checked.
        for (const f of [lrFile, billFile]) {
            if (f && !ALLOWED_EXT.has(extOf(f))) return fail(res, 400, "This file type isn't supported. Use a photo, PDF, Word, Excel, CSV or text file.");
        }

        const row = await loadTeamRow(req, res); if (!row) return;
        if (row.status !== "processed") return fail(res, 409, "Mark the order as processed before shipping it.");

        const put = async (file, kind) => {
            const path = `ob/${row.id}/${kind}-${Date.now()}.${extOf(file)}`;
            const { error } = await supabase.storage.from(BUCKET).upload(path, file.buffer, { contentType: file.mimetype, upsert: false });
            if (error) throw error;
            uploaded.push(path);
            return path;
        };
        const lrPath = lrFile ? await put(lrFile, "lr") : null;
        const billPath = billFile ? await put(billFile, "bill") : null;

        const updated = await move(req, res, row, "shipped", {
            patch: { lr_number: lrNumber || null, lr_notes: lrNotes || null, lr_proof_path: lrPath, bill_path: billPath },
            eventBody: lrNumber ? `Order shipped · LR ${lrNumber}` : "Order shipped",
        });
        if (!updated && uploaded.length) supabase.storage.from(BUCKET).remove(uploaded).catch(() => { /* best effort */ });
    } catch (e) {
        if (uploaded.length) supabase.storage.from(BUCKET).remove(uploaded).catch(() => { /* best effort */ });
        oops(res, e);
    }
}