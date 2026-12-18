// src/controllers/searchSuggest.controller.js
// GET /api/catalog-search/autocomplete?q=&limit=          (typing: database only)
// GET /api/catalog-search/autocomplete?q=&limit=&full=1   (no-results screen: adds embeddings + logging)
import { supabaseAdmin } from "../config/supabase.js";
import { smartSearch } from "../services/search.service.js";
import { searchAutocompleteV2 } from "./catalogHierarchySearch.controller.js";

// Only offer items the feed can actually show (same wallet and visibility rules), as a guest sees them.
async function visibleOnly(rows) {
    if (!rows.length) return rows;
    const { data, error } = await supabaseAdmin.rpc("search_visible_ids", { p_ids: rows.map((r) => r.brand_item_id) });
    if (error) throw error;
    const live = new Set(data || []);
    return rows.filter((r) => live.has(r.brand_item_id));
}

export async function searchSuggest(req, res) {
    const q = String(req.query.q || "").trim().slice(0, 120);
    const limit = Math.min(Math.max(Number(req.query.limit) || 8, 1), 10);
    const full = req.query.full === "1";
    if (q.length < 2) return res.json({ success: true, suggestions: [] });

    try {
        let rows = await smartSearch({ q, limit: full ? 20 : limit, semantic: full });
        if (full) {
            rows = (await visibleOnly(rows)).slice(0, limit);
            void supabaseAdmin.from("search_logs")
                .insert({ q, result_count: rows.length, match_type: rows[0]?.match_type || "none", source: "no_results" })
                .then(({ error }) => { if (error) console.error("[search] log:", error.message); });
        }
        return res.json({
            success: true,
            suggestions: rows.map((r) => ({
                id: r.brand_item_id, name: r.name, brandName: r.brand_name, image: r.image,
                level: "brand_item", matchType: r.match_type,
            })),
        });
    } catch (e) {
        console.error("[search] suggest failed, using old autocomplete:", e?.message);
        return searchAutocompleteV2(req, res);
    }
}
