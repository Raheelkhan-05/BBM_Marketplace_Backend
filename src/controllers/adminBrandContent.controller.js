// controllers/adminBrandContent.controller.js
// Admin-only (mounted behind requireAuth + requireAdmin). The text about each brand on its public page.
import { supabaseAdmin } from "../config/supabase.js";
import {
    brandKey, checkInput, generateContent, getBrandContent, listBrands, saveContent, unpublishContent,
} from "../services/brandContent.service.js";
import { isMissingTable, logChange } from "../services/seo.service.js";

async function actorOf(req) {
    const { data } = await supabaseAdmin.from("profiles").select("name, email").eq("id", req.user.id).maybeSingle();
    return data?.name || data?.email || req.user.id;
}

const wrap = (fn) => async (req, res) => {
    try {
        res.json({ success: true, ...(await fn(req, brandKey(req.params.key))) });
    } catch (e) {
        if (isMissingTable(e)) {
            return res.status(409).json({ success: false, setupNeeded: true, message: "The brand content table is not set up yet." });
        }
        if (!e.status) console.error("[adminBrandContent]", e?.message || e);
        res.status(e.status || 500).json({ success: false, message: e.status ? e.message : "Something went wrong. Please try again." });
    }
};

const log = (key, action, actor, before, after) =>
    logChange({ entityType: "brand_content", entityKey: `/brand/${key}`, action, actor, before, after });

export const list = wrap(() => listBrands());
export const read = wrap((req, key) => getBrandContent(key));
export const generate = wrap((req, key) => generateContent(key));
export const check = wrap((req, key) => checkInput(key, {
    text: typeof req.body?.text === "string" ? req.body.text.slice(0, 60_000) : null, content: req.body?.content,
}));

export const save = wrap(async (req, key) => {
    const actor = await actorOf(req);
    const publish = req.body?.publish === true;
    const { before, ...out } = await saveContent(key, { content: req.body?.content, publish }, actor);
    if (publish) await log(key, "publish", actor, before, out.content);
    return out;
});

export const unpublish = wrap(async (req, key) => {
    const actor = await actorOf(req);
    const { before, ...out } = await unpublishContent(key, actor);
    await log(key, "unpublish", actor, before, null);
    return out;
});
