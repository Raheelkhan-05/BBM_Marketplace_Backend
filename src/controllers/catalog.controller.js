// src/controllers/catalog.controller.js
//
// Thin pass-through controllers over the Postgres catalog_* functions —
// each one is a single RPC round trip, so latency here is basically just
// network + Postgres planning time. If you already have a catalog
// controller, merge these three handlers in; only getBrandItemDetail and
// getBrandItemSellers are new, getGenericProductBrands is your existing
// catalog_browse just called with a fixed p_generic_product_ids filter.
//
// CHANGED (this revision): getBrandItemSellers now forwards the buyer's
// destination pincode/state through to catalog_brand_item_sellers, and
// accepts a wider set of `sort` values ('moq_asc', 'fastest_delivery' —
// in addition to the existing 'relevance'/'price_asc'/'price_desc').
// The actual sorting/ordering across ALL matching sellers now happens
// inside the SQL function itself, not in the frontend — see that
// function's own comments for why (pagination-stable "fastest delivery"
// ordering).
//
// CHANGED (slug fix): the :brandItemId param on brand-item detail / sellers /
// seller-offer may be a UUID OR a slug (the frontend route is :idOrSlug).
// resolveBrandItemId() turns either into the UUID before any RPC runs, so a
// slug can never reach a uuid column (that was the 500 "invalid input syntax
// for type uuid"). Unknown slug -> 404 instead of 500.
//
// CHANGED (brand logo freshness): getBrandsPage no longer lets browsers / CDNs reuse a
// response without asking first (it used to allow 30-60 s), so an updated brand logo shows
// up on the next load. Responses still carry an ETag, so an unchanged list is a cheap 304.

import { refineFeed } from "../services/searchGuard.service.js";
import { supabaseAdmin } from "../config/supabase.js";
import { sanitizeStoreTheme } from "../utils/storeTheme.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseIntSafe(v, fallback) {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : fallback;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isTransientDbError = (e) =>
    /connection pool|timed out|timeout|fetch failed|ECONNRESET|temporarily/i.test(String(e?.message || e || ""));

// Retries only transient connection/timeouts, with short jittered backoff.
async function rpcWithRetry(fn, args, tries = 3) {
    let last;
    for (let i = 0; i < tries; i++) {
        const res = await supabaseAdmin.rpc(fn, args);
        if (!res.error || !isTransientDbError(res.error)) return res;
        last = res;
        if (i < tries - 1) await sleep(120 * 2 ** i + Math.random() * 80);
    }
    return last;
}

// Logged-out visitors all get identical results, so identical requests share one
// database call (8 s cache + de-duplication of simultaneous requests).
const GUEST_TTL_MS = 8000;
const guestFeedCache = new Map();    // key -> { t, body }
const guestFeedInflight = new Map(); // key -> Promise

// A generic product with >= this many visible variants is collapsed into one group card.
const GROUP_THRESHOLD = Math.max(0, parseIntSafe(process.env.CATALOG_GROUP_THRESHOLD, 6));

// Accepts a brand item UUID or slug and returns the UUID (or null if there is no such
// approved, non-deleted brand item). Throws only on a real database error.
async function resolveBrandItemId(idOrSlug) {
    const s = String(idOrSlug || "").trim();
    if (!s || s.length > 200) return null;
    if (UUID_RE.test(s)) return s;

    const { data, error } = await supabaseAdmin
        .from("hs_generic_product_brands")
        .select("id")
        .eq("slug", s)
        .eq("review_status", "approved")
        .is("deleted_at", null)
        .limit(1);

    if (error) throw error;
    return data?.[0]?.id || null;
}

// GET /api/catalog/categories/:categoryId/generic-products?q=&subcategoryIds=&sort=&limit=&offset=
export async function getCategoryGenericProducts(req, res) {
    const { categoryId } = req.params;
    const { q = "", sort = "relevance" } = req.query;
    const limit = parseIntSafe(req.query.limit, 30);
    const offset = parseIntSafe(req.query.offset, 0);
    const subcategoryIds = req.query.subcategoryIds
        ? String(req.query.subcategoryIds).split(",").filter(Boolean)
        : null;

    const { data, error } = await supabaseAdmin.rpc("catalog_browse_generic_products", {
        p_category_id: categoryId,
        p_subcategory_ids: subcategoryIds,
        p_q: q,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null, // set by an optional auth-aware middleware; null for guests
    });

    if (error) {
        console.error("[catalog] getCategoryGenericProducts failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load products right now." });
    }
    return res.json({ success: true, ...data });
}

