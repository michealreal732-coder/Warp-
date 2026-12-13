import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { AppContext } from "./context";
import { redactForLog } from "./db-errors";

// Re-exported: tests and callers have always imported it from here.
export { redactForLog };

/** All a client ever learns about an unhandled server failure. */
export const OPAQUE_SERVER_ERROR = "Something went wrong. Please try again.";

// tRPC's default formatter copies `error.message` straight onto the wire. For a
// TRPCError you threw on purpose that is exactly right — the message was
// written for the user. For anything that merely ESCAPED a procedure it is a
// leak: Drizzle's failure message is `Failed query: <the whole INSERT>\nparams:
// <every bound value>`, so a duplicate signup used to answer 500 with the SQL
// and the bcrypt password hash in it, which the signup form then printed on the
// page (2026-08-26, auth.signup on a published app).
//
// Translate expected failures in your router (see `authRouter`/`filesRouter` in
// routers.ts) — a CONFLICT/BAD_REQUEST you raise keeps its message. This is only
// the floor under the ones nobody translated.
// Untrusted input goes through superjson before zod sees it, and superjson's
// input `meta` is a set of instructions it executes on the JSON: "turn the
// value at path P into type T" (`values`) and "make path Q point at the object
// at path P" (`referentialEqualities`). Executed blindly, a few bytes of them
// cost far more than the body they arrive in:
//   - A path into a Set or Map is resolved by walking its iterator from the
//     start: thousands of paths into one big Set is O(n²) in ONE synchronous
//     call (245 KB blocked the event loop for over a second, 2026-12 audit).
//   - A path is WRITTEN, not looked up: `tags.10000000` on `tags: []` makes a
//     10,000,001-slot array. A 69-byte request into `z.array(z.string())`
//     took 2 GB, and zod's error listing every hole was itself 204 MB.
//   - `referentialEqualities` chains (d1.0 = d1.1 = d0, d2.0 = d2.1 = d1, …)
//     build a graph with 2^N leaves: 1.3 KB of input echoed back as 50 MB.
// (2026-12 review.) So, before superjson runs:
//   1. `referentialEqualities` is dropped. A superjson client already puts
//      a full copy of every shared object in `json`, each copy with its own
//      `values` annotations, so only object identity is lost, never a value.
//   2. Every `values` path must point at a value that is already in `json`,
//      which is the only kind a real client ever sends.
//   3. Set and Map are refused: app inputs are zod-validated JSON shapes.
//   4. At most MAX_INPUT_META_NODES annotation nodes.
// After that superjson only re-types values that exist: decode is linear in
// the body (which index.ts caps). Output keeps full superjson.
const MAX_INPUT_META_NODES = 2000;

type InputPayload = { json?: unknown; meta?: { values?: unknown; v?: unknown; [k: string]: unknown } | null };

/** Splits a path exactly as superjson's parsePath does: `.` separates
 *  segments and `\.` is a literal dot; from meta v1 on, `\\` is a literal
 *  backslash and any other escape is invalid (v0 keeps other backslashes). */
function parseMetaPath(path: string, legacy: boolean): string[] | null {
  const segs: string[] = [];
  let seg = "";
  for (let i = 0; i < path.length; i++) {
    const ch = path[i];
    const next = path[i + 1];
    if (ch === "\\" && next === ".") {
      seg += ".";
      i++;
    } else if (ch === "\\" && !legacy) {
      if (next !== "\\") return null; // superjson throws on these too
      seg += "\\";
      i++;
    } else if (ch === ".") {
      segs.push(seg);
      seg = "";
    } else seg += ch;
  }
  segs.push(seg);
  return segs;
}

/** True when `segs` names a value that already exists in `json`: own keys of
 *  plain objects, in-bounds canonical indexes of arrays. Nothing is created. */
function resolvesInJson(json: unknown, segs: string[]): boolean {
  let cur = json;
  for (const seg of segs) {
    if (Array.isArray(cur)) {
      if (!/^(0|[1-9]\d*)$/.test(seg) || Number(seg) >= cur.length) return false;
      cur = cur[Number(seg)];
    } else if (cur !== null && typeof cur === "object" && Object.hasOwn(cur, seg)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return false;
    }
  }
  return true;
}

