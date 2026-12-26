import { describe, it, expect, vi } from "vitest";
import { enforceContentType } from "../src/middleware/sanitize";

function run(method: string, headers: Record<string, string>) {
  const req = { method, headers } as any;
  const res = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json: vi.fn() } as any;
  const next = vi.fn();
  enforceContentType(req, res, next);
  return { passed: next.mock.calls.length === 1, status: res.statusCode };
}

describe("enforceContentType", () => {
  it("lets a POST with no body through (axios sends no Content-Type then)", () => {
    expect(run("POST", {}).passed).toBe(true);
    expect(run("POST", { "content-length": "0" }).passed).toBe(true);
  });
  it("gives an empty request an empty body so handlers can destructure it", () => {
    const req = { method: "POST", headers: {} } as any;
    enforceContentType(req, {} as any, () => {});
    expect(req.body).toEqual({});
  });
  it("still refuses a body that isn't JSON / form / upload", () => {
    const r = run("POST", { "content-length": "12", "content-type": "text/plain" });
    expect(r.passed).toBe(false);
    expect(r.status).toBe(415);
    expect(run("POST", { "transfer-encoding": "chunked" }).passed).toBe(false);
    expect(run("PATCH", { "content-length": "5" }).passed).toBe(false);
  });
  it("accepts JSON, multipart and urlencoded bodies, and ignores GET", () => {
    expect(run("POST", { "content-length": "2", "content-type": "application/json" }).passed).toBe(true);
    expect(run("PUT", { "content-length": "99", "content-type": "multipart/form-data; boundary=x" }).passed).toBe(true);
    expect(run("POST", { "content-length": "3", "content-type": "application/x-www-form-urlencoded" }).passed).toBe(true);
    expect(run("GET", {}).passed).toBe(true);
  });
});
