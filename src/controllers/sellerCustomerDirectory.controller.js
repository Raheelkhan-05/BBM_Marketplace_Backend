// controllers/sellerCustomerDirectory.controller.js
// Grow > Customers: the list, contacts, and editing a customer that has no GST number.
// Open to everyone with Grow access. Only salesperson ASSIGNMENT data stays admin-only.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";
import { pingCustomersChanged } from "../services/salesSync.service.js";
import { isUuid } from "../services/rfqValidation.js";
import { cleanCity } from "../services/cityName.js";
import {
    loadContacts, contactDto, parseContact, saveContact, updateContact, deleteContact, addressText,
} from "../services/customerContacts.service.js";
import { backfillAddresses } from "./sellerCustomers.controller.js";

const FILTERS = ["active", "invited", "requests", "credit"];
const safeSearch = (q) => String(q || "").replace(/[%_,()\\*]/g, " ").trim().slice(0, 80);
const safeContactSearch = (q) => String(q || "").replace(/[%,()\\*"]/g, " ").trim().slice(0, 80);   // keeps "_" for emails
const cleanName = (v) => String(v || "").replace(/\s+/g, " ").trim().slice(0, 160);
const exactLike = (s) => String(s || "").replace(/[\\%_]/g, (m) => `\\${m}`).replace(/\*/g, "").trim();

// "+91 98765-43210" -> "9876543210"; partial numbers are kept as typed (digits only)
function phoneTerm(q) {
    if (!/^[+\d\s-]+$/.test(q)) return "";
    let d = q.replace(/\D/g, "");
    if (d.length > 10 && d.startsWith("91")) d = d.slice(2);
    return d.length >= 3 ? d.slice(-10) : "";
}

// ids of customers matching by contact person / mobile / email / city
async function deepSearchIds(sellerId, raw) {
    const q = safeSearch(raw), cq = safeContactSearch(raw), ph = phoneTerm(String(raw).trim());
    const contactOr = [
        cq && `name.ilike.%${cq}%`, cq && `email.ilike.%${cq}%`,
        (ph || cq) && `phone.ilike.%${ph || cq}%`,
    ].filter(Boolean).join(",");

    const [contactRes, cityRes] = await Promise.all([
        contactOr
            ? supabase.from("seller_customer_contacts").select("customer_id").eq("seller_id", sellerId).or(contactOr).limit(200)
            : Promise.resolve({ data: [] }),
        q
            ? supabase.from("seller_customers").select("id").eq("seller_id", sellerId).or(`city.ilike.%${q}%,manual_city.ilike.%${q}%`).limit(200)
            : Promise.resolve({ data: [] }),
    ]);
    if (contactRes.error) console.error("[customers] contact search failed:", contactRes.error.message);
    if (cityRes.error) console.error("[customers] city search failed:", cityRes.error.message);
    return [...new Set([...(contactRes.data || []).map((r) => r.customer_id), ...(cityRes.data || []).map((r) => r.id)])];
}

function toDto(row, stats, asg, { addr = {}, contacts = [] } = {}) {
    const registered = !!row.customer_user_id;
    const gstCity = cleanCity(addr.city);
    const city = gstCity || cleanCity(addr.manual_city) || null;
    const dto = {
        id: row.id,
        userId: row.customer_user_id || null,
        status: registered ? "active" : "invited",
        name: row.business_name,
        gstin: row.gstin || null,
        location: row.location || null,
        address: addr.address || null, city, cityFromGst: !!gstCity,
        state: addr.state || null, pincode: addr.pincode || null,
        addressLine: addressText({ ...addr, city, location: row.location }) || null,
        source: row.source,
        notesCount: Number(addr.notes_count) || 0,
        invitedAt: row.invited_at,
        addedAt: row.created_at,
        ordersCount: Number(stats?.orders_count || 0),
        totalSpent: Number(stats?.total_amount || 0),
        lastOrderAt: stats?.last_order_at || null,
        contacts: contacts.map(contactDto),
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
    }
    return dto;
}

// GET /api/seller/customers?q=&filter=&assignee=all|unassigned|<userId>&limit=&offset=&sync=0
export async function listCustomers(req, res) {
    try {
        const sellerId = req.sellerId;
        const { isAdmin } = await getTeamContext(req.actor?.id || req.user.id);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 100);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const filter = FILTERS.includes(req.query.filter) ? req.query.filter : "all";
        const rawQ = String(req.query.q || "").trim().slice(0, 80);
        const q = safeSearch(rawQ);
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
        if (rawQ) {
            const ids = await deepSearchIds(sellerId, rawQ);
            const parts = [];
            if (q) parts.push(`business_name.ilike.%${q}%`, `gstin.ilike.%${q}%`);
            if (ids.length) parts.push(`id.in.(${ids.join(",")})`);
            // nothing searchable (only symbols) -> no results, not "everything"
            query = parts.length ? query.or(parts.join(",")) : query.is("id", null);
        }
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
        const [statRes, asgRes, addrRes, contactMap] = await Promise.all([
            userIds.length ? supabase.rpc("seller_customer_stats", { p_seller_id: sellerId, p_buyer_ids: userIds }) : Promise.resolve({ data: [] }),
            assigneeIds.length ? supabaseAdmin.from("profiles").select("id, name, email, phone").in("id", assigneeIds) : Promise.resolve({ data: [] }),
            ids.length ? supabase.from("seller_customers").select("id, gstin, address, city, state, pincode, manual_city, notes_count").in("id", ids) : Promise.resolve({ data: [] }),
            loadContacts(ids),
        ]);
        if (statRes.error) console.error("[customers] stats failed:", statRes.error.message);
        const statById = new Map((statRes.data || []).map((s) => [s.buyer_id, s]));
        const addrById = new Map((addrRes.data || []).map((a) => [a.id, a]));
        const asg = isAdmin ? { names: new Map((asgRes.data || []).map((p) => [p.id, p.name || p.email || p.phone])) } : null;

        backfillAddresses({ sellerId, companyId: req.user.id, rows: addrRes.data || [], pingIds: [] });

        const body = {
            success: true,
            items: rows.map((r) => toDto(r, statById.get(r.customer_user_id), asg, { addr: addrById.get(r.id), contacts: contactMap.get(r.id) })),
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
    } catch (e) {
        console.error("[customers] list failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't load your customers." });
    }
}

// ---------------------------------------------------------------- one customer
async function findRow(req, res) {
    const notFound = () => { res.status(404).json({ success: false, message: "Customer not found." }); return null; };
    if (!isUuid(req.params.id)) return notFound();
    const { data, error } = await supabase.from("seller_customers")
        .select("id, gstin, business_name, customer_user_id, assigned_to")
        .eq("id", req.params.id).eq("seller_id", req.sellerId).maybeSingle();
    if (error) throw error;
    return data || notFound();
}

const refreshed = (req, row) =>
    Promise.resolve(pingCustomersChanged(req.user.id, [row.assigned_to])).catch(() => { /* best effort */ });

// PATCH /api/seller/customers/:id { name, city }  - only while there is no GST number
export async function updateCustomerDetails(req, res) {
    try {
        const row = await findRow(req, res); if (!row) return;
        if (row.gstin || row.customer_user_id) {
            return res.status(409).json({ success: false, message: "These details come from the GST / BBM records and can't be changed." });
        }
        const name = cleanName(req.body?.name);
        if (name.length < 2) return res.status(400).json({ success: false, message: "Enter the company name." });
        const rawCity = String(req.body?.city || "").trim();
        const city = cleanCity(rawCity);
        if (rawCity && city.length < 2) return res.status(400).json({ success: false, message: "Enter a valid city name." });

        const { data: dup, error: dErr } = await supabase.from("seller_customers").select("id")
            .eq("seller_id", req.sellerId).neq("id", row.id).ilike("business_name", exactLike(name)).limit(1).maybeSingle();
        if (dErr) throw dErr;
        if (dup) return res.status(409).json({ success: false, message: "Another customer already has this name." });

        const { error } = await supabase.from("seller_customers").update({ business_name: name, manual_city: city || null })
            .eq("id", row.id).eq("seller_id", req.sellerId).is("gstin", null);
        if (error) {
            if (error.code === "23505") return res.status(409).json({ success: false, message: "Another customer already has this name." });
            throw error;
        }

        // past enquiries are linked by the typed name while there is no GST number, so move them too
        const { error: hErr } = await supabase.from("rfq_enquiries")
            .update({ customer_name: name, customer_city: city || null })
            .eq("source", "sales").eq("buyer_id", req.user.id).is("customer_gstin", null)
            .ilike("customer_name", exactLike(row.business_name));
        if (hErr) console.error("[customers] enquiry rename failed:", hErr.message);

        refreshed(req, row);
        res.json({ success: true, name, city: city || null, message: "Customer details saved." });
    } catch (e) {
        console.error("[customers] update failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't save the details. Try again." });
    }
}

