// services/brandContent.service.js
//
// The text about a brand on its public page (/brand/<name>). Written on the admin page "Brand Content":
// generated here, or by pasting the prompt into any AI chat and pasting the answer back.
// Both ways use the same prompt and go through the same checks, and nothing is public until an admin publishes it.
//
// Table: sql/seo_brand_content.sql. Until that has run, brand pages simply show no brand text.
import OpenAI from "openai";
import { supabaseAdmin as db } from "../config/supabase.js";
import { brandPath, forgetListPage, getMarketSummary, loadFeed } from "./listPage.service.js";
import { brandLabel, productLabel } from "./productSeo.js";

const TABLE = "seo_brand_content";
const MODEL = "gpt-5.6-luna";
const GENERATE_MS = 170_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
export const brandKey = (name) => String(name || "").trim().toLowerCase();
const isMissingTable = (e) => e?.code === "PGRST205" || e?.code === "42P01";

/* ───────────── the text: shape, cleaning, checks ───────────── */

export const LIMITS = {
    display_name: 40, meta_title: 60, meta_description: 160, intro: 900, website: 200,
    heading: 80, text: 900, q: 140, a: 500, label: 40, value: 140, source: 300,
    sections: 5, facts: 8, faqs: 6,
};

// Plain text only: AI answers often carry links, citations and markdown.
export function plain(v) {
    return String(v ?? "")
        .replace(/<[^>]*>/g, "")
        .replace(/\s*\(\s*\[[^\]]*\]\([^)]*\)\s*\)/g, "")
        .replace(/\[([^\]]*)\]\((?:https?:)[^)]*\)/g, "$1")
        .replace(/【[^】]*】|\uE200[^\uE201]*\uE201/g, "")
        .replace(/\*\*|__|^#+\s*|`/gm, "")
        .replace(/[\u200B-\u200F\u2060\uFEFF]/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

export function httpsUrl(v) {
    try {
        const u = new URL(String(v || "").trim());
        if (u.protocol !== "https:" && u.protocol !== "http:") return "";
        for (const k of [...u.searchParams.keys()]) if (/^utm_/.test(k)) u.searchParams.delete(k);
        return u.toString();
    } catch { return ""; }
}

const rows = (v, max, read) => (Array.isArray(v) ? v : []).filter((x) => x && typeof x === "object").map(read).filter((x) => Object.values(x).some(Boolean)).slice(0, max);

// Any input -> the exact shape we store. Unknown fields are dropped.
export function cleanContent(input) {
    const c = input && typeof input === "object" ? input : {};
    return {
        display_name: plain(c.display_name),
        meta_title: plain(c.meta_title),
        meta_description: plain(c.meta_description),
        intro: plain(c.intro),
        website: httpsUrl(c.website),
        sections: rows(c.sections, LIMITS.sections, (s) => ({ heading: plain(s.heading), text: plain(s.text) })),
        facts: rows(c.facts, LIMITS.facts, (f) => ({ label: plain(f.label), value: plain(f.value), source: httpsUrl(f.source) })),
        faqs: rows(c.faqs, LIMITS.faqs, (f) => ({ q: plain(f.q), a: plain(f.a) })),
    };
}

// Finds the JSON in a pasted answer, with or without ``` marks and text around it.
export function parseAnswer(text) {
    const raw = String(text || "").trim();
    const from = raw.indexOf("{");
    const to = raw.lastIndexOf("}");
    if (from < 0 || to <= from) throw httpError(422, "No answer found in that text. Copy the whole reply, including the first { and the last }.");
    const body = raw.slice(from, to + 1).replace(/\u00A0/g, " ");
    // Some chat apps turn the outer quotes into curly ones when copying.
    for (const attempt of [body, body.replace(/,\s*([}\]])/g, "$1"), body.replace(/[\u201C\u201D]/g, '"').replace(/,\s*([}\]])/g, "$1")]) {
        try { return JSON.parse(attempt); } catch { /* try the next repair */ }
    }
    throw httpError(422, "That answer is cut off or damaged. Copy the whole reply again, or ask the AI to send only the JSON.");
}