// GET /api/catalog/generic-products?categoryId=&q=&subcategoryIds=&sort=&limit=&offset=
// Same RPC as getCategoryGenericProducts, but categoryId is optional — this is
// what powers the home feed. No category selected = browse everything, a
// category chip tapped = same call scoped down. No route change either way.
export async function getGenericProductsFeed(req, res) {
    const { categoryId = "", q = "", sort = "relevance" } = req.query;
    const limit = parseIntSafe(req.query.limit, 30);
    const offset = parseIntSafe(req.query.offset, 0);
    const subcategoryIds = req.query.subcategoryIds
        ? String(req.query.subcategoryIds).split(",").filter(Boolean)
        : null;

    const { data, error } = await supabaseAdmin.rpc("catalog_browse_generic_products", {
        p_category_id: categoryId || null,
        p_subcategory_ids: subcategoryIds,
        p_q: q,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null,
    });

    if (error) {
        console.error("[catalog] getGenericProductsFeed failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load products right now." });
    }
    return res.json({ success: true, ...data });
}

// GET /api/catalog/generic-products/:genericProductId/brands?q=&sort=&limit=&offset=
export async function getGenericProductBrands(req, res) {
    const { genericProductId } = req.params;
    const { q = "", sort = "relevance" } = req.query;
    const limit = parseIntSafe(req.query.limit, 30);
    const offset = parseIntSafe(req.query.offset, 0);

    const { data, error } = await supabaseAdmin.rpc("catalog_browse", {
        p_category_id: null,
        p_subcategory_ids: null,
        p_generic_product_ids: [genericProductId],
        p_brand_names: null,
        p_q: q,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null,
        p_buyer_id: req.user?.id || null,
    });

    if (error) {
        console.error("[catalog] getGenericProductBrands failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load brands right now." });
    }
    return res.json({ success: true, ...data });
}

// GET /api/catalog/brand-items/:brandItemId   (UUID or slug)
export async function getBrandItemDetail(req, res) {
    let brandItemId;
    try {
        brandItemId = await resolveBrandItemId(req.params.brandItemId);
    } catch (e) {
        console.error("[catalog] getBrandItemDetail resolve failed:", e?.message);
        return res.status(500).json({ success: false, message: "Couldn't load this product's details." });
    }
    if (!brandItemId) return res.status(404).json({ success: false, message: "Product not found." });

    const { data, error } = await supabaseAdmin.rpc("catalog_brand_item_detail", {
        p_brand_item_id: brandItemId,
        p_buyer_id: req.user?.id || null,
    });

    if (error) {
        console.error("[catalog] getBrandItemDetail failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load this product's details." });
    }
    if (!data) return res.status(404).json({ success: false, message: "Product not found." });
    return res.json({ success: true, item: data });
}

// GET /api/catalog/brand-items/:brandItemId/sellers?sort=&limit=&offset=&destPincode=&destState=
// (:brandItemId may be a UUID or a slug)
//
// `sort` accepts: 'relevance' (default), 'price_asc', 'price_desc',
// 'moq_asc', or 'fastest_delivery'. The last one requires destPincode +
// destState (the buyer's saved delivery address) — without both, the SQL
// function simply can't compute a delivery estimate and 'fastest_delivery'
// silently behaves like 'relevance' (every seller ties, so the stable
// submission_id tiebreaker applies). destPincode/destState are optional
// for every other sort value too, but when present they're used to
// compute and return each seller's `total_delivery_days` so the frontend
// can DISPLAY an estimate even while sorting by price or MOQ.
export async function getBrandItemSellers(req, res) {
    // console.log("[catalog-debug]", { actor: req.actor?.id, user: req.user?.id, team: req.team?.companyId, route: req.originalUrl });
    const { sort = "relevance", destPincode, destState } = req.query;
    const limit = parseIntSafe(req.query.limit, 24);
    const offset = parseIntSafe(req.query.offset, 0);

    let brandItemId;
    try {
        brandItemId = await resolveBrandItemId(req.params.brandItemId);
    } catch (e) {
        console.error("[catalog] getBrandItemSellers resolve failed:", e?.message);
        return res.status(500).json({ success: false, message: "Couldn't load sellers right now." });
    }
    if (!brandItemId) return res.status(404).json({ success: false, message: "Product not found." });

    const { data, error } = await supabaseAdmin.rpc("catalog_brand_item_sellers", {
        p_brand_item_id: brandItemId,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
        p_buyer_id: req.user?.id || null,
        p_dest_pincode: destPincode || null,
        p_dest_state: destState || null,
        p_own_seller_id: req.sellerProfileId || null,
    });

    if (error) {
        console.error("[catalog] getBrandItemSellers failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load sellers right now." });
    }
    return res.json({ success: true, ...data });
}

