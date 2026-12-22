// controllers/rfq.controller.js
import { supabase } from "../config/supabase.js";
import { sanitizeEnquiry, toDto, isUuid, RFQ_STATUSES } from "../services/rfqValidation.js";
import { notifyAdminsNewRfq } from "../services/rfqNotify.js";
import { attachQuotes, countQuotesForBuyer } from "../services/rfqQuotes.service.js";

const MAX_BULK = 50;       // keep within express.json's default 100kb body limit, or raise that limit for this route
const MAX_PENDING = 100;   // per-user cap on enquiries waiting for review

// keeps rows with no source; hides internal sales enquiries, including deleted ones
const NOT_SALES = "source.is.null,source.not.in.(sales,sales_deleted)";

const safeSearch = (q) => String(q || "").replace(/[%_,()\\]/g, " ").trim().slice(0, 80);

const sellerIdsOf = (req) => [...new Set([req.user.id, req.sellerId].filter(Boolean))];

// Buyers now give ONE final quantity in the individual unit (e.g. 500 Kg). If a client still sends
// "quantity in packs" + "pack size" (the older post form, bulk-upload sheets), fold it into the total and store a
// pack size of 1, so every enquiry saved from now on has a single quantity. Anything that doesn't carry both numbers
// as positive values is passed through untouched (sanitizeEnquiry then validates it exactly as before).
function toTotalQuantity(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const packKey = "packSize" in raw ? "packSize" : "pack_size" in raw ? "pack_size" : null;
    if (!packKey) return raw;
    const q = Number(raw.quantity), p = Number(raw[packKey]);
    if (!Number.isFinite(q) || !Number.isFinite(p) || !(q > 0) || !(p > 0) || p === 1) return raw;
    return { ...raw, quantity: Math.round(q * p * 1e6) / 1e6, [packKey]: 1 };
}

async function pendingCount(userId) {
    const { count, error } = await supabase
        .from("rfq_enquiries")
        .select("id", { count: "exact", head: true })
        .eq("buyer_id", userId)
        .eq("status", "pending_review");
    if (error) throw error;
    return count || 0;
}

