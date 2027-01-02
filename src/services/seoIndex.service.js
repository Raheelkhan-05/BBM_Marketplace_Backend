// src/services/seoIndex.service.js
// Lets products into Google in daily batches. A released product is marked "index" and joins the
// sitemap; every other product page stays "noindex". Tables: sql/seo_product_index.sql.
import { supabaseAdmin as db } from "../config/supabase.js";
import { productPath, RESERVED } from "../utils/productPath.js";
import { buildProductSeo } from "./productSeo.js";
import { inspectUrl, isConnected, submitSitemap } from "./searchConsole.service.js";
import { fetchAll, getSitemap, isMissingTable, logChange, SITE } from "./seo.service.js";

const CACHE_MS = 20_000;
const DAY_MS = 86_400_000;
const EXPIRES_SOON_MS = 3 * DAY_MS;
const SLOW_INDEXING_MS = 21 * DAY_MS;
const CHECK_PER_CLICK = 30;
const CHECK_PARALLEL = 5;

export const httpError = (status, message) => Object.assign(new Error(message), { status });

const dayIST = (t) => new Date(new Date(t).getTime() + 330 * 60_000).toISOString().slice(0, 10);

/* ───────────── loading ───────────── */

async function loadRows() {
    const [settings, rows, products, listings, sellers, texts] = await Promise.all([
        db.from("seo_index_settings").select("batch_size, daily_limit").maybeSingle(),
        fetchAll(() => db.from("seo_product_index").select("*").order("product_id")),
        fetchAll(() => db.from("hs_generic_product_brands")
            .select("id, slug, name, brand_name, image, unit, pack_size")
            .eq("review_status", "approved").is("deleted_at", null).order("id")),
        fetchAll(() => db.from("seller_product_submissions")
            .select("id, seller_id, generic_product_brand_id, is_active, expires_at, dispatch_district, dispatch_state")
            .eq("review_status", "approved").eq("visibility_mode", "public").is("deleted_at", null).order("id")),
        fetchAll(() => db.from("seller_profiles").select("id").eq("status", "approved").is("deleted_at", null).order("id")),
        // Products with details from the page "Product SEO". Its table may not be there yet.
        fetchAll(() => db.from("seo_product_content").select("product_id, live").not("live", "is", null).order("product_id"))
            .catch((e) => { if (isMissingTable(e)) return []; throw e; }),
    ]);
    if (settings.error) throw settings.error;
    return {
        settings: { batchSize: settings.data?.batch_size ?? 12, dailyLimit: settings.data?.daily_limit ?? 15 },
        rows, products, listings, sellers, texts,
    };
}

/* ───────────── working out each product's state ───────────── */

const issue = (level, text) => ({ level, text });

function findIssues(it, now) {
    const out = [];
    const released = it.status === "released";
    const g = it.google;

    if (released && !it.isPublic) out.push(issue("error", "No seller lists this publicly any more, so the page is hidden from Google until one does."));
    if (released && it.isPublic && !it.live) out.push(issue("warn", "The listing has expired or is switched off. The page stays in Google but shows no price until it is renewed."));
    if (released && it.releasedPath && it.releasedPath !== it.path) out.push(issue("error", `The address changed after release (it was ${it.releasedPath}). Old links to it no longer open.`));
    if (it.reserved) out.push(issue("warn", "The product's slug is the name of a website page, so its id is used as the address. Change the slug in Catalog."));
    if (/-\d{13}$/.test(it.slug || "")) out.push(issue("warn", "The address ends in a long number. Change the slug in Catalog before releasing it."));
    if (!it.image) out.push(issue("warn", "No product photo."));
    if (it.duplicateTitle) out.push(issue("warn", "Another product has the same Google title."));

    if (released && g.error) out.push(issue("warn", `The last Google check failed: ${g.error}`));
    if (released && g.checkedAt && !g.indexed) {
        const late = now - Date.parse(it.releasedAt) > SLOW_INDEXING_MS;
        if (g.verdict === "FAIL") out.push(issue("error", `Google: ${g.coverage || "the page has an error"}.`));
        else if (late) out.push(issue("warn", `Not in Google after 3 weeks. Google says: ${g.coverage || "no reason given"}.`));
    }
    if (g.indexed && g.canonical && g.canonical !== it.url) out.push(issue("warn", `Google shows a different address for this page: ${g.canonical}`));
    return out;
}

