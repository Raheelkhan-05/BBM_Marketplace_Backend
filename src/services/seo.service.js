
// src/services/seo.service.js
import { supabaseAdmin } from "../config/supabase.js";
import { getLiveContent } from "./brandContent.service.js";
import { brandLabel, buildProductSeo } from "./productSeo.js";
import { getProductPage } from "./productPage.service.js";
import { getListPage, isListPage } from "./listPage.service.js";
import { isUuid, productKeyFromPath, productPath } from "../utils/productPath.js";

export const SITE = (process.env.SITE_URL || "https://www.bbm.business").replace(/\/$/, "");

export const FIELDS = [
    "meta_title", "meta_description", "og_title", "og_description",
    "og_image", "canonical_url", "robots",
];

const LIMITS = {
    meta_title: 60,
    meta_description: 160,
    og_title: 60,
    og_description: 160,
    robots: 50,
};

/* ───────────── slugs ───────────── */
// Detail URLs use /brand/:slug and /seller/:slug.
// Legacy plural detail URLs are normalized.
// Brand slugs are case-insensitive and stored lower-cased.
// Seller slugs keep their case.

export function normalizeSlug(input) {
    let s = String(input || "").trim();

    try {
        s = new URL(s, SITE).pathname;
    } catch {
        // keep as is
    }

    try {
        s = decodeURIComponent(s);
    } catch {
        // keep as is
    }

    s = s.replace(/\/+$/, "");

    if (!s || s === "/home") s = "/";
    if (!s.startsWith("/")) s = `/${s}`;

    // Keep /brands directory, migrate legacy brand detail URLs.
    if (/^\/brands\/[^/]+$/i.test(s)) {
        s = s.replace(/^\/brands\//i, "/brand/");
    }

    // Keep /sellers directory, migrate legacy seller detail URLs.
    if (/^\/sellers\/[^/]+$/i.test(s)) {
        s = s.replace(/^\/sellers\//i, "/seller/");
    }

    // The product page used to be /brand-item/<slug>/sellers.
    s = s.replace(/^\/brand-item\/([^/]+)\/sellers$/i, "/$1");

    // Brand slugs are case-insensitive.
    if (/^\/brand\/[^/]+$/i.test(s)) {
        s = s.toLowerCase();
    }

    return s;
}

export function absoluteUrl(slug) {
    return SITE + (
        slug === "/"
            ? "/"
            : slug.split("/").map(encodeURIComponent).join("/")
    );
}

export function pageType(slug) {
    if (/^\/brand\/[^/]+$/.test(slug)) return "brand";
    if (/^\/seller\/[^/]+$/.test(slug)) return "seller";

    return "static";
}

// Company and policy pages. The frontend prerenders each of these
// (frontend/src/data/publicPages.js); keep the two lists in step.
const COMPANY_PAGES = {
    "/about": [
        "About BBM Marketplace | Brand Brigade Marketing",
        "BBM Marketplace (bbm.business) is a B2B marketplace from Brand Brigade Marketing Private Limited, Rajkot. What it does, who runs it and how to reach us.",
    ],

    "/services": [
        "Our Services | BBM",
        "B2B strategic sourcing, brand marketing, export/import management, distribution and private label services from Brand Brigade Marketing Private Limited.",
    ],

    "/pricing": [
        "Pricing & Fees | BBM",
        "Marketplace marketing and promotion fees, wallet, payout and service-fee terms for the BBM B2B marketplace and business services.",
    ],

    "/contact": [
        "Contact Us | BBM",
        "Contact Brand Brigade Marketing Private Limited: registered office address, email and phone.",
    ],

    "/terms": [
        "Terms & Conditions | BBM",
        "Terms and Conditions (B2B Marketplace Participant Agreement) for the BBM platform operated by Brand Brigade Marketing Private Limited.",
    ],

    "/privacy-policy": [
        "Privacy Policy | BBM",
        "How Brand Brigade Marketing Private Limited collects, uses, shares and protects personal data on the BBM platform.",
    ],

    "/refund-policy": [
        "Refund & Cancellation Policy | BBM",
        "Cancellation, return and refund rules for orders placed on the BBM B2B marketplace, including advance payments and disputes.",
    ],
};

// Mirrors public/robots.txt: only these are meant to be indexed.
const PUBLIC_PATTERNS = [
    /^\/$/,
    /^\/brands$/,
    /^\/brand\/[^/]+$/,
    /^\/sellers$/,
    /^\/seller\/[^/]+$/,
    /^\/sell\/details$/,
    /^\/buy$/,
];

export const isPublicPage = (slug) =>
    Object.hasOwn(COMPANY_PAGES, slug) ||
    PUBLIC_PATTERNS.some((r) => r.test(slug));


/* ───────────── defaults, built from real data ───────────── */

function clip(s, n) {
    if (s.length <= n) return s;

    const cut = s.slice(0, n);
    const sp = cut.lastIndexOf(" ");

    return (sp > n - 20 ? cut.slice(0, sp) : cut).trim();
}

const STATIC_DEFAULTS = {
    ...COMPANY_PAGES,

    "/": [
        "BBM Marketplace: B2B Wholesale Marketplace in India",
        "Compare wholesale prices, MOQ and delivery from sellers across India on BBM Marketplace, the B2B marketplace by Brand Brigade Marketing, Rajkot.",
    ],

    "/brands": [
        "Brands on BBM – Shop wholesale products by brand",
        "Browse industrial and wholesale brands on BBM. Compare verified sellers, MOQs and delivery times for every brand.",
    ],

    "/sellers": [
        "Sellers on BBM – Verified wholesale suppliers",
        "Find verified wholesale sellers and suppliers on BBM. See their products, MOQs and delivery locations.",
    ],

    "/sell/details": [
        "Sell on BBM – Grow Your Wholesale Business",
        "List your products, receive enquiries and sell to buyers across India on BBM.",
    ],

    "/buy": [
        "Save on Wholesale Purchases | BBM",
        "Source products at better prices from verified sellers on BBM.",
    ],
};


// Returns null when there is no such brand. Throws on a database error, like lookupProduct below.
async function lookupBrand(name) {
    const { data, error } = await supabaseAdmin
        .from("hs_generic_product_brands")
        .select("brand_name, brand_image")
        .ilike(
            "brand_name",
            name.replace(/[\\%_]/g, "\\$&")
        )
        .eq("review_status", "approved")
        .is("deleted_at", null)
        .limit(20);

    if (error) throw error;
    if (!data?.length) return null;

    return {
        name: data[0].brand_name,
        image: data.find((r) => r.brand_image)?.brand_image || null,
    };
}


// Does anyone sell this brand publicly? Listings that expired in the last two weeks still count: a brand
// that is waiting for its listings to be renewed must not drop out of Google.
const RENEWAL_GRACE_MS = 14 * 24 * 60 * 60 * 1000;

async function brandHasListings(name) {
    const { data, error } = await supabaseAdmin
        .from("seller_product_submissions")
        .select("id, product:hs_generic_product_brands!inner(id)")
        .ilike("product.brand_name", name.replace(/[\\%_]/g, "\\$&"))
        .eq("product.review_status", "approved")
        .is("product.deleted_at", null)
        .eq("review_status", "approved")
        .eq("visibility_mode", "public")
        .is("deleted_at", null)
        .or(`expires_at.is.null,expires_at.gte.${new Date(Date.now() - RENEWAL_GRACE_MS).toISOString()}`)
        .limit(1);

    if (error) throw error;
    return data.length > 0;
}


export const brandExists = async (name) => Boolean(await lookupBrand(name));


// Returns null when there is no such shop. Throws on a database error.
async function lookupSeller(slug) {
    const { data, error } = await supabaseAdmin
        .from("seller_profiles")
        .select("display_name, city, state, logo_url, status")
        .eq("shop_slug", slug)
        .is("deleted_at", null)
        .maybeSingle();

    if (error) throw error;
    return data || null;
}


// Product pages are let into Google in daily batches (seoIndex.service.js, admin page /indexing).
// The tables come from sql/seo_product_index.sql; until that has run, no product is released.
export const isMissingTable = (e) => e?.code === "PGRST205" || e?.code === "42P01";

async function isReleased(productId) {
    const { data, error } = await supabaseAdmin
        .from("seo_product_index")
        .select("status")
        .eq("product_id", productId)
        .maybeSingle();

    if (error && !isMissingTable(error)) throw error;
    return data?.status === "released";
}


// The Google title and description published on the admin page "Product SEO", or null. They are a bonus: when they
// cannot be read, the page still gets its automatic title.
async function googleTexts(productId) {
    const { data, error } = await supabaseAdmin
        .from("seo_product_content").select("live").eq("product_id", productId).maybeSingle();
    if (error && !isMissingTable(error)) console.error("[seo] product texts:", error.message);
    return data?.live?.meta_title ? { title: data.live.meta_title, description: data.live.meta_description } : null;
}


// Returns null when there is no such product. Throws on a database error, so that a short outage is
// never reported to Google as "product not found".
async function lookupProduct(idOrSlug) {
    const { data: product, error } = await supabaseAdmin
        .from("hs_generic_product_brands")
        .select("id, slug, name, brand_name, image, unit, pack_size")
        .eq(isUuid(idOrSlug) ? "id" : "slug", idOrSlug)
        .eq("review_status", "approved")
        .is("deleted_at", null)
        .limit(1)
        .maybeSingle();

    if (error) throw error;
    if (!product) return null;

    // Expired listings count too: a listing that is waiting to be renewed must not drop the page
    // out of Google. Restricted listings do not count, because visitors cannot see them.
    const [{ data: listings, error: listingError }, released, texts] = await Promise.all([
        supabaseAdmin
            .from("seller_product_submissions")
            .select("dispatch_district, dispatch_state")
            .eq("generic_product_brand_id", product.id)
            .eq("review_status", "approved")
            .eq("visibility_mode", "public")
            .is("deleted_at", null)
            .limit(100),
        isReleased(product.id),
        googleTexts(product.id),
    ]);

    if (listingError) throw listingError;

    const places = new Set(
        listings.map((l) => [l.dispatch_district, l.dispatch_state].filter(Boolean).join(", "))
    );

    return {
        ...product,
        indexable: released && listings.length > 0,
        place: places.size === 1 ? [...places][0] || null : null,
        texts,
    };
}


export async function buildDefault(slug) {
    const productKey = productKeyFromPath(slug);
    if (productKey) return buildProductDefault(slug, productKey);

    const type = pageType(slug);

    let image = process.env.SEO_DEFAULT_OG_IMAGE || null;
    let robots = isPublicPage(slug)
        ? "index, follow"
        : "noindex, follow";

    let title;
    let desc;

    if (type === "brand") {
        const b = await lookupBrand(slug.split("/")[2]);

        if (b) {
            const about = await getLiveContent(b.name);
            const name = about?.display_name || brandLabel(b.name);

            title = about?.meta_title || `${name} Wholesale Products | BBM`;

            desc = about?.meta_description || `Buy ${name} products wholesale on BBM. Compare verified sellers, MOQs and delivery times.`;

            image = b.image || image;

            // An empty brand page is of no use in Google.
            if (!(await brandHasListings(b.name))) robots = "noindex, follow";
        } else {
            title = "Brand not found | BBM";
            desc = "This brand is not available on BBM.";
            robots = "noindex, follow";
        }

    } else if (type === "seller") {
        const s = await lookupSeller(slug.split("/")[2]);

        if (s && s.status === "approved" && s.display_name) {
            const place = [s.city, s.state]
                .filter(Boolean)
                .join(", ");

            title = `${s.display_name}${place ? ` – ${place}` : ""} | BBM`;

            desc = `Shop wholesale products from ${s.display_name}${place ? ` in ${place}` : ""} on BBM. View MOQs, delivery and order directly.`;

            image = s.logo_url || image;
        } else {
            title = "Seller not found | BBM";
            desc = "This seller is not available on BBM.";
            robots = "noindex, follow";
        }

    } else if (STATIC_DEFAULTS[slug]) {
        [title, desc] = STATIC_DEFAULTS[slug];

    } else {
        title = "BBM – Wholesale Marketplace";
        desc = "BBM, the wholesale marketplace for verified sellers across India.";
    }

    title = clip(title, 60);
    desc = clip(desc, 160);

    return {
        meta_title: title,
        meta_description: desc,
        og_title: title,
        og_description: desc,
        og_image: image,
        canonical_url: absoluteUrl(slug),
        robots,
    };
}


async function buildProductDefault(slug, idOrSlug) {
    const p = await lookupProduct(idOrSlug);
    const { title, description } = p
        ? p.texts || buildProductSeo(p, p.place)
        : { title: "Page not found | BBM", description: "This page is not available on BBM." };

    return {
        meta_title: title,
        meta_description: description,
        og_title: title,
        og_description: description,
        og_image: p?.image || process.env.SEO_DEFAULT_OG_IMAGE || null,
        // Links that use the product id point Google to the readable address.
        canonical_url: p ? SITE + productPath(p) : absoluteUrl(slug),
        robots: p?.indexable ? "index, follow" : "noindex, follow",
    };
}


/* ───────────── validation ───────────── */

export function validate(input) {
    const errors = [];

    for (const [f, max] of Object.entries(LIMITS)) {
        if (
            typeof input[f] === "string" &&
            input[f].length > max
        ) {
            errors.push(`${f} exceeds ${max} chars`);
        }
    }

    for (const f of ["og_image", "canonical_url"]) {
        if (input[f]) {
            try {
                if (new URL(input[f]).protocol !== "https:") {
                    errors.push(`${f} must be https`);
                }
            } catch {
                errors.push(`${f} must be a valid URL`);
            }
        }
    }

    if (
        input.canonical_url &&
        !String(input.canonical_url).startsWith(SITE)
    ) {
        errors.push(`canonical_url must start with ${SITE}`);
    }

    return errors;
}


const pick = (row) =>
    Object.fromEntries(
        FIELDS.map((f) => [f, row[f] ?? null])
    );


/* ───────────── change log ───────────── */

export async function logChange(e) {
    const { error } = await supabaseAdmin
        .from("seo_change_log")
        .insert({
            request_id: e.requestId || null,
            entity_type: e.entityType,
            entity_key: e.entityKey || null,
            action: e.action,
            actor: e.actor || null,
            changed_fields: e.changedFields || null,
            before: e.before ?? null,
            after: e.after ?? null,
            result: e.result ?? null,
        });

    if (error) {
        console.error(
            "[seo] change-log insert failed:",
            error.message
        );
    }
}


/* ───────────── read / write ───────────── */

export async function getSeo(slug) {
    const { data, error } = await supabaseAdmin
        .from("seo_metadata")
        .select("*")
        .eq("slug", slug)
        .maybeSingle();

    if (error) throw error;

    if (data) {
        // A saved product row may change the wording, never whether the product is released.
        const live = productKeyFromPath(slug) ? await buildDefault(slug) : null;

        return {
            slug,
            page_type: data.page_type,
            ...pick(data),
            ...(live && { robots: live.robots, canonical_url: live.canonical_url }),
            source: "database",
            updated_at: data.updated_at,
        };
    }

    return {
        slug,
        page_type: pageType(slug),
        ...(await buildDefault(slug)),
        source: "default",
        updated_at: null,
    };
}


export async function listSeo({ limit = 500, offset = 0 } = {}) {
    const lim = Math.min(Number(limit) || 500, 1000);
    const off = Number(offset) || 0;

    const { data, count, error } = await supabaseAdmin
        .from("seo_metadata")
        .select("*", { count: "exact" })
        .order("slug")
        .range(off, off + lim - 1);

    if (error) throw error;

    return {
        total: count ?? data.length,

        items: data.map((r) => ({
            slug: r.slug,
            page_type: r.page_type,
            ...pick(r),
            updated_at: r.updated_at,
        })),
    };
}


export async function upsertSeo(
    slug,
    input,
    { actor, requestId }
) {
    const errors = validate(input);

    if (errors.length) return { errors };

    const payload = Object.fromEntries(
        FIELDS
            .filter((f) => input[f] !== undefined)
            .map((f) => [
                f,
                input[f] === "" ? null : input[f],
            ])
    );

    const defaults = await buildDefault(slug);

    const { data, error } = await supabaseAdmin.rpc(
        "seo_upsert",
        {
            p_slug: slug,
            p_page_type: pageType(slug),
            p_input: payload,
            p_defaults: defaults,
            p_actor: actor,
            p_request_id: requestId,
        }
    );

    if (error) throw error;

    const row = data.data;

    return {
        changed: data.changed,
        created: data.created,

        data: {
            slug,
            page_type: row.page_type,
            ...pick(row),
            updated_at: row.updated_at,
        },
    };
}


/* ───────────── SSR meta payload ───────────── */

export async function getSsrMeta(slug) {
    const s = await getSeo(slug);

    const canonical = s.canonical_url || absoluteUrl(slug);

    const meta = [
        {
            name: "description",
            content: s.meta_description,
        },
        {
            name: "robots",
            content: s.robots || "index, follow",
        },
        {
            property: "og:type",
            content: "website",
        },
        {
            property: "og:site_name",
            content: "BBM",
        },
        {
            property: "og:title",
            content: s.og_title || s.meta_title,
        },
        {
            property: "og:description",
            content: s.og_description || s.meta_description,
        },
        {
            property: "og:url",
            content: canonical,
        },
        {
            name: "twitter:card",
            content: s.og_image
                ? "summary_large_image"
                : "summary",
        },
    ];

    if (s.og_image) {
        meta.push({
            property: "og:image",
            content: s.og_image,
        });
    }

    return {
        title: s.meta_title,
        meta: meta.filter((m) => m.content),
        link: [
            {
                rel: "canonical",
                href: canonical,
            },
        ],
        source: s.source,
    };
}


// Product families (?group=) are parts of a brand, shop or home page, so they stay out of Google like
// they do in the app, but crawlers may read them and follow their product links.
function groupMeta(meta, name) {
    const title = clip(`${name} | BBM`, 60);
    return {
        ...meta,
        title,
        meta: meta.meta.map((m) =>
            m.name === "robots" ? { ...m, content: "noindex, follow" }
                : m.property === "og:title" ? { ...m, content: title }
                    : m),
    };
}

async function ssrContent(slug, group, description) {
    const productKey = productKeyFromPath(slug);
    if (productKey) return getProductPage(productKey, { site: SITE, description });
    if (!isListPage(slug)) return null;

    let entity = null;
    const key = slug.split("/")[2];
    if (pageType(slug) === "brand") {
        entity = await lookupBrand(key);
        if (!entity) return null;
        entity.about = await getLiveContent(entity.name);
    } else if (pageType(slug) === "seller") {
        const s = await lookupSeller(key);
        if (s?.status !== "approved" || !s.display_name) return null;
        entity = { name: s.display_name, place: [s.city, s.state].filter(Boolean).join(", ") };
    }
    return getListPage({ slug, group, entity, site: SITE, description });
}

// True only when the database clearly says that this product, brand or shop does not exist, so that crawlers get a
// real "404 Not Found" (frontend/middleware.js). One without sellers or products still exists. Any database error
// throws and the answer stays "200": a short outage must never remove a good page from Google.
async function isGone(slug) {
    const productKey = productKeyFromPath(slug);
    if (productKey) return !(await lookupProduct(productKey));

    const key = slug.split("/")[2];
    if (pageType(slug) === "brand") return !(await brandExists(key));
    if (pageType(slug) === "seller") return !(await lookupSeller(key));
    return false;
}

// The crawler waits for the page text at most this long. A slower load still finishes and is kept for
// the next visit. middleware.js gives up a little later.
const CONTENT_WAIT_MS = 6000;

// Title and tags plus the readable page itself ({ body, jsonLd }) for products, home, brands and shops.
// The content is a bonus: if it cannot be loaded, the crawler still gets the right title and tags.
export async function getSsrPage(slug, group) {
    const groupId = isUuid(String(group || "")) ? String(group) : null;
    const meta = await getSsrMeta(slug);

    let timer;
    try {
        const description = meta.meta.find((m) => m.name === "description")?.content;
        const content = await Promise.race([
            ssrContent(slug, groupId, description),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error("took too long")), CONTENT_WAIT_MS);
            }),
        ]);
        if (!content) return (await isGone(slug)) ? { ...meta, notFound: true } : meta;
        const { groupName, ...page } = content;
        return { ...(groupName ? groupMeta(meta, groupName) : meta), ...page };
    } catch (e) {
        console.error(`[seo] page content failed for ${slug}:`, e?.message);
        return meta;
    } finally {
        clearTimeout(timer);
    }
}


