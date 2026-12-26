import { Request, Response } from "express";
import jwt from "jsonwebtoken";
import { v4 as uuidv4 } from "uuid";
import { randomUUID } from "crypto";
import { prisma } from "./prisma";
import { cachedLoad, dropCached } from "./cache";
import { signAccessToken, signRefreshToken, getRefreshExpiryDate } from "./jwt";
import { setAuthCookies, REFRESH_COOKIE } from "./authCookies";
import { hashToken } from "../utils/tokenHash";
import { lookupIp, normalizeIp } from "./geoip";

/**
 * Device sessions — one UserSession row per signed-in browser/app.
 *
 * Every refresh token carries the id of the session (device) it belongs to,
 * and every rotation keeps it, so a device is one session from login to
 * logout. That gives us:
 *   • the "one login on at most N devices at a time" rule (MAX_DEVICES);
 *   • signing out ONE device (yourself, or an admin for a team member),
 *     effective within seconds via the `sid` claim on the access token;
 *   • a suspected stolen/replayed token ends only that device's session,
 *     instead of logging the person out everywhere.
 *
 * A device counts while it still holds a live refresh token — i.e. it was
 * used within the refresh-token lifetime (7 days) and wasn't logged out.
 */

export const MAX_DEVICES = Math.max(1, parseInt(process.env.MAX_DEVICES_PER_USER || "3", 10) || 3);

export interface DeviceInfo {
  id: string;
  browser: string | null;
  os: string | null;
  device: string | null;
  ipAddress: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  lastActiveAt: Date;
  createdAt: Date;
}

export class DeviceLimitError extends Error {
  constructor(public devices: DeviceInfo[]) {
    super("DEVICE_LIMIT");
  }
}

// ── User-agent → "Chrome on Windows" ─────────────────────────
// Order matters: Edge and Opera UAs also contain "Chrome", Android contains
// "Linux", and iPhone/iPad contain "Mac OS X".
export function parseUA(ua: string = ""): { browser: string; os: string; device: string } {
  const browser =
    /Edg(e|A|iOS)?\//.test(ua) ? "Edge" :
    /OPR\/|Opera/.test(ua) ? "Opera" :
    /SamsungBrowser/.test(ua) ? "Samsung Internet" :
    /Firefox|FxiOS/.test(ua) ? "Firefox" :
    /Chrome|CriOS/.test(ua) ? "Chrome" :
    /Safari/.test(ua) ? "Safari" : "Unknown browser";
  const os =
    /Android/.test(ua) ? "Android" :
    /iPhone|iPad|iPod/.test(ua) ? "iOS" :
    /Windows/.test(ua) ? "Windows" :
    /Mac OS X|Macintosh/.test(ua) ? "macOS" :
    /CrOS/.test(ua) ? "ChromeOS" :
    /Linux/.test(ua) ? "Linux" : "Unknown OS";
  const device =
    /iPad|Tablet/.test(ua) ? "Tablet" :
    /Mobi|iPhone|Android/.test(ua) ? "Phone" : "Computer";
  return { browser, os, device };
}

export function clientIp(req: Request): string {
  return normalizeIp(((req.headers["x-forwarded-for"] as string) || "").split(",")[0].trim()
    || req.socket?.remoteAddress)
    || "unknown";
}

// ── Approximate location of a session, from its IP ───────────
// Looked up after the response (never slows a login down).
export function fillSessionGeo(sessionId: string, ip: string | null | undefined): void {
  void (async () => {
    const geo = await lookupIp(ip);
    if (!geo) return;
    await prisma.userSession.updateMany({
      where: { id: sessionId, ipAddress: normalizeIp(ip) },
      data: { city: geo.city, region: geo.region, country: geo.country },
    });
  })().catch(() => {});
}

/**
 * A device renewed its login: record that it was used, and when it is now on
 * a different network (office Wi-Fi → mobile data) move its IP/location.
 */
export async function touchSession(sessionId: string, tokenId: string, req: Request): Promise<void> {
  const ip = clientIp(req);
  // Two conditional writes in one round trip instead of read-then-write.
  const [, moved] = await Promise.all([
    prisma.userSession.updateMany({ where: { id: sessionId }, data: { lastActiveAt: new Date(), tokenId } }),
    ip === "unknown"
      ? Promise.resolve({ count: 0 })
      : prisma.userSession.updateMany({
          where: { id: sessionId, OR: [{ ipAddress: null }, { ipAddress: { not: ip } }] },
          data: { ipAddress: ip, city: null, region: null, country: null },
        }),
  ]);
  if (moved.count > 0) fillSessionGeo(sessionId, ip);
}