// Optional subcategory filter: a valid UUID or null (anything else is ignored).
function uuidOrNull(v) {
    const s = String(v || "").trim();
    return UUID_RE.test(s) ? s : null;
}

// GET /api/catalog/followed-ids
export async function getFollowedIds(req, res) {
    const { data, error } = await supabaseAdmin
        .from("buyer_followed_items")
        .select("brand_item_id")
        .eq("user_id", req.user.id);

    if (error) {
        console.error("[catalog] getFollowedIds failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load your followed products." });
    }
    return res.json({ success: true, ids: (data || []).map((r) => r.brand_item_id) });
}

// PUT /api/catalog/followed/:brandItemId  (idempotent)
export async function followBrandItem(req, res) {
    const { brandItemId } = req.params;
    if (!UUID_RE.test(brandItemId)) return res.status(400).json({ success: false, message: "Invalid product." });

    const { error } = await supabaseAdmin
        .from("buyer_followed_items")
        .upsert(
            { user_id: req.user.id, brand_item_id: brandItemId },
            { onConflict: "user_id,brand_item_id", ignoreDuplicates: true }
        );

    if (error) {
        if (error.code === "23503") return res.status(404).json({ success: false, message: "Product not found." });
        console.error("[catalog] followBrandItem failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't follow this product." });
    }
    return res.json({ success: true, following: true });
}

// DELETE /api/catalog/followed/:brandItemId  (idempotent)
export async function unfollowBrandItem(req, res) {
    const { brandItemId } = req.params;
    if (!UUID_RE.test(brandItemId)) return res.status(400).json({ success: false, message: "Invalid product." });

    const { error } = await supabaseAdmin
        .from("buyer_followed_items")
        .delete()
        .eq("user_id", req.user.id)
        .eq("brand_item_id", brandItemId);

    if (error) {
        console.error("[catalog] unfollowBrandItem failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't unfollow this product." });
    }
    return res.json({ success: true, following: false });
}

// ── Pinned-only feed ─────────────────────────────────────────────────────────
// Pins are a small per-user list, so we read the buyer's pins (newest first),
// pull the matching feed rows from the same RPC (so prices / visibility / wallet
// rules are identical to Home), order them by pin date, then paginate ourselves.
const PINNED_CAP = 300;
const PINNED_CHUNK = 100;

