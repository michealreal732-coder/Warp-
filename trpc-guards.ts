import type { MiddlewareHandler } from "hono";

// Request/response rules for /trpc/* that sit in front of tRPC. Kept in its own
// env-free module so tests can mount it without starting the server.

/**
 * 1. A POST must be `application/json`.
 *
 *    The session cookie is SameSite=None (the app runs inside the Studio
 *    iframe), so any site can make the browser send it. Cross-site JSON needs a
 *    CORS preflight, which this server never answers, but a plain HTML form can
 *    POST `multipart/form-data` with no preflight, and tRPC accepts that for
 *    any procedure without an input. That let any web page log a visitor out,
 *    and would have exposed every input-less mutation added later the same way
 *    (2026-12 audit). The tRPC client always sends JSON, so nothing legitimate
 *    is turned away.
 *
 * 2. Responses are never cached. A query answer can be per-user (`auth.me`),
 *    and a shared cache in front of the app must never serve it to someone else.
 */
export const trpcRequestGuards: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "POST") {
    const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (type !== "application/json") {
      c.header("Cache-Control", "no-store");
      return c.json({ error: { message: "tRPC requests must be application/json" } }, 415);
    }
  }
  await next();
  c.header("Cache-Control", "no-store");
};
