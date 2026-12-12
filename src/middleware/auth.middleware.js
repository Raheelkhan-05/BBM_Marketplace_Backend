import jwt from "jsonwebtoken";
import { supabaseAdmin } from "../config/supabase.js";
import { applyTeamContext } from "./teamContext.middleware.js";
import { getTeamContext } from "../services/team.service.js";

const AUTH_JWT_SECRET = process.env.AUTH_JWT_SECRET;

const SALES_ALLOWED = [
  /^\/api\/auth\/me$/, /^\/api\/sales(\/|$)/, /^\/api\/sales-chat(\/|$)/, /^\/api\/geo(\/|$)/,
  /^\/api\/tasks(\/|$)/, /^\/api\/notifications(\/|$)/,
];
const SALES_READONLY = [/^\/api\/team$/];
const TASKS_ONLY_ALLOWED = [/^\/api\/auth\/me$/, /^\/api\/tasks(\/|$)/, /^\/api\/notifications(\/|$)/];

const pathOf = (req) => String(req.originalUrl || req.url || "").split("?")[0].replace(/\/+$/, "");
const salesAllowed = (req) => {
  const p = pathOf(req);
  if (SALES_ALLOWED.some((re) => re.test(p))) return true;
  return req.method === "GET" && SALES_READONLY.some((re) => re.test(p));
};

async function restrictedRole(actorId) {
  const ctx = await getTeamContext(actorId);
  return ctx.isMember && ["salesperson", "custom"].includes(ctx.role) ? ctx.role : null;
}

// true = act as the logged-in person, never as the company owner
async function usesOwnIdentity(req, actorId) {
  const p = pathOf(req);
  if (/^\/api\/tasks(\/|$)/.test(p)) return true;
  const limited = await restrictedRole(actorId);
  return limited === "custom" || (limited === "salesperson" && /^\/api\/notifications(\/|$)/.test(p));
}

// These routes act as the logged-in person, never as the company owner.
const OWN_IDENTITY = [/^\/api\/tasks(\/|$)/];

async function usesOwnIdentity(req, actorId) {
  const p = pathOf(req);
  if (OWN_IDENTITY.some((re) => re.test(p))) return true;
  // A salesperson must only ever see their own notifications.
  return /^\/api\/notifications(\/|$)/.test(p) && (await isSalesperson(actorId));
}

export function verifyAuthToken(token) {
  if (!token || token === "undefined" || token === "null") throw new Error("No token provided");
  if (!AUTH_JWT_SECRET) throw new Error("AUTH_JWT_SECRET is not set");
  const payload = jwt.verify(token, AUTH_JWT_SECRET);
  return { id: payload.sub };
}

export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  let user;
  try {
    user = verifyAuthToken(token);
  } catch (err) {
    if (err.message === "AUTH_JWT_SECRET is not set") {
      console.error("[requireAuth]", err.message);
      return res.status(500).json({ success: false, message: "Server misconfigured." });
    }
    return res.status(401).json({ success: false, message: "Invalid or expired session." });
  }

  const actorId = user.id;
  req.user = user;
  req.token = token;

  try {
    const [{ data: profile, error: profileErr }] = await Promise.all([
      supabaseAdmin.from("profiles").select("id").eq("id", actorId).is("deleted_at", null).maybeSingle(),
      usesOwnIdentity(req, actorId).then((own) => (own ? null : applyTeamContext(req, res))),
    ]);
    // A failed query is NOT "this session is invalid". Answering 401 here made a brief DB/network
    // blip log people out. Only a clean "no such profile" is a 401.
    if (profileErr) {
      console.error("[requireAuth] profile lookup failed:", profileErr.message);
      return res.status(503).json({ success: false, message: "Couldn't verify your session. Please try again." });
    }
    if (!profile) return res.status(401).json({ success: false, message: "Invalid or expired session." });
    if (res.headersSent) return;

    const limited = await restrictedRole(actorId);
    if (limited === "salesperson" && !salesAllowed(req)) {
      return res.status(403).json({ success: false, code: "SALES_ONLY", message: "Your account can only use the sales workspace." });
    }
    if (limited === "custom" && !TASKS_ONLY_ALLOWED.some((re) => re.test(pathOf(req)))) {
      return res.status(403).json({ success: false, code: "TASKS_ONLY", message: "Your account can only use Tasks." });
    }
    return next();
  } catch (err) {
    console.error("[requireAuth] account check failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Couldn't verify your session. Please try again." });
  }
}

export async function optionalAuth(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;

  let actorId;
  try {
    req.user = verifyAuthToken(token);
    actorId = req.user.id;
  } catch {
    req.user = null;
    return next();
  }

  try {
    await applyTeamContext(req, res);
    if (await restrictedRole(actorId)) { req.user = null; req.actor = undefined; }
  } catch (err) {
    console.error("[optionalAuth] team context failed:", err?.message || err);
    return res.status(503).json({ success: false, message: "Couldn't verify your session. Please try again." });
  }
  next();
}