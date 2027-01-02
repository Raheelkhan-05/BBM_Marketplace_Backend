// controllers/sellerCatalogListings.controller.js — REWRITTEN
//
// FIX (this pass): createSubmission's admin notification for a brand-new
// product used to link to /admin/catalog/brand_item/:id. Approving there
// only flips the brand item's own review_status — it never touches the
// seller_product_submissions row that actually carries price/MOQ/etc. and
// makes a seller show up as available to buy from. That meant every
// brand-new submission needed two separate admin trips: one to map +
// "approve" the catalog node, then a second to find the listing under
// "New listing submission" and approve THAT. Both notification paths now
// point at the same place — /admin/listings — which already has
// inline hierarchy mapping and refuses to approve until that mapping
// exists, so one visit is enough.
//
// PERFORMANCE FIX (this pass): SUBMISSION_LIST_COLUMNS was missing
// pack_size and units_per_master_pack. Since the frontend list page needs
// those two fields to label MOQ/price/stock correctly ("Pack" vs "Master
// Pack"), and the light list endpoint didn't return them, the frontend
// was firing a SEPARATE full-detail request for every single listing on
// the page just to fill in two fields — turning "load my listings" into
// "load my listings, then N more full-detail round trips" (N = however
// many products that seller has). Both fields already live directly on
// this table (see toListingRow below, which writes them onto the row at
// creation time) — there was never a reason to fetch them separately.
// Adding them here removes the need for that entire enrichment pass.
//
// COMMENT FIX (this pass): the note above the MOQ check in
// validateListingPayload() used to claim "moq is expressed in PACKS" —
// that was stale and directly contradicted toListingRow()'s own comment
// a few dozen lines down ("already sale-unit qty"), which is what's
// actually true and what the frontend list/detail/quick-update views all
// assume. That stale comment is exactly what led the frontend's edit
// form to wrongly re-divide an already-correct MOQ by masterPackSize on
// load (fixed in SellerListingForm.jsx). No behavior changes here — the
// check itself never converted anything — just the comment, corrected so
// it can't mislead anyone again.
//
// PRODUCT-LEVEL AUTO-APPROVAL (this pass): approval used to be scoped to
// each seller_product_submissions ROW — every seller selling the same
// already-approved product still had to sit in the admin queue and get
// individually approved, and every edit to an already-approved listing
// bounced it back into "pending_review" for no reason (nothing about the
// PRODUCT changed, just this seller's price/stock/etc.). Approval is now
// effectively scoped to the brand item ("product"), not the row:
//   - createSubmission / createListingForExistingBrand: if the resolved
//     brand item is already approved, a brand-new submission for it goes
//     straight to review_status "approved" — no admin notification, the
//     seller is told it's live immediately instead.
//   - updateSubmission: editing a submission that's already "approved"
//     keeps it "approved" and saves the change directly — no bounce back
//     to pending_review, no admin notification.
// A submission that was explicitly REJECTED still goes back through
// review on resubmit even if the brand item is approved — that rejection
// was about this seller's specific listing (pricing, terms, etc.), not
// the product itself, so it deserves a fresh look regardless.
//
// BRAND-NEW-PRODUCT FAST APPROVAL (this pass): previously, a genuinely
// new brand item (createBrandItem) was inserted as review_status
// "pending_review" — it sat invisible to buyers until admin both mapped
// it into the category hierarchy AND clicked Approve, in one blocking
// trip. That's now split into two independent steps:
//   1. createBrandItem inserts the new brand item as "approved" straight
//      away. Because createSubmission's existing autoApprove check
//      (`brand.review_status === "approved" && !existingRow`) doesn't
//      care WHY the brand is approved, the seller's very first submission
//      for it rides the same already-existing auto-approve path used for
//      "another seller listing an already-approved product" — no new
//      branch needed there. generic_product_id is intentionally left
//      null: mapping is a separate, non-blocking admin task now.
//   2. Admin is still notified (so the item surfaces in the "Needs
//      mapping" tab — see adminSellerSubmissions.controller.js's
//      status=unmapped filter), but the notification is informational,
//      not a gate. isNewBrandItem tracks whether this particular call
//      is the one that created the brand item, so re-submissions of an
//      already-approved item (the pre-existing autoApprove path) don't
//      also fire this "needs mapping" notice a second time.
//
// ENQUIRY AUTO-APPROVAL (this pass): a product listed through "Sell this" on
// an RFQ enquiry sends body.rfqEnquiryId. When that enquiry is open
// (approved) and isn't the seller's own, a brand-NEW brand item is created
// already "approved" (and linked to the enquiry's generic product, if any),
// so the seller's submission rides the existing autoApprove path and is live
// immediately. The frontend then sends the seller straight back to the
// enquiry. An already-existing brand item that is still pending keeps its
// status — the enquiry never approves someone else's pending product.
// createSubmission / createListingForExistingBrand now also return
// review_status on the submission, so the frontend can tell it is live.
import { supabase, supabaseAdmin } from "../config/supabase.js";
import {
    isValidValidityHours, resolveValidityHours, computeExpiry, isListingExpired, getListingExpiry,
} from "../../shared/listingValidity.js";
import { notifyAdmins, notifyAdminSubmissionsChanged, notifyUser, notifySellerSubmissionsChanged } from "../services/notifications.service.js";
import { bumpVer, sellerListScope } from "../services/cache.service.js";
import { slugify } from "../services/slugify.js";
import { publishListingChange, publishListingRemoved } from "../services/listingRealtime.service.js";
import {
    getCommissionPercent, computeMarketplaceFigures,
    normalizeEnteredPrice,
} from "../services/pricing.service.js";
import { savePendingFromDraft } from "../services/gstAccess.service.js";
import { SUBMISSION_LIST_COLUMNS, shapeListRow } from "./sellerCatalogListAll.controller.js";
import { resolveCompanyIds } from "../services/team.service.js";
import { parseCommission, isValidCommission, sumServicePercent } from "../../shared/marketingServices.js";
import { resolveMarketingFields } from "../services/marketing.service.js";
import { resolveEffectiveBasePrice } from "../../shared/customPricing.js";
import { logProductImageEvent } from "../services/productImages.service.js";

export const ALLOWED_UNITS = [
    "Pieces", "Kg", "Grams", "Litres", "Millilitres", "Meters",
    "Boxes", "Dozen", "Tons", "Pack", "Bundle", "Set", "Units",
];
const STOCK_TYPES = ["ready_stock", "made_to_order"];
const PRICE_BASES = ["per_unit", "per_pack", "per_master_pack"];
// Was: only "delivery". Now maps every field the seller listing form
// should be able to prefill from their last submission, split across the
// three existing group_type buckets (no schema change needed — these
// group types already existed for the "groups" feature).
const GROUP_FIELD_MAP = {
    delivery: ["dispatchPincode", "dispatchingLocations", "freightIncluded"],
    tax_legal: ["hsnCode", "gstPercent", "gstInclusive", "returnPolicyKey", "warrantyKey"],
    commercial_terms: ["priceBasis", "marketingCommissionPercent", "validityHours"],
};

