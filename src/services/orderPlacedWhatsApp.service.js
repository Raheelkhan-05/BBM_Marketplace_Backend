// services/orderPlacedWhatsApp.service.js
// The "order placed" WhatsApp for the buyer: the company owner, and the team member who placed the order.
// One message per phone number. Best effort: never throws, and callers don't wait for it.
import { supabase } from "../config/supabase.js";
import { sendOrderUpdateWhatsApp } from "./whatsapp.service.js";

const REPEAT_MS = 10 * 60_000;
const recent = new Map(); // repeatKey -> time sent

// Going back to the cart and trying again makes a new order group each time: don't message for every try.
function isRepeat(key) {
    const now = Date.now();
    for (const [k, at] of recent) if (now - at > REPEAT_MS) recent.delete(k);
    if (recent.has(key)) return true;
    recent.set(key, now);
    return false;
}

export async function sendOrderPlacedWhatsApp({ buyerId, actorId, headline, detail, repeatKey = null }) {
    try {
        if (repeatKey && isRepeat(`${buyerId}:${actorId || buyerId}:${repeatKey}`)) return;
        const { data: people, error } = await supabase.from("profiles").select("name, phone")
            .in("id", [...new Set([buyerId, actorId || buyerId])]);
        if (error) throw error;
        const byPhone = new Map((people || []).filter((p) => p.phone).map((p) => [String(p.phone), p]));
        await Promise.all([...byPhone.values()].map((person) =>
            sendOrderUpdateWhatsApp({
                to: person.phone, name: person.name, headline, detail,
                footer: "Track your order anytime in the app.",
            }).catch((e) => console.error("[order placed] whatsapp failed:", e?.message || e))
        ));
    } catch (e) {
        console.error("[order placed] whatsapp failed:", e?.message || e);
    }
}