// Browser-generated id (see frontend lib/api.ts). Only a hint for "this is the
// same browser as before" — never trusted for anything security-relevant.
function deviceIdFrom(req: Request): string | null {
  const raw = req.headers["x-device-id"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return v && /^[A-Za-z0-9-]{8,64}$/.test(v) ? v : null;
}

export function describeDevice(d: Pick<DeviceInfo, "browser" | "os" | "device">): string {
  return `${d.browser || "Unknown browser"} on ${d.os || "Unknown OS"}${d.device === "Phone" ? " (phone)" : d.device === "Tablet" ? " (tablet)" : ""}`;
}

function fmtIST(d: Date): string {
  return d.toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

export function deviceLimitMessage(devices: DeviceInfo[]): string {
  const lines = devices.map((d) => `• ${describeDevice(d)}${d.city ? `, ${d.city}` : ""} — last used ${fmtIST(d.lastActiveAt)}`);
  return [
    `This login is already in use on ${devices.length} devices — the limit is ${MAX_DEVICES} at a time:`,
    ...lines,
    "Log out on one of them first, or ask your admin to sign one out (Settings → Team → Devices).",
  ].join("\n");
}

export function sendDeviceLimit(res: Response, devices: DeviceInfo[]): void {
  res.status(403).json({
    success: false,
    code: "DEVICE_LIMIT",
    message: deviceLimitMessage(devices),
    data: { limit: MAX_DEVICES, devices },
  });
}

// ── Which devices are signed in right now ────────────────────
export async function liveSessions(userId: string): Promise<DeviceInfo[]> {
  // One query (was two in a row): active sessions that still hold an
  // unrotated, unexpired refresh token.
  return prisma.$queryRaw<DeviceInfo[]>`
    SELECT s.id, s.browser, s.os, s.device, s."ipAddress", s.city, s.region, s.country, s."lastActiveAt", s."createdAt"
    FROM "UserSession" s
    WHERE s."userId" = ${userId} AND s."isActive" = true
      AND EXISTS (
        SELECT 1 FROM "RefreshToken" t
        WHERE t."sessionId" = s.id AND t."userId" = ${userId}
          AND t."replacedById" IS NULL AND t."expiresAt" > NOW()
      )
    ORDER BY s."lastActiveAt" DESC`;
}

// ── Is the session behind an access token still signed in? ──
// Cached briefly so this isn't a DB hit per request; endSession() drops the
// cache so a sign-out takes effect on that device's very next request.
const SESSION_TTL_MS = 15_000;
export function isSessionActive(sessionId: string): Promise<boolean> {
  return cachedLoad(`sess:${sessionId}`, SESSION_TTL_MS, async () => {
    const s = await prisma.userSession.findUnique({ where: { id: sessionId }, select: { isActive: true } });
    return !!s?.isActive;
  });
}

export async function endSession(sessionId: string): Promise<void> {
  await endSessions([sessionId]);
}

// Ends several sessions in one go (both writes run together).
export async function endSessions(sessionIds: string[]): Promise<void> {
  if (sessionIds.length === 0) return;
  await Promise.all([
    prisma.userSession.updateMany({ where: { id: { in: sessionIds }, isActive: true }, data: { isActive: false, endedAt: new Date() } }),
    prisma.refreshToken.deleteMany({ where: { sessionId: { in: sessionIds } } }),
  ]);
  for (const id of sessionIds) dropCached(`sess:${id}`);
}

// Ends every device of a user (password change/reset, account disabled).
export async function endAllSessions(userId: string, exceptSessionId?: string): Promise<number> {
  const sessions = await prisma.userSession.findMany({
    where: { userId, isActive: true, ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}) },
    select: { id: true },
  });
  await prisma.userSession.updateMany({
    where: { id: { in: sessions.map((s) => s.id) } },
    data: { isActive: false, endedAt: new Date() },
  });
  await prisma.refreshToken.deleteMany({
    where: exceptSessionId
      ? { userId, OR: [{ sessionId: null }, { sessionId: { not: exceptSessionId } }] }
      : { userId },
  });
  for (const s of sessions) dropCached(`sess:${s.id}`);
  return sessions.length;
}