// Applies the seller's in-form buyer-access/pricing draft right after a
// brand-new submission row gets its real id — same tables/columns
// getListingAccess() in sellerListingVisibility.controller.js reads back
// from, so a listing created with a draft looks identical to one edited
// through the live BuyerAccessPricing flow afterward.
async function applyBuyerAccessDraft(submissionId, sellerId, draftIn, defaultPrice) {
    if (!draftIn || !Array.isArray(draftIn.buyers) || !draftIn.buyers.length) return;

    // buyers added by GST number carry buyerId "gst:<GSTIN>"
    const isGstEntry = (b) => !!b.gstin && String(b.buyerId || "").startsWith("gst:");
    const gstBuyers = draftIn.buyers.filter(isGstEntry);
    if (gstBuyers.length) await savePendingFromDraft({ sellerId, submissionId, buyers: gstBuyers });
    const draft = { ...draftIn, buyers: draftIn.buyers.filter((b) => !isGstEntry(b)) };
    if (!draft.buyers.length) return;

    const map = await resolveCompanyIds(draft.buyers.map((b) => b.buyerId));
    const byCompany = new Map();                       // dedupe: two teammates -> one company
    for (const b of draft.buyers) {
        const cid = map.get(String(b.buyerId));
        if (cid === String(sellerId)) continue;
        const prev = byCompany.get(cid);
        if (!prev || (b.override?.canonicalPrice != null && prev.override?.canonicalPrice == null)) {
            byCompany.set(cid, { ...b, buyerId: cid });
        }
    }
    const buyers = [...byCompany.values()];
    if (!buyers.length) return;

    const visibilityRows = buyers.map((b) => ({
        submission_id: submissionId, seller_id: sellerId, buyer_id: b.buyerId,
    }));
    await supabase.from("seller_listing_visibility")
        .upsert(visibilityRows, { onConflict: "submission_id,buyer_id", ignoreDuplicates: true });

    const base = Number(defaultPrice);
    const clamp = (p) => Math.max(-9999999999, Math.min(9999999999, Math.round(p * 1e6) / 1e6));

    const priceRows = buyers
        .filter((b) => b.override?.canonicalPrice != null && base > 0)
        .map((b) => ({
            seller_id: sellerId,
            submission_id: submissionId,
            buyer_id: b.buyerId,
            override_type: "percent",
            discount_percent: clamp(((base - Number(b.override.canonicalPrice)) / base) * 100),
            fixed_price: null,
            base_price_at_set: base,
            updated_at: new Date().toISOString(),
        }));

    if (priceRows.length) {
        const { error } = await supabase.from("buyer_seller_custom_prices")
            .upsert(priceRows, { onConflict: "seller_id,buyer_id,submission_id" });
        if (error) console.error("[applyBuyerAccessDraft] price upsert failed", error.message);
    }
}

async function getSellerDispatchInfo(sellerId) {
    const { data } = await supabase
        .from("seller_profiles")
        .select("dispatch_pincode, dispatch_district, dispatch_state")
        .eq("id", sellerId)
        .maybeSingle();
    return data || {};
}

