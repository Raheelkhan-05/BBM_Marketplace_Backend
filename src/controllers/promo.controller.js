// controllers/promo.controller.js — buyer promo profile, push, prefs, tracked links, unsubscribe.
import * as p from "../services/promo.service.js";

const wrap = (label, fn) => async (req, res) => {
    try { await fn(req, res); }
    catch (e) {
        if (e.status) return res.status(e.status).json({ success: false, message: e.message });
        console.error(`[promo] ${label} failed:`, e);
        res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
    }
};
const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title></head>
<body style="margin:0;background:#f4f6f7;font-family:Arial,Helvetica,sans-serif;color:#141b22"><div style="max-width:420px;margin:12vh auto;background:#fff;border-radius:14px;padding:28px;text-align:center">
<h1 style="font-size:20px;margin:0 0 10px">${title}</h1>${body}</div></body></html>`;

export const getKey = wrap("key", async (req, res) => res.json({ success: true, key: p.vapidKey() }));
export const putProfile = wrap("profile", async (req, res) => { await p.syncProfile(req.user.id, req.body); res.json({ success: true }); });
export const getPrefs = wrap("prefs", async (req, res) => res.json({ success: true, prefs: await p.getPrefs(req.user.id) }));
export const putPrefs = wrap("setPrefs", async (req, res) => res.json({ success: true, prefs: await p.setPrefs(req.user.id, req.body) }));
export const postSubscribe = wrap("subscribe", async (req, res) => { await p.subscribe(req.user.id, req.body, req.headers["user-agent"]); res.json({ success: true }); });
export const postUnsubscribePush = wrap("unsubPush", async (req, res) => { await p.unsubscribePush(req.user.id, req.body?.endpoint); res.json({ success: true }); });

const redirect = (resolver) => async (req, res) => {
    let to = p.siteUrl("/");
    try { to = await resolver(req.params.token); } catch (e) { console.error("[promo] click failed:", e?.message || e); }
    res.set("Cache-Control", "no-store").redirect(302, to);
};
export const clickPush = redirect(p.resolvePushClick);
export const clickMail = redirect(p.resolveMailClick);
export const clickNews = redirect(p.resolveNewsClick);

// GET shows a confirm button (mail scanners open links, so GET must not unsubscribe). POST does it (also the one-click header).
export const unsubPage = (req, res) => {
    res.set("Cache-Control", "no-store");
    if (!p.validUnsubToken(req.params.token)) return res.status(400).send(page("This link is not valid", "<p>Please use the link in your latest email.</p>"));
    res.send(page("Unsubscribe", `<p style="color:#5b6672">You will stop getting promotional emails from BBM and its sellers. Order and account messages are not affected.</p>
<form method="post"><button style="background:#0b5563;color:#fff;border:0;border-radius:10px;padding:12px 22px;font-size:15px;font-weight:bold;cursor:pointer">Yes, unsubscribe me</button></form>`));
};
export const unsubDo = async (req, res) => {
    const ok = await p.unsubscribeByToken(req.params.token).catch(() => false);
    res.set("Cache-Control", "no-store").status(ok ? 200 : 400).send(page(ok ? "You are unsubscribed" : "This link is not valid", ok ? "<p>You will not get promotional emails from us any more.</p>" : "<p>Please use the link in your latest email.</p>"));
};