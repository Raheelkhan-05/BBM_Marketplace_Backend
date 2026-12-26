// src/services/productPage.service.js
//
// The product page as plain HTML plus schema.org data, for search engines and AI crawlers that do not run
// JavaScript. The frontend's middleware.js puts it into the page (GET /api/seo/ssr-meta).
//
// Rules:
//   - Only what a signed-out visitor sees on the page. Sellers and prices come from the same database
//     function as the page (no buyer id), so private listings and custom prices can never appear here.
//   - Prices are stored with GST. The text shows both forms; the schema data uses the price with GST.
//   - Every value from the database goes through esc() or safeJson().
import { supabaseAdmin } from "../config/supabase.js";
import { deriveDisplayPrices, hasOuterPack } from "../../shared/packUnits.js";
import { isUuid, productPath } from "../utils/productPath.js";
import { brandLabel, productLabel } from "./productSeo.js";

const SELLER_LIMIT = 24;
const TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 500;

export const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
// "<" is escaped so that no value can close the <script> tag.
export const safeJson = (o) => JSON.stringify(o).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");

export const inr = (n) => `₹${Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const visible = (name) => (name && String(name).trim().toLowerCase() !== "pending" ? String(name).trim() : "");
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/* ───────────── pure builders ───────────── */

function offerOf(s) {
    const price = Number(s.price);
    if (!(price > 0)) return null;
    const outer = hasOuterPack(s.units_per_master_pack);
    const packSize = Number(s.pack_size) > 0 ? Number(s.pack_size) : 1;
    const gst = Number(s.gst_percent) || 0;
    const moq = Math.max(1, Number(s.moq) || 1);
    const ex = deriveDisplayPrices(price / (1 + gst / 100), s.pack_size, s.units_per_master_pack);
    const ready = s.stock_type === "ready_stock";
    return {
        s, price: Math.round(price * 100) / 100, outer, packSize, gst, moq, ex,
        saleUnit: outer ? "master pack" : "pack",
        // Made-to-order goods are neither in nor out of stock, so nothing is claimed for them.
        availability: !ready ? null : Number(s.stock_quantity) < moq ? "OutOfStock" : "InStock",
        place: [s.dispatch_district || s.city, s.dispatch_state || s.state].filter(Boolean).join(", "),
    };
}

function packagingText(o, unit) {
    if (!unit) return "";
    return o.outer
        ? `1 master pack = ${Number(o.s.units_per_master_pack)} packs = ${Number(o.s.units_per_master_pack) * o.packSize} ${unit}`
        : `1 pack = ${o.packSize} ${unit}`;
}

function sellerHtml(o) {
    const { s } = o;
    const unit = s.unit || "unit";
    const name = esc(s.display_name || "Seller");
    const rows = [
        `Price: ${inr(o.outer ? o.ex.perMasterPack : o.ex.perPack)} per ${o.saleUnit}${o.gst ? ` + ${o.gst}% GST (${inr(o.price)} with GST)` : ""}`,
        o.outer || o.packSize > 1 ? `Price per ${unit.replace(/s$/, "").toLowerCase()}: ${inr(o.ex.perBaseUnit)}${o.gst ? " + GST" : ""}` : "",
        `Minimum order: ${plural(o.moq, o.saleUnit)}`,
        packagingText(o, s.unit),
        o.place ? `Dispatched from: ${o.place}` : "",
        o.availability === "InStock" ? "In stock" : o.availability === "OutOfStock" ? "Out of stock" : "Made to order",
        s.freight_included ? "Freight included" : "Freight extra",
    ].filter(Boolean);
    const title = s.shop_slug ? `<a href="/seller/${encodeURIComponent(s.shop_slug)}">${name}</a>` : name;
    return `<li><h3>${title}</h3><ul>${rows.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></li>`;
}

// `sellers` = rows of catalog_brand_item_sellers, cheapest first; `total` = how many there are in all.
export function renderProductPage({ item, sellers, total, site, description = "" }) {
    const brand = item.brandNotApplicable ? "" : brandLabel(item.brandName);
    const name = productLabel({ name: item.name, brand_name: brand });
    const url = site + productPath(item);
    const brandPath = brand ? `/brand/${encodeURIComponent(String(item.brandName).trim().toLowerCase())}` : "";
    const images = [...new Set([item.image, ...(item.images || [])].filter(Boolean))];
    const category = [visible(item.category?.name), visible(item.subcategory?.name)].filter(Boolean).join(" / ");
    const offers = sellers.map(offerOf).filter(Boolean);
    const specs = (Array.isArray(item.specifications) ? item.specifications : [])
        .map((x) => [x?.label ?? x?.name ?? x?.key, x?.value])
        .filter(([k, v]) => k && v != null && typeof v !== "object" && String(v).trim());

    const facts = [
        ["Brand", brand && `<a href="${esc(brandPath)}">${esc(brand)}</a>`],
        ["Model no.", esc(item.modelNo)],
        ["Category", esc(category)],
        ["Packing", offers[0] ? esc(packagingText(offers[0], item.unit || offers[0].s.unit)) : ""],
        ...specs.map(([k, v]) => [k, esc(v)]),
    ].filter(([, v]) => v);

    const html = [
        `<main style="max-width:760px;margin:0 auto;padding:24px;font-family:system-ui,sans-serif;line-height:1.6">`,
        `<nav aria-label="Breadcrumb"><a href="/home">BBM</a>${brand ? ` / <a href="${esc(brandPath)}">${esc(brand)}</a>` : ""}</nav>`,
        `<h1>${esc(name)}</h1>`,
        description ? `<p>${esc(description)}</p>` : "",
        images[0] ? `<img src="${esc(images[0])}" alt="${esc(name)}" width="400">` : "",
        `<dl>${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`,
        item.description ? `<p>${esc(item.description)}</p>` : "",
        offers.length
            ? `<h2>${plural(Math.max(Number(total) || 0, offers.length), "seller")} listing this</h2><ul>${offers.map(sellerHtml).join("")}</ul>`
            : `<h2>No sellers are listing this right now</h2>`,
        `</main>`,
    ].filter(Boolean).join("\n");

    const crumbs = [["BBM", `${site}/home`], brand && [brand, site + brandPath], [name, url]].filter(Boolean);
    const jsonLd = [{
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: crumbs.map(([n, u], i) => ({ "@type": "ListItem", position: i + 1, name: n, item: u })),
    }];
    // Google rejects a Product without an offer, so it is left out until someone sells it.
    if (offers.length) {
        jsonLd.unshift({
            "@context": "https://schema.org",
            "@type": "Product",
            "@id": `${url}#product`,
            name, url,
            image: images,
            description: item.description || description || undefined,
            brand: brand ? { "@type": "Brand", name: brand } : undefined,
            model: item.modelNo || undefined,
            sku: item.slug || item.id,
            category: category || undefined,
            offers: offersLd(offers, url, total),
        });
    }
    return { body: html, jsonLd: jsonLd.map(safeJson) };
}

