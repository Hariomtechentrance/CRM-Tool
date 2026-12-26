import type { Request, Response, NextFunction } from "express";
import type { Options as RateLimitOptions } from "express-rate-limit";
import { prisma } from "../lib/prisma";
import { cachedLoad } from "../lib/cache";
import { verifyAccessToken, verifyRefreshToken } from "../lib/jwt";
import {
  blockedKeyOf, noteBlockedHit, noteSignal, scanSignature, injectionSignature,
} from "../lib/securityMonitor";

/** Attack-monitor middleware — see lib/securityMonitor.ts. */

export const IP_BLOCKED_MESSAGE =
  "Access from your network has been blocked because of suspicious activity. If this is a mistake, contact support@busiinessos.co.in.";

function readCookie(req: Request, name: string): string | undefined {
  const m = (req.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  if (!m) return undefined;
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

// A super admin is never locked out by a block on their own network — they
// need to get in to undo it.
async function isSuperAdminRequest(req: Request): Promise<boolean> {
  let userId: string | null = null;
  const header = req.headers.authorization;
  const access = header?.startsWith("Bearer ") ? header.slice(7) : readCookie(req, "bos_access");
  if (access) {
    try { const p = verifyAccessToken(access); if (p.isSuperAdmin) userId = p.userId; } catch { /* not valid */ }
  }
  if (!userId && req.path === "/api/auth/refresh") {
    const refresh = readCookie(req, "bos_refresh");
    if (refresh) { try { userId = verifyRefreshToken(refresh).userId; } catch { /* not valid */ } }
  }
  if (!userId) return false;
  const uid = userId;
  return cachedLoad(`security:isSA:${uid}`, 60_000, async () => {
    const u = await prisma.user.findUnique({ where: { id: uid }, select: { isSuperAdmin: true, isActive: true } });
    return !!(u?.isSuperAdmin && u.isActive);
  }).catch(() => false);
}

/** Refuses every request from a blocked address (before any other work). */
export async function blockedIpGuard(req: Request, res: Response, next: NextFunction): Promise<void> {
  const key = blockedKeyOf(req);
  if (!key || req.path === "/api/health") { next(); return; }
  if (await isSuperAdminRequest(req)) { next(); return; }
  noteBlockedHit(key);
  res.status(403).json({ success: false, code: "IP_BLOCKED", message: IP_BLOCKED_MESSAGE });
}

/**
 * Vulnerability scans (/.env, /wp-admin, ../) get a plain 404 and are
 * counted; injection attempts are counted and carry on to the sanitizer,
 * which strips them as before.
 */
export function attackSignals(req: Request, res: Response, next: NextFunction): void {
  const url = req.originalUrl || req.url || "";
  const scan = scanSignature(url);
  if (scan) {
    noteSignal(req, "SCAN", { detail: scan });
    res.status(404).json({ success: false, message: "Route not found" });
    return;
  }
  const ct = String(req.headers["content-type"] || "");
  const injection = injectionSignature(url, ct.includes("multipart/form-data") ? undefined : req.body);
  if (injection) noteSignal(req, "INJECTION", { detail: injection });
  next();
}

/** Signed-in users who keep getting "not allowed" (trying other orgs' records). */
export function accessDeniedWatch(req: Request, res: Response, next: NextFunction): void {
  res.on("finish", () => {
    const r = req as Request & { userId?: string; userEmail?: string };
    if (res.statusCode === 403 && r.userId) {
      noteSignal(req, "ACCESS_PROBING", { userId: r.userId, email: r.userEmail, detail: `${req.method} ${(req.originalUrl || "").split("?")[0]}`.slice(0, 200) });
    }
  });
  next();
}

/** express-rate-limit handler: same reply as before, and counted. */
export function rateLimitHit(req: Request, res: Response, _next: NextFunction, options: RateLimitOptions): void {
  noteSignal(req, "FLOOD", { detail: `${req.method} ${(req.originalUrl || "").split("?")[0]}`.slice(0, 200) });
  res.status(options.statusCode).send(options.message);
}
