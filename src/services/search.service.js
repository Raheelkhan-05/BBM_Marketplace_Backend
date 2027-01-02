// src/services/search.service.js
// 1) Postgres search (fast, handles most queries)  2) embeddings only when that is not enough.
import { supabaseAdmin } from "../config/supabase.js";
import { refineSuggestions } from "./searchGuard.service.js";

const MODEL = "gemini-embedding-2";
const DIMS = 768;
// Cosine distance cut-off for "related" items. Tune it with real queries (lower = stricter).
const MAX_DISTANCE = Number(process.env.SEARCH_SEMANTIC_MAX_DISTANCE || 0.35);
const QUERY_TIMEOUT_MS = 1200;

// Free-tier keys have low per-minute limits. After a 429 we stop calling Google for a while instead of retrying.
let pausedUntil = 0;
let lastLogAt = 0;
const quietLog = (msg) => {
    if (Date.now() - lastLogAt > 60000) { lastLogAt = Date.now(); console.error(msg); }
};

export async function embedText(text, timeoutMs = 10000) {
    if (Date.now() < pausedUntil) throw Object.assign(new Error("embeddings paused (quota)"), { paused: true });
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:embedContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
        body: JSON.stringify({ content: { parts: [{ text }] }, output_dimensionality: DIMS }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after")) * 1000 || 10 * 60 * 1000;
        pausedUntil = Date.now() + Math.min(Math.max(wait, 60000), 60 * 60 * 1000);
        throw Object.assign(new Error(`embedding quota/rate limit (429). Paused until ${new Date(pausedUntil).toISOString()}`), { quota: true });
    }
    if (!res.ok) throw new Error(`embedding ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const values = (await res.json())?.embedding?.values;
    if (values?.length !== DIMS) throw new Error("embedding: unexpected response");
    return JSON.stringify(values);
}

const cache = new Map(); // query -> vector (small LRU)
async function queryVector(q) {
    const key = q.toLowerCase();
    let v = cache.get(key);
    if (v) cache.delete(key);
    else v = await embedText(`task: search result | query: ${key}`, QUERY_TIMEOUT_MS);
    cache.set(key, v);
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return v;
}

// A part number that matched nothing must stay "not found": a similar-looking number is a different part.
const hasPartNumber = (q) => /\d{3,}/.test(q);

export async function smartSearch({ q, limit = 8, offset = 0, categoryId = null, semantic = false }) {
    const { data, error } = await supabaseAdmin.rpc("search_products", {
        p_q: q, p_limit: limit, p_offset: offset, p_category_id: categoryId,
    });
    if (error) throw error;
    let rows = offset === 0 && !categoryId ? await refineSuggestions(q, data || [], limit) : data || [];

    const weak = !rows.length || rows[0].match_type === "partial";
    if (semantic && weak && !categoryId && offset === 0 && !hasPartNumber(q) && process.env.GEMINI_API_KEY) {
        try {
            const res = await supabaseAdmin.rpc("search_semantic", {
                p_embedding: await queryVector(q), p_limit: limit, p_max_distance: MAX_DISTANCE,
            });
            if (res.error) throw res.error;
            const seen = new Set(rows.map((r) => r.brand_item_id));
            const extra = (res.data || []).filter((r) => !seen.has(r.brand_item_id))
                .map((r) => ({ ...r, match_type: "related" }));
            rows = [...rows, ...extra].slice(0, limit);
        } catch (e) {
            if (!e?.paused) quietLog(`[search] semantic fallback skipped: ${e?.message}`);
        }
    }
    return rows;
}

// Keeps embeddings up to date for every new or edited product, whoever added it.
// One request at a time with a short gap, so it stays inside free-tier limits (about 75 requests a minute).
export function startEmbeddingWorker({ everyMs = 30000, batch = 25, gapMs = Number(process.env.EMBED_GAP_MS || 800) } = {}) {
    if (!process.env.GEMINI_API_KEY) return () => { };
    let running = false;
    const tick = async () => {
        if (running || Date.now() < pausedUntil) return;
        running = true;
        try {
            const { data, error } = await supabaseAdmin.rpc("search_pending_embeddings", { p_limit: batch });
            if (error) throw error;
            for (const d of data || []) {
                const vector = await embedText(d.content);
                const saved = await supabaseAdmin.rpc("search_save_embedding", {
                    p_id: d.brand_item_id, p_embedding: vector, p_hash: d.content_hash,
                });
                if (saved.error) throw saved.error;
                await new Promise((r) => setTimeout(r, gapMs));
            }
        } catch (e) {
            if (!e?.paused) quietLog(`[search] embedding worker: ${e?.message}`); // retried on the next tick
        } finally {
            running = false;
        }
    };
    const timer = setInterval(tick, everyMs);
    tick();
    return () => clearInterval(timer);
}