/* ───────────── sitemap ───────────── */

const PAGE = 60;
const MAX_PAGES = 400;
const MAX_URLS = 50000;
const TTL_MS = 60 * 60 * 1000;


const esc = (s) =>
    String(s)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&apos;");


async function collect(rpcName, args, pickFn) {
    const out = [];

    for (let i = 0; i < MAX_PAGES; i++) {
        const { data, error } = await supabaseAdmin.rpc(
            rpcName,
            {
                ...args,
                p_limit: PAGE,
                p_offset: i * PAGE,
            }
        );

        if (error) {
            throw new Error(
                `${rpcName}: ${error.message}`
            );
        }

        const rows = pickFn(data) || [];

        out.push(...rows);

        if (!data?.hasMore || !rows.length) break;
    }

    return out;
}


// Reads every row of a query. PostgREST returns at most 1000 at a time.
export async function fetchAll(makeQuery) {
    const out = [];

    for (let from = 0; ; from += 1000) {
        const { data, error } = await makeQuery().range(from, from + 999);

        if (error) throw error;

        out.push(...data);

        if (data.length < 1000) return out;
    }
}


// Released products that visitors can still see: exactly the product pages marked "index".
async function releasedProductPaths() {
    try {
        const [rows, listings] = await Promise.all([
            fetchAll(() => supabaseAdmin
                .from("seo_product_index")
                .select("product_id, product:hs_generic_product_brands!inner(id, slug, review_status, deleted_at)")
                .eq("status", "released")
                .order("released_at")
                .order("product_id")),
            fetchAll(() => supabaseAdmin
                .from("seller_product_submissions")
                .select("id, generic_product_brand_id")
                .eq("review_status", "approved")
                .eq("visibility_mode", "public")
                .is("deleted_at", null)
                .order("id")),
        ]);
        const visible = new Set(listings.map((l) => l.generic_product_brand_id));

        return rows
            .map((r) => r.product)
            .filter((p) => p.review_status === "approved" && !p.deleted_at && visible.has(p.id))
            .map(productPath);

    } catch (e) {
        if (isMissingTable(e)) return [];
        throw e;
    }
}


