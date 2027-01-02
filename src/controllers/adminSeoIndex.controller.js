// controllers/adminSeoIndex.controller.js
// Admin-only (mounted behind requireAuth + requireAdmin). Google indexing of products in batches.
import { supabaseAdmin } from "../config/supabase.js";
import { isMissingTable } from "../services/seo.service.js";
import {
    changeProduct, checkWithGoogle, getOverview, listProducts, releaseProducts, resendSitemap, saveSettings,
} from "../services/seoIndex.service.js";
import { isUuid } from "../utils/productPath.js";

// The admin's name, for the batch history.
async function actorOf(req) {
    const { data } = await supabaseAdmin.from("profiles").select("name, email").eq("id", req.user.id).maybeSingle();
    return data?.name || data?.email || req.user.id;
}

const wrap = (fn) => async (req, res) => {
    try {
        res.json({ success: true, ...(await fn(req)) });
    } catch (e) {
        if (isMissingTable(e) || e?.code === "PGRST202") {
            return res.status(409).json({ success: false, setupNeeded: true, message: "The indexing tables are not set up yet." });
        }
        if (!e.status) console.error("[adminSeoIndex]", e?.message || e);
        res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again." });
    }
};

const readIds = (body) => (Array.isArray(body?.ids) ? [...new Set(body.ids.filter(isUuid))].slice(0, 100) : []);

// ?skipBrands=["cfl","shell"]
function readBrands(raw) {
    try {
        const list = JSON.parse(raw);
        return Array.isArray(list) ? list.filter((b) => typeof b === "string").slice(0, 500) : [];
    } catch { return []; }
}

export const overview = wrap((req) => getOverview({ fresh: req.query.fresh === "1", skipBrands: readBrands(req.query.skipBrands || "[]"), filledOnly: req.query.filled === "1" }));

export const products = wrap((req) => listProducts({
    view: String(req.query.view || "released"), q: req.query.q, batch: req.query.batch, page: req.query.page,
}));

export const release = wrap(async (req) => {
    const ids = readIds(req.body);
    if (!ids.length) throw Object.assign(new Error("Choose at least one product."), { status: 400 });
    return releaseProducts(ids, await actorOf(req));
});

export const change = wrap(async (req) => {
    if (!isUuid(req.params.id)) throw Object.assign(new Error("Product not found."), { status: 404 });
    return changeProduct(req.params.id, String(req.body?.action || ""), await actorOf(req));
});

export const settings = wrap(async (req) => {
    await saveSettings({ batchSize: Number(req.body?.batchSize), dailyLimit: Number(req.body?.dailyLimit) }, await actorOf(req));
});

export const check = wrap(async (req) => checkWithGoogle(readIds(req.body), await actorOf(req)));

export const sitemap = wrap(async (req) => ({ sitemap: await resendSitemap(await actorOf(req)) }));
