// services/walletNotifications.service.js
//
// The seller's wallet WhatsApp messages:
//   stopped -> the wallet got blocked, so the listings are hidden and no new orders come in (once per blocked spell)
//   resumed -> the wallet is fine again after such a warning
//   topup   -> money was added (joined with "resumed" when both happen together)
//
// The balance and the blocked rule live in the Postgres wallet functions, so the only way to know "did this just
// change?" is to ask wallet_get_status after them. Call this after every rpc that can move a seller's wallet.
// seller_wallets.low_balance_notified remembers the warning (sql/wallet_whatsapp.sql).
import { supabase } from "../config/supabase.js";
import { sendWalletWhatsApp } from "./whatsapp.service.js";

const WALLET_URL = `${(process.env.FRONTEND_URL || "https://www.bbm.business").trim().replace(/\/+$/, "")}/sell/wallet`;
const warnedHere = new Set(); // used only if the column is missing, so a seller is never warned again and again

const money = (n) => `${n < 0 ? "-" : ""}₹${Math.abs(n).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// Turns the "warned" mark on or off. True only for the one call that really changed it, so two orders at the
// same moment still give one message.
async function setWarned(sellerId, on) {
    const { data, error } = await supabase.from("seller_wallets")
        .update({ low_balance_notified: on }).eq("seller_id", sellerId).eq("low_balance_notified", !on).select("seller_id");
    if (!error) return !!data?.length;
    console.error("[wallet] low_balance_notified not saved, run sql/wallet_whatsapp.sql:", error.message);
    if (on === warnedHere.has(sellerId)) return false;
    if (on) warnedHere.add(sellerId); else warnedHere.delete(sellerId);
    return true;
}

// Notifications belong to the login user; some callers only have the seller_profiles id, so it is looked up here.
async function ownerOf(sellerId, fallbackUserId) {
    const { data: seller } = await supabase.from("seller_profiles").select("user_id").eq("id", sellerId).maybeSingle();
    const userId = seller?.user_id || fallbackUserId;
    if (!userId) return null;
    const { data } = await supabase.from("profiles").select("name, phone").eq("id", userId).maybeSingle();
    return data;
}

// topUp: rupees just added to the wallet, if that is why this is called. Never throws.
export async function notifyIfWalletJustBlocked({ sellerId, sellerUserId, topUp = 0 }) {
    if (!sellerId) return;
    try {
        const { data: wallet, error } = await supabase.rpc("wallet_get_status", { p_seller_id: sellerId }).single();
        if (error || !wallet) return;

        const blocked = !!wallet.is_blocked;
        const changed = await setWarned(sellerId, blocked);
        const added = Number(topUp) > 0;
        if (!changed && !added) return;

        const owner = await ownerOf(sellerId, sellerUserId);
        if (!owner?.phone) return;

        // In monthly billing the number is what the seller owes, not a balance, so it is not shown as one.
        const monthly = wallet.billing_mode === "monthly";
        void sendWalletWhatsApp({
            to: owner.phone, name: owner.name, link: WALLET_URL,
            kind: blocked ? (added ? "topup" : "stopped") : changed ? "resumed" : "topup",
            balance: monthly || wallet.balance_due == null ? null : money(Number(wallet.balance_due)),
            amount: added ? money(Number(topUp)) : null,
            unpaid: monthly, stillStopped: blocked,
        }).catch((e) => console.error("[wallet] whatsapp failed:", e?.message || e));
    } catch (e) {
        console.error("[wallet] message failed:", e?.message || e);
    }
}
