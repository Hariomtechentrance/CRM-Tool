import { Request, Response } from "express";
import bcrypt from "bcryptjs";
import { timingSafeEqual, randomInt } from "crypto";
import { v4 as uuidv4 } from "uuid";
import jwt from "jsonwebtoken";
import speakeasy from "speakeasy";
import { hashToken } from "../utils/tokenHash";
import { setAuthCookies, clearAuthCookies, REFRESH_COOKIE } from "../lib/authCookies";
import { prisma, withRetry } from "../lib/prisma";
import {
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
  getRefreshExpiryDate,
} from "../lib/jwt";
import { verifyFirebaseIdToken, isFirebaseConfigured } from "../lib/firebaseAdmin";
import {
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  loginOtpRequestSchema,
  loginOtpVerifySchema,
  firebaseIdTokenSchema,
} from "../validators/auth.validator";
import {
  ok,
  created,
  badRequest,
  unauthorized,
  conflict,
  serverError,
  notFound,
  forbidden,
} from "../utils/response";
import { sendEmail, verifyEmailTemplate, resetPasswordTemplate, loginOtpTemplate, esc } from "../utils/email";
import { writeAuditLog, getIp } from "../utils/auditLog";
import { recordLoginEvent, LoginMethod } from "../lib/loginEvents";
import { noteSignal } from "../lib/securityMonitor";
import { AuthRequest, invalidateUserSecState } from "../middleware/auth";
import {
  startSession, adoptLegacySession, endSession, endAllSessions, isSessionActive, touchSession,
  DeviceLimitError, sendDeviceLimit, parseUA, clientIp,
} from "../lib/deviceSessions";

const MAX_FAIL  = 5;
const PASS_MIN_LENGTH = 8;

// Progressive lockout. A flat 15-minute account lock keyed only on email is a
// denial-of-service handle: anyone who knows a victim's address can lock them
// out on demand. Instead the FIRST lock is short (1 min — an honest typo barely
// notices) and each further lock without a successful login in between grows,
// capped at 1 hour. Brute-force protection proper is the per-IP rate limiter.
const LOCK_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
export function lockDurationFor(totalFailures: number): number {
  const step = Math.floor(totalFailures / MAX_FAIL) - 1;
  return LOCK_STEPS_MS[Math.max(0, Math.min(step, LOCK_STEPS_MS.length - 1))];
}

// ── Password strength check ───────────────────────────────────
export function isStrongPassword(password: string): { ok: boolean; reason?: string } {
  if (password.length < PASS_MIN_LENGTH) return { ok: false, reason: `Password must be at least ${PASS_MIN_LENGTH} characters` };
  if (!/[A-Z]/.test(password)) return { ok: false, reason: "Password must contain at least one uppercase letter" };
  if (!/[0-9]/.test(password)) return { ok: false, reason: "Password must contain at least one number" };
  if (!/[^A-Za-z0-9]/.test(password)) return { ok: false, reason: "Password must contain at least one special character" };
  return { ok: true };
}

// ── Suspicious login alert email ──────────────────────────────
async function sendLoginAlert(user: { name: string; email: string }, ip: string, ua: string, isNew: boolean) {
  if (!isNew) return;
  const { browser, os } = parseUA(ua);
  try {
    await sendEmail({
      to: user.email,
      subject: "New login detected — BusinessOS",
      html: `
        <div style="font-family:Inter,sans-serif;max-width:520px;margin:0 auto;padding:32px">
          <h2 style="color:#ef4444;margin:0 0 8px">New Login Detected</h2>
          <p style="color:#555">Hi ${esc(user.name)}, a new login to your BusinessOS account was detected.</p>
          <div style="background:#f9f9f9;border-radius:8px;padding:16px;margin:20px 0">
            <div style="margin-bottom:8px"><span style="color:#888">Browser: </span><strong>${esc(browser)}</strong></div>
            <div style="margin-bottom:8px"><span style="color:#888">OS: </span><strong>${esc(os)}</strong></div>
            <div><span style="color:#888">IP Address: </span><strong>${esc(ip)}</strong></div>
          </div>
          <p style="color:#555">If this was you, no action needed. If not, <a href="${(process.env.FRONTEND_URL || "").split(",")[0]}/settings" style="color:#6366f1">secure your account immediately</a>.</p>
        </div>
      `,
    });
  } catch { /* non-blocking */ }
}

// Self sign-up is switched off: a new organisation and its admin login are
// created by the platform team (super-admin panel), and every other login by
// that organisation's own admin (Admin Panel → Team & Invites). Set ALLOW_SELF_SIGNUP=true to
// turn the old open sign-up back on.
const SELF_SIGNUP = process.env.ALLOW_SELF_SIGNUP === "true";
export const NO_SELF_SIGNUP_MESSAGE =
  "Accounts can't be created here. Your organisation's admin adds your login (Admin Panel → Team & Invites); new organisations are set up by the BusinessOS team.";

