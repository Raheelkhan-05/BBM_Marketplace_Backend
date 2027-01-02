// src/services/listPage.service.js
//
// Home, brand, seller shop, "all brands" and "all sellers" as plain HTML plus schema.org data, for search
// engines and AI crawlers that do not run JavaScript. Same rules as productPage.service.js: only what a
// signed-out visitor sees (the database functions get no buyer id) and every value is escaped.
//
// Big product families are one row in the lists ("Ball bearing, 250 products"). That row links to
// ?group=<id>, exactly like the card on the page, and the crawler finds every product of the family there.
import { supabaseAdmin } from "../config/supabase.js";
import { deriveDisplayPrices, hasOuterPack } from "../../shared/packUnits.js";
import { productPath } from "../utils/productPath.js";
import { esc, inr, plural, safeJson } from "./productPage.service.js";
import { brandLabel, productLabel } from "./productSeo.js";

const PAGE = 200;            // rows per database call
const MAX_ITEMS = 1000;      // rows per page
const MAX_LD_ITEMS = 100;    // rows in the schema data
const GROUP_THRESHOLD = Math.max(0, Number.parseInt(process.env.CATALOG_GROUP_THRESHOLD ?? "", 10) || 6);

const FRESH_MS = 10 * 60 * 1000;
const STALE_MS = 60 * 60 * 1000; // an older copy is still sent at once while a new one loads
const CACHE_MAX = 200;

/* ───────────── pure builders ───────────── */

const place = (x) => [x?.city, x?.state].filter(Boolean).join(", ");
const link = (href, text) => `<a href="${esc(href)}">${esc(text)}</a>`;
const list = (rows) => `<ul>${rows.map((r) => `<li>${r}</li>`).join("")}</ul>`;

export function brandPath(name) {
    const n = String(name || "").trim().toLowerCase();
    return n && !n.includes("/") ? `/brand/${encodeURIComponent(n)}` : "";
}

// "₹15,950 per pack of 50 Kg (₹319 per kg) + 18% GST"
export function priceText({ price, gst, packSize, masterPackSize, unit }) {
    const p = Number(price);
    if (!(p > 0)) return "";
    const g = Number(gst) || 0;
    const outer = hasOuterPack(masterPackSize);
    const size = Number(packSize) > 0 ? Number(packSize) : 1;
    const ex = deriveDisplayPrices(p / (1 + g / 100), packSize, masterPackSize);
    const base = String(unit || "unit").replace(/s$/, "").toLowerCase();
    const tail = g ? ` + ${g}% GST` : "";
    if (outer) return `${inr(ex.perMasterPack)} per master pack of ${Number(masterPackSize)} packs (${inr(ex.perBaseUnit)} per ${base})${tail}`;
    if (size > 1) return `${inr(ex.perPack)} per pack of ${size} ${unit || "units"} (${inr(ex.perBaseUnit)} per ${base})${tail}`;
    return `${inr(ex.perPack)} per ${base}${tail}`;
}

// One row of the catalog feed: a product, or a family of products.
function feedRow(it, base) {
    const price = priceText({
        price: it.lowest_price, gst: it.lowest_price_gst_percent, unit: it.lowest_price_unit,
        packSize: it.lowest_price_pack_size, masterPackSize: it.lowest_price_master_pack_size,
    });
    const category = it.subcategory_name || it.category_name || "";
    if (it.row_type === "group") {
        const count = Number(it.variant_count) || 0;
        return {
            category, name: it.name, href: `${base}?group=${encodeURIComponent(it.group_id || it.id)}`,
            text: `${count ? ` – ${plural(count, "product")}` : ""}${price ? `, from ${price}` : ""}`,
        };
    }
    return { category, name: productLabel(it), href: productPath(it), text: price ? ` – from ${price}` : "" };
}

const rowHtml = (r) => link(r.href, r.name) + esc(r.text);

// Rows under their category headings, in the order the page shows them.
function feedHtml(rows) {
    const byCategory = new Map();
    for (const r of rows) {
        const key = r.category || "Other products";
        if (!byCategory.has(key)) byCategory.set(key, []);
        byCategory.get(key).push(r);
    }
    return [...byCategory].map(([name, rs]) => `<h3>${esc(name)}</h3>${list(rs.map(rowHtml))}`).join("\n");
}

