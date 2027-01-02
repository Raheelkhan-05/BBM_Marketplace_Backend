// services/rfqNotify.js
// Messages about buyer enquiries (RFQ). All of them are best effort: they never throw and never block the request.
import { supabase } from "../config/supabase.js";
import { groupedNotice } from "./groupedNotices.service.js";

const QUIET_MS = 60_000;
const BUYER_LINK = "/buy/rfq";
const ADMIN_LINK = "/rfqs"; // admin panel

const adminKind = (resubmitted) => ({
    type: resubmitted ? "rfq_resubmitted" : "rfq_review_needed",
    quietMs: QUIET_MS,
    one: (x) => ({
        title: resubmitted ? "Enquiry sent again for review" : "New enquiry to review",
        body: `"${x.name}" is waiting for your review.`,
        link: ADMIN_LINK,
    }),
    many: (n) => ({
        title: resubmitted ? `${n} enquiries sent again for review` : `${n} new enquiries to review`,
        body: `${n} enquiries are waiting for your review.`,
        link: ADMIN_LINK,
    }),
});
const ADMIN_NEW = adminKind(false);
const ADMIN_AGAIN = adminKind(true);

const APPROVED = {
    type: "rfq_approved",
    quietMs: QUIET_MS,
    one: (x) => ({ title: "Your enquiry is live", body: `"${x.name}" has been approved and is now visible to suppliers.`, link: BUYER_LINK }),
    many: (n) => ({ title: `${n} enquiries are live`, body: `${n} of your enquiries have been approved and are now visible to suppliers.`, link: BUYER_LINK }),
};
const REJECTED = {
    type: "rfq_rejected",
    quietMs: QUIET_MS,
    one: (x) => ({ title: "Your enquiry needs changes", body: `"${x.name}" was not approved: ${x.reason}`, link: BUYER_LINK }),
    many: (n) => ({ title: `${n} enquiries need changes`, body: `${n} of your enquiries were not approved. Open them to see why.`, link: BUYER_LINK }),
};
const QUOTE = {
    type: "rfq_quote",
    quietMs: QUIET_MS,
    one: (x) => ({ title: "New quote on your price list", body: `${x.seller || "A supplier"} sent a quote for ${x.name}.`, link: BUYER_LINK }),
    many: (n) => ({ title: `${n} new quotes on your price list`, body: `Suppliers sent ${n} more quotes. Open your price list to compare them.`, link: BUYER_LINK }),
};

const nameOf = (v) => v || "Your enquiry";

async function adminIds() {
    try {
        const { data, error } = await supabase.from("profiles").select("id").eq("role", "admin").is("deleted_at", null);
        if (error) throw error;
        return (data || []).map((r) => r.id);
    } catch (e) {
        console.error("[rfq notify] couldn't load admins:", e?.message || e);
        return [];
    }
}

export async function notifyAdminsNewRfq({ count, name, resubmitted = false }) {
    const items = Array.from({ length: Math.max(1, Number(count) || 1) }, () => ({ name: name || "An enquiry" }));
    const kind = resubmitted ? ADMIN_AGAIN : ADMIN_NEW;
    await Promise.all((await adminIds()).map((id) => groupedNotice(kind, id, items)));
}

export const notifyBuyerRfqApproved = (buyerId, name) => groupedNotice(APPROVED, buyerId, [{ name: nameOf(name) }]);

export const notifyBuyerRfqRejected = (buyerId, name, reason) => groupedNotice(REJECTED, buyerId, [{ name: nameOf(name), reason }]);

export const notifyBuyerNewQuote = (buyerId, { seller, name }) => groupedNotice(QUOTE, buyerId, [{ seller, name: nameOf(name) }]);