// Replaces autoSaveDeliveryDefaults — same call sites (createSubmission,
// createListingForExistingBrand, updateSubmission), just saves across all
// three groups instead of only delivery.
async function autoSaveSellerDefaults(sellerId, body) {
    for (const [groupType, keys] of Object.entries(GROUP_FIELD_MAP)) {
        const data = Object.fromEntries(keys.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
        const hasValue = Object.values(data).some((v) => v !== "" && v != null && !(Array.isArray(v) && v.length === 0));
        if (!hasValue) continue;
        try {
            const { data: existingTpl } = await supabase
                .from("seller_listing_templates")
                .select("id, data").eq("seller_id", sellerId).eq("group_type", groupType).eq("is_default", true)
                .maybeSingle();
            if (existingTpl) {
                await supabase.from("seller_listing_templates").update({ data: { ...(existingTpl.data || {}), ...data } }).eq("id", existingTpl.id);
            } else {
                await supabase.from("seller_listing_templates").insert({ seller_id: sellerId, group_type: groupType, name: "Default", data, is_default: true });
            }
        } catch { /* best-effort */ }
    }
}

// Tells a seller their listing is live immediately, without waiting on
// admin — the product-level counterpart of the "listing_approved"
// notification admin's approveSellerSubmission fires manually. Same
// notification type so the frontend doesn't need to special-case it, and
// the same real-time channel (notifySellerSubmissionsChanged) used
// everywhere else for live seller-side sync.

async function notifySellerListingLive(sellerId, submissionId, displayName) {
    if (!sellerId) return;
    await notifyUser(sellerId, {
        type: "listing_live_auto", // was "listing_approved" — see badge-exclusion note in notificationTypes.js
        title: "Your product listing is live",
        message: `"${displayName}" is an already-approved product on the marketplace, so your listing for it is live immediately.`,
        link: `/home?highlight=${submissionId}`,
    });
    await notifySellerSubmissionsChanged(sellerId);
}

const SUBMISSION_DETAIL_COLUMNS = `*, hs_generic_product_brands ( id, name, brand_name, image, images, brand_not_applicable, deleted_at )`;

/* ------------------------- brand resolution ------------------------- */
// Unit / pack size / master pack size are now a fixed property of the
// BRAND ITEM (hs_generic_product_brands), not something re-entered per
// seller listing. They're only asked for once — when a seller is the
// one establishing this catalog entry for the first time. Every seller
// who lists an already-existing brand item inherits these values as-is.

const BRAND_PACKAGING_COLS = "unit, pack_size, units_per_master_pack, gst_percent";

// review_status ADDED to both queries below — this is what lets
// createSubmission / createListingForExistingBrand tell whether the
// product itself has already cleared admin review, which is now the
// signal that decides whether a brand-new submission needs to sit in the
// review queue at all.
async function findExistingBrandItem({ productName, brandName, brandNotApplicable }) {
    const trimmedProduct = productName.trim();
    let query = supabase
        .from("hs_generic_product_brands")
        .select(`id, name, brand_name, review_status, ${BRAND_PACKAGING_COLS}`)
        .is("deleted_at", null)
        .ilike("name", trimmedProduct);
    query = brandNotApplicable ? query.is("brand_name", null) : query.ilike("brand_name", brandName.trim());
    const { data } = await query.maybeSingle();
    return data || null;
}

function validateNewBrandPackaging(body) {
    const missing = [];
    if (!body.unit || !ALLOWED_UNITS.includes(body.unit)) missing.push("Unit of measurement");
    if (!(Number(body.packSize) > 0)) missing.push("Pack size");
    // GST % is now fixed on the PRODUCT, same as Unit/Pack size — only
    // required once, while establishing a brand-new product.
    if (body.gstPercent === undefined || body.gstPercent === null || Number(body.gstPercent) < 0) missing.push("GST %");
    return missing;
}

// The RFQ enquiry a listing is being created for ("Sell this" on an enquiry).
// Only an OPEN (approved) enquiry that the seller did not post themselves
// counts. Returns the enquiry row or null. The client id is never trusted
// beyond this lookup.
async function loadOpenRfqEnquiry(id, sellerId) {
    if (!UUID_RE.test(String(id || ""))) return null;
    const { data } = await supabase
        .from("rfq_enquiries").select("id, buyer_id, generic_product_id, status").eq("id", id).maybeSingle();
    if (!data || data.status !== "approved" || data.buyer_id === sellerId) return null;
    return data;
}

// Brand-new brand items normally start "pending_review". When the product is
// being listed from an open RFQ enquiry (`approved: true`) it is created
// already "approved", so the seller's first submission is live immediately
// (see ENQUIRY AUTO-APPROVAL note at the top). generic_product_id is the
// enquiry's generic product when it has one, otherwise null — mapping stays
// a separate, non-blocking admin task via adminUpdateCatalogEntry
// ("brand_item", ..., { parentId }) ("Fix mapping" in the admin UI).
async function createBrandItem({ productName, brandName, brandImage, genericProductId, brandNotApplicable, images, unit, packSize, masterPackSize, gstPercent, approved = false }) {
    const trimmedProduct = productName.trim();
    const insertRow = {
        name: trimmedProduct,
        brand_name: brandNotApplicable ? null : brandName.trim(),
        brand_image: brandNotApplicable ? null : (brandImage || null),
        generic_product_id: genericProductId || null,
        brand_not_applicable: Boolean(brandNotApplicable),
        slug: slugify(`${trimmedProduct}-${brandNotApplicable ? Date.now() : brandName.trim()}`),
        image: images[0] || null,
        images,
        unit,
        pack_size: Number(packSize),
        units_per_master_pack: Number(masterPackSize),
        gst_percent: Number(gstPercent),
        is_ai_generated: false,
        review_status: approved ? "approved" : "pending_review",
        reviewed_at: new Date().toISOString(),
        reviewed_by: null,
    };

    const { data: created, error } = await supabase
        .from("hs_generic_product_brands")
        .insert(insertRow)
        .select(`id, name, brand_name, review_status, ${BRAND_PACKAGING_COLS}`)
        .single();

    if (!error) return created;
    if (error.code !== "23505") throw error;

    // Someone else created the same brand item a moment ago — use theirs.
    const raced = await findExistingBrandItem({ productName, brandName, brandNotApplicable });
    if (raced) return raced;
    throw error;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function liveClock(hours, nowMs = Date.now()) {
    return {
        valid_from: new Date(nowMs).toISOString(),
        expires_at: computeExpiry(nowMs, hours).toISOString(),
        expired_at: null,
    };
}
// Not live yet: the DB trigger starts the clock when admin approves.
const PENDING_CLOCK = { valid_from: null, expires_at: null, expired_at: null };


// New clients send marketingCommissionPercent. Old drafts / staged payloads / cached clients
// only have marketingServices: convert those to a percent. Result: a valid number or null.
function normalizeCommissionInput(body) {
    const raw = body.marketingCommissionPercent;
    let p = parseCommission(raw);
    if (p === null && (raw === undefined || raw === null || raw === "") && Array.isArray(body.marketingServices)) {
        p = parseCommission(sumServicePercent(body.marketingServices));
    }
    body.marketingCommissionPercent = p;
}

/* ------------------------- validation ------------------------- */

function validateListingPayload(body, { requireCommission = true } = {}) {
    const missing = [];
    if (!body.productName?.trim()) missing.push("Product name");
    if (!body.brandNotApplicable && !body.brandName?.trim()) missing.push("Brand");
    if (!(Array.isArray(body.images) && body.images.length)) missing.push("Product image");
    if (!(Number(body.moq) > 0)) missing.push("MOQ");
    // GST % removed from here — it's fixed on the product now, never
    // submitted per listing. See validateNewBrandPackaging for where it
    // IS still required (brand-new product only).
    if (!(Number(body.basePrice) > 0)) missing.push("Base price");

    if (!PRICE_BASES.includes(body.priceBasis)) missing.push("Price basis (per unit / pack / master pack)");
    if (typeof body.gstInclusive !== "boolean") missing.push("Whether price with GST");
    if (typeof body.freightIncluded !== "boolean") missing.push("Whether freight is included");

    const c = body.marketingCommissionPercent;
    if (requireCommission ? !isValidCommission(c) : (c !== undefined && !isValidCommission(c))) {
        missing.push("Commission % (between 0.25 and 99)");
    }

    if (body.sampleAvailable) {
        if (!(Number(body.sampleQuantity) > 0)) missing.push("Sample quantity");
        if (!PRICE_BASES.includes(body.sampleUnitBasis)) missing.push("Sample quantity basis");
    }

    if (!STOCK_TYPES.includes(body.stockType)) missing.push("Ready stock / Made-to-order");
    if (body.stockType === "ready_stock" && !(Number(body.stockQuantity) >= 0)) missing.push("Available stock");
    if (body.stockType === "made_to_order" && !(Number(body.productionLeadTimeDays) >= 0)) missing.push("Lead time");

    // if (!body.dispatchPincode?.trim()) missing.push("Dispatch pincode");
    if (!(Array.isArray(body.dispatchingLocations) && body.dispatchingLocations.length)) missing.push("Dispatching locations");

    if (!body.returnPolicyKey?.trim()) missing.push("Return / replacement policy");
    if (!body.warrantyKey?.trim()) missing.push("Warranty");
    if (body.validityHours != null && body.validityHours !== "" && !isValidValidityHours(body.validityHours)) {
        missing.push("Listing validity");
    }

    return missing;
}

// `brand` supplies the fixed packaging identity (unit/pack_size/
// units_per_master_pack) — always sourced from hs_generic_product_brands,
// never from the seller's own submission.
// toListingRow now takes the seller's dispatch info as a third argument,
// sourced from seller_profiles — no longer read from the per-listing
// form body. Dispatch location is a one-time seller-level fact set during
// onboarding (see SellerOnboardingForm's Operations step), not something
// re-entered per listing.
function toListingRow(body, brand, sellerDispatch) {
    const unit = brand.unit;
    const packSize = Number(brand.pack_size);
    const masterPackSize = Number(brand.units_per_master_pack);
    // Fixed on the product — never trust body.gstPercent here.
    const gstPercent = Number(brand.gst_percent);

    const { basePricePerSaleUnit, finalPricePerSaleUnit } = normalizeEnteredPrice(
        body.basePrice, gstPercent, body.gstInclusive, body.priceBasis,
        packSize, masterPackSize
    );
    const effectiveLeadTime = body.stockType === "made_to_order"
        ? Number(body.productionLeadTimeDays || 0)
        : Number(body.dispatchTimeDays || 0);
    const images = Array.isArray(body.images) ? body.images : [];

    return {
        product_name: body.productName?.trim() || null,
        brand_name: body.brandNotApplicable ? null : (body.brandName?.trim() || null),

        price: finalPricePerSaleUnit,
        base_price: basePricePerSaleUnit,
        moq: Number(body.moq),
        stock_quantity: body.stockType === "ready_stock" && body.stockQuantity !== ""
            ? Number(body.stockQuantity) : null,
        unit,
        lead_time: effectiveLeadTime,
        image: images[0] || null,

        gst_percent: gstPercent,
        price_basis: body.priceBasis,
        gst_inclusive_input: Boolean(body.gstInclusive),
        freight_included: Boolean(body.freightIncluded),
        validity_hours: resolveValidityHours(body.validityHours),
        // Only written when a valid commission was sent (edits that don't touch it leave the stored value alone).
        ...(isValidCommission(body.marketingCommissionPercent) ? resolveMarketingFields(body.marketingCommissionPercent) : {}),


        pack_size: packSize,
        units_per_master_pack: masterPackSize,

        sample_available: Boolean(body.sampleAvailable),
        sample_quantity: body.sampleAvailable ? Number(body.sampleQuantity) : null,
        sample_unit_basis: body.sampleAvailable ? body.sampleUnitBasis : null,

        price_slabs: [],
        quantity_discounts: Array.isArray(body.priceSlabs)
            ? body.priceSlabs.filter((s) => s?.minQty && s?.discountPercent) : [],

        stock_type: body.stockType,
        production_lead_time_days: body.stockType === "made_to_order" ? Number(body.productionLeadTimeDays) : null,

        // NEW — sourced from the seller's own profile (set once during
        // onboarding), not from this listing's body.
        dispatch_district: sellerDispatch?.dispatch_district || null,
        dispatch_state: sellerDispatch?.dispatch_state || null,
        dispatch_pincode: sellerDispatch?.dispatch_pincode || null,
        dispatching_locations: Array.isArray(body.dispatchingLocations) ? body.dispatchingLocations : [],

        return_policy_key: body.returnPolicyKey,
        warranty_key: body.warrantyKey,
        note_to_admin: body.noteToAdmin?.trim() || null,
        quality_certificates: Array.isArray(body.qualityCertificates) ? body.qualityCertificates.filter((c) => c?.url) : [],
        // visibility_mode: body.buyerAccessDraft?.mode === "restricted" ? "restricted" : "public",
    };
}

async function resolvePolicyText(kind, key) {
    if (!key) return null;
    const { data } = await supabase.from("listing_policy_options").select("full_text").eq("kind", kind).eq("key", key).maybeSingle();
    return data?.full_text || null;
}

// Reuse the exact spelling of an existing brand ("bosch" -> "Bosch") so a new product never creates a second brand row.
async function canonicalBrand(name) {
    try {
        const { data } = await supabaseAdmin.rpc("seller_catalog_brands_page", { p_q: name, p_limit: 3, p_offset: 0 });
        const want = String(name).trim().replace(/\s+/g, " ").toLowerCase();
        return (data?.brands || []).find((b) => String(b.brand_name).toLowerCase() === want) || null;
    } catch { return null; }
}

/* ------------------------- create submission (brand-new-or-matched flow) ------------------------- */

export async function createSubmission(req, res) {
    const forceApprove = req.adminForceApprove === true;
    const sellerId = req.sellerId;
    const body = req.body || {};

    // delete body.marketingCommissionPercent; // creates must choose services; a client percent is never trusted
    normalizeCommissionInput(body);

    const missing = validateListingPayload(body);
    if (missing.length) return res.status(400).json({ success: false, message: `Please provide: ${missing.join(", ")}.`, missing });

    if (!body.brandNotApplicable && body.brandName?.trim()) {
        const c = await canonicalBrand(body.brandName);
        if (c) { body.brandName = c.brand_name; if (!body.brandImage && c.brand_image) body.brandImage = c.brand_image; }
    }

    // 1) Does this exact product+brand already exist in the catalog?
    let brand;
    // Tracks whether THIS call is the one that created the brand item —
    // used below to decide whether to fire the one-time "needs mapping"
    // notification. A re-submission that lands on an already-approved
    // (possibly already-mapped, possibly not) brand item created by an
    // earlier call should not fire it again.
    let isNewBrandItem = false;
    // Listing created from an open RFQ enquiry ("Sell this"): a brand-new
    // brand item is then created already approved, and linked to the
    // enquiry's generic product when it has one.
    let fromEnquiry = false;
    let mapTo = null;
    try {
        const enq = await loadOpenRfqEnquiry(body.rfqEnquiryId, sellerId);
        fromEnquiry = !!enq;
        mapTo = enq?.generic_product_id || null;

        brand = await findExistingBrandItem({
            productName: body.productName,
            brandName: body.brandName,
            brandNotApplicable: Boolean(body.brandNotApplicable),
        });

        // 2) Only if it's genuinely new do we need packaging info from
        // this seller — they're the one establishing it.
        if (!brand) {
            const packagingMissing = validateNewBrandPackaging(body);
            if (packagingMissing.length) {
                return res.status(400).json({ success: false, message: `Please provide: ${packagingMissing.join(", ")}.`, missing: packagingMissing });
            }
            brand = await createBrandItem({
                productName: body.productName,
                brandName: body.brandName,
                brandImage: body.brandImage,
                genericProductId: mapTo,
                brandNotApplicable: Boolean(body.brandNotApplicable),
                images: Array.isArray(body.images) ? body.images : [],
                unit: body.unit,
                packSize: body.packSize,
                masterPackSize: body.masterPackSize,
                gstPercent: body.gstPercent,
                approved: fromEnquiry || forceApprove,
            });
            isNewBrandItem = true;

            void logProductImageEvent({
                brandItemId: brand.id, event: "initial_upload",
                actorId: req.user?.id || null, actorRole: forceApprove ? "admin" : "seller", sellerId,
                imagesAfter: Array.isArray(body.images) ? body.images : [], ip: req.ip || null,
                detail: { product: body.productName, brand: body.brandNotApplicable ? null : body.brandName },
            });
        }
        if (forceApprove && brand.review_status !== "approved") {
            const { error: apErr } = await supabase.from("hs_generic_product_brands")
                .update({ review_status: "approved", reviewed_at: new Date().toISOString(), reviewed_by: null }).eq("id", brand.id);
            if (apErr) throw apErr;
            brand = { ...brand, review_status: "approved" };
        }
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }

    const { data: existingRow } = await supabase
        .from("seller_product_submissions")
        .select("id, review_status")
        .eq("seller_id", sellerId).eq("generic_product_brand_id", brand.id)
        .maybeSingle();
    if (existingRow && existingRow.review_status !== "rejected") {
        return res.status(409).json({ success: false, message: "You're already listing this item." });
    }

    // A brand item that's ALREADY approved means the product itself has
    // already cleared admin review — either because some seller's earlier
    // submission got manually approved, OR because it was just created
    // from an open RFQ enquiry (createBrandItem inserts it "approved" in
    // that case). Either way, this seller's submission for it doesn't
    // need to sit in the review queue.
    // existingRow, when present here, is always "rejected" (the conflict
    // check above already ruled out any other status) — that resubmission
    // still goes through review even if the brand is approved, since
    // admin flagged something about THIS seller's specific listing.
    const autoApprove = forceApprove || (brand.review_status === "approved" && !existingRow);

    const sellerDispatch = await getSellerDispatchInfo(sellerId);
    const row = toListingRow(body, brand, sellerDispatch);
    // Only set at creation, from the seller's in-form draft — never
    // recomputed on later edits (see updateSubmission, which must never
    // touch this field at all).
    row.visibility_mode = body.buyerAccessDraft?.mode === "restricted" ? "restricted" : "public";
    const [returnText, warrantyText] = await Promise.all([
        resolvePolicyText("return_policy", body.returnPolicyKey),
        resolvePolicyText("warranty", body.warrantyKey),
    ]);
    row.return_policy = returnText;
    row.warranty = warrantyText;

    const statusPatch = autoApprove
        ? { review_status: "approved", reviewed_at: new Date().toISOString(), reviewed_by: null, rejection_reason: null, ...liveClock(row.validity_hours) }
        : { review_status: "pending_review", rejection_reason: null, reviewed_at: null, reviewed_by: null, ...PENDING_CLOCK };

    let inserted, error;
    if (existingRow) {
        ({ data: inserted, error } = await supabase
            .from("seller_product_submissions")
            .update({ ...row, ...statusPatch })
            .eq("id", existingRow.id).select("id, created_at, price, review_status").single());
    } else {
        ({ data: inserted, error } = await supabase
            .from("seller_product_submissions")
            .insert({ seller_id: sellerId, generic_product_brand_id: brand.id, ...row, ...statusPatch })
            .select("id, created_at, price, review_status").single());
    }
    if (error) {
        if (error.code === "23505") return res.status(409).json({ success: false, message: "You're already listing this item." });
        return res.status(500).json({ success: false, message: error.message });
    }

    if (!forceApprove) await autoSaveSellerDefaults(sellerId, body);
    await applyBuyerAccessDraft(inserted.id, sellerId, body.buyerAccessDraft, inserted.price);
    void publishListingChange(inserted.id);

    if (autoApprove) {
        // Product already approved (or just fast-approved from an enquiry) —
        // nothing here BLOCKS admin's attention.
        await notifySellerListingLive(sellerId, inserted.id, brand.name);

        // Brand-new product: it's live for buyers right away, but it
        // still has no category/subcategory/generic-product mapping.
        // Notify admin so it surfaces in the "Needs mapping" tab — this
        // is informational, not a gate, and only fires once (the call
        // that actually created the brand item).
        if (isNewBrandItem && !mapTo) {
            await notifyAdmins({
                type: "seller_submission",
                title: "New product live — needs category mapping",
                message: `${brand.brand_name || "(No brand)"} — ${brand.name} is live for buyers now. Map it to a category when you get a chance.`,
                link: `/listings?highlight=${inserted.id}`,
            });
            await notifyAdminSubmissionsChanged();
        }
    } else {
        await notifyAdmins({
            type: "seller_submission",
            title: existingRow ? "Listing resubmitted for review" : "New listing submitted for review",
            message: existingRow
                ? `${brand.brand_name || "(No brand)"} — ${brand.name} was resubmitted after rejection.`
                : `${brand.brand_name || "(No brand)"} — ${brand.name} was submitted and needs review.`,
            link: `/listings?highlight=${inserted.id}`,
        });
        await notifyAdminSubmissionsChanged();
    }

    const marketplace = await computeMarketplaceFigures(inserted.price);
    res.json({
        success: true,
        submission: inserted,
        marketplace,
        message: autoApprove
            ? "You're now listing this product — it's live immediately."
            : "Submitted for review. We'll notify you once it's approved.",
    });
}

/* ------------------------- brand resolution (legacy helper, unused) ------------------------- */
// Not called anywhere in this file (or exported) — findExistingBrandItem
// + createBrandItem replaced it. Left in place untouched since it's out
// of scope for this change and nothing depends on it.

async function resolveOrCreateBrandItem({ productName, brandName, brandImage, brandNotApplicable, images }) {
    const trimmedProduct = productName.trim();

    if (brandNotApplicable) {
        const { data: created, error } = await supabase
            .from("hs_generic_product_brands")
            .insert({
                generic_product_id: null,
                name: trimmedProduct,
                brand_name: null,
                brand_not_applicable: true,
                slug: slugify(`${trimmedProduct}-${Date.now()}`),
                image: images[0] || null,
                images,
                is_ai_generated: false,
                review_status: "pending_review",
            })
            .select("id, name, brand_name")
            .single();
        if (error) throw error;
        return created;
    }

    const trimmedBrand = brandName.trim();

    const { data: existing } = await supabase
        .from("hs_generic_product_brands")
        .select("id, name, brand_name")
        .ilike("name", trimmedProduct)
        .ilike("brand_name", trimmedBrand)
        .maybeSingle();
    if (existing) return existing;

    const { data: created, error } = await supabase
        .from("hs_generic_product_brands")
        .insert({
            generic_product_id: null,
            name: trimmedProduct,
            brand_name: trimmedBrand,
            brand_image: brandImage || null,
            brand_not_applicable: false,
            slug: slugify(`${trimmedProduct}-${trimmedBrand}`),
            image: images[0] || null,
            images,
            is_ai_generated: false,
            review_status: "pending_review",
        })
        .select("id, name, brand_name")
        .single();
    if (error && error.code !== "23505") throw error;
    if (error) {
        const { data: raced } = await supabase.from("hs_generic_product_brands").select("id, name, brand_name")
            .ilike("name", trimmedProduct).ilike("brand_name", trimmedBrand).maybeSingle();
        return raced;
    }
    return created;
}

// GET /api/seller/catalog/commission-info
export async function getCommissionInfo(req, res) {
    const commissionPercent = await getCommissionPercent();
    res.json({ success: true, commissionPercent });
}

export async function createListingForExistingBrand(req, res) {
    const forceApprove = req.adminForceApprove === true;
    const sellerId = req.sellerId;
    const body = req.body || {};
    // delete body.marketingCommissionPercent; // creates must choose services; a client percent is never trusted
    normalizeCommissionInput(body);
    const { genericProductBrandId } = body;
    console.log("sellerId", sellerId);
    console.log("body", body);
    console.log("genericProductBrandId", genericProductBrandId);

    if (!genericProductBrandId) return res.status(400).json({ success: false, message: "Missing brand item." });

    const { data: brand, error: brandErr } = await supabase
        .from("hs_generic_product_brands")
        .select(`id, name, brand_name, image, images, review_status, ${BRAND_PACKAGING_COLS}`)
        .eq("id", genericProductBrandId)
        .is("deleted_at", null)
        .maybeSingle();
    if (brandErr) return res.status(500).json({ success: false, message: brandErr.message });
    if (!brand) return res.status(400).json({ success: false, message: "That item wasn't found." });
    if (brand.review_status !== "approved") {
        if (!forceApprove) return res.status(400).json({ success: false, message: "This item isn't available to list under yet." });
        const { error: apErr } = await supabase.from("hs_generic_product_brands")
            .update({ review_status: "approved", reviewed_at: new Date().toISOString(), reviewed_by: null }).eq("id", brand.id);
        if (apErr) return res.status(500).json({ success: false, message: apErr.message });
        brand.review_status = "approved";
    }

    // NEW — this brand item predates packaging being tracked (or was
    // otherwise created without it). The frontend detects this via
    // findBrandItemMatch and asks the seller to fill it in — so trust
    // body.unit/packSize/masterPackSize here, validate them, and BACKFILL
    // the brand item itself so this is the last time anyone has to.
    const packagingMissing = !brand.unit || !(Number(brand.pack_size) > 0) || !(Number(brand.units_per_master_pack) > 0)
        || brand.gst_percent === null || brand.gst_percent === undefined;
    let effectiveBrand = brand;
    if (packagingMissing) {
        const missingFields = validateNewBrandPackaging(body);
        if (missingFields.length) {
            return res.status(400).json({ success: false, message: `Please provide: ${missingFields.join(", ")}.`, missing: missingFields });
        }
        const { data: backfilled, error: backfillErr } = await supabase
            .from("hs_generic_product_brands")
            .update({
                unit: body.unit,
                pack_size: Number(body.packSize),
                units_per_master_pack: Number(body.masterPackSize),
                gst_percent: Number(body.gstPercent), // NEW
            })
            .eq("id", brand.id)
            .select(`id, name, brand_name, image, images, review_status, ${BRAND_PACKAGING_COLS}`)
            .single();
        if (backfillErr) return res.status(500).json({ success: false, message: backfillErr.message });
        effectiveBrand = backfilled;
    }

    const merged = { ...body, productName: effectiveBrand.name, brandName: effectiveBrand.brand_name, images: effectiveBrand.images?.length ? effectiveBrand.images : (effectiveBrand.image ? [effectiveBrand.image] : []) };

    const missing = validateListingPayload(merged);
    if (missing.length) return res.status(400).json({ success: false, message: `Please provide: ${missing.join(", ")}.`, missing });

    const { data: existingRow } = await supabase
        .from("seller_product_submissions").select("id, review_status")
        .eq("seller_id", sellerId).eq("generic_product_brand_id", effectiveBrand.id).maybeSingle();
    if (existingRow && existingRow.review_status !== "rejected") {
        return res.status(409).json({ success: false, message: "You're already listing this item." });
    }

    // effectiveBrand.review_status is guaranteed "approved" at this point
    // (checked above, and the packaging backfill doesn't touch it) — this
    // endpoint only ever lists an already-approved product, so a brand-new
    // submission through here always goes live immediately. A rejected
    // existingRow still goes back through review on resubmit — same
    // reasoning as createSubmission above.
    const autoApprove = forceApprove || !existingRow;

    const sellerDispatch = await getSellerDispatchInfo(sellerId);
    const row = toListingRow(merged, effectiveBrand, sellerDispatch);
    row.visibility_mode = body.buyerAccessDraft?.mode === "restricted" ? "restricted" : "public";
    const [returnText, warrantyText] = await Promise.all([
        resolvePolicyText("return_policy", body.returnPolicyKey),
        resolvePolicyText("warranty", body.warrantyKey),
    ]);
    row.return_policy = returnText;
    row.warranty = warrantyText;

    const statusPatch = autoApprove
        ? { review_status: "approved", reviewed_at: new Date().toISOString(), reviewed_by: null, rejection_reason: null, ...liveClock(row.validity_hours) }
        : { review_status: "pending_review", rejection_reason: null, reviewed_at: null, reviewed_by: null, ...PENDING_CLOCK };

    let result, error;
    if (existingRow) {
        ({ data: result, error } = await supabase.from("seller_product_submissions")
            .update({ ...row, ...statusPatch })
            .eq("id", existingRow.id).select("id, created_at, price, review_status").single());
    } else {
        ({ data: result, error } = await supabase.from("seller_product_submissions")
            .insert({ seller_id: sellerId, generic_product_brand_id: effectiveBrand.id, ...row, ...statusPatch })
            .select("id, created_at, price, review_status").single());
    }
    if (error) {
        if (error.code === "23505") return res.status(409).json({ success: false, message: "You're already listing this item." });
        return res.status(500).json({ success: false, message: error.message });
    }

    if (!forceApprove) await autoSaveSellerDefaults(sellerId, body);
    await applyBuyerAccessDraft(result.id, sellerId, body.buyerAccessDraft, result.price);
    void publishListingChange(result.id);

    if (autoApprove) {
        await notifySellerListingLive(sellerId, result.id, effectiveBrand.name);
    } else {
        await notifyAdmins({
            type: "seller_submission",
            title: "Listing resubmitted for review",
            message: `A seller resubmitted "${effectiveBrand.name}" after rejection.`,
            link: `/listings?highlight=${result.id}`,
        });
        await notifyAdminSubmissionsChanged();
    }

    const marketplace = await computeMarketplaceFigures(result.price);
    res.json({
        success: true,
        submission: result,
        marketplace,
        message: autoApprove
            ? `You're now listing "${effectiveBrand.name}" — it's live immediately.`
            : `You're now listing "${effectiveBrand.name}" again. We'll notify you once it's approved.`,
    });
}

// Exact string written by deleteCatalogEntry's cascade when a brand
// item's underlying catalog product is removed (see
// adminCatalog.controller.js). Submissions rejected with this reason
// aren't a normal "fix your listing" rejection — there's nothing left
// for the seller to fix, the product itself is gone. They're filtered
// out of every seller-facing view below rather than shown as a
// rejected listing.
export const CATALOG_REMOVED_REJECTION_REASON = "Underlying product was removed from the catalog.";

/* ------------------------- list / detail / update / active ------------------------- */

export async function listMySubmissions(req, res) {
    const sellerId = req.sellerId;
    const { status, is_active } = req.query;

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
    const from = (page - 1) * pageSize;
    const to = from + pageSize - 1;

    let query = supabase
        .from("seller_product_submissions")
        .select(SUBMISSION_LIST_COLUMNS, { count: "exact" })
        .eq("seller_id", sellerId)
        .is("hs_generic_product_brands.deleted_at", null)
        // NEW — a rejection with this exact reason means the underlying
        // catalog product was removed by admin, not that the seller's
        // listing itself needs fixing. There's nothing actionable for
        // them here, so it's excluded outright rather than shown as a
        // normal "Rejected" row.
        .or(`rejection_reason.is.null,rejection_reason.neq.${CATALOG_REMOVED_REJECTION_REASON}`)
        .order("created_at", { ascending: false })
        .range(from, to);

    if (status) {
        const allowedStatuses = ["pending_review", "approved", "rejected"];
        if (!allowedStatuses.includes(status)) {
            return res.status(400).json({ success: false, message: "Invalid status filter." });
        }
        query = query.eq("review_status", status);
    }
    if (is_active !== undefined) {
        query = query.eq("is_active", is_active === "true");
    }

    const { data, error, count } = await query;
    if (error) return res.status(500).json({ success: false, message: error.message });

    const items = (data || []).map(shapeListRow);

    res.json({
        success: true,
        items,
        pagination: { page, pageSize, total: count ?? items.length, totalPages: Math.ceil((count ?? items.length) / pageSize) },
    });
}

export async function getSubmissionDetail(req, res) {
    const sellerId = req.sellerId;
    const { id } = req.params;

    const { data, error } = await supabase
        .from("seller_product_submissions")
        .select(SUBMISSION_DETAIL_COLUMNS)
        .eq("id", id)
        .eq("seller_id", sellerId)
        .maybeSingle();

    if (error) return res.status(500).json({ success: false, message: error.message });
    if (!data) return res.status(404).json({ success: false, message: "Submission not found." });

    if (data.hs_generic_product_brands?.deleted_at) {
        return res.status(404).json({ success: false, message: "This product is no longer available." });
    }

    // NEW — same reasoning as listMySubmissions: this specific rejection
    // reason means the product was removed from the catalog, not that
    // there's something for the seller to fix. Treat it as not found
    // rather than showing rejection details for a dead product.
    if (data.rejection_reason === CATALOG_REMOVED_REJECTION_REASON) {
        return res.status(404).json({ success: false, message: "This product is no longer available." });
    }

    const { hs_generic_product_brands, ...rest } = data;
    const submission = { ...rest, brand: hs_generic_product_brands || null };

    res.json({ success: true, submission });
}

export async function updateSubmission(req, res) {
    const forceApprove = req.adminForceApprove === true;
    const sellerId = req.sellerId;
    const { id } = req.params;
    const body = req.body || {};

    const { data: existing, error: fetchErr } = await supabase
        .from("seller_product_submissions")
        .select(`*, hs_generic_product_brands ( ${BRAND_PACKAGING_COLS}, deleted_at )`)
        .eq("id", id).eq("seller_id", sellerId).maybeSingle();
    if (fetchErr) return res.status(500).json({ success: false, message: fetchErr.message });
    if (!existing) return res.status(404).json({ success: false, message: "Submission not found." });

    // NEW — same reasoning as getSubmissionDetail: don't let a seller
    // "save changes" on a listing whose underlying catalog product was
    // soft-deleted by admin.
    if (existing.hs_generic_product_brands?.deleted_at) {
        return res.status(404).json({ success: false, message: "This product is no longer available and can't be edited." });
    }

    // NEW — same guard as getSubmissionDetail.
    if (existing.rejection_reason === CATALOG_REMOVED_REJECTION_REASON) {
        return res.status(404).json({ success: false, message: "This product is no longer available and can't be edited." });
    }

    const brandPackaging = existing.hs_generic_product_brands || {
        unit: existing.unit, pack_size: existing.pack_size,
        units_per_master_pack: existing.units_per_master_pack,
        gst_percent: existing.gst_percent, // NEW
    };

    const merged = {
        productName: existing.product_name,
        brandName: existing.brand_name,
        brandNotApplicable: !existing.brand_name,
        images: Array.isArray(body.images) && body.images.length ? body.images : [existing.image].filter(Boolean),
        moq: body.moq ?? existing.moq,
        // gstPercent removed — toListingRow now reads it straight off
        // brandPackaging, so a seller can never override it through edit.
        basePrice: body.basePrice ?? existing.base_price,
        priceBasis: body.priceBasis ?? existing.price_basis,
        gstInclusive: body.gstInclusive ?? existing.gst_inclusive_input,
        freightIncluded: body.freightIncluded ?? existing.freight_included,
        validityHours: body.validityHours ?? existing.validity_hours,
        // undefined = the editor didn't touch it: stored percent stays as it is
        marketingCommissionPercent: body.marketingCommissionPercent == null ? undefined : parseCommission(body.marketingCommissionPercent),

        sampleAvailable: body.sampleAvailable ?? existing.sample_available,
        sampleQuantity: body.sampleQuantity ?? existing.sample_quantity,
        sampleUnitBasis: body.sampleUnitBasis ?? existing.sample_unit_basis,

        priceSlabs: body.priceSlabs ?? existing.quantity_discounts,

        stockType: body.stockType ?? existing.stock_type,
        stockQuantity: body.stockQuantity ?? existing.stock_quantity,
        productionLeadTimeDays: body.productionLeadTimeDays ?? existing.production_lead_time_days,
        dispatchTimeDays: body.dispatchTimeDays ?? existing.dispatch_time_days,

        // dispatchPincode: body.dispatchPincode ?? existing.dispatch_pincode,
        // dispatchDistrict: body.dispatchDistrict ?? existing.dispatch_district,
        // dispatchState: body.dispatchState ?? existing.dispatch_state,
        dispatchingLocations: body.dispatchingLocations ?? existing.dispatching_locations,

        returnPolicyKey: body.returnPolicyKey ?? existing.return_policy_key,
        warrantyKey: body.warrantyKey ?? existing.warranty_key,

        noteToAdmin: body.noteToAdmin ?? existing.note_to_admin,
        qualityCertificates: body.qualityCertificates ?? existing.quality_certificates,
    };

    const missing = validateListingPayload(merged, { requireCommission: false });
    if (missing.length) return res.status(400).json({ success: false, message: `Please provide: ${missing.join(", ")}.`, missing });

    const sellerDispatch = await getSellerDispatchInfo(sellerId);
    const row = toListingRow(merged, brandPackaging, sellerDispatch);
    const [returnText, warrantyText] = await Promise.all([
        resolvePolicyText("return_policy", merged.returnPolicyKey),
        resolvePolicyText("warranty", merged.warrantyKey),
    ]);
    row.return_policy = returnText;
    row.warranty = warrantyText;

    // A listing that's already "approved" is the seller keeping their own
    // live listing up to date — nothing about the underlying PRODUCT
    // changed, so this should never bounce back into the admin review
    // queue. Only a listing still "pending_review", or "rejected" (admin
    // flagged something about it specifically), goes through review again
    // on edit — same as before this change.
    const staysApproved = existing.review_status === "approved";
    const adminApprove = forceApprove && !staysApproved; // admin edits a pending / rejected listing: it goes live
    const statusPatch = staysApproved
        ? {}
        : adminApprove
            ? { review_status: "approved", rejection_reason: null, reviewed_at: new Date().toISOString(), reviewed_by: null, ...liveClock(row.validity_hours) }
            : { review_status: "pending_review", rejection_reason: null, reviewed_at: null, reviewed_by: null };

    // Changing validity on a live listing restarts its countdown from now.
    // An already-expired listing only stores the new value; it takes effect on Refresh.
    const validityChanged = Number(row.validity_hours) !== Number(existing.validity_hours);
    const clockPatch = staysApproved && validityChanged && !existing.expired_at ? liveClock(row.validity_hours) : {};

    const { data: updated, error } = await supabase
        .from("seller_product_submissions")
        .update({ ...row, ...statusPatch, ...clockPatch })
        .eq("id", id).eq("seller_id", sellerId)
        .select("id, created_at, price, validity_hours, valid_from, expires_at, expired_at").single();

    if (error) return res.status(500).json({ success: false, message: error.message });

    if (!forceApprove) await autoSaveSellerDefaults(sellerId, body);
    void publishListingChange(updated.id);

    if (!staysApproved && !adminApprove) {
        await notifyAdmins({
            type: "seller_submission",
            title: "Listing edited and resubmitted for review",
            message: `${existing.brand_name || "(No brand)"} — ${existing.product_name} was edited and needs review.`,
            link: `/listings?highlight=${updated.id}`,
        });
        await notifyAdminSubmissionsChanged();
    }
    // staysApproved: nothing to notify admin about — the change is already
    // saved and live, and the response below carries it straight back to
    // the seller's own account.

    const marketplace = await computeMarketplaceFigures(updated.price);
    res.json({
        success: true,
        submission: updated,
        marketplace,
        message: staysApproved || adminApprove ? "Changes saved. The listing is live." : "Changes submitted for review.",
    });
}

export async function setSubmissionActive(req, res) {
    const sellerId = req.sellerId;
    const { id } = req.params;
    const { isActive } = req.body || {};

    if (typeof isActive !== "boolean") {
        return res.status(400).json({ success: false, message: "isActive must be true or false." });
    }

    if (isActive) {
        const { data: cur, error: curErr } = await supabase
            .from("seller_product_submissions")
            .select("expires_at, expired_at")
            .eq("id", id).eq("seller_id", sellerId).maybeSingle();
        if (curErr) return res.status(500).json({ success: false, message: curErr.message });
        if (!cur) return res.status(404).json({ success: false, message: "Submission not found." });
        if (isListingExpired(cur)) {
            return res.status(409).json({ success: false, code: "LISTING_EXPIRED", message: "This listing's validity has ended. Refresh it to take it live again." });
        }
    }

    const { data: updated, error } = await supabase
        .from("seller_product_submissions")
        .update({ is_active: isActive })
        .eq("id", id).eq("seller_id", sellerId)
        .select("id, is_active").maybeSingle();
    if (error) return res.status(500).json({ success: false, message: error.message });
    if (!updated) return res.status(404).json({ success: false, message: "Submission not found." });
    void publishListingChange(id);

    res.json({ success: true, submission: updated, message: isActive ? "Listing is now active." : "Listing is now inactive." });
}

export async function deleteSubmission(req, res) {
    const sellerId = req.sellerId;
    const { id } = req.params;

    const { data: deleted, error } = await supabase
        .from("seller_product_submissions").delete()
        .eq("id", id).eq("seller_id", sellerId)
        .select("id, generic_product_brand_id").maybeSingle();
    if (error) return res.status(500).json({ success: false, message: error.message });
    if (!deleted) return res.status(404).json({ success: false, message: "Submission not found." });
    publishListingRemoved({ submissionId: id, brandItemId: deleted.generic_product_brand_id, sellerId });
    await notifyAdminSubmissionsChanged();
    res.json({ success: true, message: "Listing deleted." });
}

const CLOCK_COLUMNS = "id, is_active, review_status, deleted_at, validity_hours, valid_from, expires_at, expired_at";
const clockOf = (r) => ({
    id: r.id, is_active: r.is_active, validity_hours: r.validity_hours,
    valid_from: r.valid_from, expires_at: r.expires_at, expired_at: r.expired_at,
});

// Renews a listing that has NOT expired yet: the new period is added to its current expiry date, so no
// remaining time is lost and buyers see it without a gap. Paused stays paused.
// Only allowed while the listing is "Ending soon" (same rule as the seller's page). A renewed listing leaves
// that window, so periods can't be piled up.
// The expiry date the seller was looking at must still be the saved one, so a double tap or a second team
// member never adds a second period.
// Returns { renewed } | { current } (still live, nothing changed) | { removed } (deleted: never renewed) |
// null (not ours to handle: expired, not approved or missing, so the normal renewal below decides).
async function renewEarly({ id, sellerId, hours, seenExpiresAt }) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const { data: cur, error } = await supabaseAdmin
            .from("seller_product_submissions").select(CLOCK_COLUMNS)
            .eq("id", id).eq("seller_id", sellerId).maybeSingle();
        if (error) throw error;
        if (cur?.deleted_at) return { removed: true }; // the database function would bring it back
        if (!cur || cur.review_status !== "approved" || !cur.expires_at || isListingExpired(cur)) return null;

        const unchanged = Date.parse(seenExpiresAt) === Date.parse(cur.expires_at);
        if (!unchanged || !getListingExpiry(cur).expiringSoon) return { current: cur };

        const newHours = hours ?? resolveValidityHours(cur.validity_hours);
        // Saved only if the expiry date is still the one just read, so two requests can never both add a period.
        const { data: saved, error: saveErr } = await supabaseAdmin
            .from("seller_product_submissions")
            .update({ validity_hours: newHours, expires_at: computeExpiry(Date.parse(cur.expires_at), newHours).toISOString() })
            .eq("id", id).eq("seller_id", sellerId).eq("review_status", "approved")
            .eq("expires_at", cur.expires_at).is("expired_at", null).is("deleted_at", null)
            .select(CLOCK_COLUMNS).maybeSingle();
        if (saveErr) throw saveErr;
        if (saved) return { renewed: saved };
        // it changed in between: read again and decide afresh
    }
    throw new Error("listing kept changing while renewing");
}

