// controllers/salesMonitorLists.controller.js
//
// Admin-only full-page Sales monitor lists.
//   GET /api/sales-monitor/enquiries
//   GET /api/sales-monitor/orders
//
// Date filtering matches records that were created in the range, whose latest activity is in the range,
// or that have ANY historical activity entry in the range.
//   Enquiry activity: sales_thread_entries    Order activity: order_book_events
//
// Mount under /api/sales-monitor AFTER requireAuth, with requireSalesMonitorAdmin on both routes.

import { supabase, supabaseAdmin } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";
import { isUuid } from "../services/rfqValidation.js";
import { STATUSES as ORDER_STATUSES } from "../services/orderBook.service.js";
import { parseListIds, tagDefsFor } from "../services/salesLists.service.js";
import { syncThreadViews } from "../services/salesThreadSync.service.js";
import { bumpVer } from "../services/cache.service.js";
import { forgetThread } from "../services/salesChat.service.js";
import { MOVE_MAX, creatorsOf, moveEnquiries, salespersonCandidates, transfersReady, withOpenCounts } from "../services/salesHandover.service.js";

// Data client. Access is already restricted to company admins and every query is scoped to the company,
// so the service client is used to make sure RLS never hides teammates' records from the admin.
// Switch to `supabase` if you want RLS to apply again.
const db = supabaseAdmin || supabase;

const fail = (res, status, message) => res.status(status).json({ success: false, message });

const HEAT_KEYS = ["hot", "warm", "cold", "dead"];
const ENQUIRY_STATUSES = ["open", "won", "lost", "reminder", "cold", "unread"];
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const UNREAD_IDS_MAX = 500;

// The calling admin's own unread numbers (only threads they are a participant of).
async function unreadOf(actorId) {
    const out = new Map();
    const { data, error } = await db.rpc("sales_chat_unread", { p_user: actorId });
    if (error) { console.error("[sales monitor lists] unread lookup failed:", error.message); return out; }
    for (const r of data || []) {
        if ((r.n_unread || 0) > 0) out.set(r.n_enquiry_id, { unread: r.n_unread || 0, mentions: r.n_mentions || 0 });
    }
    return out;
}
const MAX_LIMIT = 100;
const ACTIVITY_PAGE_SIZE = 1000;

function safeSearch(raw) {
    return String(raw || "").replace(/[%_,()\\*]/g, " ").trim().slice(0, 80);
}

function pageOf(query) {
    const limitRaw = Number.parseInt(query.limit, 10);
    const offsetRaw = Number.parseInt(query.offset, 10);
    return {
        limit: Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 15, 1), MAX_LIMIT),
        offset: Math.max(Number.isFinite(offsetRaw) ? offsetRaw : 0, 0),
    };
}

function validDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split("-").map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    return check.getUTCFullYear() === y && check.getUTCMonth() === m - 1 && check.getUTCDate() === d;
}

// from/to are inclusive calendar dates in India time.
function dateRange(query) {
    const from = query.from == null ? "" : String(query.from);
    const to = query.to == null ? "" : String(query.to);

    if ((from && !validDate(from)) || (to && !validDate(to))) {
        return { error: "Use valid from/to dates in YYYY-MM-DD format." };
    }
    if (from && to && from > to) return { error: "The from date must not be after the to date." };

    const start = from ? new Date(`${from}T00:00:00+05:30`).toISOString() : null;
    const endExclusive = to ? new Date(Date.parse(`${to}T00:00:00+05:30`) + 24 * 60 * 60 * 1000).toISOString() : null;
    return { start, endExclusive };
}

// -----------------------------------------------------------------------------
// ADMIN ACCESS
// -----------------------------------------------------------------------------

function monitorScope(req, res) {
    const scope = req.salesMonitor;   // set by requireSalesMonitorAdmin
    if (!scope?.companyId || !scope?.actorId) {
        fail(res, 403, "Only company admins can access the Sales monitor.");
        return null;
    }
    return scope;
}

