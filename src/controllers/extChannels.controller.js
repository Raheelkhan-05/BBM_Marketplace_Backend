// controllers/extChannels.controller.js — seller + admin handlers for the owned channels, plus the order dispatcher.
import * as ext from "../services/extServices.service.js";
import * as ch from "../services/extChannels.service.js";
import * as adm from "../services/extChannelsAdmin.service.js";

const fail = (res, e, label) => {
    if (e instanceof ext.ExtError) return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) });
    console.error(`[channels] ${label} failed:`, e);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
};
const wrap = (label, fn) => async (req, res) => { try { await fn(req, res); } catch (e) { fail(res, e, label); } };
const list = (v) => String(v || "").split("|").map((s) => s.trim()).filter(Boolean);

/* seller */
export const postOrder = wrap("order", async (req, res) => {   // replaces the plain POST /orders: channel services get their own brief builder
    const b = req.body || {};
    const args = { sellerId: req.sellerId, userId: req.user.id, optionId: b.optionId, qty: b.qty, expectedTotal: b.expectedTotal, termsVersion: b.termsVersion, idempotencyKey: b.idempotencyKey };
    const order = (await ch.isChannelOption(b.optionId))
        ? await ch.purchaseChannel({ ...args, brief: b.brief, quoteFn: ext.quote })
        : await ext.purchase({ ...args, brief: b.brief, reuseBriefFrom: b.reuseBriefFrom });
    res.json({ success: true, order });
});
export const getAudience = wrap("audience", async (req, res) => { res.set("Cache-Control", "private, max-age=30"); res.json({ success: true, ...(await ch.audienceOptions()) }); });
export const getReach = wrap("reach", async (req, res) => res.json({ success: true, reach: await ch.reach({ cities: list(req.query.cities), categories: list(req.query.categories) }) }));
export const getIssues = wrap("issues", async (req, res) => res.json({ success: true, issues: await ch.openIssues() }));
export const postList = wrap("list", async (req, res) =>
    res.json({ success: true, list: await ch.createStaging({ sellerId: req.sellerId, channel: req.body?.channel, text: req.body?.text, consent: req.body?.consent === true }), consentText: ch.CONSENT_TEXT }));

/* cron */
export const cronChannels = wrap("cronChannels", async (req, res) => res.json({ success: true, ...(await ch.runChannelSweep()) }));

/* admin */
export const adminOverview = wrap("overview", async (req, res) => res.json({ success: true, ...(await adm.overview()) }));
export const adminPushSchedule = wrap("pushSchedule", async (req, res) => { const b = req.body || {}; res.json({ success: true, result: await adm.schedulePush({ orderId: req.params.id, adminId: req.user.id, ...b }) }); });
export const adminPushTest = wrap("pushTest", async (req, res) => res.json({ success: true, result: await ch.adminTestPush({ adminId: req.user.id, title: req.body?.title, body: req.body?.body }) }));
export const adminMailSchedule = wrap("mailSchedule", async (req, res) => { const b = req.body || {}; res.json({ success: true, result: await adm.scheduleMail({ orderId: req.params.id, adminId: req.user.id, ...b }) }); });
export const adminMailTest = wrap("mailTest", async (req, res) => { const b = req.body || {}; res.json({ success: true, result: await ch.adminTestMail({ orderId: req.params.id, adminId: req.user.id, ...b }) }); });
export const adminWaCsv = wrap("waCsv", async (req, res) => {
    const f = await ch.adminWaCsv(req.params.id);
    res.set({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${f.name}"`, "Cache-Control": "no-store" });
    res.send(f.csv);
});
export const adminWaStart = wrap("waStart", async (req, res) => res.json({ success: true, result: await adm.waStart({ orderId: req.params.id, adminId: req.user.id }) }));
export const adminWaFinish = wrap("waFinish", async (req, res) => res.json({ success: true, result: await ch.adminWaFinish({ orderId: req.params.id, adminId: req.user.id, sent: req.body?.sent, failed: req.body?.failed }) }));
export const adminCreateIssue = wrap("createIssue", async (req, res) => res.json({ success: true, issue: await ch.adminCreateIssue(req.body || {}, req.user.id) }));
export const adminPatchIssue = wrap("patchIssue", async (req, res) => res.json({ success: true, issue: await ch.adminPatchIssue(req.params.id, req.body || {}) }));
export const adminDeleteIssue = wrap("deleteIssue", async (req, res) => { await ch.adminDeleteIssue(req.params.id); res.json({ success: true }); });
export const adminTestIssue = wrap("testIssue", async (req, res) => res.json({ success: true, result: await adm.testIssue({ id: req.params.id, adminId: req.user.id }) }));
export const adminSendIssue = wrap("sendIssue", async (req, res) => res.json({ success: true, result: await adm.sendIssue({ id: req.params.id, adminId: req.user.id, when: req.body?.when }) }));
export const adminSetAudience = wrap("setAudience", async (req, res) => res.json({ success: true, option: await ch.adminSetAudience(req.params.id, req.body?.maxAudience) }));
export const adminRunSweep = wrap("runSweep", async (req, res) => res.json({ success: true, ...(await ch.runChannelSweep({ budgetMs: 25000 })) }));