export async function register(req: Request, res: Response): Promise<void> {
  if (!SELF_SIGNUP) { forbidden(res, NO_SELF_SIGNUP_MESSAGE); return; }
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors);
      return;
    }
    const { name, email, password, phone } = parsed.data;

    const existing = await withRetry<any>(() => prisma.user.findUnique({ where: { email } }));
    if (existing) {
      conflict(res, "An account with this email already exists");
      return;
    }

    // Check phone uniqueness if provided
    if (phone) {
      const existingPhone = await withRetry<any>(() => (prisma as any).user.findUnique({ where: { phone } }));
      if (existingPhone) { conflict(res, "This phone number is already registered"); return; }
    }

    const hashedPassword = await bcrypt.hash(password, 12);
    // Email verification is required whenever SMTP is configured in production.
    // A verified status can only be obtained through the SMTP token link below
    // or the dedicated Google/Firebase sign-in endpoint — never self-asserted.
    const smtpConfigured = process.env.NODE_ENV === "production" && !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    const emailVerifyToken = smtpConfigured ? uuidv4() : null;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = await withRetry<any>(() => (prisma as any).user.create({
      data: {
        name, email, password: hashedPassword,
        emailVerifyToken,
        isEmailVerified: !smtpConfigured,
        phone:         phone || null,
        phoneVerified: !!phone,
      },
    }));

    if (smtpConfigured) {
      try {
        await sendEmail({
          to: email,
          subject: "Verify your BusinessOS account",
          html: verifyEmailTemplate(name, emailVerifyToken!),
        });
      } catch (emailErr) {
        console.error("[Register] Email failed, auto-verifying user:", emailErr);
        await prisma.user.update({
          where: { id: user.id },
          data: { isEmailVerified: true, emailVerifyToken: null },
        });
      }
    }

    const message = smtpConfigured
      ? "Account created. Please verify your email."
      : "Account created. You can log in immediately.";

    created(res, { id: user.id, name: user.name, email: user.email }, message);
  } catch (err) {
    serverError(res, err);
  }
}

export async function verifyEmail(req: Request, res: Response): Promise<void> {
  try {
    const { token } = req.query as { token: string };
    if (!token) { badRequest(res, "Token is required"); return; }

    const user = await prisma.user.findUnique({ where: { emailVerifyToken: token } });
    if (!user) { badRequest(res, "Invalid or expired verification token"); return; }

    await prisma.user.update({
      where: { id: user.id },
      data: { isEmailVerified: true, emailVerifyToken: null },
    });

    ok(res, null, "Email verified successfully. You can now log in.");
  } catch (err) {
    serverError(res, err);
  }
}

// A real cost-12 bcrypt hash of a throwaway string. Unknown / disabled emails
// are compared against it so they take as long as a wrong password — without
// it, "no such account" answered ~10x faster and gave away which emails exist.
const TIMING_DUMMY_HASH = "$2b$12$dk1aRRqBYH.zoeYtt3yAcueFcOPh02xu3pZ8jkJx5DJ1b7Ny7EhmK";

export async function login(req: Request, res: Response): Promise<void> {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const { email, password } = parsed.data;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = await withRetry<any>(() => (prisma as any).user.findUnique({ where: { email } }));
    if (!user || !user.isActive || !user.password) {
      await bcrypt.compare(password, TIMING_DUMMY_HASH);
      if (user) recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "password", detail: user.isActive ? "No password set (Google / phone sign-in only)" : "Account is disabled" });
      // Not in login history (no such user), but it is what password-list
      // attacks look like — count it for the attack monitor.
      else noteSignal(req, "LOGIN_ATTACK", { email, detail: "No account with this email" });
      // Same text as a wrong password, so the reply never reveals whether the email exists.
      unauthorized(res, "Invalid email or password.");
      return;
    }

    // ── DB-persisted lockout ─────────────────────────────────
    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      const mins = Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 60000);
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "password", detail: `Account locked (${mins} min left)` });
      unauthorized(res, `Account locked. Try again in ${mins} minute${mins !== 1 ? "s" : ""}.`);
      return;
    }

    const passwordValid = await bcrypt.compare(password, user.password);
    if (!passwordValid) {
      // loginAttempts accumulates across lock cycles so repeat offenders get
      // progressively longer locks; a successful login resets it to 0.
      const attempts = (user.loginAttempts || 0) + 1;
      const locking = attempts % MAX_FAIL === 0;
      const lockMs = locking ? lockDurationFor(attempts) : 0;
      await prisma.user.update({
        where: { id: user.id },
        data: locking
          ? { loginAttempts: attempts, lockedUntil: new Date(Date.now() + lockMs) }
          : { loginAttempts: attempts },
      });
      writeAuditLog({ userEmail: user.email, userName: user.name, action: "LOGIN_FAILED", resource: "User", resourceId: user.id, description: locking ? `Account locked ${Math.round(lockMs / 60000)}m after ${attempts} failed attempts` : "Invalid password", ipAddress: getIp(req as any) });
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "password", detail: locking ? `Wrong password — account locked for ${Math.round(lockMs / 60000)} min` : "Wrong password" });
      unauthorized(res, locking
        ? `Too many failed attempts. Account locked for ${Math.round(lockMs / 60000)} minute${lockMs > 60000 ? "s" : ""}.`
        : "Invalid email or password."
      );
      return;
    }

    // Clear lockout on success. Runs alongside the session set-up below
    // (finalizeLogin waits for it) rather than as one more round trip first.
    const devAutoVerify = !user.isEmailVerified && process.env.NODE_ENV !== "production";
    const clearLockout = prisma.user.update({
      where: { id: user.id },
      data: { loginAttempts: 0, lockedUntil: null, lastLoginAt: new Date(), ...(devAutoVerify ? { isEmailVerified: true, emailVerifyToken: null } : {}) },
    });

    if (!user.isEmailVerified && process.env.NODE_ENV === "production") {
      await clearLockout;
      unauthorized(res, "Please verify your email before logging in");
      return;
    }

    // ── Two-factor challenge ────────────────────────────────────
    // Password was correct but the account has TOTP enabled: do NOT issue a
    // session yet. Hand back a short-lived challenge token the client exchanges
    // via /auth/verify-2fa-login together with a valid 6-digit code.
    if (user.twoFactorEnabled) {
      const challengeToken = jwt.sign(
        { userId: user.id, action: "totp_2fa" },
        process.env.JWT_ACCESS_SECRET!,
        { expiresIn: "5m", algorithm: "HS256" },
      );
      await clearLockout;
      writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_2FA_CHALLENGE", resource: "User", resourceId: user.id, description: "Password OK — awaiting TOTP", ipAddress: getIp(req as any) });
      ok(res, { requires2FA: true, method: "totp", tempToken: challengeToken });
      return;
    }

    await finalizeLogin(req, res, user, "password", clearLockout);
  } catch (err) { serverError(res, err); }
}

