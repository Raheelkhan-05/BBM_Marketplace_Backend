// services/listingNotices.service.js
// The two automatic messages a seller gets about their listings:
//   live    -> a listing went live without waiting for admin
//   expired -> a live listing reached its end date and is hidden from buyers
//
// The first one is sent at once. More of the same kind for the same seller shortly after (bulk upload, many
// listings ending one after another) are collected into ONE message, because the seller's notification list only
// holds the latest 30 and a flood would push order updates out of it.
import { supabase } from "../config/supabase.js";
import { notifyUser, notifySellerSubmissionsChanged } from "./notifications.service.js";
import { bumpVer, sellerListScope } from "./cache.service.js";

const MIN = 60_000;
const MAX_WAIT_MS = 30 * MIN;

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

async function send(kind, sellerId, items) {
    try {
        const k = KINDS[kind];
        await notifyUser({
            userId: await userIdOf(sellerId), type: k.type,
            ...(items.length === 1 ? k.one(items[0]) : k.many(items.length)),
        });
    } catch (e) {
        console.error(`[listingNotices] ${kind} notice failed for seller`, sellerId, e?.message || e);
    }
}

const windows = new Map(); // "kind:sellerId" -> { items, since, timer }

function arm(key, kind, sellerId, w, ms) {
    clearTimeout(w.timer);
    w.timer = setTimeout(() => {
        if (!w.items.length) { windows.delete(key); return; }
        const items = w.items;
        w.items = []; w.since = 0;
        arm(key, kind, sellerId, w, KINDS[kind].quietMs);
        void send(kind, sellerId, items);
    }, ms);
    w.timer.unref?.();
}

// items: [{ id, name }]. Never throws.
export async function noticeListings(kind, sellerId, items) {
    if (!sellerId || !items?.length) return;
    const list = items.map((x) => ({ id: x.id, name: x.name || "Your product" }));
    const key = `${kind}:${sellerId}`;
    const { quietMs } = KINDS[kind];
    const open = windows.get(key);
    if (!open) {
        const w = { items: [], since: 0, timer: null };
        windows.set(key, w);
        arm(key, kind, sellerId, w, quietMs);
        await send(kind, sellerId, list);
        return;
    }
    open.items.push(...list);
    if (!open.since) open.since = Date.now();
    arm(key, kind, sellerId, open, Math.max(0, Math.min(quietMs, open.since + MAX_WAIT_MS - Date.now())));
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
