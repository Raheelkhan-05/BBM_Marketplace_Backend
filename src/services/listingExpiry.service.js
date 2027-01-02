// services/listingExpiry.service.js
import { supabaseAdmin } from "../config/supabase.js";
import { noticeListings, refreshSellerListings } from "./listingNotices.service.js";
import { publishListingChange } from "./listingRealtime.service.js";

const BATCH = 500;
const MAX_BATCHES_PER_RUN = 20;

let running = false;

async function publishAll(ids) {
    for (let i = 0; i < ids.length; i += 25) {
        await Promise.allSettled(ids.slice(i, i + 25).map(async (id) => publishListingChange(id)));
    }
}

async function notifySellers(rows) {
    const bySeller = new Map();
    for (const r of rows) {
        if (!bySeller.has(r.out_seller_id)) bySeller.set(r.out_seller_id, []);
        bySeller.get(r.out_seller_id).push(r);
    }
    for (const [sellerId, list] of bySeller) {
        // Only tell the seller about listings that were actually live (not ones they had paused).
        const liveOnes = list.filter((r) => r.out_was_active);
        await noticeListings("expired", sellerId, liveOnes.map((r) => ({ id: r.out_id, name: r.out_product_name })));
        await refreshSellerListings(sellerId);
    }
}

export async function runListingExpirySweep() {
    if (running) return { skipped: true };
    running = true;
    let total = 0;
    try {
        for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
            const { data, error } = await supabaseAdmin.rpc("expire_due_listings", { p_limit: BATCH });
            if (error) { console.error("[listingExpiry] sweep failed:", error.message); break; }
            const rows = data || [];
            if (!rows.length) break;
            total += rows.length;
            await publishAll(rows.map((r) => r.out_id));
            await notifySellers(rows);
            if (rows.length < BATCH) break;
        }
        return { expired: total };
    } finally {
        running = false;
    }
}

export function startListingExpiryScheduler({ intervalMs = 60_000 } = {}) {
    const tick = () => runListingExpirySweep().catch((e) => console.error("[listingExpiry] tick error:", e?.message || e));
    const first = setTimeout(tick, 5_000);
    const timer = setInterval(tick, intervalMs);
    first.unref?.();
    timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
}