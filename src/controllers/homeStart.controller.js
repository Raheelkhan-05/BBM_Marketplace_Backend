// controllers/homeStart.controller.js
// GET /api/catalog/home-start: everything the Home page shows a signed-out visitor, in one answer.
//
// Home used to send seven requests before it could show products. The website now asks for this one address,
// through its own domain (/home-start.json in the frontend's vercel.json), so Vercel keeps a copy near the visitor
// and answers in a few milliseconds.
//
// It calls the normal handlers as a signed-out visitor, so the data is exactly what those addresses return and a
// personal price can never get in. A part that fails is left out: the page then asks for that part itself.
import { getBrandItemsFeed, getBrandsPage, getCategoryTree } from "./catalog.controller.js";
import { getGroupBanners } from "./groupBanners.controller.js";
import { getHomeSections } from "./homeSections.controller.js";
import { getLive } from "./ads.controller.js";
import { getMarketSummary } from "../services/listPage.service.js";

// Keep the numbers in step with the frontend: FETCH_SIZE in HomeProductFeed.jsx, FETCH_LIMIT in useTopBrands.js.
const PARTS = {
    feed: () => ask(getBrandItemsFeed, { q: "", sort: "relevance", limit: "96", offset: "0" }),
    shelves: () => ask(getHomeSections, {}),
    banners: () => ask(getGroupBanners, {}),
    ads: () => ask(getLive, { keys: "home_hero,home_duo,home_strip" }),
    brands: () => ask(getBrandsPage, { q: "", limit: "64", offset: "0" }),
    tree: () => ask(getCategoryTree, {}),
    summary: async () => ({ success: true, ...(await getMarketSummary()) }),
};

const TTL_MS = 15_000;
let cached = null;   // { t, body }
let inflight = null;

// Runs a normal handler as a signed-out visitor and returns its answer.
function ask(handler, query) {
    return new Promise((resolve, reject) => {
        let status = 200;
        const res = {
            set: () => res,
            status: (code) => { status = code; return res; },
            json: (body) => (status === 200 && body?.success ? resolve(body) : reject(new Error(`status ${status}`))),
        };
        Promise.resolve(handler({ query, params: {}, headers: {}, user: null, sellerProfileId: null }, res)).catch(reject);
    });
}

async function build() {
    const names = Object.keys(PARTS);
    const results = await Promise.allSettled(names.map((name) => PARTS[name]()));
    const body = { success: true, at: Date.now() };
    results.forEach((r, i) => {
        if (r.status === "fulfilled") body[names[i]] = r.value;
        else console.error(`[home-start] ${names[i]} left out:`, r.reason?.message || r.reason);
    });
    return body;
}

export async function getHomeStart(_req, res) {
    try {
        let body = cached && Date.now() - cached.t < TTL_MS ? cached.body : null;
        if (!body) {
            inflight ??= build().finally(() => { inflight = null; });
            body = await inflight;
        }
        // Only a complete answer is kept, here and at Vercel. One minute there; after that the visitor still gets
        // the kept copy at once while a new one is fetched. The page refreshes its prices after it has opened.
        const complete = Object.keys(PARTS).every((name) => body[name]);
        if (complete && body !== cached?.body) cached = { t: Date.now(), body };
        res.set("Cache-Control", complete ? "public, max-age=0, s-maxage=60, stale-while-revalidate=21600" : "no-store");
        return res.json(body);
    } catch (e) {
        console.error("[home-start] failed:", e?.message || e);
        return res.status(500).set("Cache-Control", "no-store").json({ success: false });
    }
}