// Company owner and team admin only.
export async function requireSalesMonitorAdmin(req, res, next) {
    try {
        if (!req.user?.id) return fail(res, 401, "Please sign in again.");

        const actorId = req.actor?.id || req.user.id;
        const ctx = await getTeamContext(actorId);
        const role = String(ctx?.role || "").toLowerCase();

        const owner = ctx?.isMember === false && actorId === req.user.id;
        const adminMember = !!ctx?.isMember && ["admin", "owner", "administrator"].includes(role);

        if (!owner && !adminMember) return fail(res, 403, "Only company admins can access the Sales monitor.");

        req.salesMonitor = { companyId: req.user.id, actorId, teamId: ctx?.teamId || null };
        return next();
    } catch (e) {
        console.error("[sales monitor lists] access check failed:", e?.message || e);
        return fail(res, 500, "Couldn't verify Sales monitor access.");
    }
}

// -----------------------------------------------------------------------------
// ACTIVITY DATE FILTERING
// -----------------------------------------------------------------------------

// Distinct record ids that have at least one activity entry inside the selected dates (paged past the 1000-row cap).
// scope = { parentTable, parentColumn, companyId } limits the lookup to this company's records via an inner join,
// so other companies' activity never ends up in the id list. If the join isn't available it falls back to unscoped.
async function getActivityRecordIds(table, foreignKey, dates, scope) {
    if (!dates.start && !dates.endExclusive) return [];

    const run = async (scoped) => {
        const ids = new Set();
        let offset = 0;

        while (true) {
            const select = scoped
                ? `${foreignKey}, id, created_at, ${scope.parentTable}!inner(${scope.parentColumn})`
                : `${foreignKey}, id, created_at`;

            let query = db.from(table).select(select).not(foreignKey, "is", null);
            if (scoped) query = query.eq(`${scope.parentTable}.${scope.parentColumn}`, scope.companyId);
            if (dates.start) query = query.gte("created_at", dates.start);
            if (dates.endExclusive) query = query.lt("created_at", dates.endExclusive);

            const { data, error } = await query
                .order("created_at", { ascending: true })
                .order("id", { ascending: true })
                .range(offset, offset + ACTIVITY_PAGE_SIZE - 1);
            if (error) throw error;

            const rows = data || [];
            for (const row of rows) {
                const recordId = row[foreignKey];
                if (recordId && isUuid(recordId)) ids.add(recordId);
            }
            if (rows.length < ACTIVITY_PAGE_SIZE) break;
            offset += ACTIVITY_PAGE_SIZE;
        }
        return [...ids];
    };

    if (scope) {
        try {
            return await run(true);
        } catch (e) {
            console.error("[sales monitor lists] scoped activity lookup failed, falling back:", e?.message || e);
        }
    }
    return run(false);
}

function timestampRangeCondition(column, dates) {
    const parts = [];
    if (dates.start) parts.push(`${column}.gte.${dates.start}`);
    if (dates.endExclusive) parts.push(`${column}.lt.${dates.endExclusive}`);
    if (!parts.length) return null;
    return parts.length === 1 ? parts[0] : `and(${parts.join(",")})`;
}

// created in range OR latest activity in range OR any historical activity in range
function dateActivityCondition(dates, activityIds, activityColumn = "last_activity_at") {
    if (!dates.start && !dates.endExclusive) return null;

    const alternatives = [
        timestampRangeCondition("created_at", dates),
        timestampRangeCondition(activityColumn, dates),
    ].filter(Boolean);

    if (activityIds?.length) alternatives.push(`id.in.(${activityIds.join(",")})`);

    return alternatives.length === 1 ? alternatives[0] : `or(${alternatives.join(",")})`;
}

// actor + search + date are combined into ONE logical expression so they never replace each other
function applyMonitorConditions(query, conditions) {
    const valid = conditions.filter(Boolean);
    if (!valid.length) return query;
    return query.or(valid.length === 1 ? valid[0] : `and(${valid.join(",")})`);
}