export function buildState({ settings, rows, products, listings, sellers, texts = [] }, now = Date.now()) {
    const approved = new Set(sellers.map((s) => s.id));
    const listingsOf = new Map();
    for (const l of listings) {
        if (!listingsOf.has(l.generic_product_brand_id)) listingsOf.set(l.generic_product_brand_id, []);
        listingsOf.get(l.generic_product_brand_id).push(l);
    }
    const rowOf = new Map(rows.map((r) => [r.product_id, r]));
    const textOf = new Map(texts.map((t) => [t.product_id, t.live]));
    const titleCount = new Map();

    const items = products.map((p) => {
        const own = listingsOf.get(p.id) || [];
        const live = own.filter((l) => l.is_active && approved.has(l.seller_id) && (!l.expires_at || Date.parse(l.expires_at) > now));
        const row = rowOf.get(p.id);
        const places = new Set(own.map((l) => [l.dispatch_district, l.dispatch_state].filter(Boolean).join(", ")));
        const text = textOf.get(p.id);
        const seo = text?.meta_title
            ? { title: text.meta_title, description: text.meta_description }
            : buildProductSeo(p, places.size === 1 ? [...places][0] || null : null);
        titleCount.set(seo.title, (titleCount.get(seo.title) || 0) + 1);
        const path = productPath(p);

        return {
            id: p.id, slug: p.slug, name: p.name, brand: p.brand_name, image: p.image,
            path, url: SITE + path, reserved: RESERVED.has(p.slug),
            title: seo.title, description: seo.description,
            filled: Boolean(text), // details reviewed and published on the page "Product SEO"
            isPublic: own.length > 0,
            live: live.length > 0,
            sellers: live.length,
            // when the last live listing runs out; null = no end date
            liveUntil: live.length && live.every((l) => l.expires_at)
                ? new Date(Math.max(...live.map((l) => Date.parse(l.expires_at)))).toISOString() : null,
            status: row?.status || "queued",
            pinnedAt: row?.pinned_at || null,
            batchNo: row?.batch_no ?? null,
            releasedPath: row?.path || null,
            releasedAt: row?.released_at || null,
            releasedBy: row?.released_by || null,
            google: {
                indexed: row?.google_verdict === "PASS",
                verdict: row?.google_verdict || null,
                coverage: row?.google_coverage || null,
                canonical: row?.google_canonical || null,
                lastCrawl: row?.google_last_crawl || null,
                checkedAt: row?.google_checked_at || null,
                error: row?.google_error || null,
            },
        };
    });
    for (const it of items) {
        it.duplicateTitle = titleCount.get(it.title) > 1;
        it.issues = findIssues(it, now);
    }

    const today = dayIST(now);
    const releasedToday = rows.filter((r) => r.released_at && dayIST(r.released_at) === today).length;
    return { settings, items, queue: orderQueue(items, now), releasedToday, remainingToday: Math.max(settings.dailyLimit - releasedToday, 0) };
}

// Order of release: products an admin moved to the front, then pages in the best shape (no warnings,
// listing not about to expire), taking one product per brand in turn so a batch is not all one brand.
function orderQueue(items, now) {
    const waiting = items.filter((it) => it.status === "queued" && it.live);
    const score = (it) => (it.issues.length ? 0 : 2) + (!it.liveUntil || Date.parse(it.liveUntil) - now > EXPIRES_SOON_MS ? 1 : 0);
    const ranked = waiting
        .map((it) => ({ it, score: score(it) }))
        .sort((a, b) => b.score - a.score || a.it.name.localeCompare(b.it.name) || a.it.id.localeCompare(b.it.id));

    const turn = new Map();
    for (const r of ranked) {
        const key = `${r.score}|${(r.it.brand || "").toLowerCase()}`;
        r.turn = turn.get(key) || 0;
        turn.set(key, r.turn + 1);
    }
    return ranked
        .sort((a, b) =>
            Boolean(b.it.pinnedAt) - Boolean(a.it.pinnedAt)
            || (a.it.pinnedAt && a.it.pinnedAt.localeCompare(b.it.pinnedAt))
            || b.score - a.score
            || a.turn - b.turn)
        .map((r) => r.it);
}

let cache = null;
export const forgetIndexState = () => { cache = null; };
export async function getState({ fresh = false } = {}) {
    if (!fresh && cache && Date.now() - cache.t < CACHE_MS) return cache.state;
    const state = buildState(await loadRows());
    cache = { t: Date.now(), state };
    return state;
}

/* ───────────── reads ───────────── */

function batchHistory(items) {
    const batches = new Map();
    for (const it of items) {
        if (it.status !== "released") continue;
        const b = batches.get(it.batchNo) || { batchNo: it.batchNo, releasedAt: it.releasedAt, releasedBy: it.releasedBy, products: 0, indexed: 0, checked: 0, issues: 0 };
        b.products++;
        if (it.google.indexed) b.indexed++;
        if (it.google.checkedAt) b.checked++;
        if (it.issues.length) b.issues++;
        batches.set(it.batchNo, b);
    }
    return [...batches.values()].sort((a, b) => b.batchNo - a.batchNo);
}

const brandKey = (name) => String(name || "").trim().toLowerCase();

