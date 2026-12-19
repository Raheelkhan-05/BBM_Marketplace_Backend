// controllers/sellerCustomers.controller.js — a seller's customers
// + salesperson assignment (admins only see/set it). resolveGstin / findExisting / addOne are exported for /api/sales.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { validateGSTIN, fetchGstinDetails } from "../services/gst.service.js";
import { getTeamContext, logActivity } from "../services/team.service.js";
import { pingCustomersChanged } from "../services/salesSync.service.js";
import { loadContacts, contactDto, saveContacts, cleanAddress, addressText, parseContactList } from "../services/customerContacts.service.js";
import { cleanCity } from "../services/cityName.js";

const MAX_BULK = 100;
const isUuid = (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const safeSearch = (q) => String(q || "").replace(/[%_,()\\*]/g, " ").trim().slice(0, 80);
const nameOf = (bp) => bp?.display_name?.trim() || bp?.trade_name?.trim() || bp?.legal_name?.trim() || null;
const placeOf = (bp) => [bp?.district, bp?.state].filter(Boolean).join(", ") || null;
const FILTERS = ["active", "invited", "requests", "credit"];

async function viewerOf(req) {
    const actorId = req.actor?.id || req.user.id;
    const ctx = await getTeamContext(actorId);
    return { actorId, ctx, isAdmin: ctx.isAdmin };
}

async function sellerUserIdOf(sellerId) {
    const { data } = await supabase.from("seller_profiles").select("user_id").eq("id", sellerId).maybeSingle();
    return data?.user_id || null;
}

// Returns { state, gstin, name, location, addr } - addr = { address, city, state, pincode } (full registered address).
export async function resolveGstin(raw, sellerUserId) {
    const v = validateGSTIN(raw);
    const typed = String(raw || "").trim().toUpperCase();
    if (!v.valid) return { state: "invalid", gstin: typed, message: v.reason || "Invalid GST number." };
    const gstin = v.gstin;

    const { data: bp, error } = await supabaseAdmin
        .from("business_profiles")
        .select("user_id, gstin, legal_name, trade_name, display_name, registered_address, district, state, pincode, profiles!inner(id, role, deleted_at)")
        .eq("gstin", gstin)
        .is("profiles.deleted_at", null)
        .eq("profiles.role", "user")
        .maybeSingle();
    if (error) { console.error("[customers] profile lookup failed:", error.message); return { state: "invalid", gstin, message: "Couldn't check this GST number. Try again." }; }

    if (bp) {
        if (bp.user_id === sellerUserId) return { state: "self", gstin, message: "This is your own business." };
        return {
            state: "registered", gstin, userId: bp.user_id, name: nameOf(bp) || "Buyer", location: placeOf(bp),
            addr: cleanAddress({ address: bp.registered_address, city: bp.district, state: bp.state, pincode: bp.pincode }),
        };
    }
    const g = await fetchGstinDetails(gstin);
    if (!g?.mapped) return { state: "invalid", gstin, message: g?.reason || "We couldn't verify this GST number." };
    const m = g.mapped;
    return {
        state: "unregistered", gstin,
        name: m.trade_name || m.legal_name || gstin,
        location: [m.district, m.state].filter(Boolean).join(", ") || null,
        addr: cleanAddress({ address: m.registered_address, city: m.district, state: m.state, pincode: m.pincode }),
    };
}

export async function findExisting(sellerId, { gstin, userId }) {
    let q = supabase.from("seller_customers").select("id, customer_user_id, assigned_to").eq("seller_id", sellerId);
    q = userId ? q.or(`gstin.eq.${gstin},customer_user_id.eq.${userId}`) : q.eq("gstin", gstin);
    const { data } = await q.limit(1).maybeSingle();
    return data || null;
}

async function pool(items, n, fn) {
    const out = new Array(items.length);
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) { const k = i++; out[k] = await fn(items[k]); }
    }));
    return out;
}