// ── Verify a TOTP code and complete a 2FA-gated login ─────────
export async function verify2FALogin(req: Request, res: Response): Promise<void> {
  try {
    const { tempToken, token } = req.body as { tempToken?: string; token?: string };
    if (!tempToken || !token) { badRequest(res, "tempToken and token are required"); return; }

    let payload: any;
    try {
      payload = jwt.verify(tempToken, process.env.JWT_ACCESS_SECRET!, { algorithms: ["HS256"] });
    } catch {
      unauthorized(res, "Your verification session expired. Please sign in again.");
      return;
    }
    if (payload.action !== "totp_2fa") { unauthorized(res, "Invalid challenge token"); return; }

    const user: any = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user || !user.isActive) { unauthorized(res, "Account not found or disabled"); return; }
    if (!user.twoFactorEnabled || !user.twoFactorSecret) {
      // 2FA was turned off between the two calls — nothing to verify, just log in.
      await finalizeLogin(req, res, user, "2fa");
      return;
    }

    const valid = speakeasy.totp.verify({
      secret: user.twoFactorSecret,
      encoding: "base32",
      token: String(token).replace(/\s/g, ""),
      window: 1,
    });
    if (!valid) {
      writeAuditLog({ userId: user.id, userEmail: user.email, action: "LOGIN_2FA_FAILED", resource: "User", resourceId: user.id, description: "Invalid TOTP code", ipAddress: getIp(req as any) });
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "2fa", detail: "Wrong two-step (authenticator) code" });
      unauthorized(res, "Invalid authentication code.");
      return;
    }

    await finalizeLogin(req, res, user, "2fa");
  } catch (err) { serverError(res, err); }
}

// ── Shared: issue tokens + session + login response ──────────
// Every way of signing in (password, 2FA, OTP, Google, phone) ends here, so
// the device limit can't be side-stepped by picking another login method.
async function finalizeLogin(req: Request, res: Response, user: any, method: LoginMethod, pending?: Promise<unknown>): Promise<void> {
  // The org list doesn't depend on the new session, so it's read while the
  // session is being created instead of after it.
  const membershipsP = prisma.organizationMember.findMany({
    where: { userId: user.id, isActive: true },
    include: { organization: { select: { id: true, name: true, slug: true, logo: true, currency: true, country: true, businessType: true, isActive: true, enabledModules: true } } },
  });
  let session: Awaited<ReturnType<typeof startSession>>;
  let memberships: Awaited<typeof membershipsP>;
  try {
    [session, memberships] = await Promise.all([startSession(req, res, user), membershipsP, pending]);
  } catch (e) {
    if (e instanceof DeviceLimitError) {
      writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_DEVICE_LIMIT", resource: "User", resourceId: user.id, description: `Login refused — already signed in on ${e.devices.length} devices`, ipAddress: clientIp(req) });
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "DEVICE_LIMIT", method, detail: `Refused — already signed in on ${e.devices.length} devices` });
      sendDeviceLimit(res, e.devices);
      return;
    }
    throw e;
  }

  ok(res, {
    accessToken: session.accessToken, refreshToken: session.refreshToken,
    user: { id: user.id, name: user.name, email: user.email, avatar: user.avatar, isSuperAdmin: user.isSuperAdmin },
    organizations: memberships.map((m: any) => ({ ...m.organization, role: m.role })),
  });

  // Login-alert email + audit trail — bookkeeping, not needed for the response.
  const ip = clientIp(req);
  const ua = (req.headers["user-agent"] as string) || "";
  const { browser, os } = parseUA(ua);
  sendLoginAlert(user, ip, ua, session.isNewDevice);
  recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN", method, sessionId: session.sessionId, detail: session.isNewDevice ? "New device or network" : undefined });
  writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_SUCCESS", resource: "User", resourceId: user.id, description: `Login from ${browser} on ${os}${session.isNewDevice ? " (new device/IP)" : ""}`, ipAddress: ip, userAgent: ua });
}

// A rotated-away refresh token may still be presented ONCE more within this
// window — the browser never received the response that replaced it (network
// drop, server restart mid-request, two tabs refreshing together). Older
// tokens, or the same one after the device has already moved on, end the
// session for that one device.
const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;

function refreshFail(res: Response, message = "Your session has ended. Please log in again."): void {
  unauthorized(res, message);
}

