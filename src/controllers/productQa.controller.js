// src/controllers/productQa.controller.js
// Product Q&A under each seller listing: a per-product FAQ.
//
// VISIBILITY
//   guests / other buyers : questions that are answered AND not hidden
//   the asker             : their own questions, always (even if the seller hid them: quiet hide)
//   the seller (owner)    : everything for their listings
// Buyers are anonymous to the public ("Buyer", "Buyer 2" ...); only the seller sees who wrote what.
//
// WHO CAN WRITE IN A THREAD
//   the seller            : always
//   the asker             : always (follow-ups)
//   any other signed-in buyer : only on a PUBLIC thread (answered + not hidden), max 3 comments per thread
// Every reply can point at the message it answers (parentId), so conversations are threaded.
//
// SAFE RETRIES
//   The browser sends a clientId with every question/reply. If the same clientId arrives again (a retry after a
//   dropped connection) the original is returned instead of a duplicate being created.
import { supabaseAdmin as db } from "../config/supabase.js";
import { notifyNewQuestion, notifyReply, pingQuestion } from "../services/productQa.service.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const Q_MAX = 600, R_MAX = 1000, LIST_MAX = 60, INBOX_PAGE = 30;
const MAX_QUESTIONS_PER_DAY = 10, MAX_OPEN_PER_LISTING = 3, MAX_REPLIES = 40, MAX_BUYER_STREAK = 3, MAX_THIRD_PARTY_PER_THREAD = 3;

const fail = (res, s, m) => res.status(s).json({ success: false, message: m });
const oops = (res, e, where) => { console.error(`[product qa] ${where}:`, e?.message || e); return fail(res, 500, "Something went wrong. Please try again."); };
const clean = (v, max) => String(v ?? "").replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max).trim();
const clientIdOf = (v) => (CLIENT_ID_RE.test(String(v ?? "")) ? String(v) : null);

const ownerIds = (req) => [req.user?.id, req.sellerProfileId, req.sellerId].filter(Boolean).map(String);
const isOwner = (sellerId, req) => ownerIds(req).includes(String(sellerId));

async function loadListing(id) {
    if (!UUID_RE.test(String(id))) return null;
    const { data, error } = await db.from("seller_product_submissions")
        .select("id, seller_id, generic_product_brand_id, product_name, brand_name, review_status")
        .eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}
async function loadQuestion(id) {
    if (!UUID_RE.test(String(id))) return null;
    const { data, error } = await db.from("product_questions").select("*").eq("id", id).maybeSingle();
    if (error) throw error;
    return data;
}
async function namesOf(ids) {
    const uniq = [...new Set(ids.filter(Boolean).map(String))];
    const out = new Map();
    if (!uniq.length) return out;
    const { data } = await db.from("profiles").select("id, name, email").in("id", uniq);
    (data || []).forEach((p) => out.set(String(p.id), String(p.name || p.email || "Buyer")));
    return out;
}

