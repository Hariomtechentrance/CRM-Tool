import { Request } from "express";
import { prisma } from "./prisma";
import { lookupIp } from "./geoip";
import { clientIp, parseUA } from "./deviceSessions";
import { noteSignal, noteGoodLogin } from "./securityMonitor";

/**
 * Login history (LoginEvent rows) — what the super-admin "Logins & Devices"
 * view shows. Written after the response, and a failure here never affects
 * the login itself.
 */
export type LoginEventType =
  | "LOGIN" | "LOGIN_FAILED" | "DEVICE_LIMIT" | "LOGOUT"
  | "SIGNED_OUT" | "SESSION_REPLAYED" | "PASSWORD_RESET";
// PASSWORD_RESET covers every password change: by the user, by the
// forgot-password link, or by an org admin / platform admin (see detail).

export type LoginMethod = "password" | "2fa" | "email_otp" | "phone_otp" | "phone_2fa" | "google" | "invite";

interface DeviceSnapshot {
  ipAddress?: string | null;
  city?: string | null;
  region?: string | null;
  country?: string | null;
  browser?: string | null;
  os?: string | null;
  device?: string | null;
}

interface LoginEventInput {
  userId?: string | null;
  email?: string | null;
  event: LoginEventType;
  method?: LoginMethod;
  detail?: string;
  sessionId?: string | null;
  /** Device the event is about when it isn't the requester's own — e.g. an
   *  admin signing out someone else's phone. Defaults to the request's. */
  device?: DeviceSnapshot | null;
}

export function recordLoginEvent(req: Request | null, e: LoginEventInput): void {
  // Attack monitor: only for the requester's own attempt (not an admin
  // acting on someone else's device).
  if (req && !e.device) {
    if (e.event === "LOGIN_FAILED") noteSignal(req, "LOGIN_ATTACK", { email: e.email, userId: e.userId, detail: e.detail });
    else if (e.event === "LOGIN") noteGoodLogin(req);
    else if (e.event === "SESSION_REPLAYED") noteSignal(req, "STOLEN_SESSION", { email: e.email, userId: e.userId, detail: e.detail });
  }
  let snap: DeviceSnapshot = e.device ?? {};
  if (!e.device && req) {
    const { browser, os, device } = parseUA((req.headers["user-agent"] as string) || "");
    snap = { ipAddress: clientIp(req), browser, os, device };
  }
  void (async () => {
    const needsGeo = snap.ipAddress && snap.ipAddress !== "unknown" && !snap.country;
    const geo = needsGeo ? await lookupIp(snap.ipAddress) : null;
    await prisma.loginEvent.create({
      data: {
        userId: e.userId ?? null,
        email: e.email ?? "",
        event: e.event,
        method: e.method ?? null,
        detail: e.detail ?? null,
        sessionId: e.sessionId ?? null,
        ipAddress: snap.ipAddress && snap.ipAddress !== "unknown" ? snap.ipAddress : null,
        city: geo?.city ?? snap.city ?? null,
        region: geo?.region ?? snap.region ?? null,
        country: geo?.country ?? snap.country ?? null,
        browser: snap.browser ?? null,
        os: snap.os ?? null,
        device: snap.device ?? null,
      },
    });
  })().catch((err) => console.warn("[loginEvent] not saved:", (err as Error)?.message));
}