// How many waiting products each brand has, biggest first.
function waitingBrands(queue) {
    const brands = new Map();
    for (const it of queue) {
        const key = brandKey(it.brand);
        const b = brands.get(key) || { key, name: it.brand?.trim() || "No brand", waiting: 0 };
        b.waiting++;
        brands.set(key, b);
    }
    return [...brands.values()].sort((a, b) => b.waiting - a.waiting || a.name.localeCompare(b.name));
}

// skipBrands: brand keys to leave out of the next batch. The next waiting products of other brands take their place.
// filledOnly: only products whose details were published on the page "Product SEO".
export async function getOverview({ fresh, skipBrands = [], filledOnly = false } = {}) {
    const { settings, items, queue: waiting, releasedToday, remainingToday } = await getState({ fresh });
    const queue = filledOnly ? waiting.filter((i) => i.filled) : waiting;
    const released = items.filter((i) => i.status === "released");
    // When today is used up, show what tomorrow's batch will be.
    const nextSize = Math.min(settings.batchSize, remainingToday || settings.dailyLimit);
    const skip = new Set(skipBrands);
    return {
        settings,
        googleConnected: isConnected(),
        sitemapUrl: `${SITE}/sitemap.xml`,
        counts: {
            released: released.length,
            indexed: released.filter((i) => i.google.indexed).length,
            unchecked: released.filter((i) => !i.google.checkedAt).length,
            queue: waiting.length,
            filled: waiting.filter((i) => i.filled).length,
            held: items.filter((i) => i.status === "held").length,
            notLive: items.filter((i) => i.status === "queued" && !i.live).length,
            issues: released.filter((i) => i.issues.length).length,
        },
        today: { released: releasedToday, remaining: remainingToday },
        daysLeft: Math.ceil(waiting.length / Math.min(settings.batchSize, settings.dailyLimit)),
        brands: waitingBrands(queue),
        nextBatch: queue.filter((i) => !skip.has(brandKey(i.brand))).slice(0, nextSize),
        batches: batchHistory(items).slice(0, 30),
    };
}

const byNewest = (a, b) => (b.releasedAt || "").localeCompare(a.releasedAt || "") || a.name.localeCompare(b.name);
const VIEWS = {
    released: (s) => s.items.filter((i) => i.status === "released").sort(byNewest),
    queue: (s) => s.queue,
    issues: (s) => s.items.filter((i) => i.issues.length && (i.status === "released" || (i.status === "queued" && i.live)))
        .sort((a, b) => (b.status === "released") - (a.status === "released") || byNewest(a, b)),
    held: (s) => s.items.filter((i) => i.status === "held").sort((a, b) => a.name.localeCompare(b.name)),
    notlive: (s) => s.items.filter((i) => i.status === "queued" && !i.live).sort((a, b) => a.name.localeCompare(b.name)),
    all: (s) => ["queue", "released", "held", "notlive"].flatMap((v) => VIEWS[v](s)),
};

// Letters and digits only, so "80W90", "80w-90" and "80W 90" all find the same product.
const lettersOnly = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