async function getPinnedFeed(req, res, { categoryId, q, sort, destPincode, destState, limit, offset }) {
    const userId = req.user.id;

    let pins = await supabaseAdmin
        .from("buyer_followed_items")
        .select("brand_item_id, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(PINNED_CAP);
    if (pins.error?.code === "42703") {
        // created_at column not added yet: still works, order is just arbitrary.
        pins = await supabaseAdmin.from("buyer_followed_items").select("brand_item_id").eq("user_id", userId).limit(PINNED_CAP);
    }
    if (pins.error) {
        console.error("[catalog] getPinnedFeed pins failed:", pins.error.message);
        return res.status(500).json({ success: false, message: "Couldn't load your pinned products." });
    }

    const pinnedAt = new Map(
        (pins.data || []).map((r, i) => [String(r.brand_item_id), r.created_at ? Date.parse(r.created_at) : -i])
    );
    res.set("Cache-Control", "private, no-store");
    if (!pinnedAt.size) return res.json({ success: true, items: [], total: 0, hasMore: false });

    // The RPC may clamp its page size, so read in chunks until everything is in.
    const byId = new Map();
    for (let o = 0, guard = 0; guard < 6 && byId.size < PINNED_CAP; guard++) {
        const { data, error } = await supabaseAdmin.rpc("catalog_browse_feed", {
            p_subcategory_id: uuidOrNull(req.query.subcategoryId),
            p_category_id: categoryId || null,
            p_q: q,
            p_sort: sort,
            p_limit: PINNED_CHUNK,
            p_offset: o,
            p_seller_id: req.sellerProfileId || null,
            p_buyer_id: userId,
            p_followed_only: true,
            p_shop_slug: null,
            p_dest_pincode: destPincode || null,
            p_dest_state: destState || null,
            p_group_threshold: 0,
            p_generic_product_id: null,
        });
        if (error) {
            console.error("[catalog] getPinnedFeed rpc failed:", error.message);
            return res.status(500).json({ success: false, message: "Couldn't load your pinned products." });
        }
        const got = data?.items || [];
        got.forEach((it) => { if (it.row_type !== "group") byId.set(String(it.id), it); });
        if (!data?.hasMore || !got.length) break;
        o += got.length;
    }

    const rows = [...byId.values()].sort(
        (a, b) => (pinnedAt.get(String(b.id)) ?? 0) - (pinnedAt.get(String(a.id)) ?? 0)
    );
    const page = rows.slice(offset, offset + limit);
    const items = await attachPriceTrends({ buyerId: userId, scope: "", items: page });
    return res.json({ success: true, items, total: rows.length, hasMore: offset + limit < rows.length });
}

// GET /api/catalog/brand-items-feed?categoryId=&q=&sort=&limit=&offset=
// Home feed, one level flatter than getGenericProductsFeed — returns
// hs_generic_product_brands rows directly (same shape as
// getGenericProductBrands), scoped by category only, with no generic
// product picked yet. categoryId omitted = browse everything.
// GET /api/catalog/brand-items-feed?categoryId=&q=&sort=&limit=&offset=
const browseFeed = (args) => rpcWithRetry("catalog_browse_feed", args);

// The feed, with search results that only share a number or colour with the search left out (searchGuard.service.js).
async function searchFeed(args) {
    const result = await browseFeed(args);
    return result.error || !args.p_q ? result : { ...result, data: await refineFeed(args, result.data, browseFeed) };
}

export async function getBrandItemsFeed(req, res) {
    const { categoryId = "", q = "", sort = "relevance", destPincode, destState } = req.query;
    const limit = parseIntSafe(req.query.limit, 24);
    const offset = parseIntSafe(req.query.offset, 0);
    const followedOnly = req.query.followed === "1";
    const shop = String(req.query.shop || "").trim().slice(0, 100) || null;
    const brands = [].concat(req.query.brand || [])
        .map((s) => String(s).trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 20);

    if (followedOnly && !req.user?.id) {
        return res.status(401).json({ success: false, message: "Login required." });
    }
    if (followedOnly) {
        return getPinnedFeed(req, res, { categoryId, q, sort, destPincode, destState, limit, offset });
    }

    const groupRaw = String(req.query.group || "").trim();
    if (groupRaw && !UUID_RE.test(groupRaw)) {
        return res.status(400).json({ success: false, message: "Invalid group." });
    }
    const groupId = groupRaw || null;
    const buyerId = req.user?.id || null;

    const rpcArgs = {
        p_subcategory_id: uuidOrNull(req.query.subcategoryId),
        p_category_id: categoryId || null,
        p_q: q,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null,
        p_buyer_id: buyerId,
        p_followed_only: followedOnly,
        p_shop_slug: shop,
        p_dest_pincode: destPincode || null,
        p_dest_state: destState || null,
        p_group_threshold: groupId ? 0 : GROUP_THRESHOLD,
        p_generic_product_id: groupId,
        ...(brands.length ? { p_brand_names: brands } : {}),
    };

    let result;
    if (!buyerId) {
        const key = JSON.stringify(rpcArgs);
        const hit = guestFeedCache.get(key);
        if (hit && Date.now() - hit.t < GUEST_TTL_MS) return res.json(hit.body);

        let p = guestFeedInflight.get(key);
        if (!p) {
            p = searchFeed(rpcArgs).finally(() => guestFeedInflight.delete(key));
            guestFeedInflight.set(key, p);
        }
        result = await p;
        if (!result.error) {
            if (guestFeedCache.size >= 200) guestFeedCache.clear();
            guestFeedCache.set(key, { t: Date.now(), body: { success: true, ...result.data } });
        }
    } else {
        result = await searchFeed(rpcArgs);
    }

    const { data, error } = result;
    if (error) {
        console.error("[catalog] getBrandItemsFeed failed:", error.message);
        // Transient overload: 503 tells the app to retry instead of treating it as "no more products".
        if (isTransientDbError(error)) {
            res.set("Retry-After", "2");
            return res.status(503).json({ success: false, message: "Busy right now. Please try again." });
        }
        return res.status(500).json({ success: false, message: "Couldn't load products right now." });
    }

    const items = await attachPriceTrends({
        buyerId,
        scope: shop ? `shop:${shop}` : "",
        items: data?.items,
    });
    return res.json({ success: true, ...data, items });
}

// GET /api/catalog/sellers?q=&limit=&offset=&categoryId=
// Per-buyer (wallet + visibility rules), so it must NOT be publicly cached.
export async function getSellersPage(req, res) {
    const q = String(req.query.q || "").trim().slice(0, 100);
    const limit = Math.min(Math.max(parseIntSafe(req.query.limit, 48), 1), 60);
    const offset = Math.max(parseIntSafe(req.query.offset, 0), 0);
    const categoryRaw = String(req.query.categoryId || "").trim();
    if (categoryRaw && !UUID_RE.test(categoryRaw)) {
        return res.status(400).json({ success: false, message: "Invalid category." });
    }
    const { data, error } = await supabaseAdmin.rpc("catalog_sellers_page", {
        p_subcategory_id: uuidOrNull(req.query.subcategoryId),

        p_q: q,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null,
        p_buyer_id: req.user?.id || null,
        p_category_id: categoryRaw || null,
    });
    if (error) {
        console.error("[catalog] getSellersPage failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load sellers." });
    }
    res.set("Cache-Control", "private, max-age=30");
    res.set("Vary", "Authorization");
    return res.json({ success: true, ...data });
}

