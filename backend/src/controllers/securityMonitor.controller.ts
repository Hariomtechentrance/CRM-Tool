import { Response } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { AuthRequest, invalidateUserSecState } from "../middleware/auth";
import { ok, badRequest, notFound, serverError } from "../utils/response";
import { isPushConfigured, sendPushToUserAnyOrg } from "../lib/webPush";
import { sendEmail, esc } from "../utils/email";
import {
  RULES, IncidentKind, ipKey, isPrivateKey, isKeyBlocked, blockIp, unblockIp, setTrusted,
  securityStateSnapshot,
} from "../lib/securityMonitor";

/**
 * Super-admin "Security" page: who is attacking the platform (forced logins,
 * floods, scans, injection), what was blocked, and the controls to block,
 * unblock and trust addresses or unlock accounts. See lib/securityMonitor.ts.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RANGES: Record<string, number> = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY, "90d": 90 * DAY };
const DURATIONS: Record<string, number | null> = { "1h": HOUR, "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY, permanent: null };

/** Address typed by the super admin → the key blocks are stored under. */
function keyFromInput(input: string): string {
  return ipKey(input.trim().replace(/\/64$/, "").replace(/::$/, "::0"));
}

function alertMode(): string {
  if (process.env.SECURITY_ALERTS === "off") return "off";
  if (process.env.NODE_ENV === "production" || process.env.SECURITY_ALERTS === "on") return "email + push";
  return "development (alerts are only logged)";
}

export async function getSecurityOverview(_req: AuthRequest, res: Response): Promise<void> {
  try {
    const now = Date.now();
    const d1 = new Date(now - DAY), d7 = new Date(now - 7 * DAY);
    const [incidents24h, high24h, activeBlocks, failedLogins24h, lockedAccounts, byKind, topSources] = await Promise.all([
      prisma.securityIncident.count({ where: { lastSeenAt: { gte: d1 } } }),
      prisma.securityIncident.count({ where: { lastSeenAt: { gte: d1 }, severity: "HIGH" } }),
      prisma.blockedIp.count({ where: { unblockedAt: null, OR: [{ blockedUntil: null }, { blockedUntil: { gt: new Date(now) } }] } }),
      prisma.securityIncident.aggregate({ _sum: { count: true }, where: { kind: "LOGIN_ATTACK", lastSeenAt: { gte: d1 } } }),
      prisma.user.count({ where: { lockedUntil: { gt: new Date(now) } } }),
      prisma.securityIncident.groupBy({ by: ["kind"], _sum: { count: true }, _count: { _all: true }, where: { lastSeenAt: { gte: d7 } } }),
      prisma.securityIncident.groupBy({
        by: ["ip"], _sum: { count: true }, where: { lastSeenAt: { gte: d7 } },
        orderBy: { _sum: { count: "desc" } }, take: 5,
      }),
    ]);
    const where = topSources.length ? await prisma.securityIncident.findMany({
      where: { ip: { in: topSources.map((t) => t.ip) } }, distinct: ["ip"], orderBy: { lastSeenAt: "desc" },
      select: { ip: true, city: true, country: true },
    }) : [];
    const loc = new Map(where.map((w) => [w.ip, [w.city, w.country].filter(Boolean).join(", ")]));
    ok(res, {
      incidents24h, high24h, activeBlocks, lockedAccounts,
      failedLoginAttempts24h: failedLogins24h._sum.count ?? 0,
      byKind: byKind.map((k) => ({ kind: k.kind, label: RULES[k.kind as IncidentKind]?.label ?? k.kind, incidents: k._count._all, events: k._sum.count ?? 0 })),
      topSources: topSources.map((t) => ({ ip: t.ip, events: t._sum.count ?? 0, location: loc.get(t.ip) || null, blocked: isKeyBlocked(t.ip) })),
      kinds: Object.fromEntries(Object.entries(RULES).map(([k, r]) => [k, { label: r.label, severity: r.severity, autoBlock: r.blockAt !== null, blockAt: r.blockAt, windowMin: Math.round(r.windowMs / 60000) }])),
      alerts: alertMode(),
      monitor: securityStateSnapshot(),
    });
  } catch (err) { serverError(res, err); }
}

