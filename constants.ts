// Shared client/server constants.

// Session cookie name is per-app (derived from APP_SLUG) so two apps served on
// the same host cannot clobber each other's session cookie (DESIGN #13). The
// server owns the authoritative value via env; this helper keeps client/server
// in agreement.
export function sessionCookieName(slug: string): string {
  return `app_session_${slug}`;
}

export const USER_ROLES = ["user", "admin"] as const;
export type UserRole = (typeof USER_ROLES)[number];

// Most calls one tRPC HTTP batch may carry. The server rejects a bigger batch
// (it bounds pre-auth work per request: 2026-12 audit), and the client's
// httpBatchLink splits at the same number, so a page that fires many queries
// at once gets several requests instead of a 400.
export const TRPC_MAX_BATCH_SIZE = 10;