// -----------------------------------------------------------------------------
// ENQUIRY FILTERS
// -----------------------------------------------------------------------------

function applyEnquiryCommon(query, { companyId, actorId, ownedOnly, search, dates, activityIds = [] }) {
    query = query.eq("buyer_id", companyId).eq("source", "sales");

    const conditions = [];
    if (actorId && ownedOnly) query = query.eq("created_by_actor_id", actorId);
    else if (actorId) conditions.push(`or(created_by_actor_id.eq.${actorId},last_updated_by_actor_id.eq.${actorId})`);
    const dateCondition = dateActivityCondition(dates, activityIds, "last_activity_at");
    if (dateCondition) conditions.push(dateCondition);

    for (const word of String(search || "").replace(/\+91[\s-]*/g, "").split(/\s+/).filter(Boolean).slice(0, 6)) {
        query = query.ilike("sales_search", `%${word}%`);
    }
    return applyMonitorConditions(query, conditions);
}

function applyEnquiryStatus(query, status, unreadIds = []) {
    if (status === "unread") return query.in("id", unreadIds.length ? unreadIds : [NIL_UUID]);
    if (status === "open") return query.neq("status", "closed");
    if (status === "won") return query.eq("status", "closed").eq("sales_outcome", "won");
    if (status === "lost") return query.eq("status", "closed").eq("sales_outcome", "lost");
    if (status === "reminder") return query.neq("status", "closed").not("reminder_at", "is", null);
    if (status === "cold") return query.eq("sales_kind", "cold_call");
    return query;
}

// Lead heat is a plain AND filter, kept outside the combined actor / search / date expression.
function applyHeat(query, heat) {
    if (heat === "none") return query.is("sales_heat", null);
    if (HEAT_KEYS.includes(heat)) return query.eq("sales_heat", heat);
    return query;
}

// Filter by the chosen lists (any of them). Needs the embedded relation in the select string.
const withLists = (cols, ids) => (ids.length ? `${cols}, sales_list_items!inner(list_id)` : cols);
const applyLists = (q, ids) => (ids.length ? q.in("sales_list_items.list_id", ids) : q);

// -----------------------------------------------------------------------------
// PROFILE NAMES
// -----------------------------------------------------------------------------

const GENERIC_NAMES = new Set([
    "salesperson", "sales person", "sales", "sales executive", "team member", "teammember",
    "teammate", "member", "staff", "employee", "user", "unnamed", "unknown",
]);
const realName = (v) => {
    const s = String(v || "").trim();
    return s && !GENERIC_NAMES.has(s.toLowerCase().replace(/[\s_-]+/g, " ")) ? s : "";
};
// first real name wins: live profile first, then whatever was saved on the row
const pickName = (...candidates) => {
    for (const c of candidates) { const n = realName(c); if (n) return n; }
    return "";
};
// "Salesperson: hello" -> "Raheelkhan: hello"
const fixPreview = (preview, name) => {
    const text = String(preview || "");
    const m = /^([^:]{1,40}):\s/.exec(text);
    return m && name && !realName(m[1]) ? `${name}: ${text.slice(m[0].length)}` : text;
};

async function profileNames(ids) {
    const unique = [...new Set((ids || []).filter(Boolean))];
    if (!unique.length) return new Map();

    const { data, error } = await supabaseAdmin.from("profiles").select("id, name, email, phone").in("id", unique);
    if (error) {
        console.error("[sales monitor lists] profile names lookup failed:", error.message);
        return new Map();
    }
    return new Map((data || []).map((p) => [p.id, realName(p.name) || p.email || p.phone || ""]));
}

async function countOrThrow(query) {
    const result = await query;
    if (result.error) throw result.error;
    return result.count || 0;
}

