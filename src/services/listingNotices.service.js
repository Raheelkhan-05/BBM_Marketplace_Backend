// services/listingNotices.service.js
// The two automatic messages a seller gets about their listings:
//   live    -> a listing went live without waiting for admin
//   expired -> a live listing reached its end date and is hidden from buyers
// Many at once (bulk upload, listings ending one after another) become one message: see groupedNotices.
import { supabase } from "../config/supabase.js";
import { notifySellerSubmissionsChanged } from "./notifications.service.js";
import { groupedNotice } from "./groupedNotices.service.js";
import { bumpVer, sellerListScope } from "./cache.service.js";

const MIN = 60_000;

const KINDS = {
    live: {
        type: "listing_live_auto",
        quietMs: MIN,
        one: (x) => ({
            title: "Your product listing is live",
            body: `"${x.name}" is now live and visible to buyers.`,
            link: `/sell/products?highlight=${x.id}`,
        }),
        many: (n) => ({
            title: `${n} product listings are live`,
            body: `${n} of your products are now live and visible to buyers.`,
            link: "/sell/products",
        }),
    },
    expired: {
        type: "listing_expired",
        quietMs: 5 * MIN,
        one: (x) => ({
            title: "A listing has expired",
            body: `"${x.name}" has reached its end date and is hidden from buyers. Tap Reactivate to make it live again.`,
            link: "/sell/products?filter=expired",
        }),
        many: (n) => ({
            title: `${n} listings have expired`,
            body: `${n} of your products have reached their end date and are hidden from buyers. Tap Reactivate to make them live again.`,
            link: "/sell/products?filter=expired",
        }),
    },
};

// Listings are stored against seller_profiles.id, notifications belong to the login user.
async function userIdOf(sellerId) {
    const { data, error } = await supabase.from("seller_profiles").select("user_id").eq("id", sellerId).maybeSingle();
    if (error) throw error;
    return data?.user_id || sellerId;
}

// items: [{ id, name }]. Never throws.
export async function noticeListings(kind, sellerId, items) {
    if (!sellerId || !items?.length) return;
    const list = items.map((x) => ({ id: x.id, name: x.name || "Your product" }));
    await groupedNotice(KINDS[kind], sellerId, list, () => userIdOf(sellerId));
}

// Refreshes the seller's open screens (owner and team) and drops their cached product list. Never throws.
export async function refreshSellerListings(sellerId) {
    try {
        await bumpVer(sellerListScope(sellerId));
        await notifySellerSubmissionsChanged(await userIdOf(sellerId));
    } catch (e) {
        console.error("[listingNotices] refresh failed for seller", sellerId, e?.message || e);
    }
}