function page({ crumbs = [], h1, intro, sections }) {
    return [
        `<main style="max-width:860px;margin:0 auto;padding:24px;font-family:system-ui,sans-serif;line-height:1.6">`,
        crumbs.length ? `<nav aria-label="Breadcrumb">${crumbs.map(([n, h]) => link(h, n)).join(" / ")}</nav>` : "",
        `<h1>${esc(h1)}</h1>`,
        intro ? `<p>${esc(intro)}</p>` : "",
        ...sections,
        `<nav aria-label="More on BBM">${list([
            link("/home", "All products"), link("/brands", "All brands"), link("/sellers", "All sellers"), link("/about", "About BBM Marketplace"),
            link("/buy", "Buying on BBM"), link("/sell/details", "Selling on BBM"), link("/contact", "Contact"),
        ])}</nav>`,
        `</main>`,
    ].filter(Boolean).join("\n");
}

const crumbsLd = (site, crumbs) => ({
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: crumbs.map(([name, href], i) => ({ "@type": "ListItem", position: i + 1, name, item: site + href })),
});

// Who runs this website, for search engines only. BBM Marketplace is a product of the company Brand Brigade Marketing
// Private Limited, so it is its own entry with the company as parent. The About page sends the same two with the same
// @id (frontend/src/data/publicPages.js, aboutLd; facts from frontend/src/config/company.js). Keep them in step.
const companyLd = (site) => ({
    "@context": "https://schema.org",
    "@graph": [
        {
            "@type": "WebSite", "@id": `${site}/#website`, url: `${site}/`,
            name: "BBM Marketplace", alternateName: ["BBM", "bbm.business"], publisher: { "@id": `${site}/#marketplace` },
        },
        {
            "@type": "OnlineBusiness", "@id": `${site}/#marketplace`, url: `${site}/`,
            // For products without a fixed return policy of their own ("agreed with the seller").
            hasMerchantReturnPolicy: { "@type": "MerchantReturnPolicy", merchantReturnLink: `${site}/refund-policy` },
            name: "BBM Marketplace", alternateName: "BBM", logo: `${site}/Logo_New.png`,
            description: "Online B2B marketplace in India where businesses compare sellers and buy and sell in wholesale quantities.",
            parentOrganization: { "@id": `${site}/#company` },
        },
        {
            "@type": "Organization", "@id": `${site}/#company`, url: "https://www.bbmpvtltd.com/",
            name: "Brand Brigade Marketing", legalName: "Brand Brigade Marketing Private Limited", foundingDate: "2017",
            email: "communication@bbmpvtltd.com", telephone: "+919537284774",
            address: {
                "@type": "PostalAddress", streetAddress: "Shivshakti Auto Maninagar, Greenland, Kuvadva Road",
                addressLocality: "Rajkot", addressRegion: "Gujarat", postalCode: "360003", addressCountry: "IN",
            },
        },
    ],
});

const listLd = (site, name, rows) => ({
    "@context": "https://schema.org",
    "@type": "ItemList",
    name,
    numberOfItems: rows.length,
    itemListElement: rows.slice(0, MAX_LD_ITEMS).map((r, i) => ({
        "@type": "ListItem", position: i + 1, name: r.name, url: site + r.href,
    })),
});

const result = (body, ld) => ({ body, jsonLd: ld.filter(Boolean).map(safeJson) });

// The brand text from the admin page "Brand Content", as on the page itself (frontend BrandAbout.jsx).
function aboutHtml(name, a) {
    return [
        ...a.sections.map((s) => `<h2>${esc(s.heading)}</h2><p>${esc(s.text)}</p>`),
        a.facts.length || a.website ? `<h2>${esc(`${name} at a glance`)}</h2>${list([
            ...a.facts.map((f) => esc(`${f.label}: ${f.value}`)),
            ...(a.website ? [`Website: <a href="${esc(a.website)}" rel="nofollow noopener">${esc(a.website)}</a>`] : []),
        ])}` : "",
        a.faqs.length ? `<h2>${esc(`Questions about ${name}`)}</h2>${a.faqs.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join("")}` : "",
    ].filter(Boolean);
}

const brandLd = (site, path, name, image, about) => ({
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: `${name} products`,
    url: site + path,
    about: {
        "@type": "Brand", name,
        ...(about && { description: about.intro }),
        ...(image && { logo: image }),
        ...(about?.website && { url: about.website }),
    },
});

export function renderFeedPage({ site, path, h1, intro, crumbs, items, after = [], ld = [] }) {
    const rows = items.map((it) => feedRow(it, path));
    return result(
        page({
            crumbs, h1, intro,
            sections: [
                ...(rows.length ? [`<h2>Products and wholesale prices</h2>`, feedHtml(rows)] : [`<p>No products are listed here right now.</p>`]),
                ...after,
            ],
        }),
        [rows.length && listLd(site, h1, rows), crumbsLd(site, [...crumbs, [h1, path]]), ...ld]
    );
}