// Quotes, latest thread entry, people's names, lists and first creators of the rows on one page.
async function rowDetails(rows) {
    const ids = rows.map((r) => r.id);
    if (!ids.length) return { quoteCounts: new Map(), latestByEnquiry: new Map(), names: new Map(), tagDefs: new Map(), creators: new Map() };

    const [quoteRows, latestEntries, names, tagDefs, creators] = await Promise.all([
        db.from("sales_quotes").select("enquiry_id").in("enquiry_id", ids),
        db.from("sales_thread_entries")
            .select("enquiry_id, author_id, author_name, created_at, id")
            .in("enquiry_id", ids)
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .limit(1000),
        profileNames(rows.flatMap((r) => [r.created_by_actor_id, r.last_updated_by_actor_id])),
        tagDefsFor(ids),
        creatorsOf(ids),
    ]);
    if (quoteRows.error) throw quoteRows.error;
    if (latestEntries.error) throw latestEntries.error;

    const quoteCounts = new Map();
    for (const q of quoteRows.data || []) quoteCounts.set(q.enquiry_id, (quoteCounts.get(q.enquiry_id) || 0) + 1);

    // Latest entry per enquiry: fallback for older rows without updater fields.
    const latestByEnquiry = new Map();
    for (const entry of latestEntries.data || []) {
        if (!latestByEnquiry.has(entry.enquiry_id)) latestByEnquiry.set(entry.enquiry_id, entry);
    }
    // Only those older rows can need a name that wasn't asked for yet.
    const missing = rows.filter((r) => !r.last_updated_by_actor_id)
        .map((r) => latestByEnquiry.get(r.id)?.author_id).filter((id) => id && !names.has(id));
    if (missing.length) for (const [id, name] of await profileNames(missing)) names.set(id, name);

    return { quoteCounts, latestByEnquiry, names, tagDefs, creators };
}

// -----------------------------------------------------------------------------
// GET /api/sales-monitor/enquiries
//   ?actorId= &q= &status=open|won|lost|reminder|cold &heat=hot|warm|cold|dead|none
//   &from=YYYY-MM-DD &to=YYYY-MM-DD &limit= &offset=
//   &owned=1  the person filter means "owned by" only (used while choosing enquiries to transfer)
//   &ids=1    only { id, ownerId } of everything that matches, for "select all" (up to MOVE_MAX)
// -----------------------------------------------------------------------------

