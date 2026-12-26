import { AsyncLocalStorage } from "async_hooks";
import type { Request, Response, NextFunction } from "express";

/**
 * Per-request database accounting, so slow pages can be traced to the
 * queries behind them instead of guessed at.
 *
 *  - Every Prisma operation made while handling a request is counted and
 *    timed (see the $use hook in lib/prisma.ts).
 *  - "rounds" counts how many times the request waited on the database with
 *    nothing else in flight, i.e. sequential round trips. That — not the
 *    query count — is what a far-away database multiplies: each round costs
 *    one network round trip (~170 ms Singapore↔Oregon in prod).
 *  - `Server-Timing: db;dur=…;desc="N queries", rounds;desc="R", app;dur=…` is added to the
 *    response outside production, or in production when SERVER_TIMING=1 —
 *    Chrome DevTools → Network → Timing shows it per request.
 *  - Any request slower than SLOW_REQUEST_MS (default 1500) is logged as
 *    `[slow] GET /api/cars/leads 200 1834ms db=1710ms/9q` — path only, never
 *    the query string, so search terms / phone numbers stay out of logs.
 */
interface Metrics { dbOps: number; dbMs: number; start: number; inFlight: number; rounds: number }

export const requestMetrics = new AsyncLocalStorage<Metrics>();

const SLOW_MS = parseInt(process.env.SLOW_REQUEST_MS ?? "1500", 10);
const SEND_HEADER = process.env.NODE_ENV !== "production" || process.env.SERVER_TIMING === "1";

/** Called by the Prisma hook when an operation starts (no-op outside a request). */
export function beginDbOp(): void {
  const m = requestMetrics.getStore();
  if (!m) return;
  if (m.inFlight === 0) m.rounds += 1;
  m.inFlight += 1;
}

/** Called by the Prisma hook when an operation ends (no-op outside a request). */
export function recordDbOp(ms: number): void {
  const m = requestMetrics.getStore();
  if (m) { m.dbOps += 1; m.dbMs += ms; m.inFlight = Math.max(0, m.inFlight - 1); }
}

export function requestMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const metrics: Metrics = { dbOps: 0, dbMs: 0, start: performance.now(), inFlight: 0, rounds: 0 };

  if (SEND_HEADER) {
    // Headers must be set before they're flushed, so hook writeHead.
    const writeHead = res.writeHead;
    (res as any).writeHead = function (this: Response, ...args: any[]) {
      if (!res.headersSent) {
        const total = performance.now() - metrics.start;
        res.setHeader("Server-Timing",
          `db;dur=${metrics.dbMs.toFixed(1)};desc="${metrics.dbOps} queries", rounds;desc="${metrics.rounds}", app;dur=${total.toFixed(1)}`);
      }
      return (writeHead as any).apply(this, args);
    };
  }

  res.on("finish", () => {
    const total = performance.now() - metrics.start;
    if (total >= SLOW_MS) {
      console.warn(`[slow] ${req.method} ${req.baseUrl}${req.path} ${res.statusCode} ${Math.round(total)}ms db=${Math.round(metrics.dbMs)}ms/${metrics.dbOps}q/${metrics.rounds}r`);
    }
  });

  requestMetrics.run(metrics, next);
}
