import { supabaseAdmin } from "../config/supabase.js";

// Must run AFTER optionalAuth. Attaches req.sellerProfileId (or null).
//
// Cached per user (60 s) with in-flight de-duplication, so a Home load no longer
// spends a database connection on this lookup every time. If the database is
// briefly unavailable we fall back to the last known value instead of failing.
const TTL_MS = 60_000;
const MAX_KEYS = 5000;
const cache = new Map();    // userId -> { v, t }
const inflight = new Map(); // userId -> Promise

// Call this when a user's seller profile is created or removed, if you want it instant.
export function invalidateSellerProfileCache(userId) {
    if (userId) cache.delete(String(userId));
}

async function lookup(userId) {
    const { data, error } = await supabaseAdmin
        .from("seller_profiles")
        .select("id")
        .eq("user_id", userId)
        .maybeSingle();
    if (error) throw error;
    return data?.id || null;
}

export async function optionalSellerProfile(req, res, next) {
    const userId = req.user?.id ? String(req.user.id) : null;
    if (!userId) {
        req.sellerProfileId = null;
        return next();
    }

    const hit = cache.get(userId);
    if (hit && Date.now() - hit.t < TTL_MS) {
        req.sellerProfileId = hit.v;
        return next();
    }

    try {
        let p = inflight.get(userId);
        if (!p) {
            p = lookup(userId).finally(() => inflight.delete(userId));
            inflight.set(userId, p);
        }
        const v = await p;
        if (cache.size >= MAX_KEYS) cache.clear();
        cache.set(userId, { v, t: Date.now() });
        req.sellerProfileId = v;
    } catch (err) {
        console.log("optionalSellerProfile: lookup failed:", err?.message || err);
        // Stale value is better than none (it only controls the "your own listing" flag).
        req.sellerProfileId = hit ? hit.v : null;
    }
    next();
}