export async function listMonitorEnquiries(req, res) {
    try {
        res.set("Cache-Control", "no-store");

        const scope = monitorScope(req, res);
        if (!scope) return;

        const actorFilter = req.query.actorId ? String(req.query.actorId) : "";
        if (actorFilter && !isUuid(actorFilter)) return fail(res, 400, "Invalid salesperson filter.");

        const { start, endExclusive, error: dateError } = dateRange(req.query);
        if (dateError) return fail(res, 400, dateError);

        const dates = { start, endExclusive };
        const { limit, offset } = pageOf(req.query);
        const search = safeSearch(req.query.q);
        const status = ENQUIRY_STATUSES.includes(req.query.status) ? req.query.status : "";
        const heat = [...HEAT_KEYS, "none"].includes(req.query.heat) ? req.query.heat : "";
        const listIds = parseListIds(req.query.lists);
        // Every trip to the database costs time, so whatever doesn't need another answer first goes together.
        const [unread, activityIds, canTransfer] = await Promise.all([
            unreadOf(scope.actorId),
            dates.start || dates.endExclusive
                ? getActivityRecordIds("sales_thread_entries", "enquiry_id", dates, {
                    parentTable: "rfq_enquiries",
                    parentColumn: "buyer_id",
                    companyId: scope.companyId,
                })
                : [],
            transfersReady(),
        ]);
        const unreadIds = [...unread.keys()].slice(0, UNREAD_IDS_MAX).sort();

        const filters = { companyId: scope.companyId, actorId: actorFilter, ownedOnly: req.query.owned === "1", search, dates, activityIds };

        if (req.query.ids === "1") {
            let q = db.from("rfq_enquiries").select(withLists("id, created_by_actor_id", listIds), { count: "exact" });
            q = applyLists(applyEnquiryCommon(q, filters), listIds);
            const { data, error, count } = await applyHeat(applyEnquiryStatus(q, status, unreadIds), heat)
                .order("last_message_at", { ascending: false, nullsFirst: false }).order("id", { ascending: true }).range(0, MOVE_MAX - 1);
            if (error) throw error;
            return res.json({ success: true, total: count ?? 0, items: (data || []).map((r) => ({ id: r.id, ownerId: r.created_by_actor_id || null })) });
        }

        let listQuery = db.from("rfq_enquiries").select(withLists("*", listIds), { count: "exact" });
        listQuery = applyLists(applyEnquiryCommon(listQuery, filters), listIds);
        listQuery = applyHeat(applyEnquiryStatus(listQuery, status, unreadIds), heat)
            .order("last_message_at", { ascending: false, nullsFirst: false })
            .order("id", { ascending: true })
            .range(offset, offset + limit - 1);

        // Status tab counts: same filters as the list (including heat), except the selected status.
        // Including heat keeps the tab numbers consistent with the rows the person actually sees.
        const countsQuery = (nextStatus = "") => {
            let q = db.from("rfq_enquiries").select(withLists("id", listIds), { count: "exact", head: true });
            q = applyLists(applyEnquiryCommon(q, filters), listIds);
            q = applyHeat(q, heat);
            return applyEnquiryStatus(q, nextStatus, unreadIds);
        };

        const heatCountQuery = (h) => {
            let q = db.from("rfq_enquiries").select(withLists("id", listIds), { count: "exact", head: true });
            q = applyLists(applyEnquiryCommon(q, filters), listIds);
            q = applyEnquiryStatus(q, status, unreadIds);
            return applyHeat(q, h);
        };

        // The details of the rows start as soon as the rows are there, without waiting for the counts.
        const withDetails = async () => {
            const found = await listQuery;
            if (found.error) throw found.error;
            return { list: found, details: await rowDetails(found.data || []) };
        };

        const [
            { list, details }, all, open, reminder, cold, won, lost, unreadCount,
            hHot, hWarm, hCold, hDead, hNone,
        ] = await Promise.all([
            withDetails(),
            countOrThrow(countsQuery()),
            countOrThrow(countsQuery("open")),
            countOrThrow(countsQuery("reminder")),
            countOrThrow(countsQuery("cold")),
            countOrThrow(countsQuery("won")),
            countOrThrow(countsQuery("lost")),
            unreadIds.length ? countOrThrow(countsQuery("unread")) : 0,
            countOrThrow(heatCountQuery("hot")),
            countOrThrow(heatCountQuery("warm")),
            countOrThrow(heatCountQuery("cold")),
            countOrThrow(heatCountQuery("dead")),
            countOrThrow(heatCountQuery("none")),
        ]);

        const rows = list.data || [];
        const { quoteCounts, latestByEnquiry, names, tagDefs, creators } = details;

        const items = rows.map((r) => {
            const latest = latestByEnquiry.get(r.id);
            const createdId = r.created_by_actor_id || null;
            const lastId = r.last_updated_by_actor_id || latest?.author_id || createdId;

            return {
                id: r.id,
                displayName: r.customer_name || r.customer_gstin || "",
                productName: r.product_name || "",
                quantity: r.quantity ?? null,
                unit: r.unit || "",
                hasProduct: !!r.product_name,
                isService: !!r.is_service,
                kind: r.sales_kind || "enquiry",
                // "open" | "closed" only. The won / lost result lives in `outcome`.
                // (The page checks status === "closed" and then outcome, so sending "won"/"lost"
                // here made every closed enquiry look open.)
                status: r.status === "closed" ? "closed" : "open",
                outcome: r.sales_outcome || null,
                heat: r.sales_heat || null,
                lists: tagDefs.get(r.id) || [],
                reminderAt: r.reminder_at || null,
                quotesCount: quoteCounts.get(r.id) || 0,
                lastPreview: fixPreview(
                    r.last_entry_preview,
                    pickName(names.get(lastId), r.last_updated_by_actor_name, latest?.author_name),
                ),
                lastActivityAt: r.last_activity_at || r.created_at,
                lastMessageAt: r.last_message_at || r.last_activity_at || r.created_at,
                unread: unread.get(r.id)?.unread || 0,
                mentions: unread.get(r.id)?.mentions || 0,
                createdAt: r.created_at,
                createdById: createdId,
                createdByName: pickName(names.get(createdId), r.created_by_actor_name),
                firstCreatedByName: creators.get(r.id) || null,   // set once it was transferred; createdBy* is the owner now
                lastUpdatedById: lastId || null,
                lastUpdatedByName: pickName(names.get(lastId), r.last_updated_by_actor_name, latest?.author_name),
            };
        });

        return res.json({
            success: true,
            items,
            total: list.count ?? items.length,
            hasMore: offset + items.length < (list.count ?? 0),
            counts: { all, open, reminder, cold, won, lost, unread: unreadCount },
            unreadMessages: [...unread.values()].reduce((a, v) => a + v.unread, 0),
            canTransfer,
            heatCounts: { hot: hHot, warm: hWarm, cold: hCold, dead: hDead, none: hNone },
        });
    } catch (e) {
        console.error("[sales monitor lists] enquiries failed:", e?.message || e);
        return fail(res, 500, "Couldn't load Sales monitor enquiries.");
    }
}

