// src/routes/roles.routes.js: custom roles (owner / team admin only)
import { Router } from "express";
import { requireAuth } from "../middleware/auth.middleware.js";
import { supabaseAdmin as db } from "../config/supabase.js";
import { getTeamContext, ensureTeam } from "../services/team.service.js";

const router = Router();
const fail = (res, status, message) => res.status(status).json({ success: false, message });
const RESERVED = ["owner", "admin", "member", "salesperson"];

router.use(requireAuth, async (req, res, next) => {
    try {
        const ctx = await getTeamContext(req.actor?.id || req.user.id);
        if (!ctx.isAdmin) return fail(res, 403, "Only your team admin can manage roles.");
        req.teamId = ctx.teamId || await ensureTeam(ctx.companyId); req.isOwner = !ctx.isMember; next();
    } catch (e) { console.error("[roles]", e.message); fail(res, 500, "Couldn't load roles."); }
});

router.get("/", async (req, res) => {
    const [r, m, i] = await Promise.all([
        db.from("team_roles").select("id, name, permissions").eq("team_id", req.teamId).order("name"),
        db.from("team_members").select("user_id, custom_role_id").eq("team_id", req.teamId),
        db.from("team_invites").select("id, custom_role_id").eq("team_id", req.teamId).eq("status", "pending"),
    ]);
    if (r.error || m.error || i.error) return fail(res, 500, "Couldn't load roles.");
    res.json({
        success: true, roles: r.data,
        assigned: Object.fromEntries(m.data.map((x) => [x.user_id, x.custom_role_id])),
        invited: Object.fromEntries(i.data.map((x) => [x.id, x.custom_role_id])),
    });
});

router.post("/", async (req, res) => {
    const { id } = req.body || {};
    const name = String(req.body?.name || "").trim().slice(0, 30);
    const permissions = Array.isArray(req.body?.permissions) ? req.body.permissions.filter((x) => /^(sell|buy)\.[a-z]+$/.test(x)).slice(0, 40) : [];
    if (name.length < 2 || RESERVED.includes(name.toLowerCase())) return fail(res, 400, "Enter a role name that isn't reserved.");
    if (!permissions.length) return fail(res, 400, "Pick at least one permission.");
    const q = id
        ? db.from("team_roles").update({ name, permissions }).eq("id", id).eq("team_id", req.teamId)
        : db.from("team_roles").insert({ team_id: req.teamId, name, permissions });
    const { error } = await q;
    if (error) return fail(res, error.code === "23505" ? 409 : 500, error.code === "23505" ? "That role already exists." : "Couldn't save the role.");
    res.json({ success: true });
});

router.delete("/:id", async (req, res) => {
    const used = await db.from("team_members").select("user_id", { count: "exact", head: true }).eq("team_id", req.teamId).eq("custom_role_id", req.params.id);
    if (used.error) return fail(res, 500, "Couldn't delete the role.");
    if (used.count) return fail(res, 409, `Move the ${used.count} people on this role to another role first.`);
    const inv = await db.from("team_invites").update({ status: "revoked" }).eq("team_id", req.teamId).eq("custom_role_id", req.params.id).eq("status", "pending");
    if (inv.error) return fail(res, 500, "Couldn't delete the role.");
    const { error } = await db.from("team_roles").delete().eq("id", req.params.id).eq("team_id", req.teamId);
    if (error) return fail(res, 500, "Couldn't delete the role.");
    res.json({ success: true });
});

router.put("/assign", async (req, res) => {
    if (!req.isOwner) return fail(res, 403, "Only the company owner can change roles.");
    const { userId, roleId } = req.body || {};
    if (roleId) {
        const { data } = await db.from("team_roles").select("id").eq("id", roleId).eq("team_id", req.teamId).maybeSingle();
        if (!data) return fail(res, 404, "Role not found.");
    }
    const { data, error } = await db.from("team_members").update({ custom_role_id: roleId || null })
        .eq("team_id", req.teamId).eq("user_id", userId).eq("role", "member").select("user_id");
    if (error || !data?.length) return fail(res, 400, "Couldn't assign. Only team members can have a custom role.");
    res.json({ success: true });
});

export default router;