import { Response } from "express";
import bcrypt from "bcryptjs";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { AuthRequest, invalidateUserSecState } from "../middleware/auth";
import { ok, badRequest, notFound, forbidden, serverError } from "../utils/response";
import { endSession, endAllSessions, MAX_DEVICES } from "../lib/deviceSessions";
import { lookupIps, geoAvailable, normalizeIp, GeoInfo } from "../lib/geoip";
import { recordLoginEvent } from "../lib/loginEvents";
import { isStrongPassword } from "./auth.controller";

/**
 * Super-admin "Logins & Devices": who in an organisation is signed in, on
 * which devices, from where (approximate, from the IP address), plus each
 * login's sign-in history. Passwords are never readable — only resettable.
 */

const DAY = 86_400_000;

type Located = { ipAddress: string | null; city?: string | null; region?: string | null; country?: string | null };

// Sessions saved before locations existed: look them up now and keep the result.
async function backfillSessionGeo<T extends Located & { id: string }>(rows: T[]): Promise<void> {
  const missing = rows.filter((r) => r.ipAddress && !r.country);
  if (!missing.length) return;
  const geo = await lookupIps(missing.map((r) => r.ipAddress));
  for (const r of missing) {
    const g = geo.get(normalizeIp(r.ipAddress));
    if (!g) continue;
    Object.assign(r, g);
    await prisma.userSession.update({ where: { id: r.id }, data: { city: g.city, region: g.region, country: g.country } }).catch(() => {});
  }
}

function withGeo(ip: string | null, geo: Map<string, GeoInfo | null>): Located {
  const g = ip ? geo.get(normalizeIp(ip)) : null;
  return { ipAddress: ip, city: g?.city ?? null, region: g?.region ?? null, country: g?.country ?? null };
}

// Live = the device still holds an unexpired, un-rotated refresh token.
async function liveHeads(userIds: string[]) {
  return prisma.refreshToken.findMany({
    where: { userId: { in: userIds }, replacedById: null, expiresAt: { gt: new Date() } },
    select: { userId: true, sessionId: true, createdAt: true, expiresAt: true },
  });
}

// ── GET /super-admin/organizations/:id/logins ─────────────────
export async function getOrgLogins(req: AuthRequest, res: Response): Promise<void> {
  try {
    const orgId = String(req.params.id);
    const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { id: true, name: true } });
    if (!org) { notFound(res, "Organization not found"); return; }

    const members = await prisma.organizationMember.findMany({
      where: { organizationId: orgId },
      select: {
        role: true, isActive: true, joinedAt: true,
        user: { select: { id: true, name: true, email: true, phone: true, isActive: true, isSuperAdmin: true, lastLoginAt: true, lockedUntil: true, twoFactorEnabled: true } },
      },
    });
    const userIds = members.map((m) => m.user.id);
    if (!userIds.length) { ok(res, { org, limit: MAX_DEVICES, geoAvailable: geoAvailable(), members: [] }); return; }

    const heads = await liveHeads(userIds);
    const sessionIds = Array.from(new Set(heads.map((h) => h.sessionId).filter((x): x is string => !!x)));
    const sessions = sessionIds.length
      ? await prisma.userSession.findMany({
          where: { id: { in: sessionIds }, isActive: true },
          orderBy: { lastActiveAt: "desc" },
          select: { id: true, userId: true, browser: true, os: true, device: true, ipAddress: true, city: true, region: true, country: true, lastActiveAt: true, createdAt: true },
        })
      : [];
    await backfillSessionGeo(sessions);

    const failed = await prisma.loginEvent.groupBy({
      by: ["userId"],
      where: { userId: { in: userIds }, event: { in: ["LOGIN_FAILED", "DEVICE_LIMIT"] }, createdAt: { gte: new Date(Date.now() - 7 * DAY) } },
      _count: { _all: true },
    });

    // Latest action each person took in this organisation, and from where.
    const lastActs = await prisma.$queryRaw<Array<{ userId: string; ipAddress: string | null; createdAt: Date }>>(Prisma.sql`
      SELECT DISTINCT ON ("userId") "userId", NULLIF("ipAddress", '') AS "ipAddress", "createdAt"
      FROM "AuditLog"
      WHERE "organizationId" = ${orgId} AND "userId" IN (${Prisma.join(userIds)})
      ORDER BY "userId", "createdAt" DESC`);
    const actGeo = await lookupIps(lastActs.map((a) => a.ipAddress));

    const out = members.map((m) => {
      const u = m.user;
      const devices = sessions.filter((s) => s.userId === u.id).map(({ userId: _u, ...s }) => s);
      const older = heads.filter((h) => h.userId === u.id && !h.sessionId);
      const act = lastActs.find((a) => a.userId === u.id);
      return {
        userId: u.id, name: u.name, email: u.email, phone: u.phone,
        role: m.role, memberActive: m.isActive, userActive: u.isActive, isSuperAdmin: u.isSuperAdmin,
        twoFactorEnabled: u.twoFactorEnabled, joinedAt: m.joinedAt, lastLoginAt: u.lastLoginAt,
        lockedUntil: u.lockedUntil && u.lockedUntil > new Date() ? u.lockedUntil : null,
        devices,
        // Logins from before device tracking: counted once that device next reconnects.
        olderLogins: older.length,
        failedLogins7d: failed.find((f) => f.userId === u.id)?._count._all ?? 0,
        lastActivity: act ? { at: act.createdAt, ...withGeo(act.ipAddress, actGeo) } : null,
      };
    });
    ok(res, { org, limit: MAX_DEVICES, geoAvailable: geoAvailable(), members: out });
  } catch (e) { serverError(res, e); }
}