// `extra` = extra columns for the new row (assignment) plus, optionally:
//   contacts : [{ name?, phone?, email? }]            - saved as the customer's contacts (first = primary)
//   contact_name / contact_phone / contact_email      - old single-contact form, still accepted
//   addr     : { address, city, state, pincode }      - overrides the address fetched from the GST number
export async function addOne(sellerId, sellerUserId, rawGstin, source, extra = {}) {
    const { contacts, contact_name, contact_phone, contact_email, addr: addrIn, ...rest } = extra;
    const r = await resolveGstin(rawGstin, sellerUserId);
    if (r.state === "invalid" || r.state === "self") return { gstin: r.gstin, result: r.state, message: r.message };

    const existing = await findExisting(sellerId, { gstin: r.gstin, userId: r.userId });
    if (existing) {
        return { gstin: r.gstin, name: r.name, result: "exists", assignedTo: existing.assigned_to || null, customer: { id: existing.id }, message: "Already in your customers." };
    }

    const addr = { ...(r.addr || {}) };
    const typed = cleanAddress(addrIn);
    for (const k of ["address", "city", "state", "pincode"]) if (typed[k]) addr[k] = typed[k];

    const { data, error } = await supabase.from("seller_customers").insert({
        seller_id: sellerId,
        customer_user_id: r.state === "registered" ? r.userId : null,
        gstin: r.gstin, business_name: r.name, location: r.location, source,
        address: addr.address || null, city: addr.city || null, state: addr.state || null, pincode: addr.pincode || null,
        ...rest,
    }).select("id, business_name, gstin, customer_user_id").single();
    if (error) {
        if (error.code === "23505") return { gstin: r.gstin, name: r.name, result: "exists", message: "Already in your customers." };
        console.error("[customers] insert failed:", error.message);
        return { gstin: r.gstin, name: r.name, result: "error", message: "Couldn't save this customer." };
    }

    const list = Array.isArray(contacts) ? contacts
        : contact_phone || contact_email ? [{ name: contact_name || "", phone: contact_phone || "", email: contact_email || "" }] : [];
    if (list.length) {
        try { await saveContacts(sellerId, data.id, rest.assigned_by || rest.assigned_to || null, list); }
        catch (e) { console.error("[customers] contacts save failed:", e?.message || e); }
    }

    return {
        gstin: r.gstin, name: r.name, location: r.location, addr,
        userId: data.customer_user_id || null,
        result: r.state === "registered" ? "added" : "invited",
        customer: { id: data.id, name: data.business_name, gstin: data.gstin },
    };
}

const cleanName = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 160);
const exactLike = (s) => String(s || "").replace(/[\\%_]/g, (m) => `\\${m}`).replace(/\*/g, "").trim();
const hasText = (c) => ["name", "phone", "email"].some((k) => String(c?.[k] || "").trim());

// A customer WITHOUT a GST number, identified by its exact company name.
// extra = assignment columns + { contacts, manual_city }
export async function addManualOne(sellerId, rawName, extra = {}) {
    const { contacts, ...rest } = extra;
    const name = cleanName(rawName);
    if (name.length < 2) return { gstin: null, result: "invalid", message: "Enter the company name, or a GST number." };

    const { data: dup, error: dErr } = await supabase.from("seller_customers").select("id, assigned_to")
        .eq("seller_id", sellerId).ilike("business_name", exactLike(name)).limit(1).maybeSingle();
    if (dErr) { console.error("[customers] manual dup check failed:", dErr.message); return { gstin: null, name, result: "error", message: "Couldn't save this customer." }; }
    if (dup) return { gstin: null, name, result: "exists", assignedTo: dup.assigned_to || null, customer: { id: dup.id }, message: "A customer with this name is already in your list." };

    const { data, error } = await supabase.from("seller_customers").insert({
        seller_id: sellerId, customer_user_id: null, gstin: null, business_name: name, location: null, source: "manual", ...rest,
    }).select("id, business_name, gstin, customer_user_id").single();
    if (error) {
        if (error.code === "23505") return { gstin: null, name, result: "exists", message: "A customer with this name is already in your list." };
        console.error("[customers] manual insert failed:", error.message);
        return { gstin: null, name, result: "error", message: "Couldn't save this customer." };
    }
    if (Array.isArray(contacts) && contacts.length) {
        try { await saveContacts(sellerId, data.id, rest.assigned_by || rest.assigned_to || null, contacts); }
        catch (e) { console.error("[customers] contacts save failed:", e?.message || e); }
    }
    return { gstin: null, name, result: "saved", userId: null, customer: { id: data.id, name: data.business_name, gstin: null } };
}

