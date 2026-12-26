import { Request, Response, NextFunction } from "express";
import { apiCache, cacheService } from "../lib/cache";
import { redis } from "../lib/redisClient";
import { authenticate, AuthRequest } from "./auth";
import { requireOrgContext, OrgRequest } from "./orgContext";

// Caches successful GET responses per org + user + full URL.
// Uses Redis when REDIS_URL is set (shared across all cluster workers),
// falls back to per-worker in-memory LRU otherwise.
//
// Login and org membership are checked BEFORE the cache is consulted, and
// the key includes the caller's user id. Previously the lookup ran ahead of
// the routers' own authenticate/requireOrgContext and was keyed only by
// org + URL, so a cached reply was handed to whoever asked next for the same
// URL: someone with no login at all (just the org id header), a removed or
// terminated employee, or a colleague (e.g. GET /hr/my-profile returned the
// previous caller's profile; a manager-only download was served to staff).
// The routers still run their own checks on a miss; running authenticate and
// requireOrgContext twice is harmless (both are cached for ~15s).
//
// Freshness: every key carries the org's cache "generation". Any successful
// write by that org (invalidateOrgCacheOnWrite, mounted for all of /api)
// bumps the generation, so the org's cached pages are simply never read
// again and age out by TTL. Before this, only the Leads/Cars/Tailoring
// controllers cleared their cache, so a new party, product, employee or task
// stayed missing from its list for up to 60 seconds after saving.
const localGen = new Map<string, number>();
const genKey = (orgId: string) => `cachegen:${orgId}`;

export async function orgCacheGen(orgId: string): Promise<string> {
  if (redis?.isReady) {
    try { return (await redis.get(genKey(orgId))) ?? "0"; } catch { /* fall back to local */ }
  }
  return `l${localGen.get(orgId) ?? 0}`;
}

/** Makes every cached GET of this org stale (O(1); works across instances with Redis). */
export function bumpOrgCache(orgId: string): void {
  localGen.set(orgId, (localGen.get(orgId) ?? 0) + 1);
  if (redis?.isReady) {
    redis.multi().incr(genKey(orgId)).expire(genKey(orgId), 24 * 3600).exec().catch(() => {});
  }
}

export function withCache(ttlMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== "GET") { next(); return; }

    void authenticate(req as AuthRequest, res, () => {
      void requireOrgContext(req as OrgRequest, res, async () => {
        const orgId = (req as OrgRequest).organizationId!;
        const userId = (req as OrgRequest).userId!;
        let cacheKey: string;
        try {
          cacheKey = `${orgId}:g${await orgCacheGen(orgId)}:${req.originalUrl}#u:${userId}`;
        } catch { next(); return; }

        try {
          const cached = await cacheService.get<string>(cacheKey);
          if (cached) {
            res.setHeader("X-Cache", "HIT");
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(cached);
            return;
          }
        } catch (_) { /* cache miss — proceed normally */ }

        // Intercept res.json to store the serialised body before sending
        const origJson = res.json.bind(res);
        res.json = (body: unknown) => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            // Fire-and-forget: don't delay the response for a cache write
            cacheService.set(cacheKey, JSON.stringify(body), ttlMs).catch(() => {});
          }
          return origJson(body);
        };

        res.setHeader("X-Cache", "MISS");
        next();
      });
    });
  };
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Mounted once for all of /api: after any successful write made inside an
// organization (requireOrgContext set req.organizationId, so the caller is a
// verified member), that org's cached GETs are retired. Covers cross-module
// effects too (e.g. receiving a purchase order changes the inventory list).
export function invalidateOrgCacheOnWrite(req: Request, res: Response, next: NextFunction): void {
  if (WRITE_METHODS.has(req.method)) {
    res.on("finish", () => {
      const orgId = (req as OrgRequest).organizationId;
      if (orgId && res.statusCode >= 200 && res.statusCode < 300) bumpOrgCache(orgId);
    });
  }
  next();
}

// Call after any write mutation to keep cached reads fresh. Kept for the
// controllers that already call it; the org-wide generation bump covers
// every route prefix.
export function bustCache(orgId: string, _routePrefix: string): void {
  bumpOrgCache(orgId);
}

// Expose raw stats for the /api/metrics endpoint
export { apiCache };