// rows -> DTOs for a given viewer. `owner` = the seller of these listings.
// viewerId = the company, actorId = the person signed in: a teammate's message shows their name, not "You".
async function hydrate(rows, { viewerId, actorId = viewerId, owner }) {
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const { data: replies, error } = await db.from("product_question_replies")
        .select("id, question_id, author_role, author_id, author_user_id, parent_id, client_id, body, created_at")
        .in("question_id", ids).order("created_at", { ascending: true });
    if (error) throw error;

    const viewer = viewerId ? String(viewerId) : null;
    const me = actorId ? String(actorId) : viewer;
    // The person who wrote it (older rows only know the company).
    const askedBy = (q) => String(q.asked_by || q.buyer_id);
    const writtenBy = (r) => (r.author_id || r.author_user_id ? String(r.author_id || r.author_user_id) : null);

    // Real names are only for the seller, and for the viewer's own team.
    const names = owner
        ? await namesOf([...rows.map(askedBy), ...(replies || []).map(writtenBy)])
        : viewer ? await namesOf([
            ...rows.filter((q) => String(q.buyer_id) === viewer).map(askedBy),
            ...(replies || []).filter((r) => r.author_role === "buyer" && String(r.author_user_id) === viewer).map(writtenBy),
        ].filter((id) => id !== me)) : new Map();
    const youOr = (id) => (!id || id === me ? "You" : names.get(id) || "You");

    const by = new Map();
    (replies || []).forEach((r) => { if (!by.has(r.question_id)) by.set(r.question_id, []); by.get(r.question_id).push(r); });

    return rows.map((q) => {
        const mine = !owner && !!viewer && String(q.buyer_id) === viewer;
        const asker = String(q.buyer_id);

        // Anonymous, stable labels inside ONE thread: the asker is "Buyer", other buyers are "Buyer 2", "Buyer 3" ...
        const labels = new Map();
        let n = 1;
        const labelFor = (uid) => {
            if (viewer && uid === viewer) return "You";
            if (uid === asker) return "Buyer";
            if (!labels.has(uid)) labels.set(uid, `Buyer ${++n}`);
            return labels.get(uid);
        };

        const list = (by.get(q.id) || []).map((r) => {
            const seller = r.author_role === "seller";
            const uid = seller ? null : String(r.author_user_id || q.buyer_id);   // older rows were all written by the asker
            return {
                id: r.id, role: r.author_role, body: r.body, createdAt: r.created_at, parentId: r.parent_id || null,
                mine: owner ? seller : !seller && !!viewer && uid === viewer,
                isAsker: !seller && uid === asker,
                authorName: seller ? (owner ? youOr(writtenBy(r)) : "Seller")
                    : owner ? (names.get(writtenBy(r) || askedBy(q)) || "Buyer")
                        : viewer && uid === viewer ? youOr(writtenBy(r) || askedBy(q)) : labelFor(uid),
                ...(!owner && !seller && viewer && uid === viewer && r.client_id ? { clientId: r.client_id } : {}),
            };
        });

        return {
            id: q.id, submissionId: q.submission_id, brandItemId: q.brand_item_id,
            body: q.body, createdAt: q.created_at, lastActivityAt: q.last_activity_at,
            answered: !!q.answered_at, awaitingSeller: !!q.awaiting_seller,
            commentable: !!q.answered_at && !q.is_hidden,   // any signed-in buyer may add a comment
            mine,
            ...(mine && q.client_id ? { clientId: q.client_id } : {}),
            ...(owner ? { hidden: !!q.is_hidden, askerName: names.get(askedBy(q)) || "Buyer" } : mine ? { askerName: youOr(askedBy(q)) } : {}),
            replies: list,
        };
    });
}

// GET /counts?ids=a,b,c   (public, answered + visible questions only)
export async function getCounts(req, res) {
    try {
        const ids = [...new Set(String(req.query.ids || "").split(",").map((s) => s.trim()).filter((s) => UUID_RE.test(s)))].slice(0, 50);
        if (!ids.length) return res.json({ success: true, counts: {} });
        const { data, error } = await db.rpc("product_qa_counts", { p_ids: ids });
        if (error) throw error;
        const counts = {};
        (data || []).forEach((r) => { counts[r.sid] = Number(r.n); });
        res.set("Cache-Control", "public, max-age=15");
        res.json({ success: true, counts });
    } catch (e) { oops(res, e, "getCounts"); }
}