// -----------------------------------------------------------------------------
// ORDER FILTERS
// -----------------------------------------------------------------------------

function applyOrderCommon(query, { companyId, actorId, search, dates, activityIds = [] }) {
    query = query.eq("company_id", companyId);

    const conditions = [];
    if (actorId) conditions.push(`or(salesperson_id.eq.${actorId},last_updated_by_actor_id.eq.${actorId})`);
    if (search) {
        conditions.push(
            `or(customer_name.ilike.%${search}%,order_no.ilike.%${search}%,customer_gstin.ilike.%${search}%,po_number.ilike.%${search}%)`,
        );
    }
    const dateCondition = dateActivityCondition(dates, activityIds, "last_activity_at");
    if (dateCondition) conditions.push(dateCondition);

    return applyMonitorConditions(query, conditions);
}

// -----------------------------------------------------------------------------
// GET /api/sales-monitor/orders
//   ?actorId= &q= &status=placed|processed|shipped|completed|cancelled
//   &from=YYYY-MM-DD &to=YYYY-MM-DD &limit= &offset=
// -----------------------------------------------------------------------------

export async function listMonitorOrders(req, res) {
    try {
        res.set("Cache-Control", "no-store");

        const scope = monitorScope(req, res);
        if (!scope) return;

        const actorFilter = req.query.actorId ? String(req.query.actorId) : "";
        if (actorFilter && !isUuid(actorFilter)) return fail(res, 400, "Invalid salesperson filter.");

        const { start, endExclusive, error: dateError } = dateRange(req.query);
        if (dateError) return fail(res, 400, dateError);

        const dates = { start, endExclusive };
        const { limit, offset } = pageOf(req.query);
        const search = safeSearch(req.query.q);
        const status = ORDER_STATUSES.includes(req.query.status) ? req.query.status : "";

        const activityIds = dates.start || dates.endExclusive
            ? await getActivityRecordIds("order_book_events", "order_id", dates, {
                parentTable: "order_book_orders",
                parentColumn: "company_id",
                companyId: scope.companyId,
            })
            : [];

        const filters = { companyId: scope.companyId, actorId: actorFilter, search, dates, activityIds };

        let listQuery = db
            .from("order_book_orders")
            .select(
                [
                    "id", "order_no", "po_number", "customer_name", "customer_gstin", "status", "items",
                    "total_amount", "created_at", "updated_at", "last_activity_at",
                    "salesperson_id", "salesperson_name", "last_updated_by_actor_id", "last_updated_by_actor_name",
                ].join(","),
                { count: "exact" },
            );

        listQuery = applyOrderCommon(listQuery, filters);
        if (status) listQuery = listQuery.eq("status", status);
        listQuery = listQuery
            .order("last_activity_at", { ascending: false })
            .order("id", { ascending: true })
            .range(offset, offset + limit - 1);

        const countQuery = (nextStatus = "") => {
            let q = db.from("order_book_orders").select("id", { count: "exact", head: true });
            q = applyOrderCommon(q, filters);
            return nextStatus ? q.eq("status", nextStatus) : q;
        };

        const [list, all, placed, processed, shipped, completed, cancelled] = await Promise.all([
            listQuery,
            countOrThrow(countQuery()),
            countOrThrow(countQuery("placed")),
            countOrThrow(countQuery("processed")),
            countOrThrow(countQuery("shipped")),
            countOrThrow(countQuery("completed")),
            countOrThrow(countQuery("cancelled")),
        ]);

        if (list.error) throw list.error;

        const rows = list.data || [];
        const ids = rows.map((r) => r.id);

        // Latest order events: fallback for historical rows without updater fields.
        const latestEvents = ids.length
            ? await db
                .from("order_book_events")
                .select("order_id, actor_id, actor_name, created_at, id")
                .in("order_id", ids)
                .order("created_at", { ascending: false })
                .order("id", { ascending: false })
                .limit(1000)
            : { data: [], error: null };

        if (latestEvents.error) throw latestEvents.error;

        const latestByOrder = new Map();
        for (const event of latestEvents.data || []) {
            if (!latestByOrder.has(event.order_id)) latestByOrder.set(event.order_id, event);
        }

        const actorIds = [];
        for (const r of rows) {
            const latest = latestByOrder.get(r.id);
            actorIds.push(r.salesperson_id, r.last_updated_by_actor_id || latest?.actor_id);
        }
        const names = await profileNames(actorIds);

        const items = rows.map((r) => {
            const latest = latestByOrder.get(r.id);
            const createdId = r.salesperson_id || null;
            const lastId = r.last_updated_by_actor_id || latest?.actor_id || createdId;
            const createdName = pickName(names.get(createdId), r.salesperson_name);

            return {
                id: r.id,
                orderNo: r.order_no || "",
                poNumber: r.po_number || "",
                customerName: r.customer_name || "",
                status: r.status,
                itemsCount: Array.isArray(r.items) ? r.items.length : 0,
                total: Number(r.total_amount) || 0,
                createdAt: r.created_at,
                updatedAt: r.updated_at || r.last_activity_at || r.created_at,
                createdById: createdId,
                createdByName: createdName,
                lastUpdatedById: lastId || null,
                lastUpdatedByName: pickName(names.get(lastId), r.last_updated_by_actor_name, latest?.actor_name, createdName),
            };
        });

        return res.json({
            success: true,
            items,
            total: list.count ?? items.length,
            hasMore: offset + items.length < (list.count ?? 0),
            counts: { all, placed, processed, shipped, completed, cancelled },
        });
    } catch (e) {
        console.error("[sales monitor lists] orders failed:", e?.message || e);
        return fail(res, 500, "Couldn't load Sales monitor orders.");
    }
}

