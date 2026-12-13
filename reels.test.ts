import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { db } from "./_core/db";
import * as s from "../drizzle/schema";
import { discoverReels, markReelViewed, currentReelCycle } from "./db";

/**
 * Reel discovery is the most novel logic in WARP, so it is tested against the
 * real dev database rather than a mock: the exclusion, the shuffle, the cycle
 * rollover and the "search bypasses history" rule are all SQL behaviour.
 */

const stamp = Date.now();
const created: { users: string[]; reels: string[] } = { users: [], reels: [] };

let viewerId = "";
let authorA = "";
let authorB = "";

async function makeUser(tag: string) {
  const [u] = await db
    .insert(s.users)
    .values({ email: `reeltest-${tag}-${stamp}@warp.test`, name: tag })
    .returning();
  await db.insert(s.profiles).values({
    userId: u.id,
    username: `reeltest_${tag}_${stamp}`,
    displayName: tag,
  });
  created.users.push(u.id);
  return u.id;
}

async function makeReel(authorId: string, tag: string, status = "published", audience = "public") {
  const [r] = await db
    .insert(s.reels)
    .values({
      authorId,
      videoUrl: `https://example.test/${tag}.mp4`,
      caption: `reel ${tag}`,
      status,
      audience,
    })
    .returning();
  created.reels.push(r.id);
  return r.id;
}

beforeAll(async () => {
  viewerId = await makeUser("viewer");
  authorA = await makeUser("authora");
  authorB = await makeUser("authorb");
});

afterAll(async () => {
  if (created.reels.length) await db.delete(s.reels).where(inArray(s.reels.id, created.reels));
  if (created.users.length) await db.delete(s.users).where(inArray(s.users.id, created.users));
});

describe("reel discovery", () => {
  it("never returns the viewer's own reels, drafts, or private reels", async () => {
    const own = await makeReel(viewerId, "own");
    const draft = await makeReel(authorA, "draft", "draft");
    const priv = await makeReel(authorA, "priv", "published", "private");
    const good = await makeReel(authorA, "good");

    const { reels } = await discoverReels(viewerId, 50);
    const ids = reels.map((r) => r.id);

    expect(ids).not.toContain(own);
    expect(ids).not.toContain(draft);
    expect(ids).not.toContain(priv);
    expect(ids).toContain(good);
  });

  it("excludes reels already viewed in the current cycle", async () => {
    const a = await makeReel(authorA, "seen-a");
    const b = await makeReel(authorB, "seen-b");

    await markReelViewed(viewerId, a);

    const { reels } = await discoverReels(viewerId, 50);
    const ids = reels.map((r) => r.id);
    expect(ids).not.toContain(a);
    expect(ids).toContain(b);
  });

  it("starts a new cycle once every eligible reel has been viewed", async () => {
    // View everything currently eligible for this viewer.
    const { reels: all } = await discoverReels(viewerId, 200);
    for (const r of all) await markReelViewed(viewerId, r.id);

    const before = await currentReelCycle(viewerId);
    const { reels: after, cycle } = await discoverReels(viewerId, 5);

    expect(cycle).toBe(before + 1);
    expect(after.length).toBeGreaterThan(0);
  });

  it("returns a batch no larger than the requested limit", async () => {
    const { reels } = await discoverReels(viewerId, 2);
    expect(reels.length).toBeLessThanOrEqual(2);
  });

  it("does not repeat a reel within a single batch", async () => {
    const { reels } = await discoverReels(viewerId, 50);
    const ids = reels.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("records a view idempotently (no duplicate rows for the same cycle)", async () => {
    const r = await makeReel(authorB, "idem");
    await markReelViewed(viewerId, r);
    await markReelViewed(viewerId, r);
    const rows = await db.select().from(s.reelViews).where(eq(s.reelViews.reelId, r));
    expect(rows.length).toBe(1);
  });
});
