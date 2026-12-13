import { Request, Response, NextFunction } from "express";
import { apiCache, cacheService } from "../lib/cache";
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
export function withCache(ttlMs: number) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== "GET") { next(); return; }

    void authenticate(req as AuthRequest, res, () => {
      void requireOrgContext(req as OrgRequest, res, async () => {
        const orgId = (req as OrgRequest).organizationId!;
        const userId = (req as OrgRequest).userId!;
        // org first so bustCache's `${orgId}:${routePrefix}` prefix still matches.
        const cacheKey = `${orgId}:${req.originalUrl}#u:${userId}`;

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

// Call after any write mutation to keep cached reads fresh.
// Synchronous from caller's perspective; Redis invalidation is fire-and-forget.
export function bustCache(orgId: string, routePrefix: string): void {
  cacheService.invalidatePrefix(`${orgId}:${routePrefix}`);
}

// Expose raw stats for the /api/metrics endpoint
export { apiCache };