export async function deleteMonitorEnquiry(req, res) {
    try {
        const scope = monitorScope(req, res);
        if (!scope) return;
        const { id } = req.params;
        if (!isUuid(id)) return fail(res, 404, "Enquiry not found.");
        const { data, error } = await db.rpc("delete_sales_enquiry", { p_id: id, p_company: scope.companyId, p_by: scope.actorId });
        if (error) throw error;
        if (!data) return fail(res, 404, "Enquiry not found.");
        forgetThread(id);
        await syncThreadViews({ enquiryId: id, userIds: [scope.actorId] });
        await bumpVer(`sm:${scope.companyId}`, null);
        res.json({ success: true });
    } catch (e) {
        console.error("[sales monitor lists] delete failed:", e?.message || e);
        fail(res, 500, "Couldn't delete the enquiry.");
    }
}

// -----------------------------------------------------------------------------
// TRANSFERRING ENQUIRIES (company owner and team admins only, like everything in this file)
// -----------------------------------------------------------------------------

// GET /api/sales-monitor/salespeople -> who can receive enquiries, with their number of open ones
export async function listReceivers(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const scope = monitorScope(req, res);
        if (!scope) return;
        res.json({ success: true, people: await withOpenCounts(scope.companyId, await salespersonCandidates(scope.teamId, null)) });
    } catch (e) {
        console.error("[sales monitor lists] receivers failed:", e?.message || e);
        fail(res, 500, "Couldn't load your salespeople.");
    }
}