// Adds a GST number to a customer that has none. The GST records override name / address / city.
// row = { id, gstin, business_name, customer_user_id, assigned_to }
export async function attachGst({ sellerId, companyId, row, rawGstin }) {
    if (!String(rawGstin || "").trim()) return { status: 400, error: "Enter the GST number." };
    if (row.gstin) return { status: 409, error: "This customer already has a GST number." };

    const r = await resolveGstin(rawGstin, companyId);
    if (r.state === "invalid" || r.state === "self") return { status: 400, error: r.message };
    // a customer already linked to a BBM account keeps that account: only its own GST number is acceptable
    if (row.customer_user_id && !(r.state === "registered" && r.userId === row.customer_user_id)) {
        return { status: 409, error: "This customer is already on BBM, so their GST number comes from their BBM profile." };
    }
    const dup = await findExisting(sellerId, { gstin: r.gstin, userId: r.userId });
    if (dup && dup.id !== row.id) return { status: 409, error: "This GST number already belongs to another customer in your company's list." };

    const a = r.addr || {};
    const { data, error } = await supabase.from("seller_customers").update({
        gstin: r.gstin, business_name: r.name, location: r.location,
        customer_user_id: r.state === "registered" ? r.userId : row.customer_user_id || null,
        address: a.address || null, city: a.city || null, state: a.state || null, pincode: a.pincode || null,
    }).eq("id", row.id).eq("seller_id", sellerId).is("gstin", null)
        .select("id, business_name, gstin, customer_user_id").maybeSingle();
    if (error) {
        if (error.code === "23505") return { status: 409, error: "This GST number already belongs to another customer in your company's list." };
        console.error("[customers] attach gst failed:", error.message);
        return { status: 500, error: "Couldn't add the GST number. Try again." };
    }
    if (!data) return { status: 409, error: "This customer already has a GST number." };

    // keep the enquiry history attached: old enquiries were saved under the typed name without a GST number
    try {
        const { error: hErr } = await supabase.from("rfq_enquiries")
            .update({ customer_gstin: r.gstin, customer_name: r.name, ...(a.city ? { customer_city: a.city } : {}) })
            .eq("source", "sales").eq("buyer_id", companyId).is("customer_gstin", null)
            .ilike("customer_name", exactLike(row.business_name));
        if (hErr) throw hErr;
    } catch (e) { console.error("[customers] enquiry relink failed:", e?.message || e); }

    await pingCustomersChanged(companyId, [row.assigned_to]);
    return { ok: true, name: r.name, state: r.state };
}

// Customers saved before addresses existed: fetch the address in the background (a few per request, each tried once
// per server run), save it, and tell the open pages to refresh. Never blocks or fails the response.
const triedAddr = new Set();
export function backfillAddresses({ sellerId, companyId, rows, pingIds = [], max = 4 }) {
    const todo = (rows || []).filter((r) => r.gstin && !r.address && !triedAddr.has(r.id)).slice(0, max);
    if (!todo.length) return;
    if (triedAddr.size > 5000) triedAddr.clear();
    todo.forEach((r) => triedAddr.add(r.id));
    (async () => {
        let saved = 0;
        for (const r of todo) {
            const g = await resolveGstin(r.gstin, companyId);
            const a = g?.addr;
            if (!a?.address) continue;
            const patch = Object.fromEntries(Object.entries(a).filter(([, v]) => v));
            const { error } = await supabase.from("seller_customers").update(patch).eq("id", r.id).eq("seller_id", sellerId).is("address", null);
            if (!error) saved++;
        }
        if (saved) await pingCustomersChanged(companyId, pingIds);
    })().catch((e) => console.error("[customers] address backfill failed:", e?.message || e));
}