// POST /api/seller/catalog/submissions/:id/refresh   body: { validityHours?, expiresAt? }
//   Expired listing      -> new period counts from now.
//   Ending soon listing  -> new period counts from its current expiry date.
//   expiresAt            -> the expiry date the seller was looking at (needed for an early renewal).
export async function refreshSubmission(req, res) {
    const sellerId = req.sellerId;
    const { id } = req.params;
    if (!UUID_RE.test(String(id))) return res.status(400).json({ success: false, message: "Invalid listing." });

    const raw = req.body?.validityHours;
    let hours = null;
    if (raw !== undefined && raw !== null && raw !== "") {
        if (!isValidValidityHours(raw)) return res.status(400).json({ success: false, message: "Please choose a valid listing validity." });
        hours = Number(raw);
    }

    try {
        const early = await renewEarly({ id, sellerId, hours, seenExpiresAt: req.body?.expiresAt });
        if (early?.removed) return res.status(404).json({ success: false, message: "Listing not found, or it isn't approved yet." });
        if (early?.current) {
            return res.status(409).json({
                success: false, code: "LISTING_ALREADY_LIVE", submission: clockOf(early.current),
                message: "This listing is already live.",
            });
        }
        if (early?.renewed) {
            await bumpVer(sellerListScope(sellerId));
            void publishListingChange(id);
            void notifySellerSubmissionsChanged(req.user.id); // other team members' screens follow
            return res.json({
                success: true, early: true, submission: clockOf(early.renewed),
                message: "Listing renewed.",
            });
        }
    } catch (e) {
        console.error("[sellerListings] early renewal failed:", e?.message || e);
        return res.status(500).json({ success: false, message: "Couldn't refresh this listing. Please try again." });
    }

    const { data, error } = await supabaseAdmin.rpc("refresh_listing_validity", {
        p_submission_id: id, p_seller_id: sellerId, p_validity_hours: hours,
    });
    if (error) {
        console.error("[sellerListings] refreshSubmission failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't refresh this listing. Please try again." });
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row) return res.status(404).json({ success: false, message: "Listing not found, or it isn't approved yet." });

    void publishListingChange(id);
    res.json({
        success: true,
        submission: {
            id: row.out_id, is_active: row.out_is_active, validity_hours: row.out_validity_hours,
            valid_from: row.out_valid_from, expires_at: row.out_expires_at, expired_at: row.out_expired_at,
        },
        message: "Listing refreshed. It's live again.",
    });
}