// ── GET /super-admin/users/:id/login-activity?orgId= ──────────
export async function getUserLoginActivity(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.id);
    const orgId = typeof req.query.orgId === "string" && req.query.orgId ? req.query.orgId : undefined;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } });
    if (!user) { notFound(res, "User not found"); return; }

    const [events, heads, recentSessions] = await Promise.all([
      prisma.loginEvent.findMany({ where: { userId }, orderBy: { createdAt: "desc" }, take: 100 }),
      liveHeads([userId]),
      prisma.userSession.findMany({
        where: { userId }, orderBy: { createdAt: "desc" }, take: 40,
        select: { id: true, browser: true, os: true, device: true, ipAddress: true, city: true, region: true, country: true, lastActiveAt: true, createdAt: true, endedAt: true, isActive: true },
      }),
    ]);
    await backfillSessionGeo(recentSessions);
    const live = new Set(heads.map((h) => h.sessionId).filter(Boolean));

    // Where they worked from in the last 30 days (IP of every recorded action).
    const places = await prisma.auditLog.groupBy({
      by: ["ipAddress"],
      where: { userId, ...(orgId ? { organizationId: orgId } : {}), createdAt: { gte: new Date(Date.now() - 30 * DAY) } },
      _count: { _all: true }, _min: { createdAt: true }, _max: { createdAt: true },
      orderBy: { _max: { createdAt: "desc" } },
      take: 30,
    });
    const placeGeo = await lookupIps(places.map((p) => p.ipAddress));

    ok(res, {
      user,
      events,
      sessions: recentSessions.map((s) => ({
        ...s,
        // Older rows were never closed by the previous version, so "signed in"
        // is decided by the live login token, not by isActive alone.
        status: live.has(s.id) && s.isActive ? "SIGNED_IN" : s.endedAt ? "SIGNED_OUT" : "EXPIRED",
      })),
      olderLogins: heads.filter((h) => !h.sessionId).map((h) => ({ createdAt: h.createdAt, expiresAt: h.expiresAt })),
      places: places
        .filter((p) => p.ipAddress)
        .map((p) => ({ ...withGeo(p.ipAddress, placeGeo), actions: p._count._all, firstAt: p._min.createdAt, lastAt: p._max.createdAt })),
    });
  } catch (e) { serverError(res, e); }
}

// ── DELETE /super-admin/users/:id/sessions/:sessionId ─────────
export async function superAdminSignOutDevice(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.id);
    const sessionId = String(req.params.sessionId);
    const session = await prisma.userSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) { notFound(res, "Device not found"); return; }
    if (sessionId === req.sessionId) { badRequest(res, "That is the device you are using now — log out instead."); return; }
    await endSession(sessionId);
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    recordLoginEvent(null, { userId, email: u?.email, event: "SIGNED_OUT", sessionId, device: session, detail: `Signed out by ${req.userEmail ?? "a platform admin"} (platform admin)` });
    ok(res, null, "Device signed out");
  } catch (e) { serverError(res, e); }
}

// ── DELETE /super-admin/users/:id/sessions ────────────────────
// Every device, including logins from before device tracking.
export async function superAdminSignOutAll(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.id);
    const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
    if (!u) { notFound(res, "User not found"); return; }
    const n = await endAllSessions(userId, userId === req.userId ? req.sessionId : undefined);
    recordLoginEvent(null, { userId, email: u.email, event: "SIGNED_OUT", detail: `All devices signed out by ${req.userEmail ?? "a platform admin"} (platform admin)` });
    ok(res, { signedOut: n }, "All devices signed out");
  } catch (e) { serverError(res, e); }
}

// ── POST /super-admin/users/:id/reset-password ────────────────
// Sets a new password the platform admin chose (or generated in the UI). The
// old password can't be shown — it's stored as a one-way hash.
export async function superAdminResetPassword(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = String(req.params.id);
    const { password, signOutAll = true } = req.body as { password?: string; signOutAll?: boolean };
    const strength = isStrongPassword(password || "");
    if (!strength.ok) { badRequest(res, strength.reason || "Password is too weak"); return; }

    const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, isSuperAdmin: true, passwordHistory: true } });
    if (!user) { notFound(res, "User not found"); return; }
    if (user.isSuperAdmin) { forbidden(res, "A platform admin's password can only be changed by that admin."); return; }

    const hash = await bcrypt.hash(password!, 12);
    await prisma.user.update({
      where: { id: userId },
      data: {
        password: hash,
        passwordHistory: [...(user.passwordHistory || []).slice(-4), hash],
        loginAttempts: 0, lockedUntil: null,
        // Also ends every access token issued before now (see auth middleware).
        ...(signOutAll ? { lastPasswordChange: new Date() } : {}),
      },
    });
    if (signOutAll) await endAllSessions(userId);
    invalidateUserSecState(userId);
    recordLoginEvent(null, {
      userId, email: user.email, event: "PASSWORD_RESET",
      detail: `Reset by ${req.userEmail ?? "a platform admin"} (platform admin)${signOutAll ? " — all devices signed out" : ""}`,
    });
    ok(res, null, signOutAll ? "Password reset — all devices signed out" : "Password reset");
  } catch (e) { serverError(res, e); }
}
