// src/services/searchGuard.service.js
//
// Keeps the website search honest. The database also returns products that share only a part of the search, which
// gave paper sheets "14X17" for "iphone 17". Here:
//   - a partly matching product counts only when it matches at least half of the real words, not just a number,
//     colour or size;
//   - products whose published search words fit everything that was typed are found too ("anti rust oil").
// Exact results from the database are never touched.
import { getCatalogIndex } from "./catalogIndex.service.js";
import { tokens } from "./productRules.js";

// Words that say nothing about what the product is.
const COMMON = new Set((
    "and for with the from all any new best good top cheap price rate wholesale bulk online india buy sell supplier dealer manufacturer " +
    "size pack set piece pcs inch micron type model number black white red blue green yellow grey gray brown orange silver golden transparent clear colour color " +
    "small medium large big mini max pro plus ultra heavy light long short"
).split(" "));

const isNum = (t) => /^\d/.test(t);
const mainWords = (q) => [...new Set(tokens(q).filter((t) => !isNum(t) && t.length >= 3 && !COMMON.has(t)))];

// Same word, its plural, its beginning while typing, or one typing mistake in a longer word.
function fits(typed, word) {
    if (typed === word) return true;
    if (typed.length >= 3 && word.startsWith(typed)) return true;
    if (word.length >= 4 && typed.startsWith(word) && typed.length - word.length <= 2) return true;
    if (typed.length < 6 || Math.abs(typed.length - word.length) > 1) return false;
    let i = 0, j = 0, miss = 0;
    while (i < typed.length && j < word.length) {
        if (typed[i] === word[j]) { i++; j++; continue; }
        if (++miss > 1) return false;
        if (typed.length >= word.length) i++;
        if (word.length >= typed.length) j++;
    }
    return true;
}

const wordsOf = (item) => (item.words ??= new Set(tokens([item.name, item.brand, item.path && Object.values(item.path).join(" "), item.keywords.join(" ")].filter(Boolean).join(" "))));
// Without the category and subcategory: "washing machine" must not find oil from "Machine maintenance oil".
const ownWords = (i) => (i.own ??= new Set(tokens([i.name, i.brand, i.path?.type, i.keywords.join(" ")].filter(Boolean).join(" "))));
const has = (words, t) => (isNum(t) ? words.has(t) : words.has(t) || [...words].some((w) => !isNum(w) && fits(t, w)));

export function rowFits(q, row, byId) {
    const main = mainWords(q);
    if (!main.length) return true; // only numbers or sizes were typed: nothing better to go by
    const item = byId.get(row.brand_item_id || row.id);
    const words = item ? ownWords(item) : new Set(tokens([row.name, row.brand_name, row.generic_product_name].filter(Boolean).join(" ")));
    return main.filter((t) => has(words, t)).length * 2 >= main.length;
}

// Products whose own text and published search words contain everything that was typed.
export function keywordHits(q, items, limit = 24) {
    const typed = [...new Set(tokens(q))].filter((t) => isNum(t) || (t.length > 2 && !["and", "for", "with", "the"].includes(t)));
    if (!typed.length || !mainWords(q).length) return [];
    const phrase = tokens(q).join(" ");
    return items.filter((i) => i.keywords.length && typed.every((t) => has(wordsOf(i), t)))
        .map((i) => ({ i, score: i.keywords.some((k) => tokens(k).join(" ") === phrase) ? 2 : i.keywords.some((k) => { const w = new Set(tokens(k)); return typed.every((t) => has(w, t)); }) ? 1 : 0 }))
        .sort((a, b) => b.score - a.score || a.i.name.localeCompare(b.i.name))
        .slice(0, limit).map((x) => x.i);
}

// The results page. `feed(args)` runs catalog_browse_feed, so prices and visibility stay exactly as for this visitor.
export async function refineFeed(args, data, feed) {
    const q = String(args.p_q || "").trim();
    if (!q || !data || data.match_type === "exact" || args.p_generic_product_id) return data;
    try {
        const { items, byId } = await getCatalogIndex();

        if (!args.p_offset) {
            const hits = keywordHits(q, items).filter((i) => i.typeId);
            if (hits.length) {
                const types = [...new Set(hits.map((i) => i.typeId))].slice(0, 4);
                const wanted = new Map(hits.map((i, n) => [String(i.id), n]));
                const found = await Promise.all(types.map((id) => {
                    const brands = hits.filter((i) => i.typeId === id).map((i) => i.brand);
                    return feed({
                        ...args, p_q: "", p_offset: 0, p_limit: 200, p_group_threshold: 0, p_generic_product_id: id,
                        p_brand_names: args.p_brand_names || (brands.every(Boolean) ? [...new Set(brands)] : null), // products without a brand: look at the whole type
                    });
                }));
                const rows = found.flatMap((r) => r.data?.items || []).filter((r) => wanted.has(String(r.id))).sort((a, b) => wanted.get(String(a.id)) - wanted.get(String(b.id)));
                if (rows.length) return { ...data, items: rows, total: rows.length, hasMore: false, match_type: "exact", searched_for: q };
            }
        }

        if (data.match_type !== "partial") return data;
        const good = (data.items || []).filter((r) => rowFits(q, r, byId));
        if (good.length === (data.items || []).length) return data;
        return good.length || args.p_offset
            ? { ...data, items: good, total: (args.p_offset || 0) + good.length, hasMore: false }
            : { ...data, items: [], total: 0, hasMore: false, match_type: null, searched_for: null };
    } catch (e) {
        console.error("[searchGuard]", e?.message); // the search still works, only less strict
        return data;
    }
}

// The suggestions while typing and "Similar products": [{ brand_item_id, name, brand_name, match_type }]
export async function refineSuggestions(q, rows, limit) {
    if (rows[0]?.match_type === "exact") return rows;
    try {
        const { items, byId } = await getCatalogIndex();
        const hits = keywordHits(q, items, limit).map((i) => ({ brand_item_id: i.id, name: i.name, brand_name: i.brand, image: i.image, match_type: "exact" }));
        const taken = new Set(hits.map((h) => h.brand_item_id));
        return [...hits, ...rows.filter((r) => !taken.has(r.brand_item_id) && (r.match_type !== "partial" || rowFits(q, r, byId)))].slice(0, limit);
    } catch (e) {
        console.error("[searchGuard]", e?.message);
        return rows;
    }
}