// GET /listings/:submissionId/questions
export async function listQuestions(req, res) {
    try {
        res.set("Cache-Control", "private, no-cache");
        const sub = await loadListing(req.params.submissionId);
        if (!sub) return fail(res, 404, "Listing not found.");
        const viewerId = req.user?.id && UUID_RE.test(String(req.user.id)) ? String(req.user.id) : null;
        const owner = isOwner(sub.seller_id, req);

        let q = db.from("product_questions").select("*").eq("submission_id", sub.id)
            .order("last_activity_at", { ascending: false }).limit(LIST_MAX);
        if (!owner) {
            q = viewerId
                ? q.or(`and(is_hidden.eq.false,answered_at.not.is.null),buyer_id.eq.${viewerId}`)
                : q.eq("is_hidden", false).not("answered_at", "is", null);
        }
        const { data, error } = await q;
        if (error) throw error;
        res.json({ success: true, role: owner ? "owner" : viewerId ? "buyer" : "guest", items: await hydrate(data || [], { viewerId, actorId: req.actor?.id, owner }) });
    } catch (e) { oops(res, e, "listQuestions"); }
}

// POST /listings/:submissionId/questions { body, clientId? }
export async function postQuestion(req, res) {
    try {
        const viewerId = String(req.user.id);
        const sub = await loadListing(req.params.submissionId);
        if (!sub || sub.review_status !== "approved") return fail(res, 404, "Listing not found.");
        if (isOwner(sub.seller_id, req)) return fail(res, 400, "You can't ask a question on your own listing.");
        const body = clean(req.body?.body, Q_MAX);
        if (body.length < 3) return fail(res, 400, "Please write your question.");

        // A retry of a question that already went through: hand back the original, before any limit is checked.
        const clientId = clientIdOf(req.body?.clientId);
        if (clientId) {
            const { data: dup } = await db.from("product_questions").select("*").eq("buyer_id", viewerId).eq("client_id", clientId).maybeSingle();
            if (dup) { const [item] = await hydrate([dup], { viewerId, actorId: req.actor?.id, owner: false }); return res.json({ success: true, item, duplicate: true }); }
        }

        const since = new Date(Date.now() - 864e5).toISOString();
        const [day, open, mute] = await Promise.all([
            db.from("product_questions").select("id", { count: "exact", head: true }).eq("buyer_id", viewerId).gte("created_at", since),
            db.from("product_questions").select("id", { count: "exact", head: true }).eq("buyer_id", viewerId).eq("submission_id", sub.id).is("answered_at", null),
            db.from("product_question_mutes").select("buyer_id").eq("seller_id", sub.seller_id).eq("buyer_id", viewerId).maybeSingle(),
        ]);
        if ((day.count || 0) >= MAX_QUESTIONS_PER_DAY) return fail(res, 429, "You've asked a lot of questions today. Please try again tomorrow.");
        if ((open.count || 0) >= MAX_OPEN_PER_LISTING) return fail(res, 429, "Please wait for the seller to answer your earlier questions on this listing.");
        const muted = !!mute.data;

        const { data: row, error } = await db.from("product_questions").insert({
            submission_id: sub.id, brand_item_id: sub.generic_product_brand_id, seller_id: sub.seller_id,
            buyer_id: viewerId, asked_by: String(req.actor?.id || viewerId), body, is_hidden: muted, client_id: clientId,
        }).select("*").single();

        if (error) {
            // Two retries raced each other: the unique index let one through. Return that one.
            if (error.code === "23505" && clientId) {
                const { data: dup } = await db.from("product_questions").select("*").eq("buyer_id", viewerId).eq("client_id", clientId).maybeSingle();
                if (dup) { const [item] = await hydrate([dup], { viewerId, actorId: req.actor?.id, owner: false }); return res.json({ success: true, item, duplicate: true }); }
            }
            throw error;
        }

        if (!muted) void notifyNewQuestion({ question: row, listing: sub }).catch((e) => console.error("[product qa] notify failed:", e?.message || e));
        const [item] = await hydrate([row], { viewerId, actorId: req.actor?.id, owner: false });
        res.json({ success: true, item });
    } catch (e) { oops(res, e, "postQuestion"); }
}