// GET /api/rfq?scope=all|mine&q=&status=&limit=&offset=
// Own rows carry `quotes` + `quotesCount`; other people's live rows carry `myQuote` (this seller's own quote, if any).
// Internal sales enquiries (source = 'sales') belong to the Sales workspace and are never listed here.
export async function listEnquiries(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const scope = req.query.scope === "mine" ? "mine" : "all";
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 12, 1), 100);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const q = safeSearch(req.query.q);

        // marketplace: every search word must match the product, specification, city or state
        const words = q.split(/\s+/).filter(Boolean).slice(0, 6);
        const marketplace = (select, opts) => {
            let m = supabase.from("rfq_enquiries").select(select, opts)
                .eq("status", "approved").eq("visibility", "public").neq("buyer_id", req.user.id);
            for (const w of words) m = m.or(`product_name.ilike.%${w}%,specifications.ilike.%${w}%,delivery_city.ilike.%${w}%,delivery_state.ilike.%${w}%`);
            return m;
        };

        // ?quoted=yes|no and ?counts=1 need the ids this seller has a live quote on
        const quoted = ["yes", "no"].includes(req.query.quoted) ? req.query.quoted : "";
        const wantCounts = scope === "all" && req.query.counts === "1";
        let mineIds = [];
        if (scope === "all" && (quoted || wantCounts)) {
            const { data: qs, error: qErr } = await supabase.from("rfq_quotes").select("enquiry_id")
                .in("seller_id", sellerIdsOf(req)).eq("status", "active")
                .or(`valid_until.is.null,valid_until.gt.${new Date().toISOString()}`)
                .order("updated_at", { ascending: false }).limit(500);
            if (qErr) throw qErr;
            mineIds = [...new Set((qs || []).map((x) => x.enquiry_id))];
        }
        const NONE = ["00000000-0000-0000-0000-000000000000"];

        let query;
        if (scope === "mine") {
            query = supabase.from("rfq_enquiries").select("*", { count: "exact" })
                .eq("buyer_id", req.user.id)
                .or(NOT_SALES)
                .order("created_at", { ascending: false });
            if (RFQ_STATUSES.includes(req.query.status)) query = query.eq("status", req.query.status);
            if (q) query = query.ilike("product_name", `%${q}%`);
        } else {
            query = marketplace("*", { count: "exact" });
            if (quoted === "yes") query = query.in("id", mineIds.length ? mineIds : NONE);
            if (quoted === "no" && mineIds.length) query = query.not("id", "in", `(${mineIds.join(",")})`);
            query = query.order("published_at", { ascending: false }).order("id", { ascending: true });
        }

        const { data, count, error } = await query.range(offset, offset + limit - 1);
        if (error) throw error;

        const rows = data || [];
        const base = rows.map((row) => {
            const mine = row.buyer_id === req.user.id;
            return {
                ...toDto(row, { owner: mine }),
                isMine: mine,
                ...(mine ? {} : { buyerId: row.buyer_id }), // sellers need it to save this buyer's custom price
            };
        });

        let items = base;
        let quotesError = null;
        try { items = await attachQuotes(base, rows, req.user.id, sellerIdsOf(req)); }
        catch (e) { quotesError = e.message; console.error("[rfq] attachQuotes failed:", e.message); }

        const body = { success: true, items, total: count ?? items.length, hasMore: offset + items.length < (count ?? 0) };
        if (quotesError) body.quotesError = quotesError; // visible in DevTools instead of silently empty

        if (wantCounts && offset === 0) {
            const head = { count: "exact", head: true };
            const [all, mine] = await Promise.all([
                marketplace("id", head),
                marketplace("id", head).in("id", mineIds.length ? mineIds : NONE),
            ]);
            if (all.error || mine.error) throw all.error || mine.error;
            body.counts = { all: all.count || 0, quoted: mine.count || 0, open: (all.count || 0) - (mine.count || 0) };
        }

        res.json(body);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// GET /api/rfq/:id — PUBLIC for live (and closed) enquiries; the owner can also open their own in any status.