const brandRows = (brands) => brands
    .map((b) => ({
        name: brandLabel(b.brand_name), href: brandPath(b.brand_name),
        text: ` – ${plural(Number(b.item_count) || 0, "product")}`, count: Number(b.item_count) || 0,
    }))
    .filter((b) => b.href && b.count > 0);

const sellerRows = (sellers) => sellers
    .filter((s) => s.shop_slug)
    .map((s) => ({
        name: s.display_name || s.shop_slug, href: `/seller/${encodeURIComponent(s.shop_slug)}`,
        text: place(s) ? ` – ${place(s)}` : "",
    }));

export function renderDirectory({ site, path, h1, intro, rows }) {
    return result(
        page({ crumbs: [["BBM", "/home"]], h1, intro, sections: [rows.length ? list(rows.map(rowHtml)) : `<p>Nothing is listed here right now.</p>`] }),
        [rows.length && listLd(site, h1, rows), crumbsLd(site, [["BBM", "/home"], [h1, path]])]
    );
}

export function renderHome({ site, intro, items, brands, sellers, categories, shelves }) {
    const rows = items.map((it) => feedRow(it, "/home"));
    const bRows = brandRows(brands);
    const sRows = sellerRows(sellers);
    const shelfHtml = shelves.filter((s) => s.items?.length).map((s) => `<h2>${esc(s.title || "Featured products")}</h2>${list(s.items.map((it) => {
        const price = priceText({
            price: it.price, gst: it.gst_percent, unit: it.unit, packSize: it.pack_size, masterPackSize: it.master_pack_size,
        });
        return `${link(productPath(it), productLabel(it))}${price ? esc(` – from ${price}`) : ""}${it.sponsored ? " (sponsored)" : ""}`;
    }))}`);
    return result(
        page({
            h1: "BBM Marketplace, the B2B wholesale marketplace in India", intro,
            sections: [
                categories.length ? `<h2>Categories</h2>${list(categories.map((c) => esc([c.name, (c.subcategories || []).map((x) => x.name).join(", ")].filter(Boolean).join(": "))))}` : "",
                bRows.length ? `<h2>Brands</h2>${list(bRows.map(rowHtml))}` : "",
                sRows.length ? `<h2>Sellers</h2>${list(sRows.map(rowHtml))}` : "",
                ...shelfHtml,
                rows.length ? `<h2>All products and wholesale prices</h2>\n${feedHtml(rows)}` : "",
            ],
        }),
        [companyLd(site), rows.length && listLd(site, "Wholesale products on BBM", rows)]
    );
}

/* ───────────── loading ───────────── */

async function rpc(name, args) {
    let last;
    for (let i = 0; i < 2; i++) {
        const { data, error } = await supabaseAdmin.rpc(name, args);
        if (!error) return data;
        last = error;
    }
    throw new Error(`${name}: ${last.message}`);
}

export async function loadFeed({ brand = null, shop = null, group = null }) {
    const items = [];
    let info = null;
    for (let offset = 0; offset < MAX_ITEMS; offset += PAGE) {
        const data = await rpc("catalog_browse_feed", {
            p_subcategory_id: null, p_category_id: null, p_q: "", p_sort: "relevance",
            p_limit: PAGE, p_offset: offset, p_seller_id: null, p_buyer_id: null, p_followed_only: false,
            p_shop_slug: shop, p_dest_pincode: null, p_dest_state: null,
            p_group_threshold: group ? 0 : GROUP_THRESHOLD, p_generic_product_id: group,
            ...(brand ? { p_brand_names: [brand] } : {}),
        });
        info = data?.group || info;
        items.push(...(data?.items || []));
        if (!data?.hasMore) break;
    }
    return { items, group: info };
}

async function loadAll(name, key) {
    const out = [];
    for (let offset = 0; offset < MAX_ITEMS; offset += 60) {
        const data = await rpc(name, { p_q: "", p_limit: 60, p_offset: offset, p_seller_id: null, p_buyer_id: null });
        out.push(...(data?.[key] || []));
        if (!data?.hasMore) break;
    }
    return out;
}
const loadBrands = () => loadAll("catalog_brands_page", "brands");
const loadSellers = () => loadAll("catalog_sellers_page", "sellers");

// Extras of the home page: without them the page is still worth sending.
const optional = (promise, fallback) => promise.catch((e) => {
    console.error("[seo] home extra failed:", e?.message);
    return fallback;
});

