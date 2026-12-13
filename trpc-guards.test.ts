import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { trpcRequestGuards } from "./trpc-guards";

const app = new Hono();
app.use("/trpc/*", trpcRequestGuards);
app.all("/trpc/*", (c) => c.json({ ran: true }));

// 2026-12 audit: a cross-site HTML form could POST multipart/form-data (no CORS
// preflight) and tRPC accepted it for input-less mutations: logout CSRF.
describe("trpcRequestGuards", () => {
  it("refuses a cross-site form POST (multipart/form-data) before tRPC sees it", async () => {
    const form = new FormData();
    form.set("x", "1");
    const res = await app.request("/trpc/auth.logout", { method: "POST", body: form });
    expect(res.status).toBe(415);
    expect(await res.text()).not.toContain("ran");
  });

  it("refuses other non-JSON POSTs, including one with no content type", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "application/octet-stream", ""]) {
      const res = await app.request("/trpc/auth.logout", { method: "POST", headers: type ? { "content-type": type } : {}, body: "x" });
      expect(res.status).toBe(415);
    }
  });

  it("lets JSON POSTs and GET queries through, with no-store on the response", async () => {
    const post = await app.request("/trpc/auth.logout", {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: "{}",
    });
    expect(post.status).toBe(200);
    expect(post.headers.get("cache-control")).toBe("no-store");

    const get = await app.request("/trpc/auth.me");
    expect(get.status).toBe(200);
    expect(get.headers.get("cache-control")).toBe("no-store");
  });
});
