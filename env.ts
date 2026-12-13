// Central, validated env access. Platform SDK only — business code should not
// read process.env directly.
function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

const isProd = process.env.NODE_ENV === "production";

// Minimum JWT_SECRET length accepted in production. Deliberately low: it is a
// floor against an obviously weak or placeholder value, not a policy for the
// platform's generated secrets (which are far longer).
const MIN_PROD_JWT_SECRET_LENGTH = 16;
const EXAMPLE_JWT_SECRETS = new Set(["change-me-dev-only"]);

/** Same floor for the job-callback key, but only when one is set: an empty
 *  JOB_SIGNING_SECRET is valid and makes /api/_jobs/* refuse every call. A
 *  short one would make platform signatures forgeable (2026-12 re-audit). */
export function checkJobSigningSecret(secret: string, prod: boolean): string {
  if (prod && secret !== "" && secret.length < MIN_PROD_JWT_SECRET_LENGTH) {
    throw new Error(
      `JOB_SIGNING_SECRET is shorter than ${MIN_PROD_JWT_SECRET_LENGTH} characters — refusing to start in production`,
    );
  }
  return secret;
}

export type AuthProviderMode = "none" | "local" | "sso";

/** AUTH_PROVIDER → mode. Absent or empty is "local" (apps from before the
 *  none mode exist). Case and surrounding spaces are ignored, so a stray
 *  "None" no longer switches accounts ON in an app meant to have none
 *  (2026-12 re-audit). Any other value still means "local", as it always has,
 *  but now says so at startup instead of silently. */
export function parseAuthProvider(raw: string | undefined): AuthProviderMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "local") return "local";
  if (v === "none" || v === "sso") return v;
  // eslint-disable-next-line no-console
  console.warn(`[env] unknown AUTH_PROVIDER ${JSON.stringify(raw)} — using "local" (email/password accounts)`);
  return "local";
}

/** Refuse to start in production with a session key anyone could guess: with
 *  it, anyone can mint a session cookie for any user id (2026-12 audit). */
export function checkJwtSecret(secret: string, prod: boolean): string {
  if (prod && (EXAMPLE_JWT_SECRETS.has(secret) || secret.length < MIN_PROD_JWT_SECRET_LENGTH)) {
    throw new Error(
      `JWT_SECRET is a placeholder or shorter than ${MIN_PROD_JWT_SECRET_LENGTH} characters — refusing to start in production`,
    );
  }
  return secret;
}

// Variables the platform itself injects. User config must not claim these
// names, and must not be read through the two accessors below either —
// platform values have their own typed fields (env.databaseUrl / env.jwtSecret
// / …). This list must match core/webapp_builder/scaffold.py's
// RESERVED_ENV_KEYS on the backend exactly — tests/test_webapp_builder_docs.py
// asserts the two are identical.
const RESERVED_ENV_KEYS = new Set([
  "DATABASE_URL", "DB_DRIVER", "DB_POOL_MAX", "JWT_SECRET", "AUTH_PROVIDER",
  "APP_SLUG", "APP_STORAGE_PRESIGN_URL", "APP_STORAGE_TOKEN",
  "NODE_ENV", "PORT", "API_PORT", "JOB_SIGNING_SECRET",
]);

// The scope is part of the instruction, not decoration: dev and prod hold
// SEPARATE values for the same key, so "add it in Settings" without saying
// WHICH column sends a user to fill the one they already filled. `isProd` is
// exactly the distinction the settings panel draws (spec §7.1).
const SETTINGS_HINT =
  `Add it in Web Admin → Secrets (${isProd ? "prod" : "dev"})${isProd ? ", then click Apply to production" : ""}`;

function userVar(name: string): string | undefined {
  if (RESERVED_ENV_KEYS.has(name)) {
    throw new Error(
      `${name} is a platform variable — read it from env.* instead of env.config/env.secret`,
    );
  }
  return process.env[name];
}

export const env = {
  isProd,
  databaseUrl: required("DATABASE_URL"),
  // DB driver select (see db.ts). "tcp" = node-postgres pool (default, portable,
  // right for a resident process); "http" = Neon serverless HTTP (Neon DSN +
  // scale-to-zero only). Absent ⇒ "tcp" so the template works on any Postgres.
  dbDriver: (process.env.DB_DRIVER ?? "tcp") as "tcp" | "http",
  // Max TCP connections this app's pool may hold. Only the "tcp" driver has a
  // pool; "http" opens a connection per request and ignores this.
  //
  // 5, not node-postgres' default of 10: that default suits an app that owns its
  // database server. On the platform every app gets its own database on ONE
  // SHARED cluster, so the number that matters is (apps under active iteration
  // x max), and a handful of idle-but-open pools can exhaust the cluster's
  // connection slots long before any single app needs ten.
  //
  // `|| 5` also catches a non-numeric value: `Number("八")` is NaN, and a pool
  // built with max: NaN is a subtle production fault rather than a startup error.
  dbPoolMax: Math.max(1, Number(process.env.DB_POOL_MAX) || 5),
  jwtSecret: checkJwtSecret(required("JWT_SECRET"), isProd),
  // The default MUST stay "local": apps created before the none mode existed
  // have no AUTH_PROVIDER in their .env and must keep email/password accounts.
  authProvider: parseAuthProvider(process.env.AUTH_PROVIDER),
  appSlug: process.env.APP_SLUG ?? "app",
  port: Number(process.env.PORT ?? 3000),
  apiPort: Number(process.env.API_PORT ?? 3001),
  // Per-app key the platform signs scheduled-job callbacks with (jobs.ts).
  // Empty ⇒ POST /api/_jobs/* refuses every call. Platform-injected and in
  // RESERVED_ENV_KEYS: a key an app set for itself would let it sign its own
  // "platform" callbacks.
  jobSigningSecret: checkJobSigningSecret(process.env.JOB_SIGNING_SECRET ?? "", isProd),
  storage: {
    presignUrl: process.env.APP_STORAGE_PRESIGN_URL ?? "",
    token: process.env.APP_STORAGE_TOKEN ?? "",
  },

  /**
   * A user-supplied, PLAINTEXT configuration value set in the settings panel.
   * Pass `fallback` when a sensible default exists.
   *
   * Call this where you use the value, not at module top level — a top-level
   * call would let one unset variable take down the whole app, including
   * every page that does not need it.
   */
  config(name: string, fallback?: string): string {
    const v = userVar(name);
    if (v === undefined || v === "") {
      if (fallback !== undefined) return fallback;
      throw new Error(`Missing configuration: ${name}. ${SETTINGS_HINT}.`);
    }
    return v;
  },

  /**
   * A user-supplied SECRET set in the settings panel.
   *
   * Deliberately no `fallback` parameter: a secret with a default is
   * self-contradictory — falling back to a fake key would only turn "no key
   * configured" into "the third party returned 401", moving the failure as
   * far from its cause as possible.
   */
  secret(name: string): string {
    const v = userVar(name);
    if (!v) {
      throw new Error(`Missing secret: ${name}. ${SETTINGS_HINT}.`);
    }
    return v;
  },
};