async function buildPaths() {
    const [brands, sellers, products] = await Promise.all([
        collect(
            "catalog_brands_page",
            { p_q: "" },
            (d) => d?.brands
        ),

        collect(
            "catalog_sellers_page",
            {
                p_q: "",
                p_seller_id: null,
                p_buyer_id: null,
            },
            (d) => d?.sellers
        ),

        releasedProductPaths(),
    ]);

    const groups = {
        static: [
            "/",
            "/brands",
            "/sellers",
            "/sell/details",
            "/buy",
            ...Object.keys(COMPANY_PAGES),
        ],
        brands: [],
        sellers: [],
        products,
    };

    // Brand detail URLs: /brand/:slug
    const seenBrands = new Set();

    for (const b of brands) {
        const name = String(b.brand_name || "").trim();

        if (!name || name.includes("/")) continue;
        if (Number(b.item_count) <= 0) continue;

        const key = name.toLowerCase();

        if (seenBrands.has(key)) continue;

        seenBrands.add(key);

        groups.brands.push(
            `/brand/${encodeURIComponent(key)}`
        );
    }

    // Seller detail URLs: /seller/:slug
    const seenShops = new Set();

    for (const s of sellers) {
        const slug = String(s.shop_slug || "").trim();

        if (!slug || seenShops.has(slug)) continue;

        seenShops.add(slug);

        groups.sellers.push(
            `/seller/${encodeURIComponent(slug)}`
        );
    }

    return groups;
}