export const FILLER = /\b(best|leading|no\.? ?1|number one|world[- ]class|renowned|unmatched|unparalleled|top[- ]quality|premium[- ]quality|high[- ]quality|superior|cutting[- ]edge|state[- ]of[- ]the[- ]art|one[- ]stop|trusted|reliable partner|seamless|elevate|unlock|look no further|wide range)\b/i;
export const RELATION = /\b(authori[sz]ed|official (?:dealer|distributor|partner|seller|store)|exclusive|genuine|100% original)\b/i;
export const CONTACT = /(₹|\bRs\.? ?\d|\bINR\b|[\w.]+@[\w-]+\.\w+|\b[6-9]\d{9}\b)/;
const digits = (s) => String(s).match(/\d+(?:[.,]\d+)*/g) || [];

// Brand pages that differ only in the name are what Google calls scaled or duplicate content. So every text is
// compared with all other brands. Brand names and numbers are taken out first: swapping those does not make it new.
const RUN = 4;           // words in a row that count as copied
const COPY_WARN = 0.12;  // share of the text also found in ONE other brand
const COPY_STOP = 0.3;

function wordRuns(c, names) {
    const own = names.map((n) => n.toLowerCase()).filter(Boolean);
    const runs = new Set();
    const parts = [c.intro, ...c.sections.flatMap((s) => [s.heading, s.text]), ...c.faqs.flatMap((f) => [f.q, f.a])];
    for (const part of parts) {
        let t = ` ${String(part || "").toLowerCase()} `;
        for (const n of own) t = t.replaceAll(n, " # ");
        const w = t.replace(/\d+/g, " ").match(/[a-z#]+/g) || [];
        for (let i = 0; i + RUN <= w.length; i++) runs.add(w.slice(i, i + RUN).join(" "));
    }
    return runs;
}

const bare = (text, name) => text.toLowerCase().replaceAll(String(name || "").toLowerCase(), "").replace(/[^a-z ]/g, "").replace(/\s+/g, " ").trim();

// others: [{ name, content }]
export function compareWithOthers(c, name, others) {
    const errors = [];
    const warnings = [];
    const mine = wordRuns(c, [name]);
    for (const o of mine.size ? others : []) {
        const theirs = wordRuns(o.content, [o.name]);
        const share = [...mine].filter((r) => theirs.has(r)).length / mine.size;
        const text = `${Math.round(share * 100)}% of this text is the same as on the ${o.name} page`;
        if (share >= COPY_STOP) errors.push(`${text}. Google can ignore pages like that. Write about what is special to ${name}.`);
        else if (share >= COPY_WARN) warnings.push(`${text}. Say it in another way, or replace it with something only true for ${name}.`);
        const titles = new Set([...o.content.sections.map((s) => s.heading), ...o.content.faqs.map((f) => f.q)].map((t) => bare(t, o.name)));
        for (const t of [...c.sections.map((s) => s.heading), ...c.faqs.map((f) => f.q)]) {
            if (bare(t, name) && titles.has(bare(t, name))) warnings.push(`"${t}" is also used for ${o.name}. Use a heading or question that fits only ${name}.`);
        }
    }
    return { errors, warnings };
}

// errors stop publishing, warnings ask the admin to look. `known`: text the numbers may come from.
export function checkContent(c, { name, known = "", visited = null } = {}) {
    const errors = [];
    const warnings = [];
    const label = c.display_name || name || "";
    const all = [
        ["Google title", c.meta_title], ["Google description", c.meta_description], ["Introduction", c.intro],
        ...c.sections.flatMap((s, i) => [[`Section ${i + 1}`, `${s.heading}. ${s.text}`]]),
        ...c.faqs.map((f, i) => [`Question ${i + 1}`, `${f.q} ${f.a}`]),
    ].filter(([, t]) => t);

    if (!c.intro) errors.push("Write an introduction.");
    if (!c.display_name) errors.push("Fill in the brand name as it should be shown.");
    else if (brandKey(c.display_name) !== brandKey(name)) errors.push(`The brand name must stay "${name}". Only capital letters may change.`);
    if (!c.meta_title) errors.push("Fill in the Google title.");
    if (!c.meta_description) errors.push("Fill in the Google description.");
    const tooLong = (what, v, max) => { if (v.length > max) errors.push(`${what} is too long: ${v.length} characters, at most ${max}.`); };
    tooLong("Google title", c.meta_title, LIMITS.meta_title);
    tooLong("Google description", c.meta_description, LIMITS.meta_description);
    tooLong("Introduction", c.intro, LIMITS.intro);
    c.sections.forEach((s, i) => {
        if (!s.heading || !s.text) errors.push(`Section ${i + 1} needs a heading and a text.`);
        tooLong(`Heading of section ${i + 1}`, s.heading, LIMITS.heading);
        tooLong(`Section ${i + 1}`, s.text, LIMITS.text);
    });
    c.faqs.forEach((f, i) => {
        if (!f.q || !f.a) errors.push(`Question ${i + 1} needs a question and an answer.`);
        tooLong(`Question ${i + 1}`, f.q, LIMITS.q);
        tooLong(`Answer ${i + 1}`, f.a, LIMITS.a);
    });
    c.facts.forEach((f, i) => {
        if (!f.label || !f.value) errors.push(`Fact ${i + 1} needs a name and a value.`);
        tooLong(`Name of fact ${i + 1}`, f.label, LIMITS.label);
        tooLong(`Fact ${i + 1}`, f.value, LIMITS.value);
        if (f.label && !f.source) warnings.push(`Fact "${f.label}" has no source. Keep it only if you know it is right.`);
        else if (visited?.length && f.source && !visited.includes(host(f.source))) warnings.push(`Fact "${f.label}": the AI did not open the page it names as source. Open the link and check it.`);
    });

    const words = c.intro.split(" ").filter(Boolean).length;
    if (c.intro && words < 35) warnings.push(`The introduction is short (${words} words). 50 to 110 words works best.`);
    if (label && c.meta_title && !c.meta_title.toLowerCase().includes(label.toLowerCase())) warnings.push("The Google title does not contain the brand name.");
    if (c.meta_description && c.meta_description.length < 80) warnings.push("The Google description is short. Aim for 120 to 155 characters.");

    const sourced = c.facts.filter((f) => f.source).map((f) => f.value).join(" ");
    const allowed = new Set(digits(`${known} ${sourced} ${name}`));
    for (const [where, text] of all) {
        const praise = text.match(FILLER);
        if (praise) warnings.push(`${where}: "${praise[0]}" is advertising, not a fact.`);
        const relation = text.match(RELATION);
        if (relation) warnings.push(`${where}: "${relation[0]}" is only allowed if you have it in writing from the brand.`);
        if (CONTACT.test(text)) warnings.push(`${where}: contains a price or contact detail. These change, so leave them out.`);
        const unknown = [...new Set(digits(text))].filter((n) => !allowed.has(n));
        if (known && unknown.length) warnings.push(`${where}: ${unknown.slice(0, 15).join(", ")} not found in your products or in a fact with a source. Check it.`);
    }
    return { errors, warnings };
}

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

/* ───────────── what we really sell of a brand ───────────── */

const PROMPT_NAMES = 80;

// Every product name of the brand. The database gives at most 1000 rows per call, and a brand can have more:
// with only the first part, correct numbers from the rest were reported as "not found in your products".
const NAMES_PAGE = 1000;
async function productNames(brandName) {
    const like = brandName.replace(/[\\%_]/g, "\\$&");
    const out = [];
    for (;;) {
        const { data, error } = await db.from("hs_generic_product_brands").select("name, brand_name")
            .ilike("brand_name", like).eq("review_status", "approved").is("deleted_at", null)
            .order("name").order("id").range(out.length, out.length + NAMES_PAGE - 1);
        if (error) throw error;
        out.push(...data);
        if (data.length < NAMES_PAGE) return out;
    }
}

async function brandFacts(brand) {
    const [{ items }, data] = await Promise.all([loadFeed({ brand: brand.brand_name }), productNames(brand.brand_name)]);

    const families = items.filter((i) => i.row_type === "group").map((i) => ({ name: i.name, count: Number(i.variant_count) || 0 }));
    const categories = [...new Set(items.map((i) => [i.category_name, i.subcategory_name].filter(Boolean).join(" > ")).filter(Boolean))];
    const singles = items.filter((i) => i.row_type !== "group").map((i) => productLabel(i));
    const every = [...new Set([...singles, ...data.map((p) => productLabel(p))])];
    // A big brand gets an even spread instead of only names starting with A.
    const step = Math.max(1, every.length / PROMPT_NAMES);
    const names = Array.from({ length: Math.min(every.length, PROMPT_NAMES) }, (_, i) => every[Math.floor(i * step)]);
    return { categories, families, names, known: [...every, ...families.map((f) => f.name), ...data.map((p) => p.name)].join(" ") };
}

export function buildPrompt({ label, facts, others = [] }) {
    const taken = others.slice(0, 12).map((o) => `- ${[o.content.intro.split(/(?<=[.?!])\s/)[0], ...o.content.sections.map((s) => s.heading), ...o.content.faqs.map((f) => f.q)].join(" | ")}`);
    const { categories, families, names } = facts;
    return `Write the brand information for "${label}" on BBM (www.bbm.business), a B2B wholesale marketplace in India. Readers are business buyers such as workshops, factories, dealers and resellers.

STEP 1. RESEARCH
Search the web for the brand "${label}" that makes the products listed below. First look for the brand's or manufacturer's own website. Other companies may have a similar name: use a page only if its products clearly match the list.
If you cannot confirm something, leave it out. Finding nothing is a normal result: then write only from the product list and leave "facts" empty.

STEP 2. WHAT WE SELL (this list is correct, the products are listed on BBM)
${categories.length ? `Categories:\n${categories.map((c) => `- ${c}`).join("\n")}\n` : ""}${families.length ? `Product families:\n${families.map((f) => `- ${f.name}`).join("\n")}\n` : ""}Products${names.length >= PROMPT_NAMES ? " (a sample)" : ""}:
${names.map((n) => `- ${n}`).join("\n")}

STEP 3. RULES
- Facts only. Every number, grade, standard, pack size, vehicle or approval must come from the product list, or from a page you opened and name as "source".
- Explaining what a type of product is used for is fine when it is general, well-known technical knowledge (for example what VCI packaging does). Do not turn it into a promise about this brand's product.
- Do not say BBM or a seller is an authorised, official or exclusive dealer. Do not say products are genuine or original.
- No prices, discounts, stock, delivery times, number of products, phone numbers or emails. These change.
- No advertising words: best, leading, trusted, premium, high-quality, world-class, wide range, one-stop.
- Simple, clear Indian English in short sentences. No repeated sentences. Use the brand name naturally, not in every sentence.
- Use the search words a buyer would type (product type, grade, size, use) where they fit naturally.
- This page must not read like a template. If another brand name could be put in and a sentence would still be true, rewrite it or leave it out. Build the text around what is special in THIS product list: its exact types, grades, sizes, codes and the job they do.
- Choose the headings, their order and the questions from this brand's products. Do not start with "${label} is a brand". Shorter and specific is better than long and general.
- Plain text inside the values: no links, no citations, no markdown.

${taken.length ? `ALREADY USED ON OTHER BRAND PAGES. Do not reuse these openings, headings or questions, also not reworded:\n${taken.join("\n")}\n\n` : ""}STEP 4. ANSWER
Reply with only this JSON, nothing before or after it:
{
  "display_name": "${label}",
  "meta_title": "at most 58 characters, starts with the brand name, says what the products are, ends with | BBM",
  "meta_description": "120 to 155 characters: which products, for whom, and that buyers can compare wholesale prices and minimum order quantity on BBM",
  "intro": "50 to 110 words. Open with the most useful or most unusual thing about these products for a buyer, then what is available and who needs it",
  "website": "the brand's own website, or an empty string",
  "sections": [{ "heading": "specific to these products", "text": "40 to 110 words" }],
  "facts": [{ "label": "for example Manufacturer, Country, Founded", "value": "short", "source": "full https address of the page that says so" }],
  "faqs": [{ "q": "a question a buyer really asks before ordering", "a": "20 to 60 words, answered from the product list or a source" }]
}
Use 1 to 3 sections, 0 to 6 facts and 2 to 4 faqs: only as many as you have something real to say. If the brand has only one or two products, use 1 section and 2 faqs.
In "display_name" only correct the capital letters. Check the character limits before you answer.`;
}

/* ───────────── AI ───────────── */

const str = { type: "string" };
const listOf = (...keys) => ({
    type: "array",
    items: { type: "object", properties: Object.fromEntries(keys.map((k) => [k, str])), required: keys, additionalProperties: false },
});
const SCHEMA_PROPS = {
    display_name: str, meta_title: str, meta_description: str, intro: str, website: str,
    sections: listOf("heading", "text"), facts: listOf("label", "value", "source"), faqs: listOf("q", "a"),
};
const SCHEMA = { type: "object", properties: SCHEMA_PROPS, required: Object.keys(SCHEMA_PROPS), additionalProperties: false };

let client = null;
const running = new Map(); // one generation per brand at a time, so a double click is not paid twice

export async function askAi(prompt, { name = "brand_content", schema = SCHEMA } = {}) {
    if (!process.env.OPENAI_API_KEY) throw httpError(409, "AI is not connected on the server. Use Copy prompt instead.");
    client ??= new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
    let res;
    try {
        res = await client.responses.create({
            model: MODEL,
            reasoning: { effort: "medium" },
            tools: [{ type: "web_search" }],
            include: ["web_search_call.action.sources"],
            input: prompt,
            text: { format: { type: "json_schema", name, schema, strict: true } },
        }, { timeout: GENERATE_MS, maxRetries: 0 });
    } catch (e) {
        console.error("[brandContent] generate:", e?.status || "", e?.message);
        if (e?.status === 429) throw httpError(503, "The AI account is out of credit or busy. Try again later, or use Copy prompt.");
        throw httpError(502, "The AI did not answer in time. Try again, or use Copy prompt.");
    }
    const visited = [...new Set((res.output || []).flatMap((o) => [
        ...(o.action?.sources || []).map((s) => s.url), o.action?.url,
        ...(o.content || []).flatMap((c) => (c.annotations || []).map((a) => a.url)),
    ]).map(host).filter(Boolean))];
    return { answer: parseAnswer(res.output_text), visited, text: res.output_text };
}

export async function generateContent(key) {
    if (running.has(key)) throw httpError(409, "This brand is being generated already. Please wait a moment.");
    const job = (async () => {
        const brand = await findBrand(key);
        const [facts, others] = await Promise.all([brandFacts(brand), otherTexts(key)]);
        const { answer, visited } = await askAi(buildPrompt({ label: brand.label, facts, others }));
        const content = cleanContent(answer);
        if (brandKey(content.display_name) !== key) content.display_name = brand.label;
        return { content, ...checkAll(content, brand.label, facts, others, visited) };
    })();
    running.set(key, job);
    try { return await job; } finally { running.delete(key); }
}

/* ───────────── admin: read and save ───────────── */

async function allBrands() {
    const { brands } = await getMarketSummary();
    return brands.map((b) => ({ ...b, key: brandKey(b.brand_name), label: brandLabel(b.brand_name) })).filter((b) => brandPath(b.brand_name));
}

async function findBrand(key) {
    const hit = (await allBrands()).find((b) => b.key === key);
    if (!hit) throw httpError(404, "This brand has no live products on BBM.");
    return hit;
}

async function readRow(key) {
    const { data, error } = await db.from(TABLE).select("*").eq("brand_key", key).maybeSingle();
    if (error) throw error;
    return data;
}

// The texts of all other brands, for comparing.
async function otherTexts(key) {
    const { data, error } = await db.from(TABLE).select("brand_key, live, draft").order("updated_at", { ascending: false }).limit(300);
    if (error) throw error;
    return data.filter((r) => r.brand_key !== key && (r.live || r.draft)).map((r) => {
        const content = cleanContent(r.live || r.draft);
        return { name: content.display_name || r.brand_key, content };
    });
}

function checkAll(content, name, facts, others, visited = null) {
    const a = checkContent(content, { name, known: facts.known, visited });
    const b = compareWithOthers(content, name, others);
    return { errors: [...a.errors, ...b.errors], warnings: [...b.warnings, ...a.warnings] };
}

const statusOf = (row) => (!row || (!row.live && !row.draft) ? "empty" : !row.live ? "draft" : row.draft ? "changed" : "live");

export async function listBrands() {
    const [brands, saved] = await Promise.all([allBrands(), db.from(TABLE).select("brand_key, live, draft, updated_at, updated_by, published_at")]);
    if (saved.error) throw saved.error;
    const byKey = new Map(saved.data.map((r) => [r.brand_key, r]));
    const items = brands.map((b) => {
        const row = byKey.get(b.key);
        return {
            key: b.key, name: row?.live?.display_name || row?.draft?.display_name || b.label, image: b.brand_image, products: b.item_count,
            path: brandPath(b.brand_name), status: statusOf(row), updatedAt: row?.updated_at || null, updatedBy: row?.updated_by || null,
        };
    });
    return { items, aiReady: Boolean(process.env.OPENAI_API_KEY) };
}

export async function getBrandContent(key) {
    const brand = await findBrand(key);
    const [row, facts, others] = await Promise.all([readRow(key), brandFacts(brand), otherTexts(key)]);
    const content = row?.draft || row?.live || null;
    return {
        brand: { key, name: brand.label, image: brand.brand_image, products: brand.item_count, path: brandPath(brand.brand_name) },
        status: statusOf(row), content, publishedAt: row?.published_at || null, updatedAt: row?.updated_at || null, updatedBy: row?.updated_by || null,
        prompt: buildPrompt({ label: brand.label, facts, others }),
        ...(content ? checkAll(content, brand.label, facts, others) : { errors: [], warnings: [] }),
    };
}

// `text`: a pasted AI answer. `content`: the form.
export async function checkInput(key, { text, content }) {
    const brand = await findBrand(key);
    const [facts, others] = await Promise.all([brandFacts(brand), otherTexts(key)]);
    const clean = cleanContent(text != null ? parseAnswer(text) : content);
    // An answer for another brand must never be saved under this one.
    if (text != null && clean.display_name && brandKey(clean.display_name) !== key) {
        throw httpError(422, `This answer is about "${clean.display_name}", but you have ${brand.label} open.`);
    }
    return { content: clean, ...checkAll(clean, brand.label, facts, others) };
}

export async function saveContent(key, { content, publish }, actor) {
    const { content: clean, errors, warnings } = await checkInput(key, { content });
    if (publish && errors.length) throw httpError(422, errors.join(" "));
    const before = await readRow(key);
    const now = new Date().toISOString();
    const { error } = await db.from(TABLE).upsert({
        brand_key: key,
        draft: publish ? null : clean,
        ...(publish && { live: clean, published_at: now }),
        updated_by: actor, updated_at: now,
    }, { onConflict: "brand_key" });
    if (error) throw error;
    if (publish) refreshPage(key);
    return { status: publish ? "live" : before?.live ? "changed" : "draft", content: clean, errors, warnings, before: before?.live || null };
}

// Off the public page; the text stays here as a draft.
export async function unpublishContent(key, actor) {
    const row = await readRow(key);
    if (!row?.live) throw httpError(409, "This brand text is not live.");
    const { error } = await db.from(TABLE)
        .update({ live: null, draft: row.draft || row.live, published_at: null, updated_by: actor, updated_at: new Date().toISOString() })
        .eq("brand_key", key);
    if (error) throw error;
    refreshPage(key);
    return { status: "draft", before: row.live };
}

function refreshPage(key) {
    liveCache.delete(key);
    forgetListPage(`/brand/${key}`);
}

/* ───────────── public page ───────────── */

const LIVE_MS = 60_000;
const LIVE_MAX = 500;
const liveCache = new Map(); // key -> { t, value }

// The published text, or null. Never throws: without it the page is what it was before.
export async function getLiveContent(name) {
    const key = brandKey(name);
    const hit = liveCache.get(key);
    if (hit && Date.now() - hit.t < LIVE_MS) return hit.value;
    const { data, error } = await db.from(TABLE).select("live").eq("brand_key", key).maybeSingle();
    if (error) {
        if (!isMissingTable(error)) console.error("[brandContent] read:", error.message);
        return hit?.value || null;
    }
    const value = data?.live || null;
    liveCache.delete(key);
    liveCache.set(key, { t: Date.now(), value });
    if (liveCache.size > LIVE_MAX) liveCache.delete(liveCache.keys().next().value);
    return value;
}

// What a visitor's browser gets: no sources, no Google texts.
export async function getPublicBrand(name) {
    const live = await getLiveContent(name);
    return {
        label: live?.display_name || brandLabel(name),
        content: live && {
            intro: live.intro, website: live.website, sections: live.sections, faqs: live.faqs,
            facts: live.facts.map(({ label, value }) => ({ label, value })),
        },
    };
}
