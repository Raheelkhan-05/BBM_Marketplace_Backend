// src/middleware/rolePermissions.js: the real lock. Custom-role members can only call APIs their role allows.
import { supabaseAdmin as db } from "../config/supabase.js";
import { getTeamContext } from "../services/team.service.js";

// [path, permissions (any one is enough), writesOnly]
const RULES = [
    [/^\/api\/tasks/, ["sell.tasks"]],
    [/^\/api\/seller\/wallet/, ["sell.wallet"]],
    [/^\/api\/seller\/(catalog|bulk|custom-pricing)/, ["sell.products", "sell.enquiries"]],
    [/^\/api\/seller\/(orders|order-book)/, ["sell.orders"]],
    [/^\/api\/seller\/customers/, ["sell.customers", "sell.orders"]],
    [/^\/api\/seller\/(profile|theme|bank-details)/, ["sell.shop"], true],
    [/^\/api\/ads/, ["sell.ads"], true],
    [/^\/api\/rfq/, ["sell.enquiries", "buy.home"]],
    [/^\/api\/cart/, ["buy.cart"]],
    [/^\/api\/orders/, ["buy.orders", "buy.cart"]],
    [/^\/api\/credit/, ["buy.credit", "buy.cart", "sell.customers"]],
];

// The permission keys of a custom-role member; null = no restriction (owner, admin, salesperson, member without a role).
async function permissionsOf(actorId) {
    const ctx = await getTeamContext(actorId);
    if (!ctx.isMember || ctx.role !== "member") return null;
    const { data, error } = await db.from("team_members").select("team_roles(permissions)").eq("user_id", actorId).maybeSingle();
    if (error) throw error; // fail closed
    return data?.team_roles?.permissions || null;
}

export async function memberCan(actorId, key) {
    const list = await permissionsOf(actorId);
    return !list || list.includes(key);
}

export async function roleAllows(req, actorId) {
    const path = String(req.originalUrl).split("?")[0].toLowerCase();
    const rule = RULES.find(([re, , writes]) => re.test(path) && !(writes && req.method === "GET"));
    if (!rule) return true;
    const list = await permissionsOf(actorId);
    return !list || rule[1].some((k) => list.includes(k));
}