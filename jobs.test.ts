import { describe, expect, it, vi } from "vitest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { Hono } from "hono";
import {
  JOB_SIGNATURE_MAX_SKEW_SECONDS,
  handleJobCallback,
  registerJob,
  signJobCallback,
  verifyJobSignature,
} from "./jobs";

const SECRET = "dummy-job-secret";
const now = () => Math.floor(Date.now() / 1000);

// 2026-12 audit: the callback route used to accept ANY non-empty
// x-platform-signature, so any visitor could run any registered job.
describe("verifyJobSignature", () => {
  const ts = "1700000000";
  const good = signJobCallback(SECRET, "nightly", ts);
  const base = { secret: SECRET, name: "nightly", timestamp: ts, signature: good, nowSeconds: 1700000000 };

  it("accepts a correct, fresh signature", () => {
    expect(verifyJobSignature(base)).toBe(true);
  });

  it("rejects a forged, missing or wrong-length signature", () => {
    expect(verifyJobSignature({ ...base, signature: "forged" })).toBe(false);
    expect(verifyJobSignature({ ...base, signature: undefined })).toBe(false);
    expect(verifyJobSignature({ ...base, signature: good.replace(/.$/, good.endsWith("0") ? "1" : "0") })).toBe(false);
  });

  it("binds the signature to the job name and the timestamp", () => {
    expect(verifyJobSignature({ ...base, name: "other-job" })).toBe(false);
    expect(verifyJobSignature({ ...base, timestamp: "1700000001", nowSeconds: 1700000001 })).toBe(false);
  });

  it("rejects stale, future and non-numeric timestamps", () => {
    const skew = JOB_SIGNATURE_MAX_SKEW_SECONDS + 1;
    expect(verifyJobSignature({ ...base, nowSeconds: 1700000000 + skew })).toBe(false);
    expect(verifyJobSignature({ ...base, nowSeconds: 1700000000 - skew })).toBe(false);
    expect(verifyJobSignature({ ...base, timestamp: "1.7e9", signature: signJobCallback(SECRET, "nightly", "1.7e9") })).toBe(false);
  });

  it("never verifies when no secret is configured", () => {
    const sig = signJobCallback("", "nightly", ts);
    expect(verifyJobSignature({ ...base, secret: "", signature: sig })).toBe(false);
  });
});

describe("handleJobCallback", () => {
  const handler = vi.fn(async () => {});
  registerJob("audit-test-job", handler);

  function app(secret: string) {
    const a = new Hono();
    a.post("/api/_jobs/:name", (c) => handleJobCallback(c, secret));
    return a;
  }
  function post(secret: string, name: string, headers: Record<string, string>) {
    return app(secret).request(`/api/_jobs/${name}`, { method: "POST", headers });
  }
  const signed = (name: string, ts = String(now())) => ({
    "x-platform-timestamp": ts,
    "x-platform-signature": signJobCallback(SECRET, name, ts),
  });

  it("refuses a forged signature header without running the job", async () => {
    handler.mockClear();
    const res = await post(SECRET, "audit-test-job", { "x-platform-signature": "forged", "x-platform-timestamp": String(now()) });
    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses everything (503) while no secret is configured, even a 'valid' signature", async () => {
    handler.mockClear();
    const res = await post("", "audit-test-job", signed("audit-test-job"));
    expect(res.status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it("runs the job for a valid platform signature", async () => {
    handler.mockClear();
    const res = await post(SECRET, "audit-test-job", signed("audit-test-job"));
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("checks the signature before revealing whether a job exists", async () => {
    expect((await post(SECRET, "no-such-job", { "x-platform-signature": "forged" })).status).toBe(401);
    expect((await post(SECRET, "no-such-job", signed("no-such-job"))).status).toBe(404);
  });
});

// 2026-12 re-audit: a failing job's error went to the log raw, bound SQL
// values included.
describe("handleJobCallback error logging", () => {
  it("logs a failing job without the bound values of a DB error", async () => {
    registerJob("audit-failing-job", async () => {
      throw new DrizzleQueryError('update "users" set "email" = $1', ["secret@example.test"], new Error("x"));
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = new Hono();
    a.post("/api/_jobs/:name", (c) => handleJobCallback(c, SECRET));
    const ts = String(now());
    const res = await a.request("/api/_jobs/audit-failing-job", {
      method: "POST",
      headers: { "x-platform-timestamp": ts, "x-platform-signature": signJobCallback(SECRET, "audit-failing-job", ts) },
    });
    expect(res.status).toBe(500);
    const text = JSON.stringify(logged.mock.calls);
    expect(text).toMatch(/update/);
    expect(text).not.toMatch(/secret@example/);
    logged.mockRestore();
  });
});