export async function refreshToken(req: Request, res: Response): Promise<void> {
  try {
    // Accept the refresh token from the httpOnly cookie (browser SPA) or the
    // request body (header/API clients + the one-time localStorage migration).
    const cookieToken = (req as any).cookies?.[REFRESH_COOKIE] as string | undefined;
    const token = cookieToken || (refreshTokenSchema.safeParse(req.body).success ? req.body.refreshToken : undefined);
    if (!token) { refreshFail(res, "Please log in again."); return; }

    let payload: { userId: string; tokenId: string; sid?: string };
    try {
      payload = verifyRefreshToken(token);
    } catch {
      refreshFail(res, "Invalid or expired refresh token");
      return;
    }

    const now = new Date();
    const stored = await prisma.refreshToken.findUnique({ where: { token: hashToken(token) } });
    if (!stored) {
      // Rotated away more than one step ago, or its device was signed out.
      // If that device is somehow still signed in, this looks like a copied
      // token being replayed: end that one device (not every device).
      if (payload.sid && (await isSessionActive(payload.sid))) {
        await endSession(payload.sid);
        writeAuditLog({ userId: payload.userId, action: "REFRESH_TOKEN_REUSE", resource: "UserSession", resourceId: payload.sid, description: "Old refresh token replayed — that device was signed out", ipAddress: clientIp(req) });
        recordLoginEvent(req, { userId: payload.userId, event: "SESSION_REPLAYED", sessionId: payload.sid, detail: "An old copy of this device's login was used again — the device was signed out" });
      }
      refreshFail(res);
      return;
    }
    if (stored.expiresAt < now) { refreshFail(res); return; }

    // Both checks only read, so they run together (one round trip, not two).
    const [sessionActive, user] = await Promise.all([
      stored.sessionId ? isSessionActive(stored.sessionId) : Promise.resolve(true),
      prisma.user.findUnique({ where: { id: stored.userId } }),
    ]);
    if (stored.sessionId && !sessionActive) {
      await prisma.refreshToken.deleteMany({ where: { sessionId: stored.sessionId } });
      refreshFail(res, "This device was signed out. Please log in again.");
      return;
    }
    if (!user || !user.isActive) { refreshFail(res, "Account is inactive"); return; }

    // The token the browser should have had: itself, or — when an earlier
    // response got lost — the one that replaced it, if that one is unused.
    let head = stored;
    if (stored.replacedById) {
      const next = await prisma.refreshToken.findUnique({ where: { id: stored.replacedById } });
      const recent = !!stored.rotatedAt && now.getTime() - stored.rotatedAt.getTime() < ROTATION_GRACE_MS;
      if (!next || next.replacedById || !recent) {
        if (stored.sessionId) await endSession(stored.sessionId);
        writeAuditLog({ userId: user.id, userEmail: user.email, action: "REFRESH_TOKEN_REUSE", resource: "UserSession", resourceId: stored.sessionId ?? undefined, description: "Rotated refresh token replayed after the device moved on — that device was signed out", ipAddress: clientIp(req) });
        recordLoginEvent(req, { userId: user.id, email: user.email, event: "SESSION_REPLAYED", sessionId: stored.sessionId, detail: "An old copy of this device's login was used again — the device was signed out" });
        refreshFail(res);
        return;
      }
      head = next;
    }

    // Issued before device sessions existed → becomes a session now.
    let sessionId = head.sessionId;
    if (!sessionId) {
      try {
        sessionId = await adoptLegacySession(req, user);
      } catch (e) {
        if (e instanceof DeviceLimitError) {
          await prisma.refreshToken.deleteMany({ where: { id: head.id } });
          recordLoginEvent(req, { userId: user.id, email: user.email, event: "DEVICE_LIMIT", detail: `Older login signed out — already signed in on ${e.devices.length} devices` });
          sendDeviceLimit(res, e.devices);
          return;
        }
        throw e;
      }
    }

    // Rotate. A concurrent refresh of the same token (two tabs) may claim it
    // first; then continue from the token that request created instead.
    let issued: { refreshToken: string; id: string } | null = null;
    for (let attempt = 0; attempt < 3 && !issued; attempt++) {
      const newId = uuidv4();
      const newRefreshToken = signRefreshToken({ userId: user.id, tokenId: newId, sid: sessionId });
      await prisma.refreshToken.create({
        data: { id: newId, token: hashToken(newRefreshToken), userId: user.id, sessionId, expiresAt: getRefreshExpiryDate() },
      });
      const claim = await prisma.refreshToken.updateMany({
        where: { id: head.id, replacedById: null },
        data: { replacedById: newId, rotatedAt: now, sessionId },
      });
      if (claim.count === 1) { issued = { refreshToken: newRefreshToken, id: newId }; break; }
      await prisma.refreshToken.deleteMany({ where: { id: newId } });
      const fresh = await prisma.refreshToken.findUnique({ where: { id: head.id } });
      const next = fresh?.replacedById ? await prisma.refreshToken.findUnique({ where: { id: fresh.replacedById } }) : null;
      if (!next || next.replacedById) break;
      head = next;
    }
    if (!issued) { refreshFail(res, "Please try again."); return; }

    // Keep exactly one previous token per device (the one just replaced), and
    // record the device as used — independent writes, so together.
    await Promise.all([
      prisma.refreshToken.deleteMany({
        where: { sessionId, replacedById: { not: null }, id: { notIn: [head.id, issued.id] } },
      }),
      touchSession(sessionId, issued.id, req).catch(() => {}),
    ]);

    const newAccessToken = signAccessToken({ userId: user.id, email: user.email, isSuperAdmin: user.isSuperAdmin, sid: sessionId });
    setAuthCookies(res, newAccessToken, issued.refreshToken);
    ok(res, { accessToken: newAccessToken, refreshToken: issued.refreshToken });
  } catch (err) {
    serverError(res, err);
  }
}

