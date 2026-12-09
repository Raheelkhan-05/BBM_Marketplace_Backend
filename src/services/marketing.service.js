import { parseCommission, buildCommissionPlan, sumServicePercent } from "../../shared/marketingServices.js";

// The server is the only place these columns are built.
// Accepts a percent (new) or an array of service keys (old callers, converted to a percent).
export function resolveMarketingFields(input) {
    const p = parseCommission(Array.isArray(input) ? sumServicePercent(input) : input);
    if (p === null) throw new Error("Commission must be between 0.25% and 99%.");
    return {
        marketing_services: [],
        marketing_plan: buildCommissionPlan(p),
        marketing_commission_percent: p,
        marketing_legacy_percent: null,
    };
}