// asg = { names: Map } only for admins. Everyone else never receives assignment data.
function toDto(row, profile, stats, asg, extra = {}) {
    const ordered = Number(stats?.orders_count || 0) > 0;
    const registered = !!row.customer_user_id;
    const a = extra.addr || {};
    const dto = {
        id: row.id,
        userId: row.customer_user_id || null,
        status: registered ? "active" : "invited",
        name: row.business_name,
        gstin: row.gstin || null,
        location: row.location || null,
        address: a.address || null, city: a.city || null, state: a.state || null, pincode: a.pincode || null,
        addressLine: addressText({ ...a, location: row.location }) || null,
        source: row.source,
        notesCount: Number(a.notes_count) || 0, source: row.source,
        invitedAt: row.invited_at,
        addedAt: row.created_at,
        ordersCount: Number(stats?.orders_count || 0),
        totalSpent: Number(stats?.total_amount || 0),
        lastOrderAt: stats?.last_order_at || null,
        contactName: ordered ? profile?.name || null : null,
        phone: ordered ? profile?.phone || null : null,
        email: ordered ? profile?.email || null : null,
        credit: registered ? {
            id: row.credit_id || null,
            status: row.credit_status || "none",
            limit: Number(row.credit_limit || 0),
            used: Number(row.credit_used_effective || 0),
            increasePending: !!row.credit_increase_pending,
            attention: !!row.credit_attention,
        } : null,
    };
    if (asg) {
        dto.assignment = row.assigned_to ? {
            userId: row.assigned_to,
            name: asg.names.get(row.assigned_to) || "Salesperson",
            kind: row.assigned_kind === "self" ? "self" : "admin",
            at: row.assigned_at || null,
        } : null;
        dto.contacts = (extra.contacts || []).map(contactDto);
        if (row.contact_name || row.contact_phone || row.contact_email) {
            dto.savedContact = { name: row.contact_name || null, phone: row.contact_phone || null, email: row.contact_email || null };
        }
    }
    return dto;
}