export async function logout(req: Request, res: Response): Promise<void> {
  try {
    const token = (req as any).cookies?.[REFRESH_COOKIE] || req.body?.refreshToken;
    if (token) {
      const stored = await prisma.refreshToken.findUnique({ where: { token: hashToken(token) }, select: { id: true, sessionId: true, userId: true } });
      if (stored?.sessionId) await endSession(stored.sessionId);
      else if (stored) await prisma.refreshToken.deleteMany({ where: { id: stored.id } });
      if (stored) recordLoginEvent(req, { userId: stored.userId, event: "LOGOUT", sessionId: stored.sessionId });
    }
    clearAuthCookies(res);
    ok(res, null, "Logged out successfully");
  } catch (err) {
    serverError(res, err);
  }
}

export async function getMe(req: AuthRequest, res: Response): Promise<void> {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.userId },
      select: { id: true, name: true, email: true, avatar: true, isSuperAdmin: true, createdAt: true, phone: true, phoneVerified: true },
    });
    if (!user) { notFound(res, "User not found"); return; }
    ok(res, user);
  } catch (err) {
    serverError(res, err);
  }
}

export async function forgotPassword(req: Request, res: Response): Promise<void> {
  try {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Invalid email"); return; }

    const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    // Always return same message to prevent user enumeration
    if (!user) { ok(res, null, "If this email exists, a reset link has been sent."); return; }

    const resetToken = uuidv4(); // raw — sent in email only, never stored
    const expiry = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await prisma.user.update({
      where: { id: user.id },
      data: { passwordResetToken: hashToken(resetToken), passwordResetExpiry: expiry },
    });

    // Not awaited, for the same reason as the sign-in code: the reply must be
    // identical whether or not the account exists.
    sendEmail({
      to: user.email,
      subject: "Reset your BusinessOS password",
      html: resetPasswordTemplate(user.name, resetToken),
    }).catch((e) => console.error("[forgot-password] email send failed:", e?.message || e));

    ok(res, null, "If this email exists, a reset link has been sent.");
  } catch (err) {
    serverError(res, err);
  }
}

// One-time per-org bootstrap: makes YOU the org ADMIN if no admin/owner exists yet for this org
// This is intentionally simpler than super admin — it's org-scoped, not platform-scoped.
export async function claimSuperAdmin(req: AuthRequest, res: Response): Promise<void> {
  try {
    // Check if a super-admin bootstrap is requested (platform level — still requires token)
    const envToken = process.env.SUPER_ADMIN_BOOTSTRAP_TOKEN;
    const provided = (req.body as Record<string, unknown>)?.bootstrapToken;

    if (provided) {
      // Platform super admin claim
      if (!envToken) {
        res.status(503).json({ success: false, message: "Bootstrap not configured on this server." });
        return;
      }
      const providedBuf = typeof provided === "string" ? Buffer.from(provided) : null;
      const envBuf = Buffer.from(envToken);
      const tokenMatches = !!providedBuf && providedBuf.length === envBuf.length && timingSafeEqual(providedBuf, envBuf);
      if (!tokenMatches) {
        res.status(403).json({ success: false, message: "Invalid bootstrap token." });
        return;
      }
      const existingSuperAdmin = await prisma.user.findFirst({ where: { isSuperAdmin: true } });
      if (existingSuperAdmin) {
        res.status(403).json({ success: false, message: "A super admin already exists." });
        return;
      }
      const updated = await prisma.user.update({
        where: { id: req.userId },
        data: { isSuperAdmin: true },
        select: { id: true, name: true, email: true, isSuperAdmin: true },
      });
      writeAuditLog({ userId: req.userId, userEmail: req.userEmail, action: "SUPER_ADMIN_CLAIMED", resource: "User", resourceId: req.userId, description: "Super admin role self-claimed (bootstrap)", ipAddress: getIp(req as any) });
      ok(res, { user: updated }, "You are now the Super Admin. Please log out and log back in.");
      return;
    }

    // ── Org-level Admin claim (no token required) ────────────
    // Find the user's organization membership
    const membership = await prisma.organizationMember.findFirst({
      where: { userId: req.userId!, isActive: true },
      include: { organization: { select: { id: true, name: true } } },
    });
    if (!membership) {
      res.status(400).json({ success: false, message: "You are not a member of any organization." });
      return;
    }

    // Check if an OWNER or ADMIN already exists in this org
    const existingAdmin = await prisma.organizationMember.findFirst({
      where: {
        organizationId: membership.organizationId,
        role: { in: ["OWNER", "ADMIN"] },
        isActive: true,
        NOT: { userId: req.userId! },
      },
    });
    if (existingAdmin) {
      res.status(403).json({ success: false, message: "An admin already exists for this organisation. Contact them to be granted access." });
      return;
    }

    // Promote this user to OWNER in their org
    await prisma.organizationMember.update({
      where: { id: membership.id },
      data: { role: "OWNER" },
    });

    writeAuditLog({ userId: req.userId, userEmail: req.userEmail, action: "ORG_ADMIN_CLAIMED", resource: "OrganizationMember", resourceId: membership.id, description: `Admin role claimed for org: ${membership.organization.name}`, ipAddress: getIp(req as any) });
    ok(res, { orgName: membership.organization.name }, `You are now the Admin of ${membership.organization.name}. Please log out and log back in.`);
  } catch (err) {
    serverError(res, err);
  }
}

