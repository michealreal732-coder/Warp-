import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { hashSync } from "bcryptjs";

// Since the 2026-12-01 bump to @hono/trpc-server 0.4.2, login answered 200 with
// no Set-Cookie: the user was never signed in, and logout cleared nothing.
// These go through the same stack as index.ts (guards, trpcHandler, the real
// createContext and LocalAuthProvider) and read the response a browser gets.
// The router is defined here rather than imported from routers.ts, which the
// agent rewrites per app.

// Hoisted: auth.ts reads env at module load, and db.ts would open a real driver.
vi.mock("./env", () => ({
  env: { jwtSecret: "test-secret", appSlug: "test", isProd: false, authProvider: "local" },
}));

const PASSWORD = "correct-password";
const user = {
  id: "u_1",
  email: "demo@example.test",
  name: "Demo",
  role: "user",
  passwordHash: hashSync(PASSWORD, 4),
};

// Both lookups auth.ts makes (by email in login, by id in getSession) end in
// select().from().where().limit(); there is one user.
vi.mock("./db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [user] }) }) }) },
}));

const { z } = await import("zod");
const { router, publicProcedure } = await import("./trpc");
const { authProvider, AuthError } = await import("./auth");
const { createContext } = await import("./context");
const { trpcHandler, keepStagedHeaders } = await import("./trpc-handler");
const { setCookie } = await import("hono/cookie");
const { trpcRequestGuards } = await import("./trpc-guards");
const { TRPCError } = await import("@trpc/server");

const testRouter = router({
  auth: router({
    me: publicProcedure.query(({ ctx }) => ctx.user),
    login: publicProcedure
      .input(z.object({ email: z.string(), password: z.string() }))
      .mutation(async ({ ctx, input }) => {
        try {
          return await authProvider().login(ctx.c, input.email, input.password);
        } catch (e) {
          if (e instanceof AuthError) throw new TRPCError({ code: "UNAUTHORIZED", message: e.message });
          throw e;
        }
      }),
    logout: publicProcedure.mutation(async ({ ctx }) => {
      await authProvider().logout(ctx.c);
      return { ok: true };
    }),
  }),
});

const app = new Hono();
app.use("/trpc/*", trpcRequestGuards);
app.use("/trpc/*", trpcHandler({ router: testRouter, createContext: (_opts, c) => createContext(c) }));

const COOKIE = "app_session_test";

function mutate(path: string, input?: unknown, headers: Record<string, string> = {}) {
  return app.request(`/trpc/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(input === undefined ? {} : { json: input }),
  });
}

function sessionToken(res: Response): string | undefined {
  for (const cookie of res.headers.getSetCookie()) {
    const [pair] = cookie.split(";");
    const [name, value] = pair.split("=");
    if (name === COOKIE && value) return value;
  }
  return undefined;
}

describe("auth through the /trpc handler", () => {
  it("login sets the session cookie on the response", async () => {
    const res = await mutate("auth.login", { email: user.email, password: PASSWORD });

    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(new RegExp(`^${COOKIE}=[^;]+;`));
    expect(cookies[0]).toMatch(/HttpOnly/);
    expect(sessionToken(res)).toBeTruthy();
  });

  it("keeps tRPC's own reply: body, content type, and the guards' no-store", async () => {
    const res = await mutate("auth.login", { email: user.email, password: PASSWORD });

    expect(res.headers.get("content-type")).toMatch(/^application\/json/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { result: { data: { json: { id: string } } } };
    expect(body.result.data.json.id).toBe(user.id);
  });

  it("the cookie login set signs the next request in", async () => {
    const login = await mutate("auth.login", { email: user.email, password: PASSWORD });
    const token = sessionToken(login);

    const me = await app.request("/trpc/auth.me", { headers: { cookie: `${COOKIE}=${token}` } });
    const body = (await me.json()) as { result: { data: { json: { id: string } | null } } };
    expect(body.result.data.json?.id).toBe(user.id);
  });

  it("a wrong password keeps tRPC's 401 and sets no cookie", async () => {
    const res = await mutate("auth.login", { email: user.email, password: "wrong-password" });

    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("logout expires the session cookie in every jar", async () => {
    const res = await mutate("auth.logout");

    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    // One per sessionCookieClearOptions() entry: CHIPS, None+Secure, Lax+Secure, Lax.
    expect(cookies).toHaveLength(4);
    for (const cookie of cookies) {
      expect(cookie).toMatch(new RegExp(`^${COOKIE}=;`));
      expect(cookie).toMatch(/Max-Age=0/);
    }
  });
});

// The two ways an adapter can answer. Apps scaffolded before the bump still
// run 0.3.x, and platform upgrades carry this file to them too, so each cookie
// must be sent exactly once on both.
describe("keepStagedHeaders", () => {
  const replies = {
    // @hono/trpc-server 0.4.2: a Response the handler built itself.
    "a Response of its own (adapter 0.4.2)": () => new Response("{}", { headers: { "content-type": "application/json" } }),
    // @hono/trpc-server 0.3.x: c.body, which already reads the staged headers.
    "c.body (adapter 0.3.x)": (c: { body: (data: string, init: ResponseInit) => Response }) =>
      c.body("{}", { headers: { "content-type": "application/json" } }),
  };

  for (const [name, reply] of Object.entries(replies)) {
    it(`sends each staged cookie once when the handler returns ${name}`, async () => {
      const mounted = new Hono();
      mounted.use("/x", trpcRequestGuards);
      mounted.use(
        "/x",
        keepStagedHeaders(async (c) => {
          setCookie(c, "a", "1");
          setCookie(c, "b", "2");
          return reply(c);
        }),
      );

      const res = await mounted.request("/x", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });

      expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2; Path=/"]);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
    });
  }
});
