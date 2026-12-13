import type { MiddlewareHandler } from "hono";
import { trpcServer } from "@hono/trpc-server";

// The /trpc/* handler. Kept in its own env-free module so tests can mount it
// without starting the server.

type TrpcServerOptions = Parameters<typeof trpcServer>[0];

/**
 * Makes the headers a handler stages on the Hono context reach its response,
 * whatever Response it returns.
 *
 * Auth procedures write the session cookie with `setCookie(ctx.c, ...)`, which
 * only stages the header on the context. Hono merges staged headers into a
 * returned Response only when `c.res` already exists. @hono/trpc-server 0.3.x
 * built its reply with `c.body(...)`, which reads them; 0.4.2 returns tRPC's
 * own Response, and nothing on the /trpc path creates `c.res`. So since the
 * 2026-12-01 dependency bump, login answered 200 with no Set-Cookie and the
 * user stayed signed out; logout cleared nothing.
 *
 * Touching `c.res` first creates it, so Hono's `c.res` setter merges the staged
 * headers into whatever comes back, replacing Set-Cookie rather than appending.
 * Rebuilding the reply with `c.body(res.body, res)` instead would also fix
 * 0.4.2, but on 0.3.x (what apps scaffolded before the bump still have in their
 * lockfile) it sends every cookie twice.
 */
export function keepStagedHeaders(handler: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    void c.res;
    return handler(c, next);
  };
}

/** `trpcServer`, with the cookies procedures set kept (see keepStagedHeaders). */
export function trpcHandler(options: TrpcServerOptions): MiddlewareHandler {
  return keepStagedHeaders(trpcServer(options));
}
