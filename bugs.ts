// ── Community Error Board ────────────────────────────────────────────────────
// Bug reports filed from Settings → Report a Bug, shown on a shared board every
// signed-in user can read. Reports are ARCHIVED (never destroyed) by the weekly
// reset, and archived reports stay readable to administrators.
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "./_core/db";
import * as s from "../drizzle/schema";

export const BOARD_RESET_DAYS = 7;
const LAST_RESET_KEY = "board_last_reset";

export type BugStatus = "open" | "in_progress" | "fixed";

export type BugReportDTO = {
  id: string;
  title: string;
  description: string;
  screenshotUrl: string | null;
  status: BugStatus;
  archived: boolean;
  createdAt: string;
  author: { userId: string; username: string; displayName: string; avatarUrl: string | null } | null;
  isMine: boolean;
};

function toDTO(
  row: typeof s.bugReports.$inferSelect,
  author: { userId: string; username: string; displayName: string; avatarUrl: string | null } | null,
  viewerId: string,
): BugReportDTO {
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    screenshotUrl: row.screenshotUrl,
    status: (row.status as BugStatus) ?? "open",
    archived: row.archived,
    createdAt: row.createdAt.toISOString(),
    author,
    isMine: row.userId === viewerId,
  };
}

/** Read the board. `archived` selects the live board or the archive. */
export async function listReports(
  viewerId: string,
  opts: { archived?: boolean; limit?: number } = {},
): Promise<BugReportDTO[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 100, 200));
  const rows = await db
    .select({
      report: s.bugReports,
      username: s.profiles.username,
      displayName: s.profiles.displayName,
      avatarUrl: s.profiles.avatarUrl,
      authorId: s.profiles.userId,
    })
    .from(s.bugReports)
    .leftJoin(s.profiles, eq(s.profiles.userId, s.bugReports.userId))
    .where(eq(s.bugReports.archived, opts.archived ?? false))
    .orderBy(desc(s.bugReports.createdAt))
    .limit(limit);

  return rows.map((r) =>
    toDTO(
      r.report,
      r.username
        ? {
            userId: r.authorId ?? r.report.userId,
            username: r.username,
            displayName: r.displayName ?? r.username,
            avatarUrl: r.avatarUrl,
          }
        : null,
      viewerId,
    ),
  );
}

export async function createReport(input: {
  userId: string;
  title: string;
  description: string;
  screenshotUrl?: string | null;
}): Promise<BugReportDTO> {
  const title = input.title.trim();
  const description = input.description.trim();
  if (!title) throw new Error("Give the bug a title.");
  if (!description) throw new Error("Describe what went wrong.");

  const [row] = await db
    .insert(s.bugReports)
    .values({
      userId: input.userId,
      title: title.slice(0, 160),
      description: description.slice(0, 4000),
      screenshotUrl: input.screenshotUrl ?? null,
    })
    .returning();

  const [p] = await db
    .select()
    .from(s.profiles)
    .where(eq(s.profiles.userId, input.userId))
    .limit(1);

  return toDTO(
    row,
    p ? { userId: p.userId, username: p.username, displayName: p.displayName, avatarUrl: p.avatarUrl } : null,
    input.userId,
  );
}

/** Delete a report. The author may delete their own; an admin may delete any. */
export async function deleteReport(
  id: string,
  actor: { id: string; role: string },
): Promise<{ ok: boolean; reason?: string }> {
  const [row] = await db.select().from(s.bugReports).where(eq(s.bugReports.id, id)).limit(1);
  if (!row) return { ok: false, reason: "That report no longer exists." };
  const isAdmin = actor.role === "admin";
  if (row.userId !== actor.id && !isAdmin) {
    return { ok: false, reason: "You can only delete your own reports." };
  }
  await db.delete(s.bugReports).where(eq(s.bugReports.id, id));
  return { ok: true };
}

