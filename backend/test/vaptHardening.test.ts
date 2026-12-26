import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression tests for the pre-VAPT hardening (Dec 2026).

// ── Mocks used by the patient-portal tests ──────────────────────
const patientFindMany = vi.fn();
const patientFindFirst = vi.fn();
vi.mock("../src/lib/prisma", () => ({
  prisma: { patient: { findMany: (...a: unknown[]) => patientFindMany(...a), findFirst: (...a: unknown[]) => patientFindFirst(...a) } },
  withRetry: (f: any) => f(),
}));

process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "test-secret-for-oauth-state";

import { signOAuthState, verifyOAuthState } from "../src/utils/oauthState";
import { errorHandler } from "../src/middleware/errorHandler";
import { patientPortal } from "../src/controllers/health.controller";

function mkRes() {
  const res: any = { statusCode: 200, headersSent: false };
  res.status = vi.fn((c: number) => { res.statusCode = c; return res; });
  res.json = vi.fn((b: unknown) => { res.body = b; return res; });
  return res;
}

describe("OAuth state (Gmail / Outlook connect)", () => {
  it("round-trips a genuine state to the user id", () => {
    const s = signOAuthState("user_123", "gmail");
    expect(verifyOAuthState(s, "gmail")).toBe("user_123");
  });
  it("rejects a bare user id (the old, forgeable format)", () => {
    expect(verifyOAuthState("user_123", "gmail")).toBeNull();
  });
  it("rejects a state minted for another provider", () => {
    expect(verifyOAuthState(signOAuthState("user_123", "outlook"), "gmail")).toBeNull();
  });
  it("rejects a tampered payload", () => {
    const [payload, sig] = signOAuthState("user_123", "gmail").split(".");
    const forged = Buffer.from(JSON.stringify({ u: "victim", p: "gmail", e: Date.now() + 60000, n: "x" })).toString("base64url");
    expect(verifyOAuthState(`${forged}.${sig}`, "gmail")).toBeNull();
    expect(verifyOAuthState(`${payload}.AAAA`, "gmail")).toBeNull();
  });
  it("rejects an expired state", () => {
    vi.useFakeTimers();
    const s = signOAuthState("user_123", "gmail");
    vi.advanceTimersByTime(11 * 60 * 1000);
    expect(verifyOAuthState(s, "gmail")).toBeNull();
    vi.useRealTimers();
  });
});

describe("errorHandler status codes", () => {
  const run = (err: any) => { const res = mkRes(); errorHandler(err, {} as any, res, () => {}); return res; };
  it("malformed JSON → 400, without echoing the body", () => {
    const res = run(Object.assign(new SyntaxError("Unexpected token b in JSON at position 10"), { type: "entity.parse.failed", status: 400 }));
    expect(res.statusCode).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain("Unexpected token");
  });
  it("a CORS origin rejection (status 403) stays 403, not 500", () => {
    expect(run(Object.assign(new Error("Origin not allowed"), { status: 403 })).statusCode).toBe(403);
  });
  it("genuine server errors are still a generic 500", () => {
    const res = run(new Error("boom"));
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain("boom");
  });
});

describe("public patient portal", () => {
  beforeEach(() => {
    patientFindMany.mockReset(); patientFindFirst.mockReset();
    patientFindMany.mockResolvedValue([{ id: "p1", phone: "+91 98765 43210" }]);
    patientFindFirst.mockResolvedValue({ id: "p1", name: "Asha", organizationId: "org1", visits: [] });
  });
  const call = async (body: unknown) => { const res = mkRes(); await patientPortal({ body, query: {} } as any, res); return res; };

  it("refuses a patient code on its own", async () => {
    const res = await call({ patientCode: "PT-00001" });
    expect(res.statusCode).toBe(400);
    expect(patientFindFirst).not.toHaveBeenCalled();
  });
  it("refuses a code with the wrong mobile number", async () => {
    const res = await call({ patientCode: "PT-00001", phone: "9000000001" });
    expect(res.statusCode).toBe(404);
    expect(patientFindFirst).not.toHaveBeenCalled();
  });
  it("returns the record for code + registered mobile (any formatting)", async () => {
    const res = await call({ patientCode: "pt-00001", phone: "098765-43210" });
    expect(res.statusCode).toBe(200);
    expect(res.body.data.name).toBe("Asha");
    expect(res.body.data.organizationId).toBeUndefined();
  });
  it("ignores a query-string code (old GET style)", async () => {
    const res = mkRes();
    await patientPortal({ body: {}, query: { patientCode: "PT-00001" } } as any, res);
    expect(res.statusCode).toBe(400);
  });
});
