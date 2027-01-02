// controllers/adminProductSeo.controller.js
// Admin-only (mounted behind requireAuth + requireAdmin). The page "Product SEO".
import { supabaseAdmin } from "../config/supabase.js";
import {
    batchResult, consoleOverview, discardDrafts, generate as write, getPrompt, history as readHistory, listDrafts, listProducts,
    publish as publishDrafts, saveDraft, takeAnswer, undoBatch,
} from "../services/productContent.service.js";
import { isMissingTable, logChange } from "../services/seo.service.js";
import { isUuid } from "../utils/productPath.js";

async function actorOf(req) {
    const { data } = await supabaseAdmin.from("profiles").select("name, email").eq("id", req.user.id).maybeSingle();
    return data?.name || data?.email || req.user.id;
}

const wrap = (fn) => async (req, res) => {
    try {
        res.json({ success: true, ...(await fn(req)) });
    } catch (e) {
        if (isMissingTable(e) || e?.code === "PGRST202" || e?.code === "42883") {
            return res.status(409).json({ success: false, setupNeeded: true, message: "The product content tables are not set up yet." });
        }
        if (!e.status) console.error("[adminProductSeo]", e?.message || e);
        res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again." });
    }
};

const bad = (message) => Object.assign(new Error(message), { status: 400 });
const readIds = (v, max = 100) => (Array.isArray(v) ? [...new Set(v.filter(isUuid))].slice(0, max) : []);
const needIds = (req, max) => { const ids = readIds(req.body?.ids, max); if (!ids.length) throw bad("Choose at least one product."); return ids; };
const needId = (v) => { if (!isUuid(v)) throw bad("Not found."); return v; };
const log = (action, actor, result) => logChange({ entityType: "product_content", entityKey: "products", action, actor, result });

export const list = wrap((req) => listProducts({
    view: ["todo", "draft", "live", "all"].includes(req.query.view) ? req.query.view : "todo",
    q: String(req.query.q || "").slice(0, 200), brand: String(req.query.brand || "").slice(0, 100), type: String(req.query.type || "").slice(0, 40),
    onlyLive: req.query.everything !== "1", page: Number(req.query.page) || 1,
}));
export const prompt = wrap((req) => getPrompt(needIds(req)));
export const paste = wrap(async (req) => takeAnswer(String(req.body?.text || "").slice(0, 4_000_000), await actorOf(req)));
export const generate = wrap(async (req) => write(needIds(req), await actorOf(req)));
export const drafts = wrap((req) => { const ids = readIds(String(req.query.ids || "").split(",")); return listDrafts(ids.length ? ids : null); });
export const save = wrap(async (req) => saveDraft(needId(req.params.id), req.body || {}, await actorOf(req)));

export const discard = wrap(async (req) => {
    const ids = needIds(req, 200);
    const out = await discardDrafts(ids);
    await log("discard", await actorOf(req), out);
    return out;
});

export const publish = wrap(async (req) => {
    const actor = await actorOf(req);
    const out = await publishDrafts(needIds(req), { release: req.body?.release === true }, actor);
    if (out.batch) await log("publish", actor, { batch: out.batch, published: out.published, skipped: out.skipped.length });
    return out;
});

export const history = wrap((req) => readHistory({ page: req.query.page }));

export const undo = wrap(async (req) => {
    const actor = await actorOf(req);
    const redo = req.body?.redo === true;
    const product = req.body?.product ? needId(req.body.product) : null;
    const out = await undoBatch(needId(req.params.batch), { redo, product }, actor);
    await log(redo ? "redo" : "undo", actor, { batch: req.params.batch, product, changed: out.changed });
    return out;
});

export const result = wrap((req) => batchResult(needId(req.params.batch)));
export const searchConsole = wrap((req) => consoleOverview({ days: req.query.days, fresh: req.query.fresh === "1" }));