// GET /api/seller/customers?q=&filter=&assignee=all|unassigned|<userId>&limit=&offset=&sync=0
export async function listCustomers(req, res) {
    try {
        const sellerId = req.sellerId;
        const { isAdmin } = await viewerOf(req);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 100);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const filter = FILTERS.includes(req.query.filter) ? req.query.filter : "all";
        const q = safeSearch(req.query.q);
        const assignee = String(req.query.assignee || "");

        if (offset === 0 && req.query.sync !== "0") {
            const { error } = await supabase.rpc("sync_seller_customers_from_orders", { p_seller_id: sellerId });
            if (error) console.error("[customers] sync failed:", error.message);
        }

        let query = supabase.from("seller_customers_v").select("*", { count: "exact" }).eq("seller_id", sellerId);
        if (filter === "active") query = query.not("customer_user_id", "is", null);
        if (filter === "invited") query = query.is("customer_user_id", null);
        if (filter === "requests") query = query.eq("credit_attention", true);
        if (filter === "credit") query = query.eq("credit_status", "approved");
        if (isAdmin && assignee === "unassigned") query = query.is("assigned_to", null);
        else if (isAdmin && isUuid(assignee)) query = query.eq("assigned_to", assignee);
        if (q) query = query.or(`business_name.ilike.%${q}%,gstin.ilike.%${q}%`);
        const { data, count, error } = await query
            .order("credit_attention", { ascending: false })
            .order("created_at", { ascending: false })
            .order("id", { ascending: true })
            .range(offset, offset + limit - 1);
        if (error) throw error;
        const rows = data || [];

        const ids = rows.map((r) => r.id);
        const userIds = rows.map((r) => r.customer_user_id).filter(Boolean);
        const assigneeIds = isAdmin ? [...new Set(rows.map((r) => r.assigned_to).filter(Boolean))] : [];
        const [profRes, statRes, asgRes, addrRes, contactMap] = await Promise.all([
            userIds.length ? supabase.from("profiles").select("id, name, phone, email").in("id", userIds) : Promise.resolve({ data: [] }),
            userIds.length ? supabase.rpc("seller_customer_stats", { p_seller_id: sellerId, p_buyer_ids: userIds }) : Promise.resolve({ data: [] }),
            assigneeIds.length ? supabaseAdmin.from("profiles").select("id, name, email, phone").in("id", assigneeIds) : Promise.resolve({ data: [] }),
            ids.length ? supabase.from("seller_customers").select("id, gstin, address, city, state, pincode, manual_city, notes_count, last_note_at").in("id", ids) : Promise.resolve({ data: [] }),
            isAdmin ? loadContacts(ids) : Promise.resolve(new Map()),
        ]);
        if (statRes.error) console.error("[customers] stats failed:", statRes.error.message);
        const profById = new Map((profRes.data || []).map((p) => [p.id, p]));
        const statById = new Map((statRes.data || []).map((s) => [s.buyer_id, s]));
        const addrById = new Map((addrRes.data || []).map((a) => [a.id, { ...a, city: a.city || a.manual_city || null }]));
        const asg = isAdmin ? { names: new Map((asgRes.data || []).map((p) => [p.id, p.name || p.email || p.phone])) } : null;

        backfillAddresses({ sellerId, companyId: req.user.id, rows: addrRes.data || [], pingIds: [] });

        const body = {
            success: true,
            items: rows.map((r) => toDto(r, profById.get(r.customer_user_id), statById.get(r.customer_user_id), asg,
                { addr: addrById.get(r.id), contacts: contactMap.get(r.id) })),
            total: count ?? rows.length,
            hasMore: offset + rows.length < (count ?? 0),
        };
        if (offset === 0) {
            const head = () => supabase.from("seller_customers_v").select("id", { count: "exact", head: true }).eq("seller_id", sellerId);
            const [a, b, c, d, e] = await Promise.all([
                head(),
                head().not("customer_user_id", "is", null),
                head().is("customer_user_id", null),
                head().eq("credit_attention", true),
                head().eq("credit_status", "approved"),
            ]);
            body.counts = { all: a.count || 0, active: b.count || 0, invited: c.count || 0, requests: d.count || 0, credit: e.count || 0 };
        }
        res.json(body);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// GET /api/seller/customers/salespeople — admins only
export async function listSalespeople(req, res) {
    try {
        const { ctx, isAdmin } = await viewerOf(req);
        if (!isAdmin) return res.status(403).json({ success: false, message: "Only your team admin can do this." });
        if (!ctx.teamId) return res.json({ success: true, items: [] });
        const { data: rows, error } = await supabaseAdmin.from("team_members").select("user_id").eq("team_id", ctx.teamId).eq("role", "salesperson");
        if (error) throw error;
        const ids = (rows || []).map((r) => r.user_id);
        const { data: profs } = ids.length ? await supabaseAdmin.from("profiles").select("id, name, email, phone").in("id", ids) : { data: [] };
        const items = (profs || [])
            .map((p) => ({ userId: p.id, name: p.name || p.email || p.phone || "Salesperson" }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ success: true, items });
    } catch (e) {
        res.status(500).json({ success: false, message: "Couldn't load your salespeople." });
    }
}

// PUT /api/seller/customers/:id/assign { salespersonId: uuid | null } — admins only
export async function assignCustomer(req, res) {
    try {
        const { actorId, ctx, isAdmin } = await viewerOf(req);
        if (!isAdmin) return res.status(403).json({ success: false, message: "Only your team admin can assign customers." });
        if (!isUuid(req.params.id)) return res.status(404).json({ success: false, message: "Customer not found." });

        const sid = req.body?.salespersonId ?? null;
        if (sid !== null && !isUuid(sid)) return res.status(400).json({ success: false, message: "Choose a valid salesperson." });

        const { data: row } = await supabase.from("seller_customers").select("id, business_name, assigned_to")
            .eq("id", req.params.id).eq("seller_id", req.sellerId).maybeSingle();
        if (!row) return res.status(404).json({ success: false, message: "Customer not found." });

        let sp = null;
        if (sid) {
            const { data: m } = await supabaseAdmin.from("team_members").select("user_id, role")
                .eq("team_id", ctx.teamId || "00000000-0000-0000-0000-000000000000").eq("user_id", sid).maybeSingle();
            if (!m || m.role !== "salesperson") return res.status(400).json({ success: false, message: "That person isn't a salesperson on your team." });
            const { data: p } = await supabaseAdmin.from("profiles").select("name, email, phone").eq("id", sid).maybeSingle();
            sp = p?.name || p?.email || p?.phone || "Salesperson";
        }

        const patch = sid
            ? { assigned_to: sid, assigned_by: actorId, assigned_kind: "admin", assigned_at: new Date().toISOString() }
            : { assigned_to: null, assigned_by: null, assigned_kind: null, assigned_at: null };
        const { error } = await supabase.from("seller_customers").update(patch).eq("id", row.id).eq("seller_id", req.sellerId);
        if (error) throw error;

        await pingCustomersChanged(req.user.id, [sid, row.assigned_to]);
        await logActivity({
            teamId: ctx.teamId, actorId, actorRole: "admin", category: "sales",
            action: sid ? "sales.customer_assigned" : "sales.customer_unassigned",
            label: sid ? `Assigned ${row.business_name} to ${sp}` : `Unassigned ${row.business_name}`,
            entityType: "customer", entityId: row.id, meta: { link: "/sell/customers" },
        });
        res.json({ success: true, assignment: sid ? { userId: sid, name: sp, kind: "admin" } : null });
    } catch (e) {
        console.error("[customers] assign failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't update the assignment. Try again." });
    }
}

