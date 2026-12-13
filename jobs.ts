// Background / scheduled jobs (DESIGN §5.1.2 / §8.4).
//
// TRUST MODEL: the job BODY only ever runs inside THIS app's own runtime. The
// platform stores just (app, name, schedule) and fires a signed HTTP callback
// to POST /api/_jobs/{name} on schedule — untrusted app code NEVER runs on
// shared platform infra. Registration below just maps a name → handler;
// handleJobCallback verifies the platform signature and invokes the handler.
// Platform-side scheduling/quota lands in a later milestone (§8.4).
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { redactForLog } from "./db-errors";

export type JobHandler = () => Promise<void>;

const registry = new Map<string, JobHandler>();

/** Register a job handler. Also declare its schedule with the platform (later). */
export function registerJob(name: string, handler: JobHandler): void {
  registry.set(name, handler);
}

export function getJob(name: string): JobHandler | undefined {
  return registry.get(name);
}

/** How far a callback's timestamp may be from this server's clock. */
export const JOB_SIGNATURE_MAX_SKEW_SECONDS = 300;

/** The signature the platform sends: lowercase hex HMAC-SHA256, keyed with the
 *  per-app JOB_SIGNING_SECRET, over `${timestamp}.${name}` (timestamp in Unix
 *  seconds, sent as x-platform-timestamp). Exported for tests and tooling. */
export function signJobCallback(secret: string, name: string, timestamp: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${name}`).digest("hex");
}

/** Constant-time check of a callback signature, including the freshness window.
 *  A missing secret never verifies anything. */
export function verifyJobSignature(opts: {
  secret: string;
  name: string;
  timestamp: string | undefined;
  signature: string | undefined;
  nowSeconds?: number;
}): boolean {
  const { secret, name, timestamp, signature } = opts;
  if (!secret || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > JOB_SIGNATURE_MAX_SKEW_SECONDS) return false;
  const want = Buffer.from(signJobCallback(secret, name, timestamp));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** POST /api/_jobs/:name. Only the platform scheduler may trigger a job, so a
 *  request must carry a valid, fresh signature — merely SENDING the header used
 *  to be enough (2026-12 audit), which let any visitor run any registered job.
 *  Fails closed: with no JOB_SIGNING_SECRET configured every call is refused.
 *  A captured request can be replayed inside the skew window; keep handlers
 *  idempotent (they run on a schedule anyway). */
export async function handleJobCallback(c: Context, secret: string): Promise<Response> {
  const name = c.req.param("name") ?? "";
  if (!secret) return c.text("job callbacks are not configured (JOB_SIGNING_SECRET unset)", 503);
  const ok = verifyJobSignature({
    secret,
    name,
    timestamp: c.req.header("x-platform-timestamp"),
    signature: c.req.header("x-platform-signature"),
  });
  if (!ok) return c.text("unauthorized (valid platform signature required — DESIGN §8.4)", 401);
  const handler = getJob(name);
  if (!handler) return c.text("no such job", 404);
  try {
    await handler();
    return c.json({ ok: true });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`[jobs] "${name}" failed`, redactForLog(err)); // no bound SQL values in the log
    return c.text("job failed", 500);
  }
}