/** Throws BAD_REQUEST unless superjson input meta only re-types values that
 *  exist in `json` (see above). `referentialEqualities` is ignored here: the
 *  caller drops it. */
export function assertSafeInputMeta(payload: unknown): void {
  const { json, meta } = (payload ?? {}) as InputPayload;
  if (meta === undefined || meta === null) return;
  const reject = (why: string): never => {
    throw new TRPCError({ code: "BAD_REQUEST", message: `unsupported input encoding: ${why}` });
  };
  // superjson parses paths the old way when meta has no `v` (or v < 1); mirror it
  // so the check reads every path exactly as the decoder will.
  const legacy = ((meta.v ?? 0) as number) < 1;

  let nodes = 0;
  const count = () => {
    if (++nodes > MAX_INPUT_META_NODES) reject("too many annotations");
  };
  // A `values` tree is [typeName, children?] or just children, where children
  // maps a path (relative to this node) to another tree.
  const walkTree = (tree: unknown, at: string[]) => {
    count();
    if (Array.isArray(tree)) {
      const [type, children] = tree as unknown[];
      if (type === "set" || type === "map") reject("Set and Map inputs are not accepted");
      if (typeof type !== "string" && !Array.isArray(type)) reject("malformed annotation");
      if (children !== undefined) walkChildren(children, at);
    } else {
      walkChildren(tree, at);
    }
  };
  const walkChildren = (children: unknown, at: string[]) => {
    if (children === null || typeof children !== "object" || Array.isArray(children)) {
      reject("malformed annotation");
    }
    for (const [key, sub] of Object.entries(children as Record<string, unknown>)) {
      count();
      const segs = parseMetaPath(key, legacy) ?? reject("malformed path");
      const path = [...at, ...segs];
      if (!resolvesInJson(json, path)) reject("annotation path is not in the input");
      walkTree(sub, path);
    }
  };
  if (meta.values !== undefined) walkTree(meta.values, []);
}

const guardedInput = {
  serialize: superjson.serialize.bind(superjson),
  deserialize: (payload: unknown) => {
    assertSafeInputMeta(payload);
    const p = payload as InputPayload;
    // Drop `referentialEqualities` (point 1 above); `json` already holds a copy.
    const meta = p.meta ? { ...p.meta, referentialEqualities: undefined } : p.meta;
    return superjson.deserialize({ ...p, meta } as Parameters<typeof superjson.deserialize>[0]);
  },
};

const t = initTRPC.context<AppContext>().create({
  transformer: { input: guardedInput, output: superjson },
  errorFormatter({ shape, error }) {
    // tRPC adds `data.stack` whenever NODE_ENV isn't "production", and the dev
    // preview is public through share links: a 400 used to hand out absolute
    // server paths (2026-12 re-audit). The stack is in the server log already.
    const { stack: _stack, ...data } = shape.data;
    if (error.code !== "INTERNAL_SERVER_ERROR") return { ...shape, data };
    // eslint-disable-next-line no-console
    console.error("[trpc] unhandled error", redactForLog(error.cause ?? error)); // detail stays server-side
    return { ...shape, message: OPAQUE_SERVER_ERROR, data };
  },
});

export const router = t.router;
export const middleware = t.middleware;

/** Open to anyone. */
export const publicProcedure = t.procedure;

/** Requires an authenticated user; narrows ctx.user to non-null for downstream
 *  middleware/procedures. Inlined into .use() (not via a standalone middleware())
 *  so the ctx narrowing actually chains — a standalone middleware re-infers its
 *  input ctx from the root, where user is nullable. */
export const protectedProcedure = t.procedure.use(({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED" });
  return next({ ctx: { ...ctx, user: ctx.user } });
});

/** Requires role === 'admin'. Builds on protectedProcedure, so ctx.user is non-null. */
export const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
  return next({ ctx });
});