export async function lookupCustomer(req, res) {
    try {
        const sellerUserId = await sellerUserIdOf(req.sellerId);
        const r = await resolveGstin(req.body?.gstin, sellerUserId);
        let existing = false;
        if (r.state === "registered" || r.state === "unregistered") {
            existing = !!(await findExisting(req.sellerId, { gstin: r.gstin, userId: r.userId }));
        }
        res.json({
            success: true, state: r.state, gstin: r.gstin, name: r.name || null, location: r.location || null,
            addressLine: r.addr ? addressText({ ...r.addr, location: r.location }) || null : null, existing, message: r.message || null,
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

export async function addCustomer(req, res) {
    try {
        const sellerUserId = await sellerUserIdOf(req.sellerId);
        const gstinRaw = String(req.body?.gstin || "").trim();

        const parsed = parseContactList((Array.isArray(req.body?.contacts) ? req.body.contacts : []).filter(hasText));
        if (parsed.error) return res.status(400).json({ success: false, message: parsed.error });

        const rawCity = String(req.body?.city || "").trim();
        const manualCity = cleanCity(rawCity);
        if (rawCity && manualCity.length < 2) return res.status(400).json({ success: false, message: "Enter a valid city name." });

        const extra = parsed.list.length ? { contacts: parsed.list } : {};
        const out = gstinRaw
            ? await addOne(req.sellerId, sellerUserId, gstinRaw, "gst", extra)
            : await addManualOne(req.sellerId, req.body?.name, { ...extra, manual_city: manualCity || null });

        if (["invalid", "self"].includes(out.result)) return res.status(400).json({ success: false, ...out });
        if (out.result === "error") return res.status(500).json({ success: false, ...out });
        if (out.result === "exists") return res.status(409).json({ success: false, ...out });

        if (gstinRaw && manualCity && out.gstin) {   // the GST city always wins; this is only a fallback
            const { error: cErr } = await supabase.from("seller_customers").update({ manual_city: manualCity })
                .eq("seller_id", req.sellerId).eq("gstin", out.gstin);
            if (cErr) console.error("[customers] manual city save failed:", cErr.message);
        }
        res.json({
            success: true, ...out,
            message: out.result === "added" ? `${out.name} added to your customers.`
                : out.result === "saved" ? `${out.name} saved. Add their GST number any time to verify the details.`
                    : `${out.name} saved. Send them an invite to join BBM.`,
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// PATCH /api/seller/customers/:id/gst { gstin }
export async function attachCustomerGst(req, res) {
    try {
        if (!isUuid(req.params.id)) return res.status(404).json({ success: false, message: "Customer not found." });
        const { data: row, error } = await supabase.from("seller_customers")
            .select("id, gstin, business_name, customer_user_id, assigned_to")
            .eq("id", req.params.id).eq("seller_id", req.sellerId).maybeSingle();
        if (error) throw error;
        if (!row) return res.status(404).json({ success: false, message: "Customer not found." });

        const out = await attachGst({ sellerId: req.sellerId, companyId: req.user.id, row, rawGstin: req.body?.gstin });
        if (out.error) return res.status(out.status || 400).json({ success: false, message: out.error });
        res.json({ success: true, name: out.name, state: out.state, message: `GST number added. Details updated from the GST records (${out.name}).` });
    } catch (error) {
        res.status(500).json({ success: false, message: "Couldn't add the GST number. Try again." });
    }
}

export async function bulkAddCustomers(req, res) {
    try {
        const list = req.body?.gstins;
        if (!Array.isArray(list) || !list.length) return res.status(400).json({ success: false, message: "Add at least one GST number." });
        const unique = [...new Set(list.map((g) => String(g || "").trim().toUpperCase()).filter(Boolean))];
        if (unique.length > MAX_BULK) return res.status(400).json({ success: false, message: `You can add up to ${MAX_BULK} GST numbers at a time.` });

        const sellerUserId = await sellerUserIdOf(req.sellerId);
        const results = await pool(unique, 4, (g) => addOne(req.sellerId, sellerUserId, g, "bulk").catch((e) => ({ gstin: g, result: "error", message: e.message })));
        const count = (k) => results.filter((r) => r.result === k).length;
        res.json({
            success: true, results,
            summary: { added: count("added"), invited: count("invited"), exists: count("exists"), failed: count("invalid") + count("self") + count("error") },
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

export async function markInvited(req, res) {
    try {
        if (!isUuid(req.params.id)) return res.status(404).json({ success: false, message: "Customer not found." });
        const { data, error } = await supabase.from("seller_customers")
            .update({ invited_at: new Date().toISOString() })
            .eq("id", req.params.id).eq("seller_id", req.sellerId).is("customer_user_id", null)
            .select("id, invited_at").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "This customer has already joined or doesn't exist." });
        res.json({ success: true, invitedAt: data.invited_at });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

export async function removeCustomer(req, res) {
    try {
        if (!isUuid(req.params.id)) return res.status(404).json({ success: false, message: "Customer not found." });

        const { data: row, error: rErr } = await supabase.from("seller_customers_v")
            .select("id, customer_user_id, credit_status")
            .eq("id", req.params.id).eq("seller_id", req.sellerId).maybeSingle();
        if (rErr) throw rErr;
        if (!row) return res.status(404).json({ success: false, message: "Customer not found." });

        // A customer who has joined BBM can only be removed when nothing else depends on them.
        if (row.customer_user_id) {
            if (["approved", "pending"].includes(row.credit_status)) {
                return res.status(409).json({ success: false, message: "This customer has credit with you. Turn credit off or decline the request first, then remove them." });
            }
            const { data: st, error: sErr } = await supabase.rpc("seller_customer_stats", { p_seller_id: req.sellerId, p_buyer_ids: [row.customer_user_id] });
            if (sErr) throw sErr;
            if (Number(st?.[0]?.orders_count || 0) > 0) {
                return res.status(409).json({ success: false, message: "This customer has ordered from you, so they can't be removed. Customers with orders are added back automatically." });
            }
        }

        const { data, error } = await supabase.from("seller_customers").delete()
            .eq("id", row.id).eq("seller_id", req.sellerId).select("id, assigned_to").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(404).json({ success: false, message: "Customer not found." });
        if (data.assigned_to) pingCustomersChanged(req.user.id, [data.assigned_to]).catch(() => { });
        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}