// Guests (req.user is null) get the requirement only: no buyer id, no quotes, no "my quote".
export async function getEnquiry(req, res) {
    try {
        const { id } = req.params;
        if (!isUuid(id)) return res.status(404).json({ success: false, message: "Enquiry not found." });
        const { data, error } = await supabase.from("rfq_enquiries").select("*").eq("id", id).maybeSingle();
        if (error) throw error;

        const userId = req.user?.id || null;
        const mine = !!userId && data?.buyer_id === userId;
        const publicStatus = data && ["approved", "closed"].includes(data.status) && data.visibility !== "private";
        if (!data || data.source === "sales_deleted" || (!mine && !publicStatus)) {
            return res.status(404).json({ success: false, message: "Enquiry not found." });
        }

        res.set("Cache-Control", "no-store");
        let enquiry = {
            ...toDto(data, { owner: mine }),
            isMine: mine,
            ...(mine || !userId ? {} : { buyerId: data.buyer_id }), // guests never get the buyer's id
        };
        if (userId) {
            try { [enquiry] = await attachQuotes([enquiry], [data], userId, sellerIdsOf(req)); }
            catch (e) { console.error("[rfq] attachQuotes failed:", e.message); }
        }
        res.json({ success: true, enquiry });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// POST /api/rfq
export async function createEnquiry(req, res) {
    try {
        const v = sanitizeEnquiry(toTotalQuantity(req.body));
        if (!v.ok) return res.status(400).json({ success: false, message: v.message });

        if ((await pendingCount(req.user.id)) >= MAX_PENDING) {
            return res.status(429).json({ success: false, message: "You have too many enquiries waiting for review. Please wait for them to be reviewed." });
        }

        const { data, error } = await supabase
            .from("rfq_enquiries")
            .insert({ ...v.row, buyer_id: req.user.id, status: "pending_review" })
            .select("*")
            .single();
        if (error) throw error;

        notifyAdminsNewRfq({ count: 1, name: data.product_name });
        res.json({
            success: true,
            enquiry: { ...toDto(data, { owner: true }), isMine: true },
            message: "Submitted for review. We'll notify you once it's approved.",
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// POST /api/rfq/bulk  { rows: [payload, ...] } — all-or-nothing
export async function bulkCreateEnquiries(req, res) {
    try {
        const rows = req.body?.rows;
        if (!Array.isArray(rows) || rows.length === 0) {
            return res.status(400).json({ success: false, message: "No enquiries to upload." });
        }
        if (rows.length > MAX_BULK) {
            return res.status(400).json({ success: false, message: `You can upload up to ${MAX_BULK} enquiries at a time.` });
        }

        const errors = [];
        const clean = [];
        rows.forEach((r, i) => {
            const v = sanitizeEnquiry(toTotalQuantity(r));
            if (!v.ok) errors.push({ row: i + 1, message: v.message });
            else clean.push({ ...v.row, buyer_id: req.user.id, status: "pending_review" });
        });
        if (errors.length) {
            return res.status(400).json({ success: false, message: "Some rows are invalid.", errors });
        }

        if ((await pendingCount(req.user.id)) + clean.length > MAX_PENDING) {
            return res.status(429).json({ success: false, message: "That would exceed the limit of enquiries waiting for review. Please wait for earlier ones to be reviewed." });
        }

        const { data, error } = await supabase.from("rfq_enquiries").insert(clean).select("id, product_name");
        if (error) throw error;

        notifyAdminsNewRfq({ count: data.length, name: data[0]?.product_name });
        res.json({
            success: true,
            createdCount: data.length,
            message: `${data.length} enquir${data.length === 1 ? "y" : "ies"} submitted for review.`,
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// PATCH /api/rfq/:id — owner edits a pending/rejected enquiry; it goes back into review
export async function updateOwnEnquiry(req, res) {
    try {
        const { id } = req.params;
        if (!isUuid(id)) return res.status(404).json({ success: false, message: "Enquiry not found." });

        const v = sanitizeEnquiry(toTotalQuantity(req.body));
        if (!v.ok) return res.status(400).json({ success: false, message: v.message });

        const { data: current, error: curErr } = await supabase
            .from("rfq_enquiries").select("id, status, source").eq("id", id).eq("buyer_id", req.user.id).maybeSingle();
        if (curErr) throw curErr;
        if (!current || current.source === "sales_deleted") return res.status(404).json({ success: false, message: "Enquiry not found." });
        if (current.source === "sales") {
            return res.status(409).json({ success: false, message: "This enquiry is managed by your salesperson in the Sales workspace." });
        }

        const { data, error } = await supabase
            .from("rfq_enquiries")
            .update({ ...v.row, status: "pending_review", review_note: null, reviewed_at: null, reviewed_by: null })
            .eq("id", id).eq("buyer_id", req.user.id)
            .in("status", ["pending_review", "rejected"])
            .select("*").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(409).json({ success: false, message: "This enquiry was just reviewed. Refresh and try again." });

        notifyAdminsNewRfq({ count: 1, name: data.product_name, resubmitted: true });
        res.json({
            success: true,
            enquiry: { ...toDto(data, { owner: true }), isMine: true },
            message: "Saved and sent for review again.",
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}

// POST /api/rfq/:id/close — owner withdraws a pending or live enquiry
export async function closeOwnEnquiry(req, res) {
    try {
        const { id } = req.params;
        if (!isUuid(id)) return res.status(404).json({ success: false, message: "Enquiry not found." });
        const { data, error } = await supabase
            .from("rfq_enquiries")
            .update({ status: "closed" })
            .eq("id", id).eq("buyer_id", req.user.id)
            .or(NOT_SALES)
            .in("status", ["pending_review", "approved"])
            .select("*").maybeSingle();
        if (error) throw error;
        if (!data) return res.status(409).json({ success: false, message: "This enquiry can't be closed." });
        res.json({ success: true, enquiry: { ...toDto(data, { owner: true }), isMine: true } });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
}