// The session id inside this browser's current refresh cookie, even if that
// token has expired — used to retire the old session when the same browser
// logs in again.
function sessionIdFromRefreshCookie(req: Request): string | null {
  const token = (req as any).cookies?.[REFRESH_COOKIE] as string | undefined;
  if (!token) return null;
  try {
    const p = jwt.verify(token, process.env.JWT_REFRESH_SECRET!, { algorithms: ["HS256"], ignoreExpiration: true }) as { sid?: string };
    return p.sid ?? null;
  } catch {
    return null;
  }
}

/**
 * Start a session for a successful login and set the auth cookies. Logging in
 * again from the same browser replaces that browser's previous session rather
 * than taking another device slot. Throws DeviceLimitError when the user is
 * already signed in on MAX_DEVICES other devices (platform super-admins are
 * exempt — they must always be able to reach the admin console).
 */
export async function startSession(
  req: Request,
  res: Response,
  user: { id: string; email: string; isSuperAdmin: boolean },
): Promise<{ accessToken: string; refreshToken: string; sessionId: string; isNewDevice: boolean }> {
  const deviceId = deviceIdFrom(req);
  const ua = (req.headers["user-agent"] as string) || "";
  const { browser, os, device } = parseUA(ua);

  // Every lookup below is independent, so they share one DB round trip; the
  // writes then take two more. This was ~10 round trips in a row (≈1.7 s with
  // the database in another region) on every single login.
  const ip = clientIp(req);
  const cookieSid = sessionIdFromRefreshCookie(req);
  const [sameBrowserRows, live, seenBefore] = await Promise.all([
    // Same browser as an earlier session (same device id, or the refresh
    // cookie it still holds) → that session ends now. Only this user's own
    // sessions ever match.
    cookieSid || deviceId
      ? prisma.userSession.findMany({
          where: {
            userId: user.id,
            OR: [...(deviceId ? [{ deviceId, isActive: true }] : []), ...(cookieSid ? [{ id: cookieSid }] : [])],
          },
          select: { id: true },
        })
      : Promise.resolve([] as { id: string }[]),
    user.isSuperAdmin ? Promise.resolve([] as DeviceInfo[]) : liveSessions(user.id),
    prisma.userSession.findFirst({ where: { userId: user.id, OR: [{ ipAddress: ip }, ...(deviceId ? [{ deviceId }] : [])] }, select: { id: true } }),
  ]);
  const sameBrowser = new Set(sameBrowserRows.map((r) => r.id));
  if (sameBrowser.size) await endSessions([...sameBrowser]);

  if (!user.isSuperAdmin) {
    // The sessions this login replaces no longer take a slot.
    const others = live.filter((d) => !sameBrowser.has(d.id));
    if (others.length >= MAX_DEVICES) throw new DeviceLimitError(others);
  }

  // Ids are made here so the session and its refresh token can be written at
  // the same time (nothing links the two rows in the database).
  const sessionId = randomUUID();
  const tokenId = uuidv4();
  const refreshToken = signRefreshToken({ userId: user.id, tokenId, sid: sessionId });
  await Promise.all([
    prisma.userSession.create({
      data: { id: sessionId, userId: user.id, deviceId, browser, os, device, ipAddress: ip, isActive: true, isCurrent: false, lastActiveAt: new Date(), tokenId },
    }),
    prisma.refreshToken.create({
      data: { id: tokenId, token: hashToken(refreshToken), userId: user.id, sessionId, expiresAt: getRefreshExpiryDate() },
    }),
  ]);
  const session = { id: sessionId };
  fillSessionGeo(session.id, ip);

  const accessToken = signAccessToken({ userId: user.id, email: user.email, isSuperAdmin: user.isSuperAdmin, sid: session.id });
  setAuthCookies(res, accessToken, refreshToken);
  return { accessToken, refreshToken, sessionId: session.id, isNewDevice: !seenBefore };
}

/**
 * A refresh token from before device sessions existed (no sessionId): give
 * it a session now. The device limit applies here too — when this login is
 * already on MAX_DEVICES devices, the extra legacy device is signed out.
 */
export async function adoptLegacySession(req: Request, user: { id: string; isSuperAdmin: boolean }): Promise<string> {
  if (!user.isSuperAdmin) {
    const live = await liveSessions(user.id);
    if (live.length >= MAX_DEVICES) throw new DeviceLimitError(live);
  }
  const { browser, os, device } = parseUA((req.headers["user-agent"] as string) || "");
  const ip = clientIp(req);
  const s = await prisma.userSession.create({
    data: { userId: user.id, deviceId: deviceIdFrom(req), browser, os, device, ipAddress: ip, isActive: true, lastActiveAt: new Date() },
  });
  fillSessionGeo(s.id, ip);
  return s.id;
}