// Every word must be in the name, brand or address. A pasted page address works too.
function searchProducts(list, q) {
    const words = String(q || "").trim().replace(/^(https?:\/\/)?(www\.)?bbm\.business\//i, "")
        .split(/[^\p{L}\p{N}]+/u).filter(Boolean).slice(0, 20).map(lettersOnly);
    if (!words.length) return list;
    return list.filter((i) => {
        const text = [i.name, i.brand, i.path].map(lettersOnly).join(" ");
        return words.every((w) => text.includes(w));
    });
}

export async function listProducts({ view, q, batch, page = 1, pageSize = 25 }) {
    if (!Object.hasOwn(VIEWS, view)) throw httpError(400, "Unknown list.");
    let list = VIEWS[view](await getState());
    if (batch) list = list.filter((i) => i.batchNo === Number(batch));
    list = searchProducts(list, q);
    // A page past the end (its last product was just released) shows the last page.
    const p = Math.min(Math.max(Number.parseInt(page, 10) || 1, 1), Math.max(Math.ceil(list.length / pageSize), 1));
    return { total: list.length, page: p, pageSize, items: list.slice((p - 1) * pageSize, p * pageSize) };
}

/* ───────────── writes ───────────── */

async function refreshSitemap() {
    const result = { rebuilt: false, sentToGoogle: false, message: null };
    try {
        await getSitemap({ force: true });
        result.rebuilt = true;
        if (isConnected()) { await submitSitemap(); result.sentToGoogle = true; }
    } catch (e) {
        console.error("[seo index] sitemap refresh failed:", e.message);
        result.message = result.rebuilt ? `Google did not accept the sitemap: ${e.message}` : "The sitemap could not be rebuilt just now. It rebuilds by itself within an hour.";
    }
    return result;
}

const log = (action, actor, result) => logChange({ entityType: "indexing", entityKey: "products", action, actor, result });

export async function releaseProducts(ids, actor) {
    const { queue, remainingToday, settings } = await getState({ fresh: true });
    const wanted = new Set(ids);
    const ready = queue.filter((i) => wanted.has(i.id));
    if (!ready.length) throw httpError(409, "None of these products can be released now. Refresh the page and try again.");
    if (!remainingToday) throw httpError(409, `Today's limit of ${settings.dailyLimit} products is used up. The next batch can go out tomorrow.`);

    const { data, error } = await db.rpc("seo_release_products", { p_items: ready.map((i) => ({ id: i.id, path: i.path })), p_actor: actor });
    if (error) throw error;
    cache = null;
    await log("release", actor, data);
    const sitemap = await refreshSitemap();
    return { batchNo: data.batch_no, released: data.released.length, skipped: ids.length - data.released.length, sitemap };
}

const ACTIONS = {
    pin: { from: "queued", set: () => ({ status: "queued", pinned_at: new Date().toISOString() }) },
    unpin: { from: "queued", set: () => ({ status: "queued", pinned_at: null }) },
    hold: { from: "queued", set: () => ({ status: "held", pinned_at: null }) },
    unhold: { from: "held", set: () => ({ status: "queued" }) },
    withdraw: { from: "released", set: () => ({ status: "held", pinned_at: null }) },
};

export async function changeProduct(id, action, actor) {
    const rule = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
    if (!rule) throw httpError(400, "Unknown action.");

    // Waiting products have no row until something is changed about them.
    if (rule.from === "queued") {
        const { error } = await db.from("seo_product_index").upsert({ product_id: id }, { onConflict: "product_id", ignoreDuplicates: true });
        if (error) throw error.code === "23503" ? httpError(404, "Product not found.") : error;
    }
    const { data, error } = await db.from("seo_product_index")
        .update({ ...rule.set(), updated_at: new Date().toISOString() })
        .eq("product_id", id).eq("status", rule.from).select("product_id");
    if (error) throw error;
    cache = null;
    if (!data.length) throw httpError(409, "This product has changed since the page loaded. Refresh and try again.");
    await log(action, actor, { product_id: id });
    return action === "withdraw" ? { sitemap: await refreshSitemap() } : {};
}

export async function saveSettings({ batchSize, dailyLimit }, actor) {
    const ok = (n) => Number.isInteger(n) && n >= 1 && n <= 100;
    if (!ok(batchSize) || !ok(dailyLimit)) throw httpError(400, "Use whole numbers from 1 to 100.");
    if (batchSize > dailyLimit) throw httpError(400, "The batch size can't be larger than the daily limit.");
    const { error } = await db.from("seo_index_settings")
        .upsert({ id: true, batch_size: batchSize, daily_limit: dailyLimit, updated_by: actor, updated_at: new Date().toISOString() });
    if (error) throw error;
    cache = null;
    await log("settings", actor, { batchSize, dailyLimit });
}

// Asks Google about the given products, or about those checked longest ago.
export async function checkWithGoogle(ids, actor) {
    if (!isConnected()) throw httpError(409, "Google Search Console is not connected yet.");
    const { items } = await getState({ fresh: true });
    const wanted = ids?.length ? new Set(ids) : null;
    const list = items
        .filter((i) => i.status === "released" && (!wanted || wanted.has(i.id)))
        .sort((a, b) => (a.google.checkedAt || "").localeCompare(b.google.checkedAt || ""))
        .slice(0, CHECK_PER_CLICK);

    const out = { checked: 0, indexed: 0, failed: 0, error: null };
    for (let i = 0; i < list.length; i += CHECK_PARALLEL) {
        await Promise.all(list.slice(i, i + CHECK_PARALLEL).map(async (it) => {
            const now = new Date().toISOString();
            let patch;
            try {
                const r = await inspectUrl(it.url);
                patch = { google_verdict: r.verdict, google_coverage: r.coverage, google_canonical: r.canonical, google_last_crawl: r.lastCrawl, google_checked_at: now, google_error: null };
                out.checked++;
                if (r.verdict === "PASS") out.indexed++;
            } catch (e) {
                // Keep the last good answer; only note that this check failed.
                patch = { google_error: String(e.message).slice(0, 300) };
                out.failed++;
                out.error = patch.google_error;
            }
            const { error } = await db.from("seo_product_index").update(patch).eq("product_id", it.id);
            if (error) throw error;
        }));
        if (out.failed && !out.checked) break; // wrong key or no access: no point asking again
    }
    cache = null;
    await log("check", actor, out);
    return out;
}

export async function resendSitemap(actor) {
    const result = await refreshSitemap();
    await log("sitemap", actor, result);
    return result;
}