/** Change a report's status. Administrators only. */
export async function setReportStatus(
  id: string,
  status: BugStatus,
  actor: { id: string; role: string },
): Promise<{ ok: boolean; reason?: string }> {
  if (actor.role !== "admin") return { ok: false, reason: "Only administrators can change a report's status." };
  const [row] = await db
    .update(s.bugReports)
    .set({ status, updatedAt: new Date() })
    .where(eq(s.bugReports.id, id))
    .returning();
  if (!row) return { ok: false, reason: "That report no longer exists." };
  return { ok: true };
}

async function getMeta(key: string): Promise<string | null> {
  const [row] = await db.select().from(s.boardMeta).where(eq(s.boardMeta.key, key)).limit(1);
  return row?.value ?? null;
}

async function setMeta(key: string, value: string): Promise<void> {
  await db
    .insert(s.boardMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: s.boardMeta.key, set: { value, updatedAt: new Date() } });
}

/** The date the board last reset, and the date it will next reset. */
export async function boardSchedule(): Promise<{ lastReset: string; nextReset: string; days: number }> {
  const stored = await getMeta(LAST_RESET_KEY);
  const last = stored ? new Date(stored) : new Date();
  if (!stored) await setMeta(LAST_RESET_KEY, last.toISOString());
  const next = new Date(last.getTime() + BOARD_RESET_DAYS * 24 * 60 * 60 * 1000);
  return { lastReset: last.toISOString(), nextReset: next.toISOString(), days: BOARD_RESET_DAYS };
}

/**
 * Archive every live report and stamp the reset date. Idempotent: running it
 * twice in a row archives nothing the second time. Called by the weekly job and
 * by the lazy check below, so the board resets even if the platform scheduler
 * is not configured.
 */
export async function runWeeklyReset(now = new Date()): Promise<{ archived: number; lastReset: string }> {
  const archived = await db
    .update(s.bugReports)
    .set({ archived: true, archivedAt: now })
    .where(eq(s.bugReports.archived, false))
    .returning({ id: s.bugReports.id });
  await setMeta(LAST_RESET_KEY, now.toISOString());
  return { archived: archived.length, lastReset: now.toISOString() };
}

/**
 * Server-side safety net: if the stored reset date is more than seven days old,
 * archive now. This runs on the server (not in the browser), so the board still
 * resets on schedule when nobody opens the page — the platform job is the
 * primary trigger, this is the fallback.
 */
export async function ensureFreshBoard(now = new Date()): Promise<void> {
  const stored = await getMeta(LAST_RESET_KEY);
  if (!stored) {
    await setMeta(LAST_RESET_KEY, now.toISOString());
    return;
  }
  const last = new Date(stored);
  if (Number.isNaN(last.getTime())) {
    await setMeta(LAST_RESET_KEY, now.toISOString());
    return;
  }
  const due = last.getTime() + BOARD_RESET_DAYS * 24 * 60 * 60 * 1000;
  if (now.getTime() >= due) await runWeeklyReset(now);
}

/** Counts for the board header. */
export async function boardCounts(): Promise<{ open: number; inProgress: number; fixed: number; archived: number }> {
  const [live] = await db
    .select({
      open: sql<number>`count(*) filter (where ${s.bugReports.status} = 'open')`,
      inProgress: sql<number>`count(*) filter (where ${s.bugReports.status} = 'in_progress')`,
      fixed: sql<number>`count(*) filter (where ${s.bugReports.status} = 'fixed')`,
    })
    .from(s.bugReports)
    .where(eq(s.bugReports.archived, false));
  const [arch] = await db
    .select({ n: sql<number>`count(*)` })
    .from(s.bugReports)
    .where(eq(s.bugReports.archived, true));
  return {
    open: Number(live?.open ?? 0),
    inProgress: Number(live?.inProgress ?? 0),
    fixed: Number(live?.fixed ?? 0),
    archived: Number(arch?.n ?? 0),
  };
}

/** True when the viewer is an administrator (users.role === 'admin'). */
export async function isAdmin(userId: string): Promise<boolean> {
  const [row] = await db.select({ role: s.users.role }).from(s.users).where(eq(s.users.id, userId)).limit(1);
  return row?.role === "admin";
}

export { and };