// GET /api/catalog/brands?q=&limit=&offset=&categoryId=
// Per-viewer: guests see public-only counts, logged-in buyers see counts for
// exactly the listings they can see (same rules as the Home feed).
//
// Caching: "no-cache" = the browser / CDN may keep a copy but must ask the server before reusing it.
// Express adds an ETag to res.json(), so an unchanged list answers with a tiny 304. This is what makes an
// updated brand logo appear on the next load instead of up to a minute later.
export async function getBrandsPage(req, res) {
    const q = String(req.query.q || "").trim().slice(0, 100);
    const limit = Math.min(Math.max(parseIntSafe(req.query.limit, 24), 1), 60);
    const offset = Math.max(parseIntSafe(req.query.offset, 0), 0);
    const buyerId = req.user?.id || null;
    const categoryRaw = String(req.query.categoryId || "").trim();
    if (categoryRaw && !UUID_RE.test(categoryRaw)) {
        return res.status(400).json({ success: false, message: "Invalid category." });
    }

    const { data, error } = await supabaseAdmin.rpc("catalog_brands_page", {
        p_subcategory_id: uuidOrNull(req.query.subcategoryId),

        p_q: q,
        p_limit: limit,
        p_offset: offset,
        p_seller_id: req.sellerProfileId || null,
        p_buyer_id: buyerId,
        p_category_id: categoryRaw || null,
    });
    if (error) {
        console.error("[catalog] getBrandsPage failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load brands." });
    }
    res.set("Cache-Control", buyerId ? "private, no-cache" : "public, no-cache");
    res.set("Vary", "Authorization");
    return res.json({ success: true, ...data });
}

// GET /api/catalog/shops/:shopSlug  (public, only safe fields)
export async function getShopPublicInfo(req, res) {
    const slug = String(req.params.shopSlug || "").trim();
    if (!slug || slug.length > 100) {
        return res.status(400).json({ success: false, message: "Invalid store link." });
    }
    const { data, error } = await supabaseAdmin
        .from("seller_profiles")
        .select("shop_slug, display_name, city, state, logo_url, store_theme, status")
        .eq("shop_slug", slug)
        .is("deleted_at", null)
        .maybeSingle();

    if (error) {
        console.error("[catalog] getShopPublicInfo failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load this store." });
    }
    if (!data) return res.status(404).json({ success: false, message: "Store not found." });

    const { status, store_theme, ...rest } = data;
    res.set("Cache-Control", "public, max-age=60");
    return res.json({
        success: true,
        shop: {
            ...rest,
            // Re-sanitized on the way OUT as well, so a bad value written straight into the DB can never reach buyers.
            store_theme: store_theme ? sanitizeStoreTheme(store_theme) : null,
            // Only a boolean leaves the server, not the raw status. The header uses it for the automatic "Verified seller" chip.
            is_verified: status === "approved",
        },
    });
}

