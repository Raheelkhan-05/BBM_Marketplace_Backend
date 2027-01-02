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

// Google's fixed values have no "made to order". BackOrder is the honest one: orders are taken now, the goods follow later.
const AVAILABILITY_TEXT = { InStock: "In stock", OutOfStock: "Out of stock", BackOrder: "Made to order" };

function availabilityOf(s, moq) {
    if (s.stock_type === "made_to_order") return "BackOrder";
    if (s.stock_type !== "ready_stock") return null; // not filled in: nothing is claimed
    return s.stock_quantity != null && Number(s.stock_quantity) < moq ? "OutOfStock" : "InStock"; // no quantity = no limit, as in the cart
}

// The seller's return policy for Google, or undefined. The texts are the choices in listing_policy_options:
//   no returns                       -> not permitted
//   N days, any reason               -> N days; the buyer pays the freight, except for a defective item
//   N days, manufacturing defects    -> N days, only for defective items, replacement instead of money back.
//                                       The seller pays for returning those (Refund policy, 4.2).
//   agreed with the seller           -> undefined: Google has no value for it. It falls back to our general
//                                       policy page, which Home gives to Google (listPage.service.js).
const S = "https://schema.org/";

function returnPolicyOf(text) {
    const t = String(text || "").trim().toLowerCase();
    const policy = { "@type": "MerchantReturnPolicy", applicableCountry: "IN" };
    if (/\bnot eligible for return\b/.test(t)) return { ...policy, returnPolicyCategory: `${S}MerchantReturnNotPermitted` };

    const [, days, kind] = /^(\d+)-day (return accepted for any reason|replacement for manufacturing defects only)\b/.exec(t) || [];
    if (!Number(days)) return undefined;
    const window = {
        ...policy,
        returnPolicyCategory: `${S}MerchantReturnFiniteReturnWindow`,
        merchantReturnDays: Number(days),
        returnMethod: `${S}ReturnByMail`,
        itemDefectReturnFees: `${S}FreeReturn`,
    };
    return kind.startsWith("return")
        ? { ...window, ...(t.includes("buyer bears return freight") ? { returnFees: `${S}ReturnFeesCustomerResponsibility` } : {}) }
        : { ...window, itemCondition: `${S}DamagedCondition`, refundType: `${S}ExchangeRefund` };
}

function offerOf(s) {
    const price = Number(s.price);
    if (!(price > 0)) return null;
    const outer = hasOuterPack(s.units_per_master_pack);
    const packSize = Number(s.pack_size) > 0 ? Number(s.pack_size) : 1;
    const gst = Number(s.gst_percent) || 0;
    const moq = Math.max(1, Number(s.moq) || 1);
    const ex = deriveDisplayPrices(price / (1 + gst / 100), s.pack_size, s.units_per_master_pack);
    const availability = availabilityOf(s, moq);
    return {
        s, price: Math.round(price * 100) / 100, outer, packSize, gst, moq, ex,
        saleUnit: outer ? "master pack" : "pack",
        availability,
        makeDays: availability === "BackOrder" && Number(s.production_lead_time_days) > 0 ? Number(s.production_lead_time_days) : 0,
        returns: returnPolicyOf(s.return_policy),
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
        o.availability ? AVAILABILITY_TEXT[o.availability] + (o.makeDays ? `, ready in ${plural(o.makeDays, "day")}` : "") : "",
        s.freight_included ? "Freight included" : "Freight extra",
        s.return_policy ? `Returns: ${s.return_policy}` : "",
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
    const category = [item.category, item.subcategory, item.genericProduct].map((c) => visible(c?.name)).filter(Boolean).join(" / ");
    const offers = sellers.map(offerOf).filter(Boolean);
    const specs = (Array.isArray(item.specifications) ? item.specifications : [])
        .map((x) => [x?.label ?? x?.name ?? x?.key, x?.value])
        .filter(([k, v]) => k && v != null && typeof v !== "object" && String(v).trim());

    const about = String(item.description || "").split(/\n+/).map((p) => p.trim()).filter(Boolean);

    const facts = [
        ["Brand", brand && `<a href="${esc(brandPath)}">${esc(brand)}</a>`],
        ["Manufacturer", esc(item.manufacturer)],
        ["Model no.", esc(item.modelNo)],
        ["Grade", esc(item.gradeVariant)],
        ["Category", esc(category)],
        ["Packing", offers[0] ? esc(packagingText(offers[0], item.unit || offers[0].s.unit)) : ""],
        ...specs.map(([k, v]) => [k, esc(v)]),
    ].filter(([k, v], i, all) => v && all.findIndex(([x, y]) => y && x.toLowerCase() === k.toLowerCase()) === i);

    const html = [
        `<main style="max-width:760px;margin:0 auto;padding:24px;font-family:system-ui,sans-serif;line-height:1.6">`,
        `<nav aria-label="Breadcrumb"><a href="/home">BBM</a>${brand ? ` / <a href="${esc(brandPath)}">${esc(brand)}</a>` : ""}</nav>`,
        `<h1>${esc(name)}</h1>`,
        description ? `<p>${esc(description)}</p>` : "",
        images[0] ? `<img src="${esc(images[0])}" alt="${esc(name)}" width="400">` : "",
        `<dl>${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`,
        about.length ? `<h2>Description</h2>${about.map((p) => `<p>${esc(p)}</p>`).join("")}` : "",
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
            additionalProperty: specs.length ? specs.map(([k, v]) => ({ "@type": "PropertyValue", name: String(k), value: String(v) })) : undefined,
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
        // How long the seller needs to make it.
        deliveryLeadTime: o.makeDays ? { "@type": "QuantitativeValue", value: o.makeDays, unitCode: "DAY" } : undefined,
        hasMerchantReturnPolicy: o.returns,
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

// After the details of a product changed.
export function forgetProductPages(keys) {
    for (const k of keys) cache.delete(k);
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