// GET /api/sales-monitor/owned/:userId -> everything a salesperson owns, short rows, open ones first (up to MOVE_MAX)
export async function listOwnedEnquiries(req, res) {
    try {
        res.set("Cache-Control", "no-store");
        const scope = monitorScope(req, res);
        if (!scope) return;
        const { userId } = req.params;
        if (!isUuid(userId)) return fail(res, 404, "Member not found.");
        const { data, error, count } = await db.from("rfq_enquiries")
            .select("id, customer_name, customer_gstin, product_name, sales_kind, status, sales_outcome, sales_heat, last_activity_at, created_at", { count: "exact" })
            .eq("source", "sales").eq("buyer_id", scope.companyId).eq("created_by_actor_id", userId)
            .order("last_activity_at", { ascending: false, nullsFirst: false }).order("id", { ascending: true }).range(0, MOVE_MAX - 1);
        if (error) throw error;
        const items = (data || []).map((r) => ({
            id: r.id, displayName: r.customer_name || r.customer_gstin || "Customer", productName: r.product_name || "",
            kind: r.sales_kind || "enquiry", heat: r.sales_heat || null, lastActivityAt: r.last_activity_at || r.created_at,
            state: r.status !== "closed" ? "open" : r.sales_outcome === "won" ? "won" : r.sales_outcome === "lost" ? "lost" : "closed",
        }));
        items.sort((a, b) => Number(a.state !== "open") - Number(b.state !== "open"));
        res.json({ success: true, items, total: count ?? items.length });
    } catch (e) {
        console.error("[sales monitor lists] owned enquiries failed:", e?.message || e);
        fail(res, 500, "Couldn't load the enquiries.");
    }
}

// POST /api/sales-monitor/transfer { toId, items: [{ id, ownerId }] }   ownerId = the owner the admin saw
export async function transferMonitorEnquiries(req, res) {
    try {
        const scope = monitorScope(req, res);
        if (!scope) return;
        const toId = String(req.body?.toId || "");
        const raw = Array.isArray(req.body?.items) ? req.body.items : [];
        if (!isUuid(toId)) return fail(res, 400, "Choose a salesperson.");
        if (!raw.length) return fail(res, 400, "Select at least one enquiry.");
        if (raw.length > MOVE_MAX) return fail(res, 400, `You can transfer up to ${MOVE_MAX} enquiries at once.`);
        if (raw.some((i) => !isUuid(i?.id) || (i.ownerId && !isUuid(i.ownerId)))) return fail(res, 400, "The selection is not valid. Please reload the page.");
        if (!(await transfersReady())) return fail(res, 503, "Transferring selected enquiries isn't switched on yet.");

        const r = await moveEnquiries({
            companyId: scope.companyId, teamId: scope.teamId, toId, byId: scope.actorId,
            items: raw.map((i) => ({ id: String(i.id), ownerId: i.ownerId ? String(i.ownerId) : null })),
            ip: (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim() || null,
        });
        res.json({ success: true, moved: r.moved, skipped: new Set(raw.map((i) => i.id)).size - r.moved.length, toName: r.toName });
    } catch (e) {
        if (e?.code === "BAD_RECEIVER") return fail(res, 409, "That person is no longer a salesperson of your team. Choose someone else.");
        console.error("[sales monitor lists] transfer failed:", e?.message || e);
        fail(res, 500, "Couldn't transfer the enquiries. Nothing was changed.");
    }
}