function offersLd(offers, url, total) {
    const list = offers.map((o) => ({
        "@type": "Offer",
        url,
        price: o.price,
        priceCurrency: "INR",
        priceSpecification: {
            "@type": "UnitPriceSpecification",
            price: o.price, priceCurrency: "INR", valueAddedTaxIncluded: true, unitText: o.saleUnit,
        },
        availability: o.availability ? `https://schema.org/${o.availability}` : undefined,
        itemCondition: "https://schema.org/NewCondition",
        eligibleQuantity: { "@type": "QuantitativeValue", minValue: o.moq, unitText: o.saleUnit },
        seller: { "@type": "Organization", name: o.s.display_name || "Seller" },
    }));
    if (list.length === 1) return list[0];
    const prices = offers.map((o) => o.price);
    return {
        "@type": "AggregateOffer",
        priceCurrency: "INR",
        lowPrice: Math.min(...prices),
        highPrice: Math.max(...prices),
        offerCount: Math.max(Number(total) || 0, list.length),
        offers: list,
    };
}

/* ───────────── loading ───────────── */

const cache = new Map(); // product key -> { t, value }

async function load(idOrSlug, site, description) {
    const { data: row, error } = await supabaseAdmin
        .from("hs_generic_product_brands")
        .select("id")
        .eq(isUuid(idOrSlug) ? "id" : "slug", idOrSlug)
        .eq("review_status", "approved")
        .is("deleted_at", null)
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    if (!row) return null;

    const [detail, sellers] = await Promise.all([
        supabaseAdmin.rpc("catalog_brand_item_detail", { p_brand_item_id: row.id, p_buyer_id: null }),
        supabaseAdmin.rpc("catalog_brand_item_sellers", {
            p_brand_item_id: row.id, p_sort: "price_asc", p_limit: SELLER_LIMIT, p_offset: 0,
            p_buyer_id: null, p_dest_pincode: null, p_dest_state: null, p_own_seller_id: null,
        }),
    ]);
    if (detail.error) throw detail.error;
    if (sellers.error) throw sellers.error;
    if (!detail.data) return null;
    return renderProductPage({
        item: detail.data, sellers: sellers.data?.items || [], total: sellers.data?.total, site, description,
    });
}

// { body, jsonLd } or null when there is no such product.
export async function getProductPage(idOrSlug, { site, description }) {
    const hit = cache.get(idOrSlug);
    if (hit && Date.now() - hit.t < TTL_MS) return hit.value;
    const value = await load(idOrSlug, site, description);
    cache.delete(idOrSlug);
    cache.set(idOrSlug, { t: Date.now(), value });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return value;
}