export async function resetPassword(req: Request, res: Response): Promise<void> {
  try {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }

    const { token, password } = parsed.data;
    const user = await prisma.user.findFirst({
      where: { passwordResetToken: hashToken(token), passwordResetExpiry: { gt: new Date() } },
    });
    if (!user) { badRequest(res, "Invalid or expired reset token"); return; }

    // ── Password strength check ──────────────────────────────
    const strength = isStrongPassword(password);
    if (!strength.ok) { badRequest(res, strength.reason!); return; }

    // ── Password history check (last 5) ──────────────────────
    const history: string[] = (user as any).passwordHistory || [];
    for (const old of history.slice(-5)) {
      if (await bcrypt.compare(password, old)) {
        badRequest(res, "Cannot reuse one of your last 5 passwords"); return;
      }
    }

    const hashed = await bcrypt.hash(password, 12);
    const newHistory = [...history.slice(-4), hashed];

    await (prisma as any).user.update({
      where: { id: user.id },
      data: {
        password: hashed,
        passwordResetToken: null,
        passwordResetExpiry: null,
        lastPasswordChange: new Date(),
        passwordHistory: newHistory,
      },
    });
    // Revoke all refresh tokens + sessions for security
    await endAllSessions(user.id);
    invalidateUserSecState(user.id); // drop cached auth state so live access tokens die now
    recordLoginEvent(req, { userId: user.id, email: user.email, event: "PASSWORD_RESET", detail: "Reset with the forgot-password email link — all devices signed out" });

    ok(res, null, "Password reset successfully. Please log in.");
  } catch (err) {
    serverError(res, err);
  }
}

// ── Email OTP login (alternative to password) ─────────────────
// Request step: generate a 6-digit code, hash it the same way a password-reset
// token is hashed, email it, and respond identically whether or not the
// address exists — same enumeration-safety convention as forgotPassword.
export async function requestLoginOtp(req: Request, res: Response): Promise<void> {
  try {
    const parsed = loginOtpRequestSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Invalid email"); return; }

    const user: any = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    const generic = () => ok(res, null, "If this email exists, a sign-in code has been sent.");
    if (!user || !user.isActive) { generic(); return; }

    const code = String(randomInt(100000, 1000000)); // 6 digits, zero can't lead since range starts at 100000
    const expiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    await prisma.user.update({
      where: { id: user.id },
      data: { loginOtpCodeHash: hashToken(code), loginOtpExpiry: expiry },
    });

    // Dev convenience only — never in production — so the flow is testable
    // without a real email provider configured. Mirrors sendEmail()'s own
    // always-on `[email] to=... subject=...` console log.
    if (process.env.NODE_ENV !== "production") console.log(`[login-otp] ${user.email} code=${code}`);

    // Not awaited: a slow or failing mail provider must not change the reply
    // (a 500 / slower answer only for real accounts would reveal they exist).
    sendEmail({ to: user.email, subject: "Your BusinessOS sign-in code", html: loginOtpTemplate(user.name, code) })
      .catch((e) => console.error("[login-otp] email send failed:", e?.message || e));
    generic();
  } catch (err) {
    serverError(res, err);
  }
}

// Verify step: same lockout accounting as password login, same post-check
// branch into 2FA or a finished session.
export async function verifyLoginOtp(req: Request, res: Response): Promise<void> {
  try {
    const parsed = loginOtpVerifySchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "Validation failed", parsed.error.flatten().fieldErrors); return; }
    const { email, otp } = parsed.data;

    const user: any = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive) {
      noteSignal(req, "LOGIN_ATTACK", { email, userId: user?.id, detail: user ? "Email code for a disabled account" : "Email code for an account that doesn't exist" });
      unauthorized(res, "Invalid or expired code"); return;
    }

    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      const mins = Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 60000);
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "email_otp", detail: `Account locked (${mins} min left)` });
      unauthorized(res, `Account locked. Try again in ${mins} minute${mins !== 1 ? "s" : ""}.`);
      return;
    }

    const validCode = user.loginOtpCodeHash && user.loginOtpExpiry && new Date(user.loginOtpExpiry) > new Date()
      && user.loginOtpCodeHash === hashToken(otp);

    if (!validCode) {
      const attempts = (user.loginAttempts || 0) + 1;
      const locking = attempts % MAX_FAIL === 0;
      const lockMs = locking ? lockDurationFor(attempts) : 0;
      await prisma.user.update({
        where: { id: user.id },
        data: locking
          ? { loginAttempts: attempts, lockedUntil: new Date(Date.now() + lockMs) }
          : { loginAttempts: attempts },
      });
      writeAuditLog({ userEmail: user.email, userName: user.name, action: "LOGIN_OTP_FAILED", resource: "User", resourceId: user.id, description: locking ? `Account locked ${Math.round(lockMs / 60000)}m after ${attempts} failed attempts` : "Invalid or expired code", ipAddress: getIp(req as any) });
      recordLoginEvent(req, { userId: user.id, email: user.email, event: "LOGIN_FAILED", method: "email_otp", detail: locking ? `Wrong email code — account locked for ${Math.round(lockMs / 60000)} min` : "Wrong or expired email code" });
      unauthorized(res, locking
        ? `Too many failed attempts. Account locked for ${Math.round(lockMs / 60000)} minute${lockMs > 60000 ? "s" : ""}.`
        : "Invalid or expired code."
      );
      return;
    }

    await prisma.user.update({
      where: { id: user.id },
      data: { loginOtpCodeHash: null, loginOtpExpiry: null, loginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() },
    });
    writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_OTP_SUCCESS", resource: "User", resourceId: user.id, description: "Signed in via email OTP", ipAddress: getIp(req as any) });

    // Same 2FA gate as password login — OTP replaces the password step only.
    if (user.twoFactorEnabled) {
      const challengeToken = jwt.sign(
        { userId: user.id, action: "totp_2fa" },
        process.env.JWT_ACCESS_SECRET!,
        { expiresIn: "5m", algorithm: "HS256" },
      );
      writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_2FA_CHALLENGE", resource: "User", resourceId: user.id, description: "Email OTP OK — awaiting TOTP", ipAddress: getIp(req as any) });
      ok(res, { requires2FA: true, method: "totp", tempToken: challengeToken });
      return;
    }

    await finalizeLogin(req, res, user, "email_otp");
  } catch (err) {
    serverError(res, err);
  }
}