let cache = {
    xml: null,
    stats: null,
    t: 0,
};

let inflight = null;


export async function getSitemap({ force = false } = {}) {
    if (
        !force &&
        cache.xml &&
        Date.now() - cache.t < TTL_MS
    ) {
        return cache;
    }

    if (inflight) return inflight;

    inflight = (async () => {
        try {
            const groups = await buildPaths();

            const { data: noindexRows } = await supabaseAdmin
                .from("seo_metadata")
                .select("slug")
                .ilike("robots", "%noindex%");

            const noindex = new Set(
                (noindexRows || []).map(
                    (r) => normalizeSlug(r.slug)
                )
            );

            let excluded = 0;
            const breakdown = {};

            let paths = [];

            for (const [kind, list] of Object.entries(groups)) {
                const kept = list.filter((p) => {
                    // Products follow their release state, not a saved robots value.
                    const drop = kind !== "products" && noindex.has(normalizeSlug(p));

                    if (drop) excluded++;

                    return !drop;
                });

                breakdown[kind] = kept.length;

                paths.push(...kept);
            }

            paths = paths.slice(0, MAX_URLS);

            const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((p) => `  <url><loc>${esc(SITE + p)}</loc></url>`).join("\n")}
</urlset>`;

            cache = {
                xml,
                t: Date.now(),

                stats: {
                    total_urls: paths.length,
                    breakdown,
                    excluded_noindex: excluded,
                    generated_at: new Date().toISOString(),
                },
            };

            return cache;

        } catch (e) {
            console.error(
                "[seo] sitemap build failed:",
                e.message
            );

            if (cache.xml) return cache;

            throw e;

        } finally {
            inflight = null;
        }
    })();

    return inflight;
}


/* ───────────── Google Indexing API ───────────── */

export async function requestIndexing(
    urls,
    { actor, requestId }
) {
    const raw = process.env.GOOGLE_INDEXING_SA_KEY;

    if (!raw) {
        throw Object.assign(
            new Error("GOOGLE_INDEXING_SA_KEY is not set"),
            { status: 503 }
        );
    }

    const { JWT } = await import("google-auth-library");

    const key = JSON.parse(raw);

    const client = new JWT({
        email: key.client_email,
        key: key.private_key,
        scopes: [
            "https://www.googleapis.com/auth/indexing",
        ],
    });

    const results = [];

    for (const url of urls) {
        let result;

        if (!url.startsWith(SITE)) {
            result = {
                url,
                status: "rejected",
                error: "URL is not on this site",
            };

        } else {
            try {
                const r = await client.request({
                    url: "https://indexing.googleapis.com/v3/urlNotifications:publish",
                    method: "POST",
                    data: {
                        url,
                        type: "URL_UPDATED",
                    },
                });

                result = {
                    url,
                    status: "submitted",
                    google_status: r.status,
                };

            } catch (e) {
                result = {
                    url,
                    status: "failed",
                    error: e.message,
                };
            }
        }

        results.push(result);

        await logChange({
            requestId,
            entityType: "indexing",
            entityKey: url,
            action: "submit",
            actor,
            result,
        });
    }

    return results;
}
