import { PrismaClient, Prisma } from "@prisma/client";
import { beginDbOp, recordDbOp } from "./requestMetrics";

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient };

function addPoolParams(base: string): string {
  // Prisma reads connection_limit and pool_timeout from the connection string.
  // Keep per-worker pool small — total connections = workers × pool.
  // Neon free tier allows ≤ 20 simultaneous connections.
  // 10 connections per worker. With 4 workers = 40 total; Neon/Supabase support ≥100.
  const poolLimit = parseInt(process.env.DB_POOL_LIMIT ?? "10", 10);
  const sep = base.includes("?") ? "&" : "?";
  let url = base;
  if (!url.includes("connection_limit=")) url += `${sep}connection_limit=${poolLimit}`;
  if (!url.includes("pool_timeout="))    url += `&pool_timeout=10`;
  if (!url.includes("connect_timeout=")) url += `&connect_timeout=10`;
  return url;
}

function createClient(): PrismaClient {
  const rawUrl = process.env.DATABASE_URL;
  const url = rawUrl ? addPoolParams(rawUrl) : undefined;

  const client = new PrismaClient({
    datasources: url ? { db: { url } } : undefined,
    log: [
      ...(process.env.NODE_ENV === "development" ? (["error", "warn"] as const) : (["error"] as const)),
      // Local profiling only: every SQL statement with its duration.
      ...(process.env.LOG_DB_QUERIES === "1" ? [{ emit: "event" as const, level: "query" as const }] : []),
    ],
  });
  if (process.env.LOG_DB_QUERIES === "1") {
    (client as any).$on("query", (e: Prisma.QueryEvent) => {
      console.log(`[sql] ${e.duration}ms ${e.query.replace(/\s+/g, " ").slice(0, 140)}`);
    });
  }
  return client;
}

export const prisma = globalForPrisma.prisma ?? createClient();
if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// Per-request DB accounting (count + time of every Prisma operation) — feeds
// the Server-Timing header and the [slow] request log in lib/requestMetrics.
// LOG_DB_QUERIES=1 additionally prints each operation (local profiling only).
const LOG_DB_QUERIES = process.env.LOG_DB_QUERIES === "1";
if (!(prisma as any).__metricsHooked) {
  (prisma as any).__metricsHooked = true;
  prisma.$use(async (params, next) => {
    beginDbOp();
    const t = performance.now();
    try {
      return await next(params);
    } finally {
      const ms = performance.now() - t;
      recordDbOp(ms);
      if (LOG_DB_QUERIES) console.log(`[db] ${params.model ?? "raw"}.${params.action} ${ms.toFixed(1)}ms`);
    }
  });
}

// Retry wrapper for Neon free-tier cold starts (DB suspends after inactivity)
export async function withRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      const isConnErr =
        err instanceof Prisma.PrismaClientInitializationError ||
        msg.includes("can't reach database") ||
        msg.includes("connection closed") ||
        msg.includes("kind: closed") ||
        msg.includes("connection reset") ||
        msg.includes("econnreset") ||
        msg.includes("server has closed the connection");
      if (isConnErr && i < retries - 1) {
        await new Promise((r) => setTimeout(r, (i + 1) * 3_000));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
