import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inArray } from "drizzle-orm";
import { db } from "./_core/db";
import * as s from "../drizzle/schema";
import { deletePost, updateProfile } from "./db";
import { deleteMessage, getConversation } from "./chat";

/**
 * WARP's permission boundary, tested against the real database: a user must not
 * be able to delete someone else's post or message, edit someone else's profile,
 * or read a conversation they are not a participant in.
 */

const stamp = Date.now();
const users: string[] = [];
const posts: string[] = [];
const convs: string[] = [];

let alice = "";
let bob = "";
let alicePost = "";
let aliceConv = "";
let aliceMsg = "";

async function makeUser(tag: string) {
  const [u] = await db
    .insert(s.users)
    .values({ email: `perm-${tag}-${stamp}@warp.test`, name: tag })
    .returning();
  await db.insert(s.profiles).values({
    userId: u.id,
    username: `perm_${tag}_${stamp}`,
    displayName: tag,
  });
  users.push(u.id);
  return u.id;
}

beforeAll(async () => {
  alice = await makeUser("alice");
  bob = await makeUser("bob");

  const [p] = await db
    .insert(s.posts)
    .values({ authorId: alice, caption: "alice's post" })
    .returning();
  alicePost = p.id;
  posts.push(p.id);

  const [c] = await db.insert(s.conversations).values({}).returning();
  aliceConv = c.id;
  convs.push(c.id);
  await db.insert(s.conversationParticipants).values([
    { conversationId: c.id, userId: alice },
    { conversationId: c.id, userId: bob },
  ]);

  const [m] = await db
    .insert(s.messages)
    .values({ conversationId: c.id, senderId: alice, body: "alice's message", type: "text" })
    .returning();
  aliceMsg = m.id;
});

afterAll(async () => {
  if (convs.length) await db.delete(s.conversations).where(inArray(s.conversations.id, convs));
  if (posts.length) await db.delete(s.posts).where(inArray(s.posts.id, posts));
  if (users.length) await db.delete(s.users).where(inArray(s.users.id, users));
});

describe("permissions", () => {
  it("refuses to delete a post owned by someone else", async () => {
    const result = await deletePost(alicePost, bob);
    expect(result.ok).toBe(false);
    const still = await db.select().from(s.posts).where(inArray(s.posts.id, [alicePost]));
    expect(still.length).toBe(1);
  });

  it("allows the owner to delete their own post", async () => {
    const [p] = await db.insert(s.posts).values({ authorId: alice, caption: "temp" }).returning();
    posts.push(p.id);
    const result = await deletePost(p.id, alice);
    expect(result.ok).toBe(true);
  });

  it("refuses to delete a message sent by someone else", async () => {
    const result = await deleteMessage(aliceMsg, bob);
    expect(result.ok).toBe(false);
    const [still] = await db.select().from(s.messages).where(inArray(s.messages.id, [aliceMsg]));
    expect(still.deletedAt).toBeNull();
  });

  it("allows the sender to delete their own message", async () => {
    const [m] = await db
      .insert(s.messages)
      .values({ conversationId: aliceConv, senderId: bob, body: "bob's own", type: "text" })
      .returning();
    const result = await deleteMessage(m.id, bob);
    expect(result.ok).toBe(true);
  });

  it("scopes a profile update to the acting user only", async () => {
    // updateProfile takes the acting user's id — there is no target parameter,
    // so bob's call can only ever touch bob's own row.
    await updateProfile(bob, { displayName: "bob renamed" });
    const [aliceRow] = await db.select().from(s.profiles).where(inArray(s.profiles.userId, [alice]));
    const [bobRow] = await db.select().from(s.profiles).where(inArray(s.profiles.userId, [bob]));
    expect(aliceRow.displayName).toBe("alice");
    expect(bobRow.displayName).toBe("bob renamed");
  });

  it("refuses to read a conversation the user is not part of", async () => {
    const outsider = await makeUser("outsider");
    const result = await getConversation(aliceConv, outsider);
    expect(result).toBeNull();
  });

  it("allows a participant to read the conversation", async () => {
    const result = await getConversation(aliceConv, bob);
    expect(result).not.toBeNull();
  });
});
