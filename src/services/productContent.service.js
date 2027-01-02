// src/services/productContent.service.js
//
// Admin page "Product SEO": titles, descriptions, specifications, search words, Google texts and the place in the
// category tree, filled in batches. The AI only suggests. An admin reviews, corrects and publishes, and every batch can
// be undone and redone. Tables and functions: sql/seo_product_content.sql. Rules and prompt: productRules.js.
import { supabaseAdmin as db } from "../config/supabase.js";
import { askAi } from "./brandContent.service.js";
import { forgetCatalogIndex, getCatalogIndex } from "./catalogIndex.service.js";
import { forgetProductPages } from "./productPage.service.js";
import {
    BATCH_SCHEMA, buildBatchPrompt, checkProduct, cleanProduct, cleanWhy, FIELDS, parseBatch, resolvePath, shortId, tokens, withSlugs,
} from "./productRules.js";
import { buildProductSeo } from "./productSeo.js";
import { fetchAll, SITE } from "./seo.service.js";
import { forgetIndexState, getState, releaseProducts } from "./seoIndex.service.js";
import { isConnected, listSitemaps, searchNumbers, siteName } from "./searchConsole.service.js";

const TABLE = "seo_product_content";
export const MAX_BATCH = 20;
export const MAX_GENERATE = 3;
const PAGE_SIZE = 25;
const DAY = 86_400_000;

const httpError = (status, message) => Object.assign(new Error(message), { status });
const brandKey = (b) => String(b || "").trim().toLowerCase();

async function index(opts) {
    const idx = await getCatalogIndex(opts);
    if (!idx.ready) throw Object.assign(new Error("tables missing"), { code: "PGRST205" });
    return idx;
}

/* ───────────── list ───────────── */

const statusOf = (i) => (i.draftedAt ? "draft" : i.live ? "live" : "todo");