// POST /questions/:id/replies { body, parentId?, clientId? }
export async function postReply(req, res) {
    try {
        const viewerId = String(req.user.id);
        const q = await loadQuestion(req.params.id);
        if (!q) return fail(res, 404, "Question not found.");
        const seller = isOwner(q.seller_id, req);
        const asker = String(q.buyer_id) === viewerId;
        const publicThread = !!q.answered_at && !q.is_hidden;
        if (!seller && !asker && !publicThread) return fail(res, 403, "You can't reply to this question.");
        const role = seller ? "seller" : "buyer";

        const body = clean(req.body?.body, R_MAX);
        if (!body) return fail(res, 400, "Write a reply first.");

        // A retry of a reply that already went through.
        const clientId = clientIdOf(req.body?.clientId);
        if (clientId) {
            const { data: dup } = await db.from("product_question_replies").select("id").eq("author_user_id", viewerId).eq("client_id", clientId).maybeSingle();
            if (dup) return res.json({ success: true, replyId: dup.id, duplicate: true });
        }

        // The message being answered must belong to this same question.
        let parent = null;
        if (req.body?.parentId) {
            if (!UUID_RE.test(String(req.body.parentId))) return fail(res, 400, "That message no longer exists.");
            const { data: p, error: pErr } = await db.from("product_question_replies")
                .select("id, question_id, author_role, author_user_id").eq("id", req.body.parentId).maybeSingle();
            if (pErr) throw pErr;
            if (!p || String(p.question_id) !== String(q.id)) return fail(res, 400, "That message no longer exists.");
            parent = p;
        }

        if (q.reply_count >= MAX_REPLIES) return fail(res, 429, "This conversation has reached its limit.");
        if (role === "buyer") {
            const { data: last, error: lErr } = await db.from("product_question_replies").select("author_role")
                .eq("question_id", q.id).order("created_at", { ascending: false }).limit(MAX_BUYER_STREAK);
            if (lErr) throw lErr;
            if ((last || []).length >= MAX_BUYER_STREAK && last.every((r) => r.author_role === "buyer")) {
                return fail(res, 429, "Please wait for the seller to reply.");
            }
            if (!asker) {
                const { count, error: cErr } = await db.from("product_question_replies").select("id", { count: "exact", head: true })
                    .eq("question_id", q.id).eq("author_user_id", viewerId);
                if (cErr) throw cErr;
                if ((count || 0) >= MAX_THIRD_PARTY_PER_THREAD) return fail(res, 429, "You've added the maximum number of comments to this question.");
            }
        }

        const { data: reply, error } = await db.from("product_question_replies")
            .insert({
                question_id: q.id, author_role: role, author_id: String(req.actor?.id || viewerId), author_user_id: viewerId,
                parent_id: parent?.id || null, client_id: clientId, body,
            })
            .select("id, body, created_at").single();
        if (error) {
            if (error.code === "23505" && clientId) {
                const { data: dup } = await db.from("product_question_replies").select("id").eq("author_user_id", viewerId).eq("client_id", clientId).maybeSingle();
                if (dup) return res.json({ success: true, replyId: dup.id, duplicate: true });
            }
            throw error;
        }

        const now = new Date().toISOString();
        const patch = { reply_count: (q.reply_count || 0) + 1, last_activity_at: now };
        if (role === "seller") { patch.awaiting_seller = false; patch.answered_at = q.answered_at || now; }
        else patch.awaiting_seller = true;   // any buyer message lands in the seller's "Needs reply"
        const { data: updated, error: uErr } = await db.from("product_questions").update(patch).eq("id", q.id).select("*").single();
        if (uErr) throw uErr;

        const listing = await loadListing(q.submission_id);
        const parentAuthorId = parent && parent.author_role === "buyer" ? String(parent.author_user_id || q.buyer_id) : null;
        void notifyReply({
            question: { ...updated, seller_wa_at: q.seller_wa_at, buyer_wa_at: q.buyer_wa_at }, listing, reply, role,
            authorId: role === "buyer" ? viewerId : null, parentAuthorId,
        }).catch((e) => console.error("[product qa] notify failed:", e?.message || e));
        res.json({ success: true, replyId: reply.id });
    } catch (e) { oops(res, e, "postReply"); }
}

