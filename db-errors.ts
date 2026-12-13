// Reading a failed write. Kept in its own leaf module (no env, no driver, no
// imports at all) so anything — _core, server/db.ts, a router — can ask "was
// that a duplicate?" without dragging a DB connection into the process.
//
// Postgres reports a violated UNIQUE index as SQLSTATE 23505. The catch is that
// Drizzle never re-throws the driver's error: it wraps it in a
// `DrizzleQueryError` whose OWN message is
//
//     Failed query: insert into "users" (...) values (default, $1, $2, ...)
//     params: someone@example.com,$2b$10$…,Name
//
// and hangs the real error off `.cause`. So `catch (e) { /unique/.test(e.message) }`
// reads the wrapper, matches nothing, and the duplicate escapes as an
// INTERNAL_SERVER_ERROR that quotes the SQL — and every bound param, password
// hash included — back to the browser. Walk the cause chain instead.

/** SQLSTATE for `unique_violation`. */
const UNIQUE_VIOLATION = "23505";

/** Postgres's own wording, used as a fallback when a driver drops the code. */
const UNIQUE_VIOLATION_TEXT = /duplicate key value violates unique constraint(?: "([^"]+)")?/i;

/**
 * True when `e` (or anything it wraps) is a UNIQUE-index violation.
 *
 * Pass `constraint` when a table has more than one unique index and the answer
 * changes the message — e.g. `isUniqueViolation(e, "notes_owner_title_unique")`.
 * Omit it when the table has exactly one, as `users` does with `email`.
 */
export function isUniqueViolation(e: unknown, constraint?: string): boolean {
  const seen = new Set<unknown>(); // `.cause` chains can loop; don't spin on one
  for (let err: unknown = e; err && typeof err === "object" && !seen.has(err); ) {
    seen.add(err);
    const { code, constraint: name, message, cause } = err as Record<string, unknown>;
    const text = typeof message === "string" ? message : "";
    const matched = UNIQUE_VIOLATION_TEXT.exec(text);
    if (String(code) === UNIQUE_VIOLATION || matched) {
      // The driver's own `constraint` field when it has one, else whatever
      // Postgres quoted in the message.
      const violated = typeof name === "string" ? name : (matched?.[1] ?? "");
      if (!constraint || violated === constraint) return true;
    }
    err = cause;
  }
  return false;
}

// ── Log redaction ────────────────────────────────────────────────────────────
// What gets logged for an unhandled error. Drizzle's failure message (and its
// `.params`) carry every bound value, and the driver error's `detail` quotes the
// offending value ("Key (email)=(a@b.co) already exists"), so a failed signup
// used to put the bcrypt hash and email into the ops log (2026-12 audit). Keep
// the SQL, the SQLSTATE, the constraint and the stack, never the values.
//
// The whole cause chain is walked: a DrizzleQueryError rethrown as the `cause`
// of another error (a job handler, a service wrapper) is redacted too. Lives in
// this leaf module so jobs.ts and trpc.ts can both use it without importing
// each other.

type ErrLike = Error & { query?: unknown; params?: unknown; cause?: unknown; code?: unknown; constraint?: unknown };

const isDrizzleQueryError = (e: unknown): boolean =>
  e instanceof Error && typeof (e as ErrLike).query === "string" && "params" in e;

function chainHasDrizzle(e: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cur: unknown = e; cur instanceof Error && !seen.has(cur); cur = (cur as ErrLike).cause) {
    seen.add(cur);
    if (isDrizzleQueryError(cur)) return true;
  }
  return false;
}

const frames = (stack: string | undefined) => stack?.split("\n").filter((l) => /^\s+at /.test(l)).join("\n");

/** A log-safe view of `err`: unchanged unless a DrizzleQueryError is somewhere
 *  in its cause chain, in which case every bound value is dropped. */
export function redactForLog(err: unknown, depth = 0): unknown {
  if (!(err instanceof Error) || depth > 8 || !chainHasDrizzle(err)) return err;
  const e = err as ErrLike;
  if (isDrizzleQueryError(e)) {
    const cause = e.cause as ErrLike | undefined;
    return {
      name: e.name,
      message: `Failed query: ${String(e.query)}`,
      params: "[redacted]",
      // The driver error: SQLSTATE and constraint name only. Its message and
      // `detail` can quote the value that failed.
      cause: cause && { code: cause.code, constraint: cause.constraint },
      stack: frames(e.stack),
    };
  }
  // A wrapper around a Drizzle failure: its own message was written by our
  // code; its stack's first line repeats that message, so keep frames only.
  return { name: e.name, message: e.message, stack: frames(e.stack), cause: redactForLog(e.cause, depth + 1) };
}