export async function listProducts({ view = "todo", q = "", brand = "", type = "", onlyLive = true, page = 1 }) {
    const [idx, state] = await Promise.all([index({ fresh: page === 1 && !q }), getState()]);
    const selling = new Map(state.items.map((i) => [i.id, i]));
    const words = tokens(q);
    const base = idx.items.map((i) => ({ ...i, status: statusOf(i), sellable: Boolean(selling.get(i.id)?.live), google: selling.get(i.id)?.status || "queued" }))
        .filter((i) => !onlyLive || i.sellable || i.status !== "todo");
    const count = (k) => base.filter((i) => i.status === k).length;
    const typeName = (i) => (i.path ? `${i.path.category} > ${i.path.subcategory} > ${i.path.type}` : "Not placed yet");

    const list = base.filter((i) => (view === "all" || i.status === view)
        && (!brand || brandKey(i.brand) === brand) && (!type || (type === "none" ? !i.typeId : i.typeId === type))
        && words.every((w) => tokens(`${i.name} ${i.brand} ${i.slug}`).some((t) => t.startsWith(w))));
    // Same kind of product next to each other: a batch then gets the same style and the same place.
    list.sort((a, b) => typeName(a).localeCompare(typeName(b)) || brandKey(a.brand).localeCompare(brandKey(b.brand)) || a.name.localeCompare(b.name, "en", { numeric: true }));

    const tally = (key, label) => {
        const m = new Map();
        for (const i of base.filter((x) => view === "all" || x.status === view)) { const k = key(i); const e = m.get(k) || { key: k, name: label(i), count: 0 }; e.count++; m.set(k, e); }
        return [...m.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    };
    const pages = Math.max(Math.ceil(list.length / PAGE_SIZE), 1);
    const p = Math.min(Math.max(Number(page) || 1, 1), pages);
    return {
        counts: { todo: count("todo"), draft: count("draft"), live: count("live"), all: base.length },
        brands: tally((i) => brandKey(i.brand), (i) => i.brand?.trim() || "No brand"),
        types: tally((i) => i.typeId || "none", typeName),
        total: list.length, page: p, pages,
        items: list.slice((p - 1) * PAGE_SIZE, p * PAGE_SIZE).map(({ id, name, brand: b, image, path, status, sellable, google, publishedAt, slug }) =>
            ({ id, name, brand: b, image, path, status, sellable, google, publishedAt, url: `${SITE}/${slug}` })),
        ids: list.slice(0, 200).map((i) => i.id), // for "choose the next 10"
        maxBatch: MAX_BATCH, maxGenerate: MAX_GENERATE, aiReady: Boolean(process.env.OPENAI_API_KEY), googleConnected: isConnected(),
    };
}

/* ───────────── everything our own records say about a product ───────────── */

const specsOf = (v) => (Array.isArray(v) ? v : []).map((s) => ({ name: String(s?.key ?? s?.name ?? s?.label ?? "").trim(), value: String(s?.value ?? "").trim() })).filter((s) => s.name && s.value);

async function loadFacts(ids) {
    const [products, listings, states] = await Promise.all([
        db.from("hs_generic_product_brands").select("id, name, brand_name, unit, pack_size, units_per_master_pack, manufacturing_details").in("id", ids),
        db.from("seller_product_submissions")
            .select("generic_product_brand_id, product_name, manufacturer, model_no, grade_variant, specifications, unit, pack_size, units_per_master_pack, packaging_type, hsn_code, warranty")
            .in("generic_product_brand_id", ids).eq("review_status", "approved").is("deleted_at", null).limit(500),
        db.rpc("seo_product_states", { p_ids: ids }),
    ]);
    for (const r of [products, listings, states]) if (r.error) throw r.error;
    const out = new Map();
    for (const p of products.data) {
        const state = states.data[p.id];
        if (!state) continue;
        const own = listings.data.filter((l) => l.generic_product_brand_id === p.id);
        const each = (label, pick) => { const v = [...new Set(own.map(pick).map((x) => String(x ?? "").trim()).filter(Boolean))]; return v.length ? `${label}: ${v.slice(0, 4).join(" / ")}` : ""; };
        const pack = own.find((l) => l.pack_size > 0) || p;
        const unit = own.find((l) => l.unit)?.unit || p.unit;
        const facts = [
            unit && Number(pack.pack_size) > 0 ? `pack: ${Number(pack.pack_size)} ${unit} per pack${Number(pack.units_per_master_pack) > 1 ? `, ${Number(pack.units_per_master_pack)} packs per master pack` : ""}` : "",
            state.manufacturer ? `manufacturer: ${state.manufacturer}` : each("manufacturer", (l) => l.manufacturer),
            state.model_no ? `model no.: ${state.model_no}` : each("model no.", (l) => l.model_no),
            state.grade_variant ? `grade: ${state.grade_variant}` : each("grade", (l) => l.grade_variant),
            each("packaging", (l) => l.packaging_type), each("HSN code", (l) => l.hsn_code),
            p.manufacturing_details ? `making: ${p.manufacturing_details}` : "",
            ...[...new Set(own.flatMap((l) => specsOf(l.specifications)).map((s) => `${s.name}: ${s.value}`))].slice(0, 40).map((s) => `from the seller, ${s}`),
        ].filter(Boolean);
        const specifications = specsOf(state.specifications);
        out.set(p.id, {
            id: p.id, state, facts, specifications, description: state.description || "",
            known: [state.name, p.brand_name, ...facts, state.description, ...specifications.map((s) => `${s.name} ${s.value}`)].filter(Boolean).join(" . "),
        });
    }
    return out;
}

/* ───────────── prompt, pasted answer, AI on our server ───────────── */

async function promptFor(ids) {
    const idx = await index();
    const list = [...new Set(ids)].map((id) => idx.byId.get(id)).filter(Boolean);
    if (!list.length) throw httpError(400, "Choose at least one product.");
    if (list.length > MAX_BATCH) throw httpError(400, `At most ${MAX_BATCH} products at a time. With more, the answer gets shorter and weaker.`);
    const facts = await loadFacts(list.map((i) => i.id));
    const types = new Set(list.map((i) => i.typeId).filter(Boolean));
    const examples = idx.items.filter((i) => i.live && types.has(i.typeId)).slice(0, 5).map((i) => i.name);
    const products = list.filter((i) => facts.has(i.id)).map((i) => ({ ...i, ...facts.get(i.id) }));
    return { prompt: buildBatchPrompt({ products, tree: idx.tree, examples }), count: products.length };
}

export const getPrompt = (ids) => promptFor(ids);

// Takes the AI's reply (pasted, or from our server) and keeps every product in it as a suggestion to review.
export async function takeAnswer(text, actor) {
    const { products, cut } = parseBatch(text);
    const idx = await index({ fresh: true });
    const byShort = new Map();
    for (const i of idx.items) { const k = shortId(i.id); byShort.set(k, byShort.has(k) ? null : i); }

    const problems = [];
    const hits = new Map();
    for (const p of products.slice(0, 60)) {
        const item = byShort.get(shortId(String(p.id).toLowerCase())) || null;
        const was = String(p.was || "").trim();
        if (!item) { problems.push(`"${String(p.title || p.id).slice(0, 80)}": not one of our products.`); continue; }
        // The AI mixed up two products, or the title changed since the prompt was copied.
        if (tokens(was).join(" ") !== tokens(item.name).join(" ")) { problems.push(`"${item.name}": the answer was written for "${was.slice(0, 80) || "another product"}".`); continue; }
        hits.set(item.id, p);
    }
    if (!hits.size) throw httpError(422, problems.join(" ") || "No product in that answer.");

    const facts = await loadFacts([...hits.keys()]);
    const at = new Date().toISOString();
    const rows = [...hits].filter(([id]) => facts.has(id)).map(([id, p]) => {
        const content = cleanProduct(p);
        return {
            product_id: id, updated_by: actor, updated_at: at,
            draft: {
                at, by: actor, seen: facts.get(id).state, content, suggested: content, why: cleanWhy(p.why),
                doubts: (Array.isArray(p.doubts) ? p.doubts : []).map((d) => String(d).slice(0, 400)).filter(Boolean).slice(0, 10),
                use: Object.fromEntries(FIELDS.map((f) => [f, true])), newPlaceOk: false,
            },
        };
    });
    const { error } = await db.from(TABLE).upsert(rows, { onConflict: "product_id" });
    if (error) throw error;
    forgetCatalogIndex();
    return { saved: rows.length, ids: rows.map((r) => r.product_id), problems, cut };
}

const writing = new Set(); // a double click must not be paid twice
export async function generate(ids, actor) {
    const list = [...new Set(ids)];
    if (!list.length || list.length > MAX_GENERATE) throw httpError(400, `The server writes ${MAX_GENERATE} products at a time.`);
    if (list.some((id) => writing.has(id))) throw httpError(409, "These products are being written already. Please wait a moment.");
    list.forEach((id) => writing.add(id));
    try {
        const { prompt } = await promptFor(list);
        const { text } = await askAi(prompt, { name: "product_details", schema: BATCH_SCHEMA });
        return await takeAnswer(text, actor);
    } finally { list.forEach((id) => writing.delete(id)); }
}

/* ───────────── review ───────────── */

const now = (item, facts) => {
    const s = facts.state;
    const auto = buildProductSeo({ name: s.name, brand_name: item.brand });
    return {
        title: s.name, description: facts.description, specifications: facts.specifications,
        model_no: s.model_no || "", grade: s.grade_variant || "", manufacturer: s.manufacturer || "",
        keywords: s.seo?.keywords || [], meta_title: s.seo?.meta_title || auto.title, meta_description: s.seo?.meta_description || auto.description,
        category: item.path || { category: "", subcategory: "", type: "" },
    };
};

function review(item, facts, draft, idx, batch) {
    const path = resolvePath(draft.content.category, idx.tree);
    const others = [
        ...batch.filter((b) => b.id !== item.id),
        ...idx.items.filter((i) => i.id !== item.id && i.typeId === item.typeId && i.live?.description_copy).slice(0, 200).map((i) => ({ name: i.name, description: i.live.description_copy })),
    ];
    const checks = checkProduct(draft.content, {
        now: { name: facts.state.name, brand: item.brand, specifications: facts.specifications }, known: facts.known, others, path, use: draft.use,
        brands: [...new Set(idx.items.map((i) => brandKey(i.brand)).filter(Boolean))],
    });
    const isNew = Object.values(path.isNew).some(Boolean);
    if (isNew && draft.use.category !== false && !draft.newPlaceOk) checks.unshift({ level: "error", field: "category", text: "This adds a new place to the category tree. Tick “Add this new place” if that is right." });
    return { path: { category: path.category, subcategory: path.subcategory, type: path.type, isNew: path.isNew }, checks };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);

async function loadDrafts(ids) {
    const query = () => db.from(TABLE).select("product_id, draft, updated_at, updated_by").not("draft", "is", null).order("updated_at", { ascending: false }).order("product_id");
    const rows = ids ? await query().in("product_id", ids) : await query().limit(200);
    if (rows.error) throw rows.error;
    return rows.data;
}

export async function listDrafts(ids = null) {
    const idx = await index({ fresh: true });
    const rows = (await loadDrafts(ids)).filter((r) => idx.byId.has(r.product_id));
    const facts = new Map();
    for (let i = 0; i < rows.length; i += 50) for (const [k, v] of await loadFacts(rows.slice(i, i + 50).map((r) => r.product_id))) facts.set(k, v);
    const batch = rows.map((r) => ({ id: r.product_id, name: r.draft.content.title, description: r.draft.content.description }));
    return {
        items: rows.filter((r) => facts.has(r.product_id)).map((r) => {
            const item = idx.byId.get(r.product_id), f = facts.get(r.product_id);
            return {
                id: item.id, brand: item.brand, image: item.image, url: `${SITE}/${item.slug}`, at: r.draft.at, by: r.draft.by,
                now: now(item, f), content: r.draft.content, suggested: r.draft.suggested, why: r.draft.why, doubts: r.draft.doubts || [],
                use: r.draft.use, newPlaceOk: Boolean(r.draft.newPlaceOk), changedSince: !same(sorted(r.draft.seen), sorted(f.state)),
                ...review(item, f, r.draft, idx, batch),
            };
        }),
        tree: idx.tree.map(({ category, subcategory, type }) => ({ category, subcategory, type })),
    };
}

const readUse = (u) => Object.fromEntries(FIELDS.map((f) => [f, u?.[f] !== false]));

// Saves what the admin changed in the review. Without a suggestion yet, it starts from what is there now (writing by hand).
export async function saveDraft(id, { content, use, newPlaceOk }, actor) {
    const idx = await index();
    const item = idx.byId.get(id);
    if (!item) throw httpError(404, "Product not found.");
    const facts = (await loadFacts([id])).get(id);
    if (!facts) throw httpError(404, "Product not found.");
    const [row] = await loadDrafts([id]);
    const at = new Date().toISOString();
    const clean = content ? cleanProduct(content) : row?.draft.content || cleanProduct({ ...now(item, facts), category: item.path });
    const draft = {
        at: row?.draft.at || at, by: row?.draft.by || actor, suggested: row?.draft.suggested || clean, why: row?.draft.why || cleanWhy({}), doubts: row?.draft.doubts || [],
        seen: facts.state, content: clean, use: readUse(use || row?.draft.use), newPlaceOk: Boolean(newPlaceOk ?? row?.draft.newPlaceOk),
    };
    const { error } = await db.from(TABLE).upsert({ product_id: id, draft, updated_by: actor, updated_at: at }, { onConflict: "product_id" });
    if (error) throw error;
    if (!row) forgetCatalogIndex();
    return { item: (await listDrafts([id])).items[0] };
}

export async function discardDrafts(ids) {
    const { data, error } = await db.from(TABLE).update({ draft: null, updated_at: new Date().toISOString() }).in("product_id", ids).not("draft", "is", null).select("product_id");
    if (error) throw error;
    forgetCatalogIndex();
    return { discarded: data.length };
}

/* ───────────── publish, undo, redo ───────────── */

async function refresh(ids) {
    const idx = await getCatalogIndex();
    forgetProductPages(ids.flatMap((id) => [id, idx.byId.get(id)?.slug]).filter(Boolean));
    forgetCatalogIndex();
    forgetIndexState();
}

const named = (list, idx) => list.map((s) => ({ ...s, name: idx.byId.get(s.id)?.name || s.id }));

export async function publish(ids, { release = false }, actor) {
    const idx = await index({ fresh: true });
    const rows = await loadDrafts(ids);
    if (!rows.length) throw httpError(409, "Nothing to publish. Refresh the page.");
    const view = new Map((await listDrafts(ids)).items.map((i) => [i.id, i]));
    const items = [];
    const skipped = [];
    for (const r of rows) {
        const v = view.get(r.product_id);
        if (!v) continue;
        const errors = v.checks.filter((c) => c.level === "error");
        if (v.changedSince) { skipped.push({ id: v.id, reason: "This product was changed after the suggestion was made. Open it and check again." }); continue; }
        if (errors.length) { skipped.push({ id: v.id, reason: errors.map((e) => e.text).join(" ") }); continue; }
        const { content: c, use, seen } = r.draft;
        if (!FIELDS.some((f) => use[f])) { skipped.push({ id: v.id, reason: "No part is ticked." }); continue; }
        const set = {
            ...(use.title && { name: c.title }),
            ...(use.description && { description: c.description }),
            ...(use.specifications && {
                specifications: c.specifications.map((s) => ({ key: s.name, value: s.value })),
                ...(c.model_no && { model_no: c.model_no }), ...(c.grade && { grade_variant: c.grade }), ...(c.manufacturer && { manufacturer: c.manufacturer }),
            }),
            // Google's texts and the search words are kept together, next to the product.
            seo: {
                ...(seen.seo || {}),
                ...(use.keywords && { keywords: c.keywords }),
                ...(use.google && { meta_title: c.meta_title, meta_description: c.meta_description }),
                description_copy: use.description ? c.description : seen.description || "",
            },
        };
        const moves = use.category && !same([v.path.category, v.path.subcategory, v.path.type], [v.now.category.category, v.now.category.subcategory, v.now.category.type]);
        items.push({ id: v.id, seen, set, ...(moves && { path: withSlugs(v.path) }) });
    }
    if (!items.length) return { batch: null, published: 0, skipped: named(skipped, idx), release: null };

    const { data, error } = await db.rpc("seo_products_publish", { p_items: items, p_actor: actor });
    if (error) throw error;
    await refresh(data.done);

    let opened = null;
    if (release && data.done.length) {
        try { opened = await releaseProducts(data.done, actor); } catch (e) { if (!e.status) throw e; opened = { released: 0, message: e.message }; }
    }
    return { batch: data.batch, published: data.done.length, ids: data.done, skipped: named([...skipped, ...data.skipped], idx), release: opened };
}

export async function undoBatch(batch, { redo = false, product = null }, actor) {
    const idx = await index();
    const { data, error } = await db.rpc("seo_products_undo", { p_batch: batch, p_undo: !redo, p_product: product, p_actor: actor });
    if (error) throw error;
    if (data.missing) throw httpError(404, "This batch does not exist.");
    await refresh(data.done);
    return { changed: data.done.length, skipped: named(data.skipped, idx) };
}

const PARTS = [["name", "Title"], ["description", "Description"], ["specifications", "Specifications"], ["manufacturer", "Manufacturer"], ["model_no", "Model no."], ["grade_variant", "Grade"], ["generic_product_id", "Category"]];

export async function history({ page = 1 }) {
    const idx = await index();
    const size = 10;
    const from = (Math.max(Number(page) || 1, 1) - 1) * size;
    const b = await db.from("seo_product_batches").select("id, actor, created_at", { count: "exact" }).order("created_at", { ascending: false }).range(from, from + size - 1);
    if (b.error) throw b.error;
    const ids = b.data.map((x) => x.id);
    const changes = ids.length ? await fetchAll(() => db.from("seo_product_changes").select("id, batch_id, product_id, before, after, undone, changed_at, changed_by").in("batch_id", ids).order("id")) : [];
    const typeName = new Map(idx.items.filter((i) => i.typeId).map((i) => [i.typeId, `${i.path.category} > ${i.path.subcategory} > ${i.path.type}`]));
    const show = (k, v) => (k === "generic_product_id" ? typeName.get(v) || (v ? "another product type" : "not placed") : k === "specifications" ? specsOf(v).map((s) => `${s.name}: ${s.value}`).join("\n") : String(v ?? ""));
    return {
        total: b.count ?? 0, pages: Math.max(Math.ceil((b.count ?? 0) / size), 1), googleConnected: isConnected(),
        batches: b.data.map((x) => {
            const own = changes.filter((c) => c.batch_id === x.id);
            return {
                id: x.id, actor: x.actor, at: x.created_at, undone: own.filter((c) => c.undone).length,
                products: own.map((c) => ({
                    id: c.product_id, name: idx.byId.get(c.product_id)?.name || c.after.name, url: `${SITE}/${idx.byId.get(c.product_id)?.slug || c.product_id}`, undone: c.undone,
                    changes: [
                        ...PARTS.filter(([k]) => !same(c.before[k], c.after[k])).map(([k, label]) => ({ label, before: show(k, c.before[k]), after: show(k, c.after[k]) })),
                        ...[["meta_title", "Google title"], ["meta_description", "Google description"], ["keywords", "Search words"]]
                            .filter(([k]) => !same(c.before.seo?.[k], c.after.seo?.[k]))
                            .map(([k, label]) => ({ label, before: [].concat(c.before.seo?.[k] ?? "").join(", "), after: [].concat(c.after.seo?.[k] ?? "").join(", ") })),
                    ],
                })),
            };
        }),
    };
}

/* ───────────── Google Search Console ───────────── */

const ymd = (t) => new Date(t).toISOString().slice(0, 10);
const LATE = 3; // Google's numbers are complete after about 3 days
const kept = new Map(); // key -> { t, value }

async function remember(key, ms, make) {
    const hit = kept.get(key);
    if (hit && Date.now() - hit.t < ms) return hit.value;
    const value = await make();
    if (kept.size > 60) kept.clear();
    kept.set(key, { t: Date.now(), value });
    return value;
}

const needGoogle = () => { if (!isConnected()) throw httpError(409, "Google Search Console is not connected on the server yet. The tab “Google indexing” explains how."); };
async function google(work) {
    try { return await work(); } catch (e) {
        if (e.status && !e.response) throw e;
        console.error("[productContent] Search Console:", e?.message);
        throw httpError(502, `Google did not answer: ${String(e?.response?.data?.error?.message || e?.message).slice(0, 200)}`);
    }
}

const NONE = { clicks: 0, impressions: 0, ctr: 0, position: 0 };

export async function consoleOverview({ days = 28, fresh = false }) {
    needGoogle();
    const n = [7, 28, 90].includes(Number(days)) ? Number(days) : 28;
    if (fresh) kept.delete(`console ${n}`);
    return google(() => remember(`console ${n}`, 30 * 60_000, async () => {
        const end = Date.now() - LATE * DAY;
        const cur = { start: ymd(end - (n - 1) * DAY), end: ymd(end) };
        const old = { start: ymd(end - (2 * n - 1) * DAY), end: ymd(end - n * DAY) };
        const [total, before, byDay, queries, queriesOld, pages, pagesOld, sitemaps, site, idx, state] = await Promise.all([
            searchNumbers(cur), searchNumbers(old), searchNumbers({ ...cur, dimensions: ["date"] }),
            searchNumbers({ ...cur, dimensions: ["query"], rowLimit: 1000 }), searchNumbers({ ...old, dimensions: ["query"], rowLimit: 1000 }),
            searchNumbers({ ...cur, dimensions: ["page"], rowLimit: 1000 }), searchNumbers({ ...old, dimensions: ["page"], rowLimit: 1000 }),
            listSitemaps(), siteName(), getCatalogIndex(), getState(),
        ]);
        const was = (list) => new Map(list.map((r) => [r.keys[0], r]));
        const qOld = was(queriesOld), pOld = was(pagesOld);
        const bySlug = new Map(idx.items.map((i) => [i.slug, i]));
        const row = (r, o) => ({ key: r.keys[0], clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position, clicksBefore: o.get(r.keys[0])?.clicks || 0, impressionsBefore: o.get(r.keys[0])?.impressions || 0 });
        const pageRow = (r) => {
            let slug = "";
            try { slug = decodeURIComponent(new URL(r.keys[0]).pathname.slice(1)); } catch { /* not an address */ }
            const p = bySlug.get(slug);
            return { ...row(r, pOld), product: p ? { id: p.id, name: p.name, filled: Boolean(p.live) } : null };
        };
        const top = (list) => [...list].sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
        const seen = pages.map(pageRow);
        const released = state.items.filter((i) => i.status === "released");
        return {
            site, days: n, from: cur.start, to: cur.end, total: total[0] || NONE, before: before[0] || NONE,
            byDay: byDay.map((d) => ({ date: d.keys[0], clicks: d.clicks, impressions: d.impressions })),
            queries: top(queries).slice(0, 50).map((r) => row(r, qOld)), pages: top(seen).slice(0, 50),
            // Shown often, but on the second half of page 1 or on page 2: better details can pay off here first.
            chances: queries.filter((r) => r.impressions >= 10 && r.position > 4 && r.position <= 20).sort((a, b) => b.impressions - a.impressions).slice(0, 20).map((r) => row(r, qOld)),
            // Shown often, but hardly anyone clicks: look at the Google title and description.
            lowClicks: seen.filter((r) => r.impressions >= 30 && r.ctr < 0.01).sort((a, b) => b.impressions - a.impressions).slice(0, 20),
            sitemaps,
            products: { released: released.length, inGoogle: released.filter((i) => i.google.indexed).length, notChecked: released.filter((i) => !i.google.checkedAt).length },
            searchConsoleUrl: `https://search.google.com/search-console?resource_id=${encodeURIComponent(site)}`,
        };
    }));
}

// The same number of days before and after a batch went live. This is what decides whether to undo it.
export async function batchResult(batch) {
    needGoogle();
    const idx = await index();
    const { data: b, error } = await db.from("seo_product_batches").select("id, created_at").eq("id", batch).maybeSingle();
    if (error) throw error;
    if (!b) throw httpError(404, "This batch does not exist.");
    const c = await db.from("seo_product_changes").select("product_id").eq("batch_id", batch).limit(1000);
    if (c.error) throw c.error;

    const day0 = Date.parse(ymd(Date.parse(b.created_at)));
    const last = Date.parse(ymd(Date.now() - LATE * DAY));
    const days = Math.min(Math.floor((last - day0) / DAY), 28);
    if (days < 7) return { ready: false, message: `Google needs more time. Come back from ${new Date(day0 + (7 + LATE) * DAY).toLocaleDateString("en-IN", { day: "numeric", month: "long" })}; before that the numbers say nothing.` };
    return google(() => remember(`batch ${batch} ${days}`, 6 * 3_600_000, async () => {
        const [after, before] = await Promise.all([
            searchNumbers({ start: ymd(day0 + DAY), end: ymd(day0 + days * DAY), dimensions: ["page"], rowLimit: 25_000 }),
            searchNumbers({ start: ymd(day0 - days * DAY), end: ymd(day0 - DAY), dimensions: ["page"], rowLimit: 25_000 }),
        ]);
        const urls = new Map(c.data.map((x) => idx.byId.get(x.product_id)).filter(Boolean).map((i) => [`${SITE}/${encodeURIComponent(i.slug)}`, i]));
        const pick = (rows) => new Map(rows.filter((r) => urls.has(r.keys[0])).map((r) => [r.keys[0], r]));
        const A = pick(after), B = pick(before);
        const sum = (m, k) => [...m.values()].reduce((s, r) => s + r[k], 0);
        return {
            ready: true, days,
            before: { clicks: sum(B, "clicks"), impressions: sum(B, "impressions") }, after: { clicks: sum(A, "clicks"), impressions: sum(A, "impressions") },
            products: [...urls].map(([url, i]) => ({ id: i.id, name: i.name, before: B.get(url) || NONE, after: A.get(url) || NONE }))
                .sort((x, y) => (x.after.clicks - x.before.clicks) - (y.after.clicks - y.before.clicks) || (x.after.impressions - x.before.impressions) - (y.after.impressions - y.before.impressions)),
        };
    }));
}
