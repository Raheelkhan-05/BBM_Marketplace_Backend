// src/services/productRules.js
//
// The rules for product details on the admin page "Product SEO": what we ask the AI, how its answer is cleaned,
// what is checked before anything can be published, and where a product belongs in the category tree.
// Pure functions, no database access.
import { slugify } from "./slugify.js";
import { CONTACT, FILLER, httpsUrl, parseAnswer, plain, RELATION } from "./brandContent.service.js";

const httpError = (status, message) => Object.assign(new Error(message), { status });

// The product decides how long a text is and how many specifications and search words it has. The high numbers here
// only stop broken input. meta_title and meta_description are what Google has room for.
export const LIMITS = { title: 150, description: 50_000, spec_name: 120, spec_value: 2000, keyword: 120, meta_title: 60, meta_description: 160, field: 120, node: 60, specs: 1000, keywords: 1000 };
// Some first titles are long already, and every part of them has to stay.
export const titleLimit = (old) => Math.max(LIMITS.title, Math.ceil(String(old || "").length * 1.3));
export const FIELDS = ["title", "description", "specifications", "keywords", "google", "category"];

/* ───────────── cleaning ───────────── */

export const shortId = (id) => String(id).replace(/-/g, "").slice(0, 8);

const paragraphs = (v) => (Array.isArray(v) ? v : String(v ?? "").split(/\n+/)).map(plain).filter(Boolean);

function uniqueBy(list, key) {
    const seen = new Set();
    return list.filter((x) => { const k = key(x); if (!k || seen.has(k)) return false; seen.add(k); return true; });
}

// Any input (AI answer or the form) -> the exact shape we keep. Unknown fields are dropped.
export function cleanProduct(input) {
    const c = input && typeof input === "object" ? input : {};
    const cat = c.category && typeof c.category === "object" ? c.category : {};
    return {
        title: plain(c.title),
        description: paragraphs(c.description).join("\n\n"),
        specifications: uniqueBy(
            (Array.isArray(c.specifications) ? c.specifications : []).filter((s) => s && typeof s === "object")
                .map((s) => ({ name: plain(s.name ?? s.key ?? s.label), value: plain(s.value), source: httpsUrl(s.source) }))
                .filter((s) => s.name && s.value),
            (s) => s.name.toLowerCase()
        ).slice(0, LIMITS.specs),
        model_no: plain(c.model_no), grade: plain(c.grade), manufacturer: plain(c.manufacturer),
        keywords: uniqueBy((Array.isArray(c.keywords) ? c.keywords : String(c.keywords || "").split(/[,\n]/)).map((k) => plain(k).toLowerCase()).filter(Boolean), (k) => k).slice(0, LIMITS.keywords),
        meta_title: plain(c.meta_title), meta_description: plain(c.meta_description),
        category: { category: plain(cat.category), subcategory: plain(cat.subcategory), type: plain(cat.type ?? cat.product_type) },
    };
}

export function cleanWhy(input) {
    const w = input && typeof input === "object" ? input : {};
    return Object.fromEntries(FIELDS.map((f) => [f, plain(w[f]).slice(0, 2000)]));
}

// A long reply can stop in the middle. Every product that arrived complete is still used.
export function parseBatch(text) {
    try {
        const all = parseAnswer(text);
        if (Array.isArray(all?.products)) return { products: all.products, cut: false };
        if (all?.id) return { products: [all], cut: false };
    } catch { /* look for complete products below */ }

    const raw = String(text || "").replace(/\u00A0/g, " ");
    const list = raw.indexOf("[", raw.search(/["\u201C]products["\u201D]/));
    const products = [];
    let depth = 0, start = -1, quoted = false;
    for (let i = Math.max(list, 0); i < raw.length; i++) {
        const ch = raw[i];
        if (quoted) { if (ch === "\\") i++; else if (ch === '"') quoted = false; continue; }
        if (ch === '"') quoted = true;
        else if (ch === "{") { if (depth++ === 0) start = i; }
        else if (ch === "}" && depth > 0 && --depth === 0) { try { products.push(JSON.parse(raw.slice(start, i + 1))); } catch { /* damaged: left out */ } }
    }
    const good = products.filter((p) => p?.id);
    if (!good.length) throw httpError(422, "No product details found in that text. Copy the whole reply, from the first { to the last }.");
    return { products: good, cut: true };
}

/* ───────────── words, numbers and units ───────────── */