// PATCH /questions/:id/hide { hidden?: boolean (default true), mute?: boolean }
// Silent by design: nobody is notified. The asker still sees their own question.
export async function hideQuestion(req, res) {
    try {
        const q = await loadQuestion(req.params.id);
        if (!q) return fail(res, 404, "Question not found.");
        if (!isOwner(q.seller_id, req)) return fail(res, 403, "Only the seller can do this.");
        const hidden = req.body?.hidden !== false;

        const { error } = await db.from("product_questions").update({ is_hidden: hidden }).eq("id", q.id);
        if (error) throw error;

        if (req.body?.mute === true) {
            const m = await db.from("product_question_mutes").upsert({ seller_id: q.seller_id, buyer_id: q.buyer_id }, { onConflict: "seller_id,buyer_id" });
            if (m.error) throw m.error;
            const h = await db.from("product_questions").update({ is_hidden: true }).eq("seller_id", q.seller_id).eq("buyer_id", q.buyer_id);
            if (h.error) throw h.error;
        } else if (req.body?.mute === false) {
            const m = await db.from("product_question_mutes").delete().eq("seller_id", q.seller_id).eq("buyer_id", q.buyer_id);
            if (m.error) throw m.error;
        }
        pingQuestion(q);
        res.json({ success: true });
    } catch (e) { oops(res, e, "hideQuestion"); }
}

const sellerIdsOf = (req) => [...new Set([req.sellerId, req.sellerProfileId].filter(Boolean).map(String))];

// GET /inbox?status=pending|all|hidden&offset=
export async function listInbox(req, res) {
    try {
        res.set("Cache-Control", "private, no-store");
        const ids = sellerIdsOf(req);
        if (!ids.length) return res.json({ success: true, items: [], hasMore: false, pending: 0 });
        const status = ["pending", "all", "hidden"].includes(req.query.status) ? req.query.status : "pending";
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

        let q = db.from("product_questions")
            .select("*, listing:seller_product_submissions!submission_id(product_name, brand_name, image)")
            .in("seller_id", ids).order("last_activity_at", { ascending: false }).range(offset, offset + INBOX_PAGE);
        if (status === "pending") q = q.eq("awaiting_seller", true).eq("is_hidden", false);
        else if (status === "hidden") q = q.eq("is_hidden", true);
        else q = q.eq("is_hidden", false);

        const [{ data, error }, pend] = await Promise.all([
            q,
            db.from("product_questions").select("id", { count: "exact", head: true }).in("seller_id", ids).eq("awaiting_seller", true).eq("is_hidden", false),
        ]);
        if (error) throw error;
        const rows = data || [];
        const page = rows.slice(0, INBOX_PAGE);
        const dtos = await hydrate(page, { viewerId: String(req.user.id), actorId: req.actor?.id, owner: true });
        res.json({
            success: true, pending: pend.count || 0, hasMore: rows.length > INBOX_PAGE,
            items: dtos.map((d, i) => ({
                ...d,
                product: { name: page[i].listing?.product_name || "Product", brand: page[i].listing?.brand_name || null, image: page[i].listing?.image || null },
            })),
        });
    } catch (e) { oops(res, e, "listInbox"); }
}

// GET /inbox/count
export async function inboxCount(req, res) {
    try {
        res.set("Cache-Control", "private, no-store");
        const ids = sellerIdsOf(req);
        if (!ids.length) return res.json({ success: true, pending: 0 });
        const { count, error } = await db.from("product_questions").select("id", { count: "exact", head: true })
            .in("seller_id", ids).eq("awaiting_seller", true).eq("is_hidden", false);
        if (error) throw error;
        res.json({ success: true, pending: count || 0 });
    } catch (e) { oops(res, e, "inboxCount"); }
}