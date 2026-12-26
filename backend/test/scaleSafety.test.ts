import { describe, it, expect, vi, beforeEach } from "vitest";

// Things that must hold once the API runs as several processes/instances
// (WEB_CONCURRENCY > 1, Render horizontal scaling) — Dec 2026 perf work.

// In-memory stand-in for the CronRun table, enforcing @@unique([job, slot]).
const claimed = new Set<string>();
let failNextCreate = false;
vi.mock("../src/lib/prisma", () => ({
  prisma: {
    cronRun: {
      // createMany({ skipDuplicates: true }) = INSERT … ON CONFLICT DO NOTHING
      createMany: async ({ data }: { data: { job: string; slot: string }[] }) => {
        await new Promise((r) => setTimeout(r, Math.random() * 5)); // interleave concurrent claims
        if (failNextCreate) { failNextCreate = false; throw new Error("connection refused"); }
        let count = 0;
        for (const d of data) { const key = `${d.job}|${d.slot}`; if (!claimed.has(key)) { claimed.add(key); count++; } }
        return { count };
      },
    },
  },
  withRetry: (f: any) => f(),
}));
vi.mock("../src/utils/email", () => ({ sendEmail: vi.fn() }));
vi.mock("../src/controllers/notifications.controller", () => ({ createNotification: vi.fn() }));
vi.mock("../src/lib/alertDispatch", () => ({ dispatchAlert: vi.fn() }));

import { claimCronRun, cronSlot } from "../src/cron/jobs";
import { clampQueryLimit, MAX_QUERY_LIMIT } from "../src/middleware/clampQueryLimit";
import { cachedLoad, dropCached } from "../src/lib/cache";
import { invalidateOrgCacheOnWrite, orgCacheGen } from "../src/middleware/cacheMiddleware";
import { EventEmitter } from "events";

describe("cron jobs run once across processes", () => {
  beforeEach(() => { claimed.clear(); failNextCreate = false; });

  it("exactly one of many concurrent processes wins a run", async () => {
    const slot = cronSlot(new Date("2026-12-25T03:30:00.000Z"));
    const results = await Promise.all(Array.from({ length: 8 }, () => claimCronRun("payment-reminders", slot)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("different jobs, or the next slot of the same job, are claimed independently", async () => {
    expect(await claimCronRun("lead-followups", "2026-12-25T03:30:00.000Z")).toBe(true);
    expect(await claimCronRun("party-followups", "2026-12-25T03:30:00.000Z")).toBe(true);
    expect(await claimCronRun("lead-followups", "2026-12-25T03:35:00.000Z")).toBe(true);
    expect(await claimCronRun("lead-followups", "2026-12-25T03:30:00.000Z")).toBe(false);
  });

  it("machines a few hundred ms apart land in the same slot", () => {
    expect(cronSlot(new Date("2026-12-25T03:29:59.700Z"))).toBe(cronSlot(new Date("2026-12-25T03:30:00.300Z")));
    expect(cronSlot(new Date("2026-12-25T03:30:00.300Z"))).toBe("2026-12-25T03:30:00.000Z");
  });

  it("skips the run (no duplicate risk) when the claim can't be written", async () => {
    failNextCreate = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await claimCronRun("recurring-invoices", "2026-12-25T02:30:00.000Z")).toBe(false);
    err.mockRestore();
  });
});

describe("?limit= ceiling on list endpoints", () => {
  const run = (url: string) => { const req: any = { url }; const next = vi.fn(); clampQueryLimit(req, {} as any, next); expect(next).toHaveBeenCalled(); return req.url as string; };

  it("caps an oversized limit and keeps the other parameters", () => {
    const out = run("/api/parties?search=ram&limit=1000000&page=2");
    const q = new URLSearchParams(out.split("?")[1]);
    expect(q.get("limit")).toBe(String(MAX_QUERY_LIMIT));
    expect(q.get("search")).toBe("ram");
    expect(q.get("page")).toBe("2");
    expect(out.startsWith("/api/parties?")).toBe(true);
  });

  it("leaves normal requests untouched", () => {
    expect(run("/api/cars/leads?leadType=BUYER&page=1&limit=50")).toBe("/api/cars/leads?leadType=BUYER&page=1&limit=50");
    expect(run("/api/cars/leads?followUp=all&limit=1000")).toBe("/api/cars/leads?followUp=all&limit=1000");
    expect(run("/api/branding")).toBe("/api/branding");
    expect(run("/api/x?nolimit=99999")).toBe("/api/x?nolimit=99999");
  });
});

describe("cachedLoad (per-request auth/org/module lookups)", () => {
  it("a burst of parallel misses runs the query once", async () => {
    let calls = 0;
    const load = async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return { ok: true }; };
    const results = await Promise.all(Array.from({ length: 12 }, () => cachedLoad("t:burst", 1000, load)));
    expect(calls).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
    await cachedLoad("t:burst", 1000, load); // now a cache hit
    expect(calls).toBe(1);
  });

  it("does not cache 'not found'", async () => {
    let calls = 0;
    const load = async () => { calls++; return null; };
    await cachedLoad("t:null", 1000, load);
    await cachedLoad("t:null", 1000, load);
    expect(calls).toBe(2);
  });

  it("dropCached during a load stops that (stale) answer being cached", async () => {
    let calls = 0;
    let release!: () => void;
    const slow = () => new Promise<string>((r) => { calls++; release = () => r("before-logout"); });
    const p = cachedLoad("t:drop", 1000, slow);
    dropCached("t:drop"); // e.g. the user signed this device out meanwhile
    release();
    expect(await p).toBe("before-logout");
    expect(await cachedLoad("t:drop", 1000, async () => { calls++; return "fresh"; })).toBe("fresh");
    expect(calls).toBe(2);
  });
});

describe("cached GETs go stale after any write in the org", () => {
  const run = (method: string, orgId: string | undefined, status: number) => {
    const req: any = { method, organizationId: orgId };
    const res: any = Object.assign(new EventEmitter(), { statusCode: status });
    invalidateOrgCacheOnWrite(req, res, () => {});
    res.emit("finish");
  };

  it("a successful write moves the org to a new cache generation", async () => {
    const before = await orgCacheGen("org-a");
    run("POST", "org-a", 201);
    expect(await orgCacheGen("org-a")).not.toBe(before);
  });

  it("reads, failed writes and other orgs' writes leave it alone", async () => {
    const before = await orgCacheGen("org-b");
    run("GET", "org-b", 200);
    run("PUT", "org-b", 400);
    run("DELETE", "org-b", 500);
    run("PATCH", "org-c", 200);
    run("POST", undefined, 200); // no org context (e.g. login)
    expect(await orgCacheGen("org-b")).toBe(before);
  });
});
