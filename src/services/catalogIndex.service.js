// src/services/catalogIndex.service.js
//
// Every approved product with its place in the category tree and its search words, kept in memory. Used for the
// admin page "Product SEO" and to keep the website search honest (searchGuard.service.js).
import { supabaseAdmin as db } from "../config/supabase.js";
import { fetchAll, isMissingTable } from "./seo.service.js";

const FRESH_MS = 5 * 60_000;
let cache = null;   // { t, value }
let loading = null;

async function load() {
    const live = (table, cols) => fetchAll(() => db.from(table).select(cols).eq("review_status", "approved").is("deleted_at", null).order("id"));
    const [cats, subs, types, products, texts] = await Promise.all([
        live("hs_categories", "id, name"),
        live("hs_subcategories", "id, name, category_id"),
        live("hs_generic_products", "id, name, subcategory_id"),
        live("hs_generic_product_brands", "id, slug, name, brand_name, image, generic_product_id"),
        fetchAll(() => db.from("seo_product_content").select("product_id, live, published_at, updated_at, drafted:draft->>at").order("product_id"))
            .catch((e) => { if (isMissingTable(e)) return null; throw e; }),
    ]);
    const cat = new Map(cats.map((c) => [c.id, c]));
    const sub = new Map(subs.filter((s) => cat.has(s.category_id)).map((s) => [s.id, { ...s, category: cat.get(s.category_id) }]));
    const type = new Map(types.filter((t) => sub.has(t.subcategory_id)).map((t) => [t.id, { ...t, sub: sub.get(t.subcategory_id), count: 0 }]));
    const text = new Map((texts || []).map((t) => [t.product_id, t]));

    const items = products.map((p) => {
        const t = type.get(p.generic_product_id);
        if (t) t.count++;
        const own = text.get(p.id);
        return {
            id: p.id, slug: p.slug, name: p.name, brand: p.brand_name, image: p.image, typeId: t ? p.generic_product_id : null,
            path: t ? { category: t.sub.category.name, subcategory: t.sub.name, type: t.name } : null,
            keywords: own?.live?.keywords || [], live: own?.live || null, publishedAt: own?.live ? own.published_at : null, draftedAt: own?.drafted || null,
        };
    });

    // The whole tree, also places without a product yet.
    const tree = [...type.values()].map((t) => ({ category: t.sub.category.name, subcategory: t.sub.name, type: t.name, count: t.count }));
    const usedSubs = new Set([...type.values()].map((t) => t.subcategory_id));
    for (const s of sub.values()) if (!usedSubs.has(s.id)) tree.push({ category: s.category.name, subcategory: s.name, type: null, count: 0 });
    const usedCats = new Set([...sub.values()].map((s) => s.category_id));
    for (const c of cats) if (!usedCats.has(c.id)) tree.push({ category: c.name, subcategory: null, type: null, count: 0 });
    tree.sort((a, b) => a.category.localeCompare(b.category) || (a.subcategory || "").localeCompare(b.subcategory || "") || (a.type || "").localeCompare(b.type || ""));

    return { items, byId: new Map(items.map((i) => [i.id, i])), tree, ready: texts !== null };
}

// Visitors get the copy in memory at once; an old copy is renewed in the background.
export async function getCatalogIndex({ fresh = false } = {}) {
    if (!fresh && cache) {
        if (Date.now() - cache.t > FRESH_MS) renew().catch((e) => console.error("[catalogIndex]", e?.message));
        return cache.value;
    }
    return renew();
}

function renew() {
    loading ??= load().then((value) => { cache = { t: Date.now(), value }; return value; }).finally(() => { loading = null; });
    return loading;
}

export const forgetCatalogIndex = () => { cache = null; };