async function load({ slug, group, entity, site, description }) {
    if (slug === "/brands") {
        return renderDirectory({ site, path: slug, h1: "Brands on BBM", intro: description, rows: brandRows(await loadBrands()) });
    }
    if (slug === "/sellers") {
        return renderDirectory({ site, path: slug, h1: "Verified wholesale sellers on BBM", intro: description, rows: sellerRows(await loadSellers()) });
    }

    const [, kind, key] = slug.split("/");
    const isBrand = kind === "brand";
    const isShop = kind === "seller";
    const path = isBrand ? brandPath(entity.name) : isShop ? `/seller/${encodeURIComponent(key)}` : "/home";
    const about = isBrand ? entity.about : null;
    const title = isBrand ? about?.display_name || brandLabel(entity.name) : isShop ? entity.name : "BBM";
    const filter = { brand: isBrand ? entity.name : null, shop: isShop ? key : null };

    if (group) {
        const { items, group: info } = await loadFeed({ ...filter, group });
        if (!items.length || !info?.name) return null;
        const name = isBrand ? productLabel({ name: info.name, brand_name: entity.name }) : info.name;
        const out = renderFeedPage({
            site, path, items,
            h1: isShop ? `${name} from ${title}` : name,
            intro: `${plural(items.length, "product")} with wholesale prices${isShop && entity.place ? `, supplied from ${entity.place}` : ""}.`,
            crumbs: path === "/home" ? [["BBM", "/home"]] : [["BBM", "/home"], [title, path]],
        });
        return { ...out, groupName: isShop ? `${name} – ${title}` : name };
    }

    if (isBrand || isShop) {
        const { items } = await loadFeed(filter);
        return renderFeedPage({
            site, path, items, intro: about?.intro || description,
            after: about ? aboutHtml(title, about) : [],
            ld: isBrand ? [brandLd(site, path, title, entity.image, about)] : [],
            h1: isBrand ? `${title} products` : `${title}${entity.place ? `, ${entity.place}` : ""}`,
            crumbs: [["BBM", "/home"], isBrand ? ["Brands", "/brands"] : ["Sellers", "/sellers"]],
        });
    }

    const [feed, brands, sellers, tree, home] = await Promise.all([
        loadFeed({}),
        optional(loadBrands(), []),
        optional(loadSellers(), []),
        optional(rpc("catalog_category_tree", { p_seller_id: null, p_buyer_id: null, p_shop_slug: null }), null),
        optional(rpc("catalog_home_sections", { p_buyer_id: null, p_seller_id: null, p_category_id: null }), null),
    ]);
    return renderHome({
        site, intro: description, items: feed.items, brands, sellers,
        categories: tree?.categories || [], shelves: home?.shelves || [],
    });
}

const cache = new Map();    // page key -> { t, value }
const inflight = new Map(); // page key -> Promise

function refresh(key, loader) {
    if (inflight.has(key)) return inflight.get(key);
    const p = loader()
        .then((value) => {
            cache.delete(key);
            cache.set(key, { t: Date.now(), value });
            if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
            return value;
        })
        .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
}

export const isListPage = (slug) => /^\/(brands|sellers)?$|^\/(brand|seller)\/[^/]+$/.test(slug);

// After an admin changed the text of a page.
export function forgetListPage(slug) {
    for (const key of cache.keys()) if (key.startsWith(`${slug}|`)) cache.delete(key);
}

// args: { slug, group, entity: { name, place, image, about }, site, description }
// Returns { body, jsonLd, groupName? }, or null when there is nothing to show.
export const getListPage = (args) => cached(`${args.slug}|${args.group || ""}`, () => load(args));

async function cached(key, loader) {
    const hit = cache.get(key);
    const age = hit ? Date.now() - hit.t : Infinity;
    if (age < FRESH_MS) return hit.value;
    const next = refresh(key, loader);
    if (age < STALE_MS) {
        next.catch((e) => console.error("[seo] list refresh failed:", e?.message));
        return hit.value;
    }
    return next;
}

/* ───────────── real numbers for the Home, Buy, Sell and login pages ───────────── */

// Every brand and the number of products a signed-out visitor can see, biggest brand first.
export const getMarketSummary = () => cached("summary", async () => {
    const [{ items }, brands] = await Promise.all([loadFeed({}), loadBrands()]);
    return {
        product_count: items.reduce((n, it) => n + (it.row_type === "group" ? Number(it.variant_count) || 0 : 1), 0),
        brands: brands
            .filter((b) => Number(b.item_count) > 0)
            .sort((a, b) => b.item_count - a.item_count)
            .map((b) => ({ brand_name: b.brand_name, brand_image: b.brand_image || null, item_count: Number(b.item_count) })),
    };
});