const UNIT = [[/^(?:ltrs?|litres?|liters?|lit|l)$/, "l"], [/^(?:mtrs?|metres?|meters?|m)$/, "m"], [/^(?:kgs?|kilograms?|kilos?)$/, "kg"], [/^(?:gms?|grams?|g)$/, "g"],
    [/^(?:mls?|millilitres?|milliliters?)$/, "ml"], [/^(?:mm|millimetres?|millimeters?)$/, "mm"], [/^(?:cms?|centimetres?|centimeters?)$/, "cm"],
    [/^(?:inch|inches|in)$/, "inch"], [/^(?:ft|feet|foot)$/, "ft"], [/^(?:pcs?|pieces?|nos)$/, "pcs"], [/^(?:microns?|mic)$/, "micron"]];
const MEASURES = new Set(["l", "m", "kg", "g", "ml", "mm", "cm", "inch", "ft", "micron"]);
const unitOf = (w) => UNIT.find(([re]) => re.test(w))?.[1] || w;

// "17X22'' 20LTR" -> ["17","x","22","inch","20","l"]
export function tokens(text) {
    return (String(text || "").toLowerCase().replace(/(\d)\s*(?:''|"|\u201D|\u2033)/g, "$1 inch ").match(/\d+(?:\.\d+)?|\p{L}+/gu) || []).map(unitOf);
}
const isNum = (t) => /^\d/.test(t);
const numKey = (t) => String(Number(t));

// "strech" is "stretch", "pri" is "printed", "coatings" is "coating".
export function sameWord(a, b) {
    if (a === b) return true;
    const [s, l] = a.length <= b.length ? [a, b] : [b, a];
    if (s.length >= 3 && l.startsWith(s) && (l.length - s.length <= 2 || s.length >= 4 || s === "pri")) return true;
    if (s.length < 4 || l.length - s.length > 1) return false;
    let i = 0, j = 0, miss = 0;
    while (i < s.length && j < l.length) {
        if (s[i] === l[j]) { i++; j++; continue; }
        if (++miss > 1) return false;
        if (s.length === l.length) i++;
        j++;
    }
    return true;
}

const SMALL = new Set(["x", "and", "for", "with", "of", "to", "the", "a", "no", "in", "by", "or", "size", "pack", "side"]);

/* ───────────── checks ───────────── */

// Phrases that make a text sound machine-made or like an advertisement.
const STIFF = /\b(whether you(?:'re| are)|in today's|when it comes to|designed to meet|ensur(?:es|ing) (?:optimal|maximum|reliable)|optimal performance|game[- ]changer|delve|robust solution|versatile solution|perfect (?:choice|solution)|ideal (?:choice|solution)|not only\b.{3,80}\bbut also|it(?:'s| is) (?:important|worth) (?:to note|noting)|boasts|stands out|peace of mind|take your .{3,30} to the next level|crafted|meticulously|plays? a (?:vital|crucial) role)\b/i;

function runsOf(text) {
    const w = String(text || "").toLowerCase().replace(/\d+(?:\.\d+)?/g, " ").match(/\p{L}+/gu) || [];
    const out = new Set();
    for (let i = 0; i + 5 <= w.length; i++) out.add(w.slice(i, i + 5).join(" "));
    return out;
}

// The most similar text of another product: { name, share } or null.
function closest(text, others) {
    const mine = runsOf(text);
    if (mine.size < 15) return null;
    let best = null;
    for (const o of others) {
        const theirs = runsOf(o.description);
        const share = [...mine].filter((r) => theirs.has(r)).length / mine.size;
        if (!best || share > best.share) best = { name: o.name, share };
    }
    return best;
}

// now: { name, brand }   known: everything our own records say about the product, as text
// Returns [{ level: "error" | "warn", field, text }]. Errors stop publishing; warnings ask the admin to look.
export function checkProduct(c, { now, known, others = [], brands = [], path = null, use = {} }) {
    const out = [];
    const on = (f) => use[f] !== false;
    const say = (level, field, text) => { if (on(field)) out.push({ level, field, text }); };
    const long = (field, what, v, max) => { if (v.length > max) say("error", field, `${what} is too long: ${v.length} characters, at most ${max}.`); };
    const knownTokens = tokens(`${known} ${now.name} ${now.brand || ""}`);
    const knownNumbers = new Set(knownTokens.filter(isNum).map(numKey));
    const sourced = new Set(c.specifications.filter((s) => s.source).flatMap((s) => tokens(s.value).filter(isNum).map(numKey)));
    const strange = (text, extra = null) => [...new Set(tokens(text).filter(isNum))].filter((n) => !knownNumbers.has(numKey(n)) && !extra?.has(numKey(n)));

    /* title: everything from the first title has to stay */
    if (!c.title) say("error", "title", "The title is empty.");
    long("title", "The title", c.title, titleLimit(now.name));
    if (c.title) {
        const old = tokens(now.name), fresh = tokens(c.title);
        const freshNumbers = new Set(fresh.filter(isNum).map(numKey));
        const lostNumbers = [...new Set(old.filter(isNum))].filter((n) => !freshNumbers.has(numKey(n)));
        const withBrand = [...fresh, ...tokens(now.brand)];
        const lostWords = [...new Set(old.filter((t) => !isNum(t) && t.length > 1 && !SMALL.has(t)))].filter((t) => !withBrand.some((f) => sameWord(t, f)));
        if (lostNumbers.length) say("error", "title", `The number ${lostNumbers.join(", ")} of the first title is missing.`);
        if (lostWords.length) say("warn", "title", `Left out from the first title: ${lostWords.join(", ")}.`);
        const added = strange(c.title);
        if (added.length) say("error", "title", `${added.join(", ")} is not in our data of this product.`);
        const units = [...new Set(fresh.filter((t) => MEASURES.has(t)))].filter((u) => !knownTokens.includes(u));
        if (units.length) say("warn", "title", `The unit "${units.join(", ")}" is not in our data. Check the real product before you publish.`);
    }

    /* description */
    if (!c.description) say("error", "description", "The description is empty.");
    long("description", "The description", c.description, LIMITS.description);
    if (c.description) {
        // Short is fine, as long as it says something the title does not.
        const named = tokens(`${c.title} ${now.name} ${now.brand || ""}`);
        const extra = new Set(tokens(c.description).filter((t) => t.length > 2 && !SMALL.has(t) && !named.some((n) => sameWord(n, t))));
        if (extra.size < 5) say("warn", "description", "The description says hardly more than the title. Add what a buyer needs to know, even if it is only a line or two.");
        const near = closest(c.description, others);
        if (near && near.share >= 0.7) say("warn", "description", `${Math.round(near.share * 100)}% is the same as "${near.name}". Lead with what is different about this one.`);
        const numbers = strange(c.description, sourced);
        if (numbers.length) say("warn", "description", `${numbers.slice(0, 12).join(", ")} is not in our data and has no source. Check it.`);
    }
    for (const [field, what, text] of [["title", "The title", c.title], ["description", "The description", c.description], ["google", "The Google text", `${c.meta_title}. ${c.meta_description}`]]) {
        const praise = text.match(FILLER) || text.match(STIFF);
        if (praise) say("warn", field, `${what}: "${praise[0]}" sounds like advertising. Write a fact, or remove it.`);
        const relation = text.match(RELATION);
        if (relation) say("warn", field, `${what}: "${relation[0]}" is only allowed if you have it in writing from the brand.`);
        if (CONTACT.test(text)) say("error", field, `${what} has a price or contact detail. These change, so leave them out.`);
    }

    /* specifications */
    const gone = (now.specifications || []).filter((o) => !c.specifications.some((s) => nodeKey(s.name) === nodeKey(o.name) || tokens(s.value).join(" ") === tokens(o.value).join(" ")));
    if (gone.length) say("warn", "specifications", `There now, but not in the new list: ${gone.map((s) => `${s.name}: ${s.value}`).join("; ")}.`);
    if (!c.specifications.length) say("warn", "specifications", "There are no specifications.");
    for (const s of c.specifications) {
        long("specifications", `"${s.name.slice(0, 30)}"`, s.name, LIMITS.spec_name);
        long("specifications", s.name, s.value, LIMITS.spec_value);
        const numbers = s.source ? [] : strange(s.value);
        if (numbers.length) say("warn", "specifications", `${s.name}: ${numbers.join(", ")} is not in our data and has no source. Check it.`);
    }

    /* search words */
    if (!c.keywords.length) say("warn", "keywords", "There are no search words.");
    for (const k of c.keywords) long("keywords", `"${k.slice(0, 30)}"`, k, LIMITS.keyword);
    const mine = String(now.brand || "").trim().toLowerCase();
    const foreign = brands.filter((b) => b !== mine && b.length > 2 && !tokens(known).join(" ").includes(tokens(b).join(" ")))
        .filter((b) => c.keywords.some((k) => ` ${tokens(k).join(" ")} `.includes(` ${tokens(b).join(" ")} `)));
    if (foreign.length) say("error", "keywords", `The search words name another brand (${foreign.join(", ")}). That shows buyers the wrong product.`);

    /* Google texts */
    if (!c.meta_title) say("error", "google", "The Google title is empty.");
    if (!c.meta_description) say("error", "google", "The Google description is empty.");
    long("google", "The Google title", c.meta_title, LIMITS.meta_title);
    long("google", "The Google description", c.meta_description, LIMITS.meta_description);
    const googleNumbers = strange(`${c.meta_title} ${c.meta_description}`, sourced);
    if (googleNumbers.length) say("warn", "google", `The Google text has ${googleNumbers.join(", ")}, which is not in our data.`);

    for (const [f, label] of [["model_no", "Model number"], ["grade", "Grade"], ["manufacturer", "Manufacturer"]]) long("specifications", label, c[f], LIMITS.field);
    if (path) for (const n of path.notes) say(n.level, "category", n.text);
    return out;
}

/* ───────────── category tree ───────────── */

// "Rust-Preventive Oils" and "rust preventive oil" are the same place.
export const nodeKey = (name) => String(name || "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(" ")
    .filter((w) => w && w !== "and").map((w) => (w.length > 3 && !/ss$/.test(w) ? w.replace(/ies$/, "y").replace(/s$/, "") : w)).join(" ");

// Two names where one only adds or drops a word or two: likely meant as the same place.
function lookAlike(a, b) {
    const x = nodeKey(a).split(" "), y = nodeKey(b).split(" ");
    const [s, l] = x.length <= y.length ? [x, y] : [y, x];
    return s.every((w) => l.some((v) => sameWord(w, v)));
}

// tree: [{ category, subcategory, type, count }] of everything that exists (type/subcategory may be null)
// -> { category, subcategory, type, isNew: { category, subcategory, type }, notes }
// An existing place always wins over a new one, so that the same kind of product ends up in the same place every time.
export function resolvePath(wish, tree) {
    const notes = [];
    const w = { category: wish.category, subcategory: wish.subcategory, type: wish.type };
    if (!w.category || !w.subcategory || !w.type) {
        return { ...w, isNew: {}, notes: [{ level: "error", text: "Choose the category, subcategory and product type." }] };
    }
    for (const [k, v] of Object.entries(w)) if (v.length > LIMITS.node) notes.push({ level: "error", text: `The ${k} name is too long.` });

    const same = (a, b) => nodeKey(a) === nodeKey(b);
    const most = (list) => [...list].sort((a, b) => (b.count || 0) - (a.count || 0))[0];
    const place = (t) => `${t.category} > ${t.subcategory}`;

    // 1. This product type exists: same place as the others.
    const types = tree.filter((t) => t.type && same(t.type, w.type));
    if (types.length) {
        const hit = types.find((t) => same(t.subcategory, w.subcategory) && same(t.category, w.category)) || types.find((t) => same(t.subcategory, w.subcategory)) || most(types);
        if (!same(hit.subcategory, w.subcategory) || !same(hit.category, w.category)) {
            notes.push({ level: "warn", text: `"${hit.type}" already exists under ${place(hit)}, so this product goes there too, not under ${w.category} > ${w.subcategory}.` });
        }
        if (new Set(types.map(place)).size > 1) notes.push({ level: "warn", text: `"${hit.type}" exists in more than one place: ${[...new Set(types.map(place))].join("; ")}. Better keep only one.` });
        return { category: hit.category, subcategory: hit.subcategory, type: hit.type, isNew: {}, notes };
    }

    // 2. New product type in an existing subcategory.
    const subs = tree.filter((t) => t.subcategory && same(t.subcategory, w.subcategory));
    const sub = subs.find((t) => same(t.category, w.category)) || most(subs);
    const cat = sub || tree.find((t) => same(t.category, w.category));
    const out = { category: cat?.category || w.category, subcategory: sub?.subcategory || w.subcategory, type: w.type, isNew: { category: !cat, subcategory: !sub, type: true }, notes };
    if (sub && !same(sub.category, w.category)) notes.push({ level: "warn", text: `"${sub.subcategory}" already exists under ${sub.category}, so it stays there.` });

    const near = (names, name) => [...new Set(names)].find((n) => n && lookAlike(n, name));
    const nearType = near(tree.filter((t) => same(t.subcategory || "", out.subcategory)).map((t) => t.type), w.type);
    const nearSub = !sub && near(tree.map((t) => t.subcategory), w.subcategory);
    const nearCat = !cat && near(tree.map((t) => t.category), w.category);
    for (const [kind, name, hit, fresh] of [["category", out.category, nearCat, !cat], ["subcategory", out.subcategory, nearSub, !sub], ["product type", out.type, nearType, true]]) {
        if (!fresh) continue;
        notes.push({ level: "warn", text: `New ${kind}: "${name}".${hit ? ` It looks like the existing "${hit}". Use that one if it is the same thing.` : ""}` });
    }
    return out;
}

export const withSlugs = (p) => ({
    category: p.category, category_slug: slugify(p.category) || "category",
    subcategory: p.subcategory, subcategory_slug: slugify(p.subcategory) || "subcategory",
    type: p.type, type_slug: slugify(p.type) || "type",
});

/* ───────────── prompt ───────────── */

function treeText(tree) {
    const cats = new Map();
    for (const t of tree) {
        if (!cats.has(t.category)) cats.set(t.category, new Map());
        const subs = cats.get(t.category);
        if (!t.subcategory) continue;
        if (!subs.has(t.subcategory)) subs.set(t.subcategory, new Set());
        if (t.type) subs.get(t.subcategory).add(t.type);
    }
    return [...cats].map(([c, subs]) => `${c}\n${[...subs].map(([s, types]) => `  > ${s}: ${[...types].join("; ") || "(no product type yet)"}`).join("\n")}`).join("\n");
}

const line = (label, v) => (v ? `${label}: ${v}` : "");

// products: [{ id, name, brand, facts: ["Model no.: X", …], description, specifications, path }]
export function buildBatchPrompt({ products, tree, examples = [] }) {
    const blocks = products.map((p, i) => [
        `PRODUCT ${i + 1}`,
        `id: ${shortId(p.id)}`,
        `title now: ${p.name}`,
        line("brand", p.brand || "(no brand)"),
        line("place now", p.path ? `${p.path.category} > ${p.path.subcategory} > ${p.path.type}` : "not placed yet"),
        ...p.facts,
        line("description now", p.description && p.description.replace(/\s+/g, " ")),
        p.specifications.length ? `specifications now: ${p.specifications.map((s) => `${s.name} = ${s.value}`).join("; ")}` : "",
        line("photo", p.image),
    ].filter(Boolean).join("\n"));

    return `You write product details for BBM (www.bbm.business), a B2B wholesale marketplace in India. Readers are business buyers: workshops, factories, dealers, resellers. Do all ${products.length} products below, each with the same care. Do not skip any, and do not get shorter towards the end because the reply is long.

STEP 1. RESEARCH EACH PRODUCT
Search the web for the exact product: brand, model and size. Look first at the maker's own website, catalogue or technical data sheet (TDS). Then see how Amazon, Flipkart, IndiaMART or Industrybuying list the same kind of product, to learn which details buyers expect and which words they use. Never copy sentences from any of them, and never take a value that belongs to another model, grade or size.
Our own data below is right. If a page says something else, keep ours and mention it in "doubts".

STEP 2. WRITE
LENGTH: There is no wanted length or number for anything except meta_title and meta_description. Decide it for each product by itself, from what there is to know about it and what its buyer has to compare:
- A simple product with few facts (an oil, a grease, a thinner, a tape) may need one or two short paragraphs, a handful of specifications and a few search words.
- A product with many features (a mobile, a laptop, a power tool, a machine) may need several paragraphs, 20, 40 or more specifications, for example display, processor, memory, storage, battery, cameras, ports, network, size, weight and what is in the box, and many search words.
Stop when the useful facts are used up. Do not stretch a small product, and do not leave facts out of a big one to keep it short. Do not give the products of this batch the same number of paragraphs, specifications or search words on purpose; when they come out alike, it must be because the products are alike.
title: Keep every word, number, size, code and colour of the title now. Only make it correct and clear: fix spelling and capitals, write short forms out (MTR = metre, LTR = litre), say what the numbers mean. Example: "Poly-Laminated Paper Sheet - 17X22 Non-Printed" becomes "Poly-Laminated Paper Sheet, 17 x 22 inch, Non-Printed". Add a unit such as inch, cm or mm only if our data, the maker's page or the normal trade size of exactly this product makes it certain. If not, leave the numbers as they are and say so in "doubts". Do not add the brand if it is not there now, and do not put search words into the title.
description: Plain paragraphs, from one short one to as many as the product needs. Take from this list only what matters for this product: what it is, what it is made of, where and how it is used, which size, grade or version this one is and who it suits, its main features, how it comes packed, what to check before ordering. General technical knowledge about this type of product is fine; do not turn it into a promise about this brand.
specifications: Every fact you can confirm, one per line, and only the kinds of facts that belong to this kind of product (viscosity for an oil, bore and width for a bearing, RAM and battery for a phone). List every one you find: 4 if only 4 are known, 45 if 45 are known. Never fill a line with a guess, "N/A" or "Standard", and never add a line only to make the list longer. "source" is the full address of the page that says it, or empty when it comes from our data.
keywords: All search words that should lead a buyer to exactly this product, few or many: type of product, other names for it, use, grade, size, Indian trade names and common spellings. Example: a rust preventive oil such as Zerust Axxanol 33 should also be found with "rust preventive oil", "anti rust oil", "rust protection oil" and "corrosion preventive oil". Test every word: would a buyer who types it be happy to see this product? If not, leave it out. No other brand names, and no very wide words such as "oil" or "industrial product".
meta_title: at most 60 characters, starts with what a buyer types, ends with | BBM.
meta_description: 120 to 155 characters, what it is and the most important detail, and that wholesale price and minimum order are on BBM.

STEP 3. HOW IT SHOULD READ
Write like someone in the trade explaining the product to a customer. Simple Indian English. Mix short and longer sentences. Start every description differently and let the product decide what comes first: for one it is the size, for another the use.
No advertising words (best, premium, high-quality, leading, trusted, ideal solution), no "Whether you are", "designed to ensure", "in today's", no sentence that would fit any product. No prices, stock, delivery time, phone numbers, reviews or ratings. Do not say genuine, original or authorised.
When two products differ only in size, give each its own text: say what this size is used for and lead with that. Never the same paragraph with another number.

STEP 4. PLACE IN THE CATEGORY TREE
These places exist (category, then subcategory: product types):
${treeText(tree)}
Use an existing place whenever the product fits, and copy the names exactly. The same kind of product always goes to the same product type, whatever its brand, model, size or price: every smartphone to one type, never one under "Electronics" and the next under "Smartphones". Products in this batch that are the same kind must get the same place.
Only if nothing fits, name a new one. A product type is a kind of product in the singular ("Rust preventive oil"), without brand, model or size, and wide enough for similar products that come later. Prefer a new product type in an existing subcategory to a new subcategory, and that to a new category.
${examples.length ? `\nALREADY PUBLISHED, for the same style of title:\n${examples.map((e) => `- ${e}`).join("\n")}\n` : ""}
THE PRODUCTS
${blocks.join("\n\n")}

STEP 5. ANSWER
Reply with only this JSON, nothing before or after it, one entry for each of the ${products.length} products, in the same order. Copy "id" and "was" exactly. Plain text in the values: no links except in "source", no citations, no markdown.
{ "products": [ {
  "id": "the id of the product",
  "was": "the title now, copied",
  "title": "",
  "description": ["first paragraph", "next paragraph"],
  "specifications": [{ "name": "Size", "value": "17 x 22 inch", "source": "" }],
  "model_no": "only if certain, or empty", "grade": "only if certain, or empty", "manufacturer": "only if certain, or empty",
  "keywords": ["", ""],
  "meta_title": "", "meta_description": "",
  "category": { "category": "", "subcategory": "", "type": "" },
  "why": { "title": "what was unclear or wrong before, and what the change does for buyers and Google", "description": "", "specifications": "", "keywords": "", "google": "", "category": "why it stays or moves" },
  "doubts": ["anything a person should check on the real product; empty list if nothing"]
} ] }
In "why" write one or two honest sentences per field. If what is there now is already good, keep it and say so. Never promise a ranking.`;
}

/* ───────────── shape for the AI on our server ───────────── */

const str = { type: "string" };
const obj = (properties) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const arr = (items) => ({ type: "array", items });
export const BATCH_SCHEMA = obj({
    products: arr(obj({
        id: str, was: str, title: str, description: arr(str), specifications: arr(obj({ name: str, value: str, source: str })),
        model_no: str, grade: str, manufacturer: str, keywords: arr(str), meta_title: str, meta_description: str,
        category: obj({ category: str, subcategory: str, type: str }),
        why: obj(Object.fromEntries(FIELDS.map((f) => [f, str]))), doubts: arr(str),
    })),
});
