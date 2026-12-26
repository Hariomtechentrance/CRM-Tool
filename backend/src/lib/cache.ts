// LRU TTL cache — single-threaded per Node worker.
// When REDIS_URL is set, CacheService uses Redis as the primary store and
// falls back to this LRU so every cluster worker shares the same cache.

interface Entry {
  v: unknown;
  exp: number;
}

class LRUCache {
  private map = new Map<string, Entry>();

  constructor(private readonly max: number) {
    // Remove expired entries every minute without blocking the event loop
    setInterval(() => this.sweep(), 60_000).unref();
  }

  get<T>(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (Date.now() > e.exp) { this.map.delete(key); return undefined; }
    // Move to tail (LRU refresh)
    this.map.delete(key);
    this.map.set(key, e);
    return e.v as T;
  }

  set(key: string, value: unknown, ttlMs: number): void {
    if (this.map.has(key)) this.map.delete(key);
    else if (this.map.size >= this.max) {
      this.map.delete(this.map.keys().next().value as string);
    }
    this.map.set(key, { v: value, exp: Date.now() + ttlMs });
  }

  del(key: string): void { this.map.delete(key); }

  invalidatePrefix(prefix: string): void {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k);
    }
  }

  stats() {
    return { size: this.map.size, max: this.max };
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, e] of this.map) {
      if (now > e.exp) this.map.delete(k);
    }
  }
}

// 5 000 entries — ~50 MB worst-case at 10 KB/response
export const apiCache = new LRUCache(5_000);

// ── Load-through cache with in-flight sharing ─────────────────
// For the small per-user/per-org lookups that run on every request (login
// state, device session, org membership, module grants). Two things matter:
//  1. A page fires 5–12 API calls at once. When the cached entry has expired
//     they all miss together; without sharing, each runs the same query
//     (12 identical reads instead of 1, all competing for the DB pool).
//  2. dropCached() during a load stops that load from writing its (now stale)
//     answer back, so "deactivate user" / "sign out device" is never undone
//     by a read that started a moment before.
const inflight = new Map<string, Promise<unknown>>();

export function cachedLoad<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  const hit = apiCache.get<T>(key);
  if (hit !== undefined) return Promise.resolve(hit);
  const pending = inflight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const p: Promise<T> = load().then((v) => {
    // null/undefined (e.g. "no such user") is not cached, same as before.
    if (inflight.get(key) === p && v !== null && v !== undefined) apiCache.set(key, v, ttlMs);
    return v;
  }).finally(() => { if (inflight.get(key) === p) inflight.delete(key); });
  inflight.set(key, p);
  return p;
}

export function dropCached(key: string): void {
  apiCache.del(key);
  inflight.delete(key);
}

// ── Async cache service ───────────────────────────────────────
// Redis is primary (shared across workers); in-memory LRU is the fallback.
// Both are always written so a Redis miss never causes a cold LRU lookup.
import { redis } from "./redisClient";

class CacheService {
  async get<T>(key: string): Promise<T | undefined> {
    if (redis?.isReady) {
      try {
        const val = await redis.get(key);
        // Guard against Redis cache-poisoning with malformed JSON (LPDoS / secret-leak vector)
        if (val !== null) {
          try { return JSON.parse(val) as T; } catch { /* treat as cache miss */ }
        }
      } catch (_) { /* fall through to LRU */ }
    }
    return apiCache.get<T>(key);
  }

  async set(key: string, value: unknown, ttlMs: number): Promise<void> {
    apiCache.set(key, value, ttlMs);
    if (redis?.isReady) {
      try {
        await redis.set(key, JSON.stringify(value), { PX: ttlMs });
      } catch (_) { /* LRU already written above */ }
    }
  }

  del(key: string): void {
    apiCache.del(key);
    if (redis?.isReady) {
      redis.del(key).catch(() => {});
    }
  }

  invalidatePrefix(prefix: string): void {
    apiCache.invalidatePrefix(prefix);
    if (redis?.isReady) {
      // SCAN, not KEYS: KEYS walks every key in one blocking call, which
      // stalls Redis for all users once it holds many cached pages.
      const client = redis;
      void (async () => {
        const batch: string[] = [];
        for await (const key of client.scanIterator({ MATCH: `${prefix}*`, COUNT: 500 })) {
          batch.push(key as string);
          if (batch.length >= 500) await client.del(batch.splice(0));
        }
        if (batch.length) await client.del(batch);
      })().catch(() => {});
    }
  }
}

export const cacheService = new CacheService();