// ── Change password (authenticated) ──────────────────────────
export async function changePassword(req: AuthRequest, res: Response): Promise<void> {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) { badRequest(res, "currentPassword and newPassword required"); return; }

    const strength = isStrongPassword(newPassword);
    if (!strength.ok) { badRequest(res, strength.reason!); return; }

    const user = await (prisma as any).user.findUnique({ where: { id: req.userId } });
    if (!user) { unauthorized(res); return; }

    const valid = await bcrypt.compare(currentPassword, user.password);
    if (!valid) { badRequest(res, "Current password is incorrect"); return; }

    const history: string[] = user.passwordHistory || [];
    for (const old of history.slice(-5)) {
      if (await bcrypt.compare(newPassword, old)) {
        badRequest(res, "Cannot reuse one of your last 5 passwords"); return;
      }
    }

    const hashed = await bcrypt.hash(newPassword, 12);
    await (prisma as any).user.update({
      where: { id: req.userId },
      data: { password: hashed, lastPasswordChange: new Date(), passwordHistory: [...history.slice(-4), hashed] },
    });

    // Kill every other session: revoke refresh tokens and drop cached auth state
    // so still-valid access tokens issued before this change stop working.
    await endAllSessions(req.userId!);
    invalidateUserSecState(req.userId!);
    recordLoginEvent(req, { userId: req.userId, email: req.userEmail, event: "PASSWORD_RESET", detail: "Changed by the user — all devices signed out" });

    writeAuditLog({ userId: req.userId, userEmail: req.userEmail, action: "PASSWORD_CHANGED", resource: "User", resourceId: req.userId, description: "User changed their password", ipAddress: getIp(req as any) });
    ok(res, null, "Password changed successfully");
  } catch (err) { serverError(res, err); }
}

// ── Google OAuth login / register ────────────────────────────
export async function googleLogin(req: Request, res: Response): Promise<void> {
  try {
    if (!isFirebaseConfigured()) { badRequest(res, "Google sign-in is not enabled on this server"); return; }
    const { idToken } = req.body;
    if (!idToken) { badRequest(res, "idToken is required"); return; }

    let decoded;
    try {
      decoded = await verifyFirebaseIdToken(idToken);
    } catch {
      unauthorized(res, "Invalid or expired Google token. Please sign in again.");
      return;
    }

    const { uid, email, name, picture } = decoded as any;
    if (!email) { badRequest(res, "Google account has no email address"); return; }

    let user: any = await prisma.user.findUnique({ where: { email } });
    if (!user && !SELF_SIGNUP) {
      // Google only signs in an existing login — it never creates one.
      forbidden(res, `No login uses ${email}. ${NO_SELF_SIGNUP_MESSAGE}`);
      return;
    }
    if (!user) {
      const fakePassword = await bcrypt.hash(uuidv4(), 12);
      user = await (prisma as any).user.create({
        data: {
          name: name || email.split("@")[0],
          email,
          password: fakePassword,
          firebaseUid: uid,
          avatar: picture || null,
          isEmailVerified: true,
        },
      });
    } else if (!user.firebaseUid) {
      await (prisma as any).user.update({
        where: { id: user.id },
        data: { firebaseUid: uid, isEmailVerified: true },
      });
    }

    if (!user.isActive) { unauthorized(res, "Account is disabled. Contact support."); return; }

    await finalizeLogin(req, res, user, "google");
  } catch (err) { serverError(res, err); }
}

// ── Verify phone 2FA and issue full tokens ────────────────────
export async function verifyPhone2FA(req: Request, res: Response): Promise<void> {
  try {
    const { tempToken, firebaseIdToken } = req.body;
    if (!tempToken || !firebaseIdToken) { badRequest(res, "tempToken and firebaseIdToken are required"); return; }

    // Verify our own short-lived temp token
    let payload: any;
    try {
      payload = jwt.verify(tempToken, process.env.JWT_ACCESS_SECRET!, { algorithms: ["HS256"] });
    } catch {
      unauthorized(res, "Session expired. Please log in again.");
      return;
    }
    if (payload.action !== "phone_2fa") { unauthorized(res, "Invalid token type"); return; }

    // Verify Firebase phone credential
    let decoded: any;
    try {
      decoded = await verifyFirebaseIdToken(firebaseIdToken);
    } catch {
      unauthorized(res, "Phone verification failed. Please try again.");
      return;
    }
    // Ensure the phone Firebase verified matches what we issued the challenge for
    if (decoded.phone_number !== payload.phone) {
      unauthorized(res, "Phone number mismatch. Verification failed.");
      return;
    }

    const user: any = await prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user || !user.isActive) { unauthorized(res, "Account not found or disabled"); return; }

    await finalizeLogin(req, res, user, "phone_2fa");
  } catch (err) { serverError(res, err); }
}

