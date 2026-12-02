// controllers/salesCustomerMemory.controller.js
// Makes sure the customer of an enquiry is never lost:
//  rememberCustomer       runs on POST /api/sales/threads. After the enquiry / cold call is created (and the response is sent)
//                         the customer is saved in the salesperson's customer list WITH the typed contacts and city, so next
//                         time they can simply be searched and picked. With a GST number the customer is added through the
//                         normal GST flow; without one it is saved by name (source "manual").
//  promoteManualCustomer  runs on PATCH /api/sales/threads/:id. When a GST number is added to an enquiry whose customer was
//                         saved without one, that same customer record receives the GST number (name, address, BBM status),
//                         so no second customer is created.
// Neither ever blocks or fails the request.
import { supabase } from "../config/supabase.js";
import { isUuid } from "../services/rfqValidation.js";
import { GSTIN_RE, cleanGstin, str } from "../services/salesThreads.service.js";
import { parseContactList, saveContacts } from "../services/customerContacts.service.js";
import { pingCustomersChanged } from "../services/salesSync.service.js";
import { cleanCity } from "../services/cityName.js";
import { exactLike } from "../services/enquiryHistory.service.js";
import { resolveGstin, findExisting, addOne } from "./sellerCustomers.controller.js";

const assignment = (actorId) => ({ assigned_to: actorId, assigned_by: actorId, assigned_kind: "self", assigned_at: new Date().toISOString() });

async function remember(req, payload) {
    const { sellerId, companyId, actorId } = req.sales || {};
    if (!sellerId || !actorId) return;

    const b = req.body || {};
    const gstin = cleanGstin(b.customerGstin);
    const name = str(payload?.thread?.customerName || b.customerName, 160);
    const parsed = parseContactList(Array.isArray(b.contacts) ? b.contacts : []);   // createThread already validated these
    const contacts = parsed.error ? [] : parsed.list;
    const city = cleanCity(b.customerCity);
    let changed = false;

    if (GSTIN_RE.test(gstin)) {
        const existing = await findExisting(sellerId, { gstin });
        if (!existing) {
            const out = await addOne(sellerId, companyId, gstin, "gst", { ...assignment(actorId), contacts });
            changed = out.result === "added" || out.result === "invited";
            if (changed && city && out.customer?.id) {
                // typed city is only a fallback: the GST city (seller_customers.city) always wins
                await supabase.from("seller_customers").update({ manual_city: city }).eq("id", out.customer.id).eq("seller_id", sellerId);
            }
        } else if (existing.assigned_to === actorId && contacts.length) {
            const r = await saveContacts(sellerId, existing.id, actorId, contacts);   // add contacts that are not saved yet
            changed = r.changed;
        }
    } else if (name.length >= 2) {
        const { data: ex, error: exErr } = await supabase.from("seller_customers").select("id, assigned_to, manual_city")
            .eq("seller_id", sellerId).is("gstin", null).ilike("business_name", exactLike(name)).limit(1).maybeSingle();
        if (exErr) throw exErr;

        if (ex) {
            if (ex.assigned_to === actorId) {              // never touch a colleague's customer
                if (city && !ex.manual_city) {
                    await supabase.from("seller_customers").update({ manual_city: city }).eq("id", ex.id).eq("seller_id", sellerId);
                    changed = true;
                }
                if (contacts.length) {
                    const r = await saveContacts(sellerId, ex.id, actorId, contacts);
                    changed = changed || r.changed;
                }
            }
        } else {
            const { data: row, error } = await supabase.from("seller_customers").insert({
                seller_id: sellerId, customer_user_id: null, gstin: null, business_name: name, location: null, source: "manual",
                manual_city: city || null, ...assignment(actorId),
            }).select("id").single();
            if (error) {
                if (error.code !== "23505") throw error;   // 23505 = saved a moment ago by a parallel request: fine
            } else {
                changed = true;
                if (contacts.length) await saveContacts(sellerId, row.id, actorId, contacts);
            }
        }
    }

    if (changed) await pingCustomersChanged(companyId, [actorId]);
}

export function rememberCustomer(req, res, next) {
    const orig = res.json.bind(res);
    let payload;
    res.json = (body) => { payload = body; return orig(body); };
    res.on("finish", () => {
        if (res.statusCode < 200 || res.statusCode >= 300 || payload?.success === false) return;   // only for enquiries that were really created
        remember(req, payload).catch((e) => console.error("[customer memory] save failed:", e?.message || e));
    });
    next();
}

export async function promoteManualCustomer(req, res, next) {
    try {
        const { sellerId, companyId, actorId } = req.sales || {};
        const gstin = cleanGstin(req.body?.customerGstin);
        if (!sellerId || !GSTIN_RE.test(gstin) || !isUuid(req.params.id)) return next();

        const { data: t, error: tErr } = await supabase.from("rfq_enquiries").select("customer_name, customer_gstin")
            .eq("id", req.params.id).eq("source", "sales").eq("buyer_id", companyId).maybeSingle();
        if (tErr) throw tErr;
        if (!t || t.customer_gstin || !t.customer_name) return next();   // only when the enquiry had no GST number yet

        const { data: row, error: rErr } = await supabase.from("seller_customers").select("id, assigned_to")
            .eq("seller_id", sellerId).is("gstin", null).ilike("business_name", exactLike(t.customer_name)).limit(1).maybeSingle();
        if (rErr) throw rErr;
        if (!row || row.assigned_to !== actorId) return next();

        if (await findExisting(sellerId, { gstin })) return next();      // this GST number already has its own customer

        const r = await resolveGstin(gstin, companyId);
        if (r.state !== "registered" && r.state !== "unregistered") return next();

        const a = r.addr || {};
        const { error } = await supabase.from("seller_customers").update({
            gstin, business_name: r.name, customer_user_id: r.state === "registered" ? r.userId : null, location: r.location || null,
            address: a.address || null, city: a.city || null, state: a.state || null, pincode: a.pincode || null,
        }).eq("id", row.id).eq("seller_id", sellerId).is("gstin", null);
        if (error) {
            if (error.code !== "23505") throw error;
        } else {
            Promise.resolve(pingCustomersChanged(companyId, [actorId])).catch(() => { /* best effort */ });
        }
    } catch (e) {
        console.error("[customer memory] promote failed:", e?.message || e);
    }
    next();
}