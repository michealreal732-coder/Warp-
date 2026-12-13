// ── WARP chat, calls and messaging data access ───────────────────────────────
import { and, asc, count, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "./_core/db";
import * as s from "../drizzle/schema";
import { blockedIds, notify } from "./db";

export type ChatUser = {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
};

export type AttachmentDTO = {
  id: string;
  url: string;
  mime: string | null;
  name: string | null;
  size: number | null;
  duration: number | null;
  width: number | null;
  height: number | null;
};

export type MessageDTO = {
  id: string;
  conversationId: string;
  senderId: string;
  body: string | null;
  type: string;
  replyToId: string | null;
  forwardedFromId: string | null;
  callId: string | null;
  deletedAt: Date | null;
  createdAt: Date;
  attachments: AttachmentDTO[];
  replyTo: { id: string; body: string | null; type: string; senderName: string } | null;
  call: { kind: string; status: string; durationSec: number | null } | null;
};

export type ConversationDTO = {
  id: string;
  isGroup: boolean;
  title: string | null;
  lastMessageAt: Date;
  peer: ChatUser | null;
  participants: ChatUser[];
  lastMessage: { body: string | null; type: string; senderId: string; createdAt: Date } | null;
  unreadCount: number;
  lastReadAt: Date | null;
  peerLastReadAt: Date | null;
};

const toChatUser = (p: typeof s.profiles.$inferSelect): ChatUser => ({
  userId: p.userId,
  username: p.username,
  displayName: p.displayName,
  avatarUrl: p.avatarUrl,
});

async function profilesFor(userIds: string[]) {
  if (userIds.length === 0) return new Map<string, ChatUser>();
  const rows = await db.select().from(s.profiles).where(inArray(s.profiles.userId, userIds));
  return new Map(rows.map((r) => [r.userId, toChatUser(r)]));
}

/** Find the 1:1 conversation between two users, creating it if absent. */
export async function openConversation(userId: string, peerId: string) {
  if (userId === peerId) throw new Error("You cannot message yourself.");
  const blocked = await blockedIds(userId);
  if (blocked.includes(peerId)) throw new Error("You have blocked this account.");

  const mine = await db
    .select({ id: s.conversationParticipants.conversationId })
    .from(s.conversationParticipants)
    .where(eq(s.conversationParticipants.userId, userId));
  const myIds = mine.map((m) => m.id);
  if (myIds.length) {
    const shared = await db
      .select({ id: s.conversationParticipants.conversationId })
      .from(s.conversationParticipants)
      .where(
        and(
          eq(s.conversationParticipants.userId, peerId),
          inArray(s.conversationParticipants.conversationId, myIds),
        ),
      );
    for (const cand of shared) {
      const [conv] = await db.select().from(s.conversations).where(eq(s.conversations.id, cand.id)).limit(1);
      if (conv && !conv.isGroup) return conv;
    }
  }
  const [conv] = await db.insert(s.conversations).values({ isGroup: false }).returning();
  await db.insert(s.conversationParticipants).values([
    { conversationId: conv.id, userId },
    { conversationId: conv.id, userId: peerId },
  ]);
  return conv;
}

export async function isParticipant(conversationId: string, userId: string) {
  const [row] = await db
    .select({ userId: s.conversationParticipants.userId })
    .from(s.conversationParticipants)
    .where(
      and(
        eq(s.conversationParticipants.conversationId, conversationId),
        eq(s.conversationParticipants.userId, userId),
      ),
    )
    .limit(1);
  return !!row;
}

export async function listConversations(userId: string): Promise<ConversationDTO[]> {
  const parts = await db
    .select({ c: s.conversations, p: s.conversationParticipants })
    .from(s.conversationParticipants)
    .innerJoin(s.conversations, eq(s.conversations.id, s.conversationParticipants.conversationId))
    .where(eq(s.conversationParticipants.userId, userId))
    .orderBy(desc(s.conversations.lastMessageAt))
    .limit(100);
  if (parts.length === 0) return [];

  const convIds = parts.map((p) => p.c.id);
  const allParts = await db
    .select()
    .from(s.conversationParticipants)
    .where(inArray(s.conversationParticipants.conversationId, convIds));
  const profileMap = await profilesFor([...new Set(allParts.map((p) => p.userId))]);

  const lastMsgs = await db
    .select()
    .from(s.messages)
    .where(inArray(s.messages.conversationId, convIds))
    .orderBy(desc(s.messages.createdAt))
    .limit(600);
  const lastByConv = new Map<string, typeof s.messages.$inferSelect>();
  for (const m of lastMsgs) if (!lastByConv.has(m.conversationId)) lastByConv.set(m.conversationId, m);

  const out: ConversationDTO[] = [];
  for (const { c, p } of parts) {
    const others = allParts.filter((x) => x.conversationId === c.id && x.userId !== userId);
    const peer = others.length === 1 ? profileMap.get(others[0].userId) ?? null : null;
    const last = lastByConv.get(c.id) ?? null;
    const unread = last
      ? await db
          .select({ v: count() })
          .from(s.messages)
          .where(
            and(
              eq(s.messages.conversationId, c.id),
              ne(s.messages.senderId, userId),
              p.lastReadAt ? gt(s.messages.createdAt, p.lastReadAt) : sql`true`,
              isNull(s.messages.deletedAt),
            ),
          )
      : [{ v: 0 }];
    out.push({
      id: c.id,
      isGroup: c.isGroup,
      title: c.title,
      lastMessageAt: c.lastMessageAt,
      peer,
      participants: allParts
        .filter((x) => x.conversationId === c.id)
        .map((x) => profileMap.get(x.userId))
        .filter((x): x is ChatUser => !!x),
      lastMessage: last
        ? { body: last.body, type: last.type, senderId: last.senderId, createdAt: last.createdAt }
        : null,
      unreadCount: Number(unread[0]?.v ?? 0),
      lastReadAt: p.lastReadAt,
      peerLastReadAt: others.length === 1 ? others[0].lastReadAt : null,
    });
  }
  return out;
}

export async function getConversation(conversationId: string, userId: string): Promise<ConversationDTO | null> {
  if (!(await isParticipant(conversationId, userId))) return null;
  const [c] = await db.select().from(s.conversations).where(eq(s.conversations.id, conversationId)).limit(1);
  if (!c) return null;
  const parts = await db
    .select()
    .from(s.conversationParticipants)
    .where(eq(s.conversationParticipants.conversationId, conversationId));
  const profileMap = await profilesFor(parts.map((p) => p.userId));
  const others = parts.filter((p) => p.userId !== userId);
  const me = parts.find((p) => p.userId === userId);
  const [last] = await db
    .select()
    .from(s.messages)
    .where(eq(s.messages.conversationId, conversationId))
    .orderBy(desc(s.messages.createdAt))
    .limit(1);
  return {
    id: c.id,
    isGroup: c.isGroup,
    title: c.title,
    lastMessageAt: c.lastMessageAt,
    peer: others.length === 1 ? profileMap.get(others[0].userId) ?? null : null,
    participants: parts.map((p) => profileMap.get(p.userId)).filter((x): x is ChatUser => !!x),
    lastMessage: last
      ? { body: last.body, type: last.type, senderId: last.senderId, createdAt: last.createdAt }
      : null,
    unreadCount: 0,
    lastReadAt: me?.lastReadAt ?? null,
    peerLastReadAt: others.length === 1 ? others[0].lastReadAt : null,
  };
}

export async function listMessages(conversationId: string, userId: string, limit = 80): Promise<MessageDTO[]> {
  if (!(await isParticipant(conversationId, userId))) return [];
  const rows = await db
    .select()
    .from(s.messages)
    .where(eq(s.messages.conversationId, conversationId))
    .orderBy(desc(s.messages.createdAt))
    .limit(limit);
  const ordered = rows.reverse();
  if (ordered.length === 0) return [];

  const ids = ordered.map((m) => m.id);
  const atts = await db
    .select()
    .from(s.messageAttachments)
    .where(inArray(s.messageAttachments.messageId, ids));
  const replyIds = ordered.map((m) => m.replyToId).filter((x): x is string => !!x);
  const replies = replyIds.length
    ? await db.select().from(s.messages).where(inArray(s.messages.id, replyIds))
    : [];
  const replyProfiles = await profilesFor([...new Set(replies.map((r) => r.senderId))]);
  const replyMap = new Map(replies.map((r) => [r.id, r]));
  const callIds = ordered.map((m) => m.callId).filter((x): x is string => !!x);
  const callRows = callIds.length ? await db.select().from(s.calls).where(inArray(s.calls.id, callIds)) : [];
  const callMap = new Map(callRows.map((c) => [c.id, c]));

  return ordered.map((m) => {
    const reply = m.replyToId ? replyMap.get(m.replyToId) : null;
    const call = m.callId ? callMap.get(m.callId) : null;
    return {
      id: m.id,
      conversationId: m.conversationId,
      senderId: m.senderId,
      body: m.deletedAt ? null : m.body,
      type: m.type,
      replyToId: m.replyToId,
      forwardedFromId: m.forwardedFromId,
      callId: m.callId,
      deletedAt: m.deletedAt,
      createdAt: m.createdAt,
      attachments: m.deletedAt
        ? []
        : atts
            .filter((a) => a.messageId === m.id)
            .map((a) => ({
              id: a.id,
              url: a.url,
              mime: a.mime,
              name: a.name,
              size: a.size,
              duration: a.duration,
              width: a.width,
              height: a.height,
            })),
      replyTo: reply
        ? {
            id: reply.id,
            body: reply.deletedAt ? null : reply.body,
            type: reply.type,
            senderName: replyProfiles.get(reply.senderId)?.displayName ?? "Someone",
          }
        : null,
      call: call ? { kind: call.kind, status: call.status, durationSec: call.durationSec } : null,
    };
  });
}

export async function sendMessage(input: {
  conversationId: string;
  senderId: string;
  body?: string | null;
  type?: string;
  replyToId?: string | null;
  forwardedFromId?: string | null;
  attachments?: {
    url: string;
    mime?: string | null;
    name?: string | null;
    size?: number | null;
    duration?: number | null;
    width?: number | null;
    height?: number | null;
  }[];
}) {
  if (!(await isParticipant(input.conversationId, input.senderId))) {
    throw new Error("You are not part of this conversation.");
  }
  const [msg] = await db
    .insert(s.messages)
    .values({
      conversationId: input.conversationId,
      senderId: input.senderId,
      body: input.body ?? null,
      type: input.type ?? "text",
      replyToId: input.replyToId ?? null,
      forwardedFromId: input.forwardedFromId ?? null,
    })
    .returning();
  if (input.attachments?.length) {
    await db.insert(s.messageAttachments).values(
      input.attachments.map((a) => ({
        messageId: msg.id,
        url: a.url,
        mime: a.mime ?? null,
        name: a.name ?? null,
        size: a.size ?? null,
        duration: a.duration ?? null,
        width: a.width ?? null,
        height: a.height ?? null,
      })),
    );
  }
  await db
    .update(s.conversations)
    .set({ lastMessageAt: new Date() })
    .where(eq(s.conversations.id, input.conversationId));

  const others = await db
    .select({ userId: s.conversationParticipants.userId })
    .from(s.conversationParticipants)
    .where(
      and(
        eq(s.conversationParticipants.conversationId, input.conversationId),
        ne(s.conversationParticipants.userId, input.senderId),
      ),
    );
  for (const o of others) {
    await notify({
      userId: o.userId,
      actorId: input.senderId,
      type: "message",
      targetType: "conversation",
      targetId: input.conversationId,
      body: "sent you a message",
    });
  }
  return msg;
}

export async function deleteMessage(id: string, userId: string) {
  const [row] = await db
    .update(s.messages)
    .set({ deletedAt: new Date(), body: null })
    .where(and(eq(s.messages.id, id), eq(s.messages.senderId, userId)))
    .returning();
  if (row) {
    await db.delete(s.messageAttachments).where(eq(s.messageAttachments.messageId, id));
  }
  return { ok: !!row };
}

export async function markConversationRead(conversationId: string, userId: string) {
  await db
    .update(s.conversationParticipants)
    .set({ lastReadAt: new Date() })
    .where(
      and(
        eq(s.conversationParticipants.conversationId, conversationId),
        eq(s.conversationParticipants.userId, userId),
      ),
    );
  return { ok: true };
}

export async function totalUnread(userId: string) {
  const parts = await db
    .select()
    .from(s.conversationParticipants)
    .where(eq(s.conversationParticipants.userId, userId));
  let total = 0;
  for (const p of parts) {
    const [row] = await db
      .select({ v: count() })
      .from(s.messages)
      .where(
        and(
          eq(s.messages.conversationId, p.conversationId),
          ne(s.messages.senderId, userId),
          p.lastReadAt ? gt(s.messages.createdAt, p.lastReadAt) : sql`true`,
          isNull(s.messages.deletedAt),
        ),
      );
    total += Number(row?.v ?? 0);
  }
  return total;
}

// ── calls ───────────────────────────────────────────────────────────────────

export async function startCall(input: {
  conversationId: string;
  callerId: string;
  calleeId: string;
  kind: string;
}) {
  if (!(await isParticipant(input.conversationId, input.callerId))) {
    throw new Error("You are not part of this conversation.");
  }
  if (!(await isParticipant(input.conversationId, input.calleeId))) {
    throw new Error("That person is not in this conversation.");
  }
  // Close any stale ringing call in this conversation first.
  await db
    .update(s.calls)
    .set({ status: "missed", endedAt: new Date() })
    .where(and(eq(s.calls.conversationId, input.conversationId), eq(s.calls.status, "ringing")));
  const [call] = await db
    .insert(s.calls)
    .values({
      conversationId: input.conversationId,
      callerId: input.callerId,
      calleeId: input.calleeId,
      kind: input.kind,
      status: "ringing",
    })
    .returning();
  return call;
}

export async function getCall(callId: string, userId: string) {
  const [row] = await db.select().from(s.calls).where(eq(s.calls.id, callId)).limit(1);
  if (!row) return null;
  if (row.callerId !== userId && row.calleeId !== userId) return null;
  return row;
}

export async function incomingCall(userId: string) {
  const [row] = await db
    .select({ call: s.calls, profile: s.profiles })
    .from(s.calls)
    .innerJoin(s.profiles, eq(s.profiles.userId, s.calls.callerId))
    .where(and(eq(s.calls.calleeId, userId), eq(s.calls.status, "ringing")))
    .orderBy(desc(s.calls.startedAt))
    .limit(1);
  if (!row) return null;
  // A ring older than 45 s is dead.
  if (Date.now() - new Date(row.call.startedAt).getTime() > 45_000) {
    await db.update(s.calls).set({ status: "missed", endedAt: new Date() }).where(eq(s.calls.id, row.call.id));
    return null;
  }
  return { ...row.call, caller: toChatUser(row.profile) };
}

export async function updateCallStatus(
  callId: string,
  userId: string,
  status: string,
  durationSec?: number | null,
) {
  const call = await getCall(callId, userId);
  if (!call) throw new Error("Call not found.");
  const patch: Partial<typeof s.calls.$inferInsert> = { status };
  if (status === "accepted") patch.answeredAt = new Date();
  if (["ended", "declined", "missed", "failed"].includes(status)) {
    patch.endedAt = new Date();
    if (durationSec != null) patch.durationSec = durationSec;
  }
  const [row] = await db.update(s.calls).set(patch).where(eq(s.calls.id, callId)).returning();
  return row;
}

export async function pushSignal(input: {
  callId: string;
  fromUserId: string;
  toUserId: string;
  kind: string;
  payload?: unknown;
}) {
  const call = await getCall(input.callId, input.fromUserId);
  if (!call) throw new Error("Call not found.");
  const [row] = await db
    .insert(s.callSignals)
    .values({
      callId: input.callId,
      fromUserId: input.fromUserId,
      toUserId: input.toUserId,
      kind: input.kind,
      payload: (input.payload ?? null) as never,
    })
    .returning();
  return row;
}

export async function pullSignals(callId: string, userId: string, afterId?: string | null) {
  const call = await getCall(callId, userId);
  if (!call) return [];
  const rows = await db
    .select()
    .from(s.callSignals)
    .where(and(eq(s.callSignals.callId, callId), eq(s.callSignals.toUserId, userId)))
    .orderBy(asc(s.callSignals.createdAt))
    .limit(200);
  if (!afterId) return rows;
  const idx = rows.findIndex((r) => r.id === afterId);
  return idx >= 0 ? rows.slice(idx + 1) : rows;
}

/** Persist a finished call as a message in the conversation so history shows it. */
export async function logCallMessage(callId: string, userId: string) {
  const call = await getCall(callId, userId);
  if (!call) return null;
  const [existing] = await db.select().from(s.messages).where(eq(s.messages.callId, callId)).limit(1);
  if (existing) return existing;
  const [msg] = await db
    .insert(s.messages)
    .values({
      conversationId: call.conversationId,
      senderId: call.callerId,
      type: "call",
      callId: call.id,
      body: null,
    })
    .returning();
  await db
    .update(s.conversations)
    .set({ lastMessageAt: new Date() })
    .where(eq(s.conversations.id, call.conversationId));
  return msg;
}

export async function callHistory(conversationId: string, userId: string) {
  if (!(await isParticipant(conversationId, userId))) return [];
  return db
    .select()
    .from(s.calls)
    .where(eq(s.calls.conversationId, conversationId))
    .orderBy(desc(s.calls.startedAt))
    .limit(30);
}

export { or };