// GET /api/catalog/brand-items/:brandItemId/seller-offer?shopSlug=   (UUID or slug)
export async function getBrandItemSellerOffer(req, res) {
    const { shopSlug } = req.query;
    if (!shopSlug) return res.status(400).json({ success: false, message: "shopSlug is required." });

    let brandItemId;
    try {
        brandItemId = await resolveBrandItemId(req.params.brandItemId);
    } catch (e) {
        console.error("[catalog] getBrandItemSellerOffer resolve failed:", e?.message);
        return res.status(500).json({ success: false, message: "Couldn't load this offer right now." });
    }
    if (!brandItemId) return res.status(404).json({ success: false, message: "Product not found." });

    const { data, error } = await supabaseAdmin.rpc("catalog_brand_item_seller_offer", {
        p_brand_item_id: brandItemId,
        p_shop_slug: shopSlug,
        p_buyer_id: req.user?.id || null,
    });

    if (error) {
        console.error("[catalog] getBrandItemSellerOffer failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load this offer right now." });
    }
    if (!data?.item) return res.status(404).json({ success: false, message: "Product not found." });
    if (!data.found) return res.status(404).json({ success: false, code: "LISTING_GONE", message: "This seller no longer has this listing available." });
    return res.json({ success: true, item: data.item, offer: data.offer });
}

// ── Shared product link (/p/:submissionId) ───────────────────────────
// Logged in  -> full payload (unchanged), plus the shop name.
// Logged out -> a preview with the public price, and only for live, PUBLIC listings.
//               Restricted listings answer LOGIN_REQUIRED.
//
// The guest payload is built from an ALLOW-LIST, never by deleting fields, so a column added to the
// database function later can never leak to a logged-out visitor. The price is the listing's public
// price, the same one the product page shows: the database function is called without a buyer.
const GUEST_PRODUCT_KEYS = [
    "id", "brandItemId", "brand_item_id", "slug", "name",
    "brand_name", "brandName", "brand_image", "brandImage",
    "image", "images", "model_no", "modelNo",
    "category_name", "categoryName", "subcategory_name", "subcategoryName",
];
const GUEST_SELLER_KEYS = [
    "submission_id", "shop_name", "unit", "moq", "stock_type",
    "price", "gst_percent", "quantity_discounts",
    "dispatch_time_days", "production_lead_time_days", "delivery_timeline",
    "return_policy", "warranty", "freight_included",
    "dispatch_district", "dispatch_state",
    "pack_size", "units_per_master_pack",
    "sample_available", "sample_quantity",
];
const pickKeys = (obj, keys) =>
    Object.fromEntries(keys.filter((k) => obj && obj[k] !== undefined).map((k) => [k, obj[k]]));

// The name buyers should see is the SHOP name (seller_profiles.display_name), not the person's name.
async function shopNameForSeller(sellerId) {
    if (!sellerId || !UUID_RE.test(String(sellerId))) return null;
    const { data } = await supabaseAdmin
        .from("seller_profiles")
        .select("display_name")
        .or(`user_id.eq.${sellerId},id.eq.${sellerId}`)
        .is("deleted_at", null)
        .limit(1);
    return data?.[0]?.display_name || null;
}

