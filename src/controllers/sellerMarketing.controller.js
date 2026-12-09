import { supabase } from "../config/supabase.js";
import { publishListingChange } from "../services/listingRealtime.service.js";
import { resolveMarketingFields } from "../services/marketing.service.js";
import { parseCommission, sumServicePercent } from "../../shared/marketingServices.js";

const MAX_IDS = 200;
const FIELDS = "id, marketing_services, marketing_plan, marketing_commission_percent, marketing_legacy_percent";

// PATCH /api/seller/catalog/marketing/bulk  { submissionIds, percent }
export async function bulkUpdateMarketing(req, res) {
    const sellerId = req.sellerId;
    const { submissionIds, percent, mode, services } = req.body || {};

    if (!Array.isArray(submissionIds) || !submissionIds.length) return res.status(400).json({ success: false, message: "Select at least one listing." });

    let pct = parseCommission(percent);
    // an old cached client still sends { mode: "set", services }
    if (pct === null && (percent === undefined || percent === null) && mode === "set" && Array.isArray(services)) {
        pct = parseCommission(sumServicePercent(services));
    }
    if (pct === null) return res.status(400).json({ success: false, message: "Commission must be between 0.25% and 99%." });

    const ids = [...new Set(submissionIds.filter((x) => typeof x === "string"))];
    if (ids.length > MAX_IDS) return res.status(400).json({ success: false, message: `Update at most ${MAX_IDS} listings at a time.` });

    const { data, error } = await supabase.from("seller_product_submissions")
        .update(resolveMarketingFields(pct))
        .eq("seller_id", sellerId).is("deleted_at", null).in("id", ids)
        .select(FIELDS);
    if (error) return res.status(500).json({ success: false, message: error.message });
    if (!data?.length) return res.status(404).json({ success: false, message: "Listings not found." });

    data.forEach((it) => void publishListingChange(it.id));
    res.json({
        success: true, items: data, skipped: ids.length - data.length,
        message: `Updated ${data.length} listing${data.length === 1 ? "" : "s"}.`,
    });
}