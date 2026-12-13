import { describe, expect, it, vi } from "vitest";
import { TRPC_MAX_BATCH_SIZE } from "@shared/constants";
import { makeTrpcClient } from "./trpc";

// The server rejects a batch over TRPC_MAX_BATCH_SIZE (2026-12 audit). The
// client's httpBatchLink defaults to an UNLIMITED batch, so without maxItems a
// page firing more queries than that at once would get all of them rejected.
describe("makeTrpcClient batching", () => {
  it("splits simultaneous calls into batches no larger than the server accepts", async () => {
    const sizes: number[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      expect(url).toContain("auth.me");
      const paths = decodeURIComponent(new URL(url, "http://app.test").pathname.replace(/^\/trpc\//, "")).split(",");
      sizes.push(paths.length);
      const body = paths.map(() => ({ result: { data: { json: null } } }));
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    });
    const client = makeTrpcClient();

    await Promise.all(Array.from({ length: 25 }, () => client.auth.me.query()));

    expect(sizes.reduce((a, b) => a + b, 0)).toBe(25);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(TRPC_MAX_BATCH_SIZE);
    vi.unstubAllGlobals();
  });

  // The server refuses non-JSON POSTs on /trpc (logout CSRF, 2026-12 audit).
  // That is only safe if the client's own mutations, input-less ones included,
  // are always sent as JSON.
  it("sends mutations, even input-less ones, as application/json", async () => {
    const types: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      types.push(new Headers(init.headers).get("content-type") ?? "");
      return new Response(JSON.stringify([{ result: { data: { json: null } } }]), {
        headers: { "content-type": "application/json" },
      });
    });
    const client = makeTrpcClient();

    await client.auth.logout.mutate();

    expect(types).toEqual(["application/json"]);
    vi.unstubAllGlobals();
  });
});