// GET /api/catalog/shared/:submissionId   (optional auth)
export async function getSharedProductLink(req, res) {
    const { submissionId } = req.params;
    if (!UUID_RE.test(String(submissionId))) {
        return res.status(404).json({ success: false, message: "This product link is no longer available." });
    }
    const buyerId = req.user?.id || null;
    const isGuest = !buyerId;

    // Guests: check the listing itself first. Only a live, public listing may be previewed.
    let guestSellerId = null;
    if (isGuest) {
        const { data: sub, error: subErr } = await supabaseAdmin
            .from("seller_product_submissions")
            .select("seller_id, visibility_mode, review_status, is_active, expires_at")
            .eq("id", submissionId)
            .maybeSingle();
        if (subErr) {
            console.error("[catalog] getSharedProductLink (guest check) failed:", subErr.message);
            return res.status(500).json({ success: false, message: "Couldn't load this link right now." });
        }
        const live = sub
            && sub.review_status === "approved"
            && sub.is_active !== false
            && !(sub.expires_at && new Date(sub.expires_at) <= new Date());
        if (!live) {
            return res.status(404).json({ success: false, message: "This product link is no longer available." });
        }
        if (sub.visibility_mode !== "public") {
            return res.status(401).json({ success: false, code: "LOGIN_REQUIRED", message: "Login to view this product." });
        }
        guestSellerId = sub.seller_id;
    }

    const { data, error } = await supabaseAdmin.rpc("catalog_shared_product_link", {
        p_submission_id: submissionId,
        p_buyer_id: buyerId,
    });
    if (error) {
        console.error("[catalog] getSharedProductLink failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load this link right now." });
    }
    if (!data || !data.seller) {
        return res.status(404).json({ success: false, message: "This product link is no longer available." });
    }
    if (data.restricted) {
        return isGuest
            ? res.status(401).json({ success: false, code: "LOGIN_REQUIRED", message: "Login to view this product." })
            : res.status(403).json({ success: false, code: "RESTRICTED", message: "This product isn't available for your account. Ask the seller to add you." });
    }

    const shop_name = await shopNameForSeller(data.seller.seller_id || guestSellerId);

    if (isGuest) {
        res.set("Cache-Control", "public, max-age=30");
        res.set("Vary", "Authorization");
        return res.json({
            success: true,
            preview: true,
            product: pickKeys(data.product, GUEST_PRODUCT_KEYS),
            seller: pickKeys({ ...data.seller, shop_name }, GUEST_SELLER_KEYS),
        });
    }

    res.set("Cache-Control", "private, no-store");
    return res.json({ success: true, ...data, seller: { ...data.seller, shop_name } });
}

// GET /api/seller-listing/lowest-price/:genericProductBrandId
// Returns the lowest active price for this brand item, normalized to
// "per Pack" so the frontend dial always seeds in the same unit the
// price field is edited in — regardless of what basis each individual
// seller happens to store their own price in.
export async function getLowestPriceForBrandItem(req, res) {
    const { genericProductBrandId } = req.params;
    if (!genericProductBrandId) return res.status(400).json({ success: false, message: "Missing genericProductBrandId." });

    const { data, error } = await supabaseAdmin
        .from("seller_product_submissions")
        .select("price, price_basis, pack_size, units_per_master_pack, gst_percent")
        .eq("generic_product_brand_id", genericProductBrandId)
        .eq("review_status", "approved")
        .eq("is_active", true)
        .or(`expires_at.is.null,expires_at.gt.${new Date().toISOString()}`)
        .not("price", "is", null);

    if (error) return res.status(500).json({ success: false, message: error.message });
    if (!data?.length) return res.json({ success: true, lowestPricePerPack: null, sellerCount: 0 });

    // Normalize every row to "price per Pack" so they're comparable
    // regardless of what basis (per_unit / per_pack / per_master_pack)
    // that particular seller entered their price in.
    const perPackPrices = data.map((row) => {
        const price = Number(row.price) || 0;
        const pack = Number(row.pack_size) > 0 ? Number(row.pack_size) : 1;
        const master = Number(row.units_per_master_pack) > 0 ? Number(row.units_per_master_pack) : 1;
        if (row.price_basis === "per_unit") return price * pack;
        if (row.price_basis === "per_master_pack") return price / master;
        return price; // per_pack
    }).filter((p) => p > 0);

    if (!perPackPrices.length) return res.json({ success: true, lowestPricePerPack: null, sellerCount: 0 });

    res.json({
        success: true,
        lowestPricePerPack: Math.round(Math.min(...perPackPrices) * 100) / 100,
        sellerCount: perPackPrices.length,
    });
}


