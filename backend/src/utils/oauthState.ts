import crypto from "crypto";

/**
 * Signed `state` for the Gmail / Outlook "connect your mailbox" OAuth flows.
 *
 * The callback used to trust `state` as a bare user id, so anyone who knew
 * (or saw) another user's id could finish an OAuth flow with *their own*
 * mailbox and `state=<victim id>`, attaching that mailbox to the victim's
 * account (the victim's outgoing mail would then go through it). The state is
 * now an HMAC-signed, 10-minute token bound to the user and to the provider.
 */
const TTL_MS = 10 * 60 * 1000;

function secret(): string {
  const s = process.env.JWT_ACCESS_SECRET;
  if (!s) throw new Error("JWT_ACCESS_SECRET is not set");
  return s;
}

function sign(payload: string): string {
  return crypto.createHmac("sha256", secret()).update("oauth-state:" + payload).digest("base64url");
}

export function signOAuthState(userId: string, purpose: string): string {
  const payload = Buffer.from(JSON.stringify({
    u: userId,
    p: purpose,
    e: Date.now() + TTL_MS,
    n: crypto.randomBytes(8).toString("hex"),
  })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

/** Returns the user id if the state is genuine, unexpired and for `purpose`; otherwise null. */
export function verifyOAuthState(state: string | undefined, purpose: string): string | null {
  if (typeof state !== "string" || state.length > 1024) return null;
  const dot = state.indexOf(".");
  if (dot <= 0) return null;
  const payload = state.slice(0, dot);
  const given = Buffer.from(state.slice(dot + 1));
  const expected = Buffer.from(sign(payload));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (data?.p !== purpose || typeof data?.u !== "string" || typeof data?.e !== "number") return null;
    if (Date.now() > data.e) return null;
    return data.u;
  } catch {
    return null;
  }
}

/** First configured front-end origin (FRONTEND_URL may be a comma-separated list). */
export function primaryFrontendUrl(): string {
  return (process.env.FRONTEND_URL || "http://localhost:5173").split(",")[0].trim();
}