const listQuery = z.object({
  range: z.enum(["24h", "7d", "30d", "90d"]).default("7d"),
  kind: z.string().max(40).optional(),
  status: z.enum(["open", "reviewed", "all"]).default("all"),
  q: z.string().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

export async function listIncidents(req: AuthRequest, res: Response): Promise<void> {
  try {
    const p = listQuery.safeParse(req.query);
    if (!p.success) { badRequest(res, "Invalid filters"); return; }
    const { range, kind, status, q, page, limit } = p.data;
    const where: any = { lastSeenAt: { gte: new Date(Date.now() - RANGES[range]) } };
    if (kind && kind in RULES) where.kind = kind;
    if (status === "open") where.resolvedAt = null;
    if (status === "reviewed") where.resolvedAt = { not: null };
    const term = q?.trim().toLowerCase();
    if (term) where.OR = [{ ip: { contains: term } }, { emails: { has: term } }, { country: { contains: term, mode: "insensitive" } }, { city: { contains: term, mode: "insensitive" } }];
    const [rows, total, trusted] = await Promise.all([
      prisma.securityIncident.findMany({ where, orderBy: { lastSeenAt: "desc" }, skip: (page - 1) * limit, take: limit }),
      prisma.securityIncident.count({ where }),
      prisma.trustedIp.findMany({ select: { ip: true } }),
    ]);
    const trustedSet = new Set(trusted.map((t) => t.ip));
    ok(res, {
      total, page, limit,
      incidents: rows.map((r) => ({
        ...r,
        label: RULES[r.kind as IncidentKind]?.label ?? r.kind,
        blockedNow: isKeyBlocked(r.ip),
        trusted: trustedSet.has(r.ip),
      })),
    });
  } catch (err) { serverError(res, err); }
}

export async function reviewIncident(req: AuthRequest, res: Response): Promise<void> {
  try {
    const reviewed = req.body?.reviewed !== false;
    const r = await prisma.securityIncident.updateMany({
      where: { id: String(req.params.id) },
      data: reviewed ? { resolvedAt: new Date(), resolvedById: req.userId } : { resolvedAt: null, resolvedById: null },
    });
    if (!r.count) { notFound(res, "Incident not found"); return; }
    ok(res, { reviewed });
  } catch (err) { serverError(res, err); }
}

export async function listBlocked(req: AuthRequest, res: Response): Promise<void> {
  try {
    const showAll = req.query.show === "all";
    const now = new Date();
    const rows = await prisma.blockedIp.findMany({
      where: showAll ? { updatedAt: { gte: new Date(Date.now() - 30 * DAY) } } : { unblockedAt: null, OR: [{ blockedUntil: null }, { blockedUntil: { gt: now } }] },
      orderBy: { updatedAt: "desc" }, take: 500,
    });
    const byIds = [...new Set(rows.map((r) => r.createdById).filter(Boolean))] as string[];
    const users = byIds.length ? await prisma.user.findMany({ where: { id: { in: byIds } }, select: { id: true, name: true } }) : [];
    const names = new Map(users.map((u) => [u.id, u.name]));
    ok(res, rows.map((r) => ({
      ...r,
      active: !r.unblockedAt && (!r.blockedUntil || r.blockedUntil > now),
      label: RULES[r.kind as IncidentKind]?.label ?? (r.kind === "MANUAL" ? "Blocked by hand" : r.kind),
      createdByName: r.createdById ? names.get(r.createdById) ?? null : null,
    })));
  } catch (err) { serverError(res, err); }
}

const blockBody = z.object({
  ip: z.string().min(3).max(60),
  duration: z.enum(["1h", "24h", "7d", "30d", "permanent"]).default("24h"),
  reason: z.string().max(200).optional(),
});

export async function blockAddress(req: AuthRequest, res: Response): Promise<void> {
  try {
    const p = blockBody.safeParse(req.body);
    if (!p.success) { badRequest(res, "Enter an IP address and a block length"); return; }
    const key = keyFromInput(p.data.ip);
    if (!key) { badRequest(res, "That isn't a valid IP address"); return; }
    if (isPrivateKey(key)) { badRequest(res, "That's an internal / private network address — it can't be blocked"); return; }
    if (await prisma.trustedIp.findUnique({ where: { ip: key } })) { badRequest(res, "That address is in Trusted IPs — remove it there first"); return; }
    const raw = p.data.ip.trim().replace(/\/64$/, "");
    const { until } = await blockIp(key, {
      reason: p.data.reason?.trim() || "Blocked by hand from the Security page",
      kind: "MANUAL", auto: false, durationMs: DURATIONS[p.data.duration], byUserId: req.userId, rawIp: raw,
    });
    console.log(`[security] ${req.userEmail} blocked ${key} (${p.data.duration})`);
    ok(res, { ip: key, blockedUntil: until });
  } catch (err) { serverError(res, err); }
}

export async function unblockAddress(req: AuthRequest, res: Response): Promise<void> {
  try {
    const key = keyFromInput(String(req.body?.ip ?? ""));
    if (!key) { badRequest(res, "That isn't a valid IP address"); return; }
    const done = await unblockIp(key);
    console.log(`[security] ${req.userEmail} unblocked ${key}`);
    ok(res, { ip: key, unblocked: done });
  } catch (err) { serverError(res, err); }
}

export async function listTrusted(_req: AuthRequest, res: Response): Promise<void> {
  try {
    const rows = await prisma.trustedIp.findMany({ orderBy: { createdAt: "desc" } });
    const envList = (process.env.SECURITY_TRUSTED_IPS || "").split(",").map((s) => s.trim()).filter(Boolean);
    ok(res, { trusted: rows, fromServerSettings: envList });
  } catch (err) { serverError(res, err); }
}

const trustBody = z.object({ ip: z.string().min(3).max(60), label: z.string().max(80).optional() });

export async function addTrusted(req: AuthRequest, res: Response): Promise<void> {
  try {
    const p = trustBody.safeParse(req.body);
    if (!p.success) { badRequest(res, "Enter an IP address"); return; }
    const key = keyFromInput(p.data.ip);
    if (!key) { badRequest(res, "That isn't a valid IP address"); return; }
    const row = await prisma.trustedIp.upsert({
      where: { ip: key },
      create: { ip: key, label: p.data.label?.trim() || null, createdById: req.userId },
      update: { label: p.data.label?.trim() || null },
    });
    await setTrusted(key, true);
    // A trusted address shouldn't stay locked out.
    if (isKeyBlocked(key)) await unblockIp(key);
    ok(res, row);
  } catch (err) { serverError(res, err); }
}

export async function removeTrusted(req: AuthRequest, res: Response): Promise<void> {
  try {
    const row = await prisma.trustedIp.findUnique({ where: { id: String(req.params.id) } });
    if (!row) { notFound(res, "Not found"); return; }
    await prisma.trustedIp.delete({ where: { id: row.id } });
    await setTrusted(row.ip, false);
    ok(res, { removed: row.ip });
  } catch (err) { serverError(res, err); }
}

export async function listLockedAccounts(_req: AuthRequest, res: Response): Promise<void> {
  try {
    const now = new Date();
    const users = await prisma.user.findMany({
      where: { lockedUntil: { gt: now } },
      select: {
        id: true, name: true, email: true, loginAttempts: true, lockedUntil: true,
        memberships: { where: { isActive: true }, select: { organization: { select: { name: true } } }, take: 3 },
      },
      orderBy: { lockedUntil: "desc" }, take: 200,
    });
    const last = users.length ? await prisma.loginEvent.findMany({
      where: { userId: { in: users.map((u) => u.id) }, event: "LOGIN_FAILED" },
      orderBy: { createdAt: "desc" }, distinct: ["userId"],
      select: { userId: true, ipAddress: true, city: true, country: true, createdAt: true },
    }) : [];
    const lastBy = new Map(last.map((l) => [l.userId, l]));
    ok(res, users.map((u) => ({
      id: u.id, name: u.name, email: u.email, failedAttempts: u.loginAttempts, lockedUntil: u.lockedUntil,
      organizations: u.memberships.map((m) => m.organization.name),
      lastFailed: lastBy.get(u.id) ?? null,
    })));
  } catch (err) { serverError(res, err); }
}

export async function unlockAccount(req: AuthRequest, res: Response): Promise<void> {
  try {
    const r = await prisma.user.updateMany({ where: { id: String(req.params.id) }, data: { loginAttempts: 0, lockedUntil: null } });
    if (!r.count) { notFound(res, "User not found"); return; }
    invalidateUserSecState(String(req.params.id));
    console.log(`[security] ${req.userEmail} unlocked user ${req.params.id}`);
    ok(res, { unlocked: true });
  } catch (err) { serverError(res, err); }
}

// ── Alerts on this device (browser push for super admins) ──────────
// The main app's bell subscribes per organisation; super admins usually
// have none, so the Security page subscribes here instead.

export async function pushStatus(req: AuthRequest, res: Response): Promise<void> {
  try {
    const devices = await prisma.webPushSubscription.count({ where: { userId: req.userId! } });
    ok(res, { serverReady: isPushConfigured(), devices, emailReady: !!(process.env.RESEND_API_KEY || (process.env.SMTP_HOST && process.env.SMTP_USER)), alerts: alertMode() });
  } catch (err) { serverError(res, err); }
}

const pushBody = z.object({
  endpoint: z.string().url().max(1000),
  keys: z.object({ p256dh: z.string().min(10).max(300), auth: z.string().min(4).max(100) }),
});

export async function pushSubscribe(req: AuthRequest, res: Response): Promise<void> {
  try {
    const p = pushBody.safeParse(req.body);
    if (!p.success) { badRequest(res, "Invalid push subscription"); return; }
    const { endpoint, keys } = p.data;
    await prisma.webPushSubscription.upsert({
      where: { endpoint },
      create: { userId: req.userId!, organizationId: null, endpoint, p256dh: keys.p256dh, auth: keys.auth },
      update: { userId: req.userId!, p256dh: keys.p256dh, auth: keys.auth },
    });
    ok(res, { subscribed: true });
  } catch (err) { serverError(res, err); }
}

// "Send test alert": one email to the caller and a push to the caller's
// devices, so a super admin can check both actually reach them. Only the
// caller gets it, and it doesn't count toward the 30-alerts-an-hour cap.
const lastTest = new Map<string, number>();

export async function sendTestAlert(req: AuthRequest, res: Response): Promise<void> {
  try {
    const now = Date.now();
    if (now - (lastTest.get(req.userId!) ?? 0) < 30_000) { badRequest(res, "Please wait 30 seconds between test alerts."); return; }
    lastTest.set(req.userId!, now);
    const me = await prisma.user.findUnique({ where: { id: req.userId! }, select: { email: true } });
    const stamp = new Date(now).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

    let email: { sent: boolean; to?: string; reason?: string };
    if (alertMode() !== "email + push") email = { sent: false, reason: alertMode() === "off" ? "Alerts are switched off on the server (SECURITY_ALERTS=off)." : "Not sent from the local test copy." };
    else if (!me?.email) email = { sent: false, reason: "Your account has no email address." };
    else {
      try {
        const base = (process.env.FRONTEND_URL || "http://localhost:5173").split(",")[0].trim();
        await sendEmail({
          to: me.email,
          subject: "Security alert: test",
          html: `<div style="font-family:Arial,sans-serif;max-width:560px">
            <h2 style="color:#b91c1c;margin:0 0 12px">Security alert: test</h2>
            <p style="color:#333;line-height:1.5">This is a test from the BusinessOS attack monitor. Real alerts arrive like this when someone attacks the website.</p>
            <p><a href="${esc(base)}/super-admin/security" style="background:#4f46e5;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Open the Security page</a></p>
            <p style="color:#999;font-size:12px">BusinessOS attack monitor · ${esc(stamp)} IST</p></div>`,
        });
        email = { sent: true, to: me.email };
      } catch (e) { email = { sent: false, reason: (e as Error).message || "Email could not be sent." }; }
    }

    let push: { sent: number; devices: number; reason?: string };
    const devices = await prisma.webPushSubscription.count({ where: { userId: req.userId! } });
    if (!isPushConfigured()) push = { sent: 0, devices, reason: "Push keys aren't set up on the server yet." };
    else if (!devices) push = { sent: 0, devices, reason: "No device switched on yet." };
    else {
      const sent = await sendPushToUserAnyOrg(req.userId!, { title: "Security alert: test", message: "Alerts reach this device. Real attacks will show up like this.", link: `/super-admin/security?alert=${now}` });
      push = { sent, devices: await prisma.webPushSubscription.count({ where: { userId: req.userId! } }), ...(sent ? {} : { reason: "The browser's push service refused it — switch alerts on again on that device." }) };
    }
    ok(res, { email, push });
  } catch (err) { serverError(res, err); }
}