// ── Price-trend helpers ──────────────────────────────────────────────
// MUST match pricePerBaseUnit() in HomeProductFeed.jsx exactly.
function pricePerBaseUnit(price, packSize, masterPackSize) {
    const p = Number(price);
    if (!(p > 0)) return null;
    const pack = Number(packSize) > 0 ? Number(packSize) : 1;
    const master = Number(masterPackSize) > 0 ? Number(masterPackSize) : 1;
    return Math.round((p / (pack * master)) * 10000) / 10000;
}

// Same rule as catalog_browse_feed's ordering (SQL uses greatest(1, moq)).
function isRowOutOfStock(it) {
    return it.lowest_price_stock_type === "ready_stock"
        && Number(it.lowest_price_available_stock ?? 0) < Math.max(1, Number(it.lowest_price_moq) || 1);
}

// Reusable: call this from any endpoint that returns feed-shaped rows
// (e.g. catalog-search/products-merged). Never throws: a cosmetic feature
// must not be able to break the feed.
const TREND_TIMEOUT_MS = 1200;

export async function attachPriceTrends({ buyerId, scope = "", items }) {
    try {
        if (!buyerId || !Array.isArray(items) || !items.length) return items;
        const obs = [];
        for (const it of items) {
            if (it.row_type === "group" || it.lowest_price == null || isRowOutOfStock(it)) continue;
            const ppu = pricePerBaseUnit(it.lowest_price, it.lowest_price_pack_size, it.lowest_price_master_pack_size);
            if (ppu != null) obs.push({ id: it.id, ppu });
        }
        if (!obs.length) return items.map((it) => (it.row_type === "group" ? it : { ...it, price_trend: null }));

        // Cosmetic feature: never let it delay or break the feed.
        const timeout = new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), TREND_TIMEOUT_MS));
        const call = supabaseAdmin.rpc("catalog_record_price_trend", {
            p_buyer_id: buyerId, p_scope: scope, p_obs: obs,
        });
        const out = await Promise.race([call, timeout]);
        if (out?.timedOut) return items;

        const { data, error } = out;
        if (error) {
            console.error("[catalog] attachPriceTrends failed:", error.message);
            return items;
        }
        const map = data || {};
        return items.map((it) => (it.row_type === "group" ? it : { ...it, price_trend: map[it.id] ?? null }));
    } catch (e) {
        console.error("[catalog] attachPriceTrends threw:", e?.message);
        return items;
    }
}

// POST /api/catalog/price-trends/observe   body: { obs: [{ id, ppu }] }  (global scope only)
export async function observePriceTrends(req, res) {
    const raw = Array.isArray(req.body?.obs) ? req.body.obs.slice(0, 50) : [];
    const obs = [];
    for (const o of raw) {
        if (!UUID_RE.test(String(o?.id))) continue;
        const ppu = Number(o?.ppu);
        if (!Number.isFinite(ppu) || ppu <= 0 || ppu > 1e9) continue;
        obs.push({ id: o.id, ppu: Math.round(ppu * 10000) / 10000 });
    }
    if (!obs.length) return res.json({ success: true, trends: {} });

    const { data, error } = await supabaseAdmin.rpc("catalog_record_price_trend", {
        p_buyer_id: req.user.id, p_scope: "", p_obs: obs,
    });

    if (error) {
        console.error("[catalog] observePriceTrends failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't update price trends." });
    }
    return res.json({ success: true, trends: data || {} });
}

// GET /api/catalog/category-tree?shop=<slug>&brand=<name>
// Categories with their subcategories, limited to what THIS viewer can see in the feed
// (wallet / visibility / expiry rules), and optionally to one seller and/or brand(s).
// Per-viewer, so never publicly cached.
export async function getCategoryTree(req, res) {
    const shop = String(req.query.shop || "").trim().slice(0, 100) || null;
    const brands = [].concat(req.query.brand || [])
        .map((s) => String(s).trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 20);

    const { data, error } = await supabaseAdmin.rpc("catalog_category_tree", {
        p_seller_id: req.sellerProfileId || null,
        p_buyer_id: req.user?.id || null,
        p_shop_slug: shop,
        ...(brands.length ? { p_brand_names: brands } : {}),
    });

    if (error) {
        console.error("[catalog] getCategoryTree failed:", error.message);
        return res.status(500).json({ success: false, message: "Couldn't load categories." });
    }
    res.set("Cache-Control", "private, max-age=30");
    res.set("Vary", "Authorization");
    return res.json({ success: true, categories: data?.categories || [] });
}