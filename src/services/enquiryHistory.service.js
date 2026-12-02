// services/enquiryHistory.service.js
// A salesperson's past enquiries for one customer: history list, duplicate detection and per-customer counts.
// Scope is the same as the RFQ list: my own threads + the ones I was added to.
// Customers without a GST number are matched by their exact name.
import { supabase } from "../config/supabase.js";
import { isUuid } from "./rfqValidation.js";
import { GSTIN_RE, cleanGstin, str } from "./salesThreads.service.js";

export const DUP_DAYS = 14;          // a same-product enquiry newer than this counts as a duplicate even when closed
const SHARED_MAX = 200;
const COLS = "id, product_name, product_submission_id, quantity, unit, status, sales_outcome, sales_kind, sales_heat, last_entry_preview, created_at, last_activity_at";

// Threads of other salespeople I was added to. [] if the SQL function isn't available.
export async function sharedThreadIds(actorId, ownerId) {
    try {
        const { data, error } = await supabase.rpc("sales_shared_thread_ids", { p_user: actorId, p_owner: ownerId });
        if (error) throw error;
        return [...new Set((data || []).map((r) => r.n_enquiry_id).filter(Boolean))].slice(0, SHARED_MAX);
    } catch (e) {
        console.error("[enquiry history] shared lookup failed:", e?.message || e);
        return [];
    }
}

const scoped = (qb, { ownerId, actorId, shared }) => {
    const base = qb.eq("source", "sales").eq("buyer_id", ownerId);
    return shared.length
        ? base.or(`created_by_actor_id.eq.${actorId},id.in.(${shared.join(",")})`)
        : base.eq("created_by_actor_id", actorId);
};

// Exact, case-insensitive text match for ilike (wildcards escaped).
export const exactLike = (s) => String(s || "").replace(/[\\%_]/g, (m) => `\\${m}`).replace(/\*/g, "").trim();

// { gstin } when a valid GST number is given, else { name }, else null.
export function customerKey(gstinRaw, nameRaw) {
    const g = cleanGstin(gstinRaw);
    if (GSTIN_RE.test(g)) return { gstin: g };
    const name = str(nameRaw, 160);
    return name.length >= 2 ? { name } : null;
}

// { id } for a catalog product, else { name } for a typed one, else null.
export function productKey(idRaw, nameRaw) {
    if (idRaw && isUuid(String(idRaw))) return { id: String(idRaw) };
    const name = str(nameRaw, 200);
    return name.length >= 2 ? { name } : null;
}

export async function fetchRows({ ownerId, actorId, shared, customer, product = null, limit = 20, count = false }) {
    let q = scoped(supabase.from("rfq_enquiries").select(COLS, count ? { count: "exact" } : undefined), { ownerId, actorId, shared });
    q = customer.gstin ? q.eq("customer_gstin", customer.gstin) : q.ilike("customer_name", exactLike(customer.name));
    if (product?.id) q = q.eq("product_submission_id", product.id);
    else if (product?.name) q = q.ilike("product_name", exactLike(product.name));
    const { data, count: total, error } = await q.order("created_at", { ascending: false }).order("id", { ascending: true }).limit(limit);
    if (error) throw error;
    return { rows: data || [], total: total ?? (data || []).length };
}

export const histDto = (r) => ({
    id: r.id,
    productName: r.product_name || "",
    quantity: r.quantity ?? null,
    unit: r.unit || "",
    createdAt: r.created_at,
    lastActivityAt: r.last_activity_at || r.created_at,
    state: r.status !== "closed" ? "open" : r.sales_outcome === "won" ? "won" : r.sales_outcome === "lost" ? "lost" : "closed",
    kind: r.sales_kind || "enquiry",
    heat: r.sales_heat || null,
    preview: r.product_name ? "" : String(r.last_entry_preview || ""),
});

// Same customer + same product, still open or created within DUP_DAYS. Newest first.
export async function findDuplicates({ ownerId, actorId, customer, product }) {
    const shared = await sharedThreadIds(actorId, ownerId);
    const { rows } = await fetchRows({ ownerId, actorId, shared, customer, product, limit: 10 });
    const cutoff = Date.now() - DUP_DAYS * 864e5;
    return rows.filter((r) => r.status !== "closed" || new Date(r.created_at).getTime() >= cutoff);
}

// Key of a customer in the Map returned by enquiryCountsFor.
export const countKey = (c) => (c.gstin ? `g:${c.gstin}` : `n:${c.name}`);

// customers: [{ gstin, name }] -> Map(countKey -> number of my enquiries). Never throws.
export async function enquiryCountsFor({ ownerId, actorId, customers }) {
    const out = new Map();
    const gstins = [...new Set((customers || []).map((c) => c.gstin).filter((g) => g && GSTIN_RE.test(g)))];
    const names = [...new Set((customers || []).filter((c) => !c.gstin && c.name).map((c) => c.name))];
    if (!gstins.length && !names.length) return out;
    try {
        const ctx = { ownerId, actorId, shared: await sharedThreadIds(actorId, ownerId) };
        const [byGst, byName] = await Promise.all([
            gstins.length
                ? scoped(supabase.from("rfq_enquiries").select("customer_gstin"), ctx).in("customer_gstin", gstins).limit(5000)
                : null,
            names.length
                ? scoped(supabase.from("rfq_enquiries").select("customer_name"), ctx).is("customer_gstin", null).in("customer_name", names).limit(5000)
                : null,
        ]);
        if (byGst?.error) throw byGst.error;
        if (byName?.error) throw byName.error;
        for (const r of byGst?.data || []) { const k = countKey({ gstin: r.customer_gstin }); out.set(k, (out.get(k) || 0) + 1); }
        for (const r of byName?.data || []) { const k = countKey({ name: r.customer_name }); out.set(k, (out.get(k) || 0) + 1); }
    } catch (e) {
        console.error("[enquiry history] counts failed:", e?.message || e);
    }
    return out;
}