// ---------------------------------------------------------------- contacts
const contactsOf = async (customerId) => ((await loadContacts([customerId])).get(customerId) || []).map(contactDto);
const actorOf = (req) => req.actor?.id || req.user.id;

// POST /api/seller/customers/:id/contacts
export async function addContact(req, res) {
    try {
        const row = await findRow(req, res); if (!row) return;
        const p = parseContact(req.body);
        if (p.error) return res.status(400).json({ success: false, message: p.error });
        const out = await saveContact({ sellerId: req.sellerId, customerId: row.id, actorId: actorOf(req), contact: p });
        if (out.error) return res.status(409).json({ success: false, message: out.error });
        refreshed(req, row);
        res.json({ success: true, contacts: await contactsOf(row.id), message: out.created ? "Contact added." : "This contact was already saved." });
    } catch (e) {
        console.error("[customers] add contact failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't save the contact. Try again." });
    }
}

// PATCH /api/seller/customers/:id/contacts/:contactId
export async function editContact(req, res) {
    try {
        const row = await findRow(req, res); if (!row) return;
        if (!isUuid(req.params.contactId)) return res.status(404).json({ success: false, message: "Contact not found." });
        const out = await updateContact({ sellerId: req.sellerId, customerId: row.id, contactId: req.params.contactId, body: req.body || {} });
        if (out.error) return res.status(out.status || 400).json({ success: false, message: out.error });
        refreshed(req, row);
        res.json({ success: true, contacts: await contactsOf(row.id), message: "Contact saved." });
    } catch (e) {
        console.error("[customers] edit contact failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't save the contact. Try again." });
    }
}

// DELETE /api/seller/customers/:id/contacts/:contactId
export async function removeContact(req, res) {
    try {
        const row = await findRow(req, res); if (!row) return;
        if (!isUuid(req.params.contactId)) return res.status(404).json({ success: false, message: "Contact not found." });
        const out = await deleteContact({ sellerId: req.sellerId, customerId: row.id, contactId: req.params.contactId });
        if (out.error) return res.status(out.status || 400).json({ success: false, message: out.error });
        refreshed(req, row);
        res.json({ success: true, contacts: await contactsOf(row.id), message: "Contact removed." });
    } catch (e) {
        console.error("[customers] remove contact failed:", e?.message || e);
        res.status(500).json({ success: false, message: "Couldn't remove the contact. Try again." });
    }
}