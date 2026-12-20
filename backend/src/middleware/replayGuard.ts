import { Request, Response, NextFunction } from "express";

// Requests older than 5 minutes are rejected as potential replays.
const WINDOW_MS = 5 * 60 * 1_000;

/**
 * Replay-attack guard for sensitive endpoints (auth, 2FA, password reset).
 *
 * The client MUST include an `X-Request-Timestamp` header containing the
 * current Unix time in milliseconds. The server rejects any request whose
 * timestamp falls outside ±5 minutes of server time, which prevents an
 * attacker from capturing and re-sending a valid signed request later.
 *
 * Apply only to mutating, high-value endpoints — not to reads.
 */
export function replayGuard(req: Request, res: Response, next: NextFunction): void {
  const raw = req.headers["x-request-timestamp"];

  if (!raw || Array.isArray(raw)) {
    res.status(400).json({
      success: false,
      message: "Missing X-Request-Timestamp header.",
    });
    return;
  }

  const ts = Number(raw);
  if (!Number.isFinite(ts) || ts <= 0) {
    res.status(400).json({
      success: false,
      message: "Invalid X-Request-Timestamp.",
    });
    return;
  }

  const drift = Math.abs(Date.now() - ts);
  if (drift > WINDOW_MS) {
    // Usually not an attack at all: the computer's clock is wrong. serverTime
    // lets the app correct for it and retry (see frontend lib/api.ts), so a
    // PC with a bad clock no longer fails every login and token refresh.
    res.status(400).json({
      success: false,
      code: "CLOCK_SKEW",
      serverTime: Date.now(),
      message: "This computer's date/time looks wrong. Please correct the clock and try again.",
    });
    return;
  }

  next();
}