// ── Link & verify a phone number (authenticated, from Settings) ────────────
// Prerequisite for Phone OTP login: a user must have a verified phone on file
// before they can sign in with it. The client completes Firebase phone
// verification itself (same RecaptchaVerifier/signInWithPhoneNumber flow as
// the login page) and hands us the resulting ID token to confirm server-side.
export async function linkPhone(req: AuthRequest, res: Response): Promise<void> {
  try {
    const parsed = firebaseIdTokenSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "firebaseIdToken is required"); return; }

    let decoded: any;
    try {
      decoded = await verifyFirebaseIdToken(parsed.data.firebaseIdToken);
    } catch {
      unauthorized(res, "Phone verification failed. Please try again.");
      return;
    }
    const phone = decoded.phone_number;
    if (!phone) { badRequest(res, "That verification wasn't for a phone number."); return; }

    try {
      const user = await prisma.user.update({
        where: { id: req.userId! },
        data: { phone, phoneVerified: true, firebaseUid: decoded.uid },
        select: { id: true, phone: true, phoneVerified: true },
      });
      writeAuditLog({ userId: req.userId, action: "PHONE_LINKED", resource: "User", resourceId: req.userId, description: `Linked phone ${phone}`, ipAddress: getIp(req as any) });
      ok(res, user, "Phone number linked.");
    } catch (e: any) {
      if (e?.code === "P2002") { conflict(res, "This phone number is already linked to another account."); return; }
      throw e;
    }
  } catch (err) { serverError(res, err); }
}

// ── Phone OTP login (alternative to password) ──────────────────────────────
// The client runs the same Firebase phone-verification flow directly (no
// password involved) and sends us the resulting ID token. Firebase itself
// already proved the user controls this phone, so there's no server-side
// guessable secret here — no lockout accounting needed on a mismatch, same as
// how verifyPhone2FA doesn't apply one either.
export async function loginPhoneOtp(req: Request, res: Response): Promise<void> {
  try {
    const parsed = firebaseIdTokenSchema.safeParse(req.body);
    if (!parsed.success) { badRequest(res, "firebaseIdToken is required"); return; }

    let decoded: any;
    try {
      decoded = await verifyFirebaseIdToken(parsed.data.firebaseIdToken);
    } catch {
      unauthorized(res, "Phone verification failed. Please try again.");
      return;
    }
    const phone = decoded.phone_number;
    if (!phone) { badRequest(res, "That verification wasn't for a phone number."); return; }

    const user: any = await prisma.user.findUnique({ where: { phone } });
    if (!user || !user.isActive || !user.phoneVerified) {
      unauthorized(res, "No account is set up for sign-in with this phone number.");
      return;
    }
    if (user.lockedUntil && new Date(user.lockedUntil) > new Date()) {
      const mins = Math.ceil((new Date(user.lockedUntil).getTime() - Date.now()) / 60000);
      unauthorized(res, `Account locked. Try again in ${mins} minute${mins !== 1 ? "s" : ""}.`);
      return;
    }

    await prisma.user.update({ where: { id: user.id }, data: { loginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() } });
    writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_PHONE_OTP_SUCCESS", resource: "User", resourceId: user.id, description: "Signed in via phone OTP", ipAddress: getIp(req as any) });

    if (user.twoFactorEnabled) {
      const challengeToken = jwt.sign(
        { userId: user.id, action: "totp_2fa" },
        process.env.JWT_ACCESS_SECRET!,
        { expiresIn: "5m", algorithm: "HS256" },
      );
      writeAuditLog({ userId: user.id, userEmail: user.email, userName: user.name, action: "LOGIN_2FA_CHALLENGE", resource: "User", resourceId: user.id, description: "Phone OTP OK — awaiting TOTP", ipAddress: getIp(req as any) });
      ok(res, { requires2FA: true, method: "totp", tempToken: challengeToken });
      return;
    }

    await finalizeLogin(req, res, user, "phone_otp");
  } catch (err) { serverError(res, err); }
}

// ── Unlock account (admin) ────────────────────────────────────
export async function unlockAccount(req: AuthRequest, res: Response): Promise<void> {
  try {
    const userId = req.params.userId as string;
    const target = await (prisma as any).user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
    if (!target) { notFound(res, "User not found"); return; }
    await (prisma as any).user.update({
      where: { id: userId },
      data: { loginAttempts: 0, lockedUntil: null },
    });
    invalidateUserSecState(userId);
    writeAuditLog({ userId: req.userId, userEmail: req.userEmail, action: "ACCOUNT_UNLOCKED", resource: "User", resourceId: userId, description: `Super admin unlocked account ${target.email}`, ipAddress: getIp(req as any) });
    ok(res, null, "Account unlocked");
  } catch (err) { serverError(res, err); }
}
