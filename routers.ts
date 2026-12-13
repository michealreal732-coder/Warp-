// ── WARP tRPC API surface ────────────────────────────────────────────────────
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, publicProcedure, protectedProcedure } from "./_core/trpc";
import { authProvider, registerLocalUser, AuthError, EmailTakenError } from "./_core/auth";
import {
  storageCommit,
  storageDeleteOwned,
  storageListByOwner,
  storagePutUrl,
  StorageError,
} from "./_core/storage";
import * as q from "./db";
import * as chat from "./chat";
import * as bugs from "./bugs";
import { registerErrorBoardJob } from "./jobs";
import { beginUpload, putChunk, finishUpload, abortUpload, sanitizeBasename } from "./upload";

const authRouter = router({
  me: publicProcedure.query(({ ctx }) => ctx.user),

  signup: publicProcedure
    .input(
      z.object({
        email: z.email(),
        password: z.string().min(8).max(200),
        name: z.string().max(80).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const user = await registerLocalUser(input.email, input.password, input.name);
        await authProvider().login(ctx.c, input.email, input.password);
        await q.ensureProfile(user.id, user.email, user.name);
        return user;
      } catch (e: unknown) {
        if (e instanceof EmailTakenError) throw new TRPCError({ code: "CONFLICT", message: e.message });
        throw e;
      }
    }),

  login: publicProcedure
    .input(z.object({ email: z.email(), password: z.string().max(200) }))
    .mutation(async ({ ctx, input }) => {
      try {
        const user = await authProvider().login(ctx.c, input.email, input.password);
        await q.ensureProfile(user.id, user.email, user.name);
        return user;
      } catch (e) {
        if (e instanceof AuthError) throw new TRPCError({ code: "UNAUTHORIZED", message: e.message });
        throw e;
      }
    }),

  logout: publicProcedure.mutation(async ({ ctx }) => {
    await authProvider().logout(ctx.c);
    return { ok: true };
  }),

  changePassword: protectedProcedure
    .input(z.object({ current: z.string().max(200), next: z.string().min(8).max(200) }))
    .mutation(async ({ ctx, input }) => {
      // Re-authenticate with the current password before changing it.
      try {
        await authProvider().login(ctx.c, ctx.user.email, input.current);
      } catch {
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Your current password is incorrect." });
      }
      const { hash } = await import("bcryptjs");
      const { db } = await import("./_core/db");
      const { users } = await import("../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      await db
        .update(users)
        .set({ passwordHash: await hash(input.next, 10) })
        .where(eq(users.id, ctx.user.id));
      return { ok: true };
    }),
});

// ── profiles ────────────────────────────────────────────────────────────────
const profileRouter = router({
  me: protectedProcedure.query(async ({ ctx }) => {
    const p = await q.ensureProfile(ctx.user.id, ctx.user.email, ctx.user.name);
    const stats = await q.userStats(ctx.user.id);
    return { profile: p, stats, email: ctx.user.email };
  }),

  byUsername: protectedProcedure
    .input(z.object({ username: z.string().min(1).max(40) }))
    .query(async ({ ctx, input }) => {
      const p = await q.getProfileByUsername(input.username);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "No such profile." });
      const stats = await q.userStats(p.userId);
      const followedByMe = await q.isFollowing(ctx.user.id, p.userId);
      const isMe = p.userId === ctx.user.id;
      const canSee = !p.isPrivate || followedByMe || isMe;
      return {
        profile: {
          userId: p.userId,
          username: p.username,
          displayName: p.displayName,
          bio: p.bio,
          website: p.website,
          avatarUrl: p.avatarUrl,
          coverUrl: p.coverUrl,
          isPrivate: p.isPrivate,
        },
        stats,
        followedByMe,
        isMe,
        canSee,
      };
    }),

  update: protectedProcedure
    .input(
      z.object({
        username: z
          .string()
          .min(3)
          .max(24)
          .regex(/^[a-z0-9._]+$/, "Use lowercase letters, numbers, dots and underscores only.")
          .optional(),
        displayName: z.string().min(1).max(60).optional(),
        bio: z.string().max(300).nullable().optional(),
        website: z.string().max(200).nullable().optional(),
        avatarUrl: z.string().max(500).nullable().optional(),
        coverUrl: z.string().max(500).nullable().optional(),
        isPrivate: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        const row = await q.updateProfile(ctx.user.id, input);
        if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Profile not found." });
        return row;
      } catch (e) {
        const { isUniqueViolation } = await import("./_core/db");
        if (isUniqueViolation(e)) {
          throw new TRPCError({ code: "CONFLICT", message: "That username is already taken." });
        }
        throw e;
      }
    }),

  followers: protectedProcedure
    .input(z.object({ username: z.string().min(1).max(40) }))
    .query(async ({ ctx, input }) => {
      const p = await q.getProfileByUsername(input.username);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "No such profile." });
      return q.listFollowers(p.userId, ctx.user.id);
    }),

  following: protectedProcedure
    .input(z.object({ username: z.string().min(1).max(40) }))
    .query(async ({ ctx, input }) => {
      const p = await q.getProfileByUsername(input.username);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "No such profile." });
      return q.listFollowing(p.userId, ctx.user.id);
    }),

  follow: protectedProcedure
    .input(z.object({ userId: z.uuid() }))
    .mutation(({ ctx, input }) => q.follow(ctx.user.id, input.userId)),

  unfollow: protectedProcedure
    .input(z.object({ userId: z.uuid() }))
    .mutation(({ ctx, input }) => q.unfollow(ctx.user.id, input.userId)),

  suggested: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(20).default(6) }))
    .query(({ ctx, input }) => q.suggestedUsers(ctx.user.id, input.limit)),

  block: protectedProcedure
    .input(z.object({ userId: z.uuid() }))
    .mutation(({ ctx, input }) => q.blockUser(ctx.user.id, input.userId)),

  unblock: protectedProcedure
    .input(z.object({ userId: z.uuid() }))
    .mutation(({ ctx, input }) => q.unblockUser(ctx.user.id, input.userId)),

  blocked: protectedProcedure.query(({ ctx }) => q.listBlocked(ctx.user.id)),
});

// ── posts ───────────────────────────────────────────────────────────────────
const mediaInput = z.object({
  type: z.enum(["image", "video"]),
  url: z.string().min(1).max(600),
  width: z.number().int().nullable().optional(),
  height: z.number().int().nullable().optional(),
  duration: z.number().int().nullable().optional(),
});

const postRouter = router({
  feed: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(30).default(10), offset: z.number().int().min(0).default(0) }))
    .query(({ ctx, input }) => q.listFeed(ctx.user.id, input.limit, input.offset)),

  byId: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const post = await q.getPost(input.id, ctx.user.id);
      if (!post) throw new TRPCError({ code: "NOT_FOUND", message: "Post not found." });
      return post;
    }),

  byUser: protectedProcedure
    .input(z.object({ username: z.string().min(1).max(40) }))
    .query(async ({ ctx, input }) => {
      const p = await q.getProfileByUsername(input.username);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "No such profile." });
      const isMe = p.userId === ctx.user.id;
      const followed = await q.isFollowing(ctx.user.id, p.userId);
      if (p.isPrivate && !isMe && !followed) return [];
      return q.listUserPosts(p.userId, ctx.user.id, isMe);
    }),

  create: protectedProcedure
    .input(
      z.object({
        caption: z.string().max(2200).nullable().optional(),
        location: z.string().max(120).nullable().optional(),
        audience: z.enum(["public", "followers"]).default("public"),
        isDraft: z.boolean().default(false),
        media: z.array(mediaInput).max(10).default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (!input.isDraft && input.media.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Add at least one photo or video." });
      }
      return q.createPost({ authorId: ctx.user.id, ...input });
    }),

  update: protectedProcedure
    .input(
      z.object({
        id: z.uuid(),
        caption: z.string().max(2200).nullable().optional(),
        location: z.string().max(120).nullable().optional(),
        audience: z.enum(["public", "followers"]).optional(),
        isDraft: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...patch } = input;
      const row = await q.updatePost(id, ctx.user.id, patch);
      if (!row) throw new TRPCError({ code: "FORBIDDEN", message: "You can only edit your own posts." });
      return row;
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await q.deletePost(input.id, ctx.user.id);
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: "You can only delete your own posts." });
      return res;
    }),

  like: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => q.toggleLike(ctx.user.id, "post", input.id)),

  save: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => q.toggleSave(ctx.user.id, "post", input.id)),

  comments: protectedProcedure
    .input(z.object({ postId: z.uuid() }))
    .query(({ input }) => q.listComments({ postId: input.postId })),

  comment: protectedProcedure
    .input(z.object({ postId: z.uuid(), body: z.string().min(1).max(1000), parentId: z.uuid().nullable().optional() }))
    .mutation(({ ctx, input }) =>
      q.addComment({ postId: input.postId, authorId: ctx.user.id, body: input.body, parentId: input.parentId }),
    ),

  deleteComment: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await q.deleteComment(input.id, ctx.user.id);
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: "You can only delete your own comments." });
      return res;
    }),

  saved: protectedProcedure.query(({ ctx }) => q.listSaved(ctx.user.id)),
});

// ── reels ───────────────────────────────────────────────────────────────────
const reelRouter = router({
  discover: protectedProcedure
    .input(z.object({ limit: z.number().int().min(1).max(12).default(6) }))
    .query(({ ctx, input }) => q.discoverReels(ctx.user.id, input.limit)),

  viewed: protectedProcedure
    .input(z.object({ reelId: z.uuid() }))
    .mutation(({ ctx, input }) => q.markReelViewed(ctx.user.id, input.reelId)),

  byId: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const reel = await q.getReel(input.id, ctx.user.id);
      if (!reel) throw new TRPCError({ code: "NOT_FOUND", message: "Reel not found." });
      return reel;
    }),

  byUser: protectedProcedure
    .input(z.object({ username: z.string().min(1).max(40) }))
    .query(async ({ ctx, input }) => {
      const p = await q.getProfileByUsername(input.username);
      if (!p) throw new TRPCError({ code: "NOT_FOUND", message: "No such profile." });
      return q.listUserReels(p.userId, ctx.user.id);
    }),

  create: protectedProcedure
    .input(
      z.object({
        videoUrl: z.string().min(1).max(600),
        coverUrl: z.string().max(600).nullable().optional(),
        caption: z.string().max(2200).nullable().optional(),
        hashtags: z.string().max(400).nullable().optional(),
        duration: z.number().int().min(0).max(600).nullable().optional(),
        audience: z.enum(["public", "followers"]).default("public"),
        status: z.enum(["draft", "published"]).default("published"),
      }),
    )
    .mutation(({ ctx, input }) => q.createReel({ authorId: ctx.user.id, ...input })),

  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await q.deleteReel(input.id, ctx.user.id);
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: "You can only delete your own reels." });
      return res;
    }),

  like: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => q.toggleLike(ctx.user.id, "reel", input.id)),

  save: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => q.toggleSave(ctx.user.id, "reel", input.id)),

  comments: protectedProcedure
    .input(z.object({ reelId: z.uuid() }))
    .query(({ input }) => q.listComments({ reelId: input.reelId })),

  comment: protectedProcedure
    .input(z.object({ reelId: z.uuid(), body: z.string().min(1).max(1000), parentId: z.uuid().nullable().optional() }))
    .mutation(({ ctx, input }) =>
      q.addComment({ reelId: input.reelId, authorId: ctx.user.id, body: input.body, parentId: input.parentId }),
    ),
});

// ── explore / search ────────────────────────────────────────────────────────
const exploreRouter = router({
  content: protectedProcedure.query(({ ctx }) => q.exploreContent(ctx.user.id)),
  search: protectedProcedure
    .input(z.object({ term: z.string().min(1).max(80) }))
    .query(({ ctx, input }) => q.searchAll(ctx.user.id, input.term)),
  trending: protectedProcedure.query(() => q.trendingHashtags(10)),
  stories: protectedProcedure.query(({ ctx }) => q.storiesFor(ctx.user.id)),
});

// ── notifications ───────────────────────────────────────────────────────────
const notificationRouter = router({
  list: protectedProcedure.query(({ ctx }) => q.listNotifications(ctx.user.id)),
  unread: protectedProcedure.query(({ ctx }) => q.unreadNotificationCount(ctx.user.id)),
  markRead: protectedProcedure.mutation(({ ctx }) => q.markNotificationsRead(ctx.user.id)),
});

// ── settings ────────────────────────────────────────────────────────────────
const settingsRouter = router({
  get: protectedProcedure.query(({ ctx }) => q.getSettings(ctx.user.id)),
  update: protectedProcedure
    .input(
      z.object({
        notifyFollows: z.boolean().optional(),
        notifyLikes: z.boolean().optional(),
        notifyComments: z.boolean().optional(),
        notifyMessages: z.boolean().optional(),
        messagePrivacy: z.enum(["everyone", "followers"]).optional(),
        showActivity: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) => q.updateSettings(ctx.user.id, input)),
});

// ── chat ────────────────────────────────────────────────────────────────────
const chatRouter = router({
  conversations: protectedProcedure.query(({ ctx }) => chat.listConversations(ctx.user.id)),

  open: protectedProcedure
    .input(z.object({ peerId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await chat.openConversation(ctx.user.id, input.peerId);
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  conversation: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const conv = await chat.getConversation(input.id, ctx.user.id);
      if (!conv) throw new TRPCError({ code: "FORBIDDEN", message: "You are not part of this conversation." });
      return conv;
    }),

  messages: protectedProcedure
    .input(z.object({ id: z.uuid(), limit: z.number().int().min(1).max(200).default(80) }))
    .query(({ ctx, input }) => chat.listMessages(input.id, ctx.user.id, input.limit)),

  send: protectedProcedure
    .input(
      z.object({
        conversationId: z.uuid(),
        body: z.string().max(4000).nullable().optional(),
        type: z.enum(["text", "image", "video", "document", "voice"]).default("text"),
        replyToId: z.uuid().nullable().optional(),
        forwardedFromId: z.uuid().nullable().optional(),
        attachments: z
          .array(
            z.object({
              url: z.string().min(1).max(600),
              mime: z.string().max(120).nullable().optional(),
              name: z.string().max(200).nullable().optional(),
              size: z.number().int().nullable().optional(),
              duration: z.number().int().nullable().optional(),
              width: z.number().int().nullable().optional(),
              height: z.number().int().nullable().optional(),
            }),
          )
          .max(6)
          .default([]),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await chat.sendMessage({ ...input, senderId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "FORBIDDEN", message: (e as Error).message });
      }
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await chat.deleteMessage(input.id, ctx.user.id);
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: "You can only delete your own messages." });
      return res;
    }),

  markRead: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(({ ctx, input }) => chat.markConversationRead(input.id, ctx.user.id)),

  unreadTotal: protectedProcedure.query(({ ctx }) => chat.totalUnread(ctx.user.id)),

  // ── calls ──
  startCall: protectedProcedure
    .input(z.object({ conversationId: z.uuid(), calleeId: z.uuid(), kind: z.enum(["voice", "video"]) }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await chat.startCall({ ...input, callerId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  callInfo: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const call = await chat.getCall(input.id, ctx.user.id);
      if (!call) throw new TRPCError({ code: "NOT_FOUND", message: "Call not found." });
      return call;
    }),

  incoming: protectedProcedure.query(({ ctx }) => chat.incomingCall(ctx.user.id)),

  callStatus: protectedProcedure
    .input(z.object({ id: z.uuid(), status: z.enum(["accepted", "declined", "ended", "missed", "failed"]), durationSec: z.number().int().min(0).max(86400).nullable().optional() }))
    .mutation(async ({ ctx, input }) => {
      try {
        const row = await chat.updateCallStatus(input.id, ctx.user.id, input.status, input.durationSec ?? null);
        if (["ended", "declined", "missed", "failed"].includes(input.status)) {
          await chat.logCallMessage(input.id, ctx.user.id);
        }
        return row;
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  signal: protectedProcedure
    .input(
      z.object({
        callId: z.uuid(),
        toUserId: z.uuid(),
        kind: z.enum(["offer", "answer", "ice", "hangup", "accept", "decline"]),
        payload: z.unknown().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await chat.pushSignal({ ...input, fromUserId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  signals: protectedProcedure
    .input(z.object({ callId: z.uuid(), afterId: z.uuid().nullable().optional() }))
    .query(({ ctx, input }) => chat.pullSignals(input.callId, ctx.user.id, input.afterId)),

  callHistory: protectedProcedure
    .input(z.object({ conversationId: z.uuid() }))
    .query(({ ctx, input }) => chat.callHistory(input.conversationId, ctx.user.id)),
});

// ── video drafts ────────────────────────────────────────────────────────────
const draftRouter = router({
  list: protectedProcedure.query(({ ctx }) => q.listDrafts(ctx.user.id)),
  get: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .query(async ({ ctx, input }) => {
      const row = await q.getDraft(input.id, ctx.user.id);
      if (!row) throw new TRPCError({ code: "NOT_FOUND", message: "Draft not found." });
      return row;
    }),
  save: protectedProcedure
    .input(
      z.object({
        id: z.uuid().nullable().optional(),
        title: z.string().max(120).nullable().optional(),
        projectJson: z.record(z.string(), z.unknown()),
        coverUrl: z.string().max(600).nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) => q.saveDraft({ ...input, userId: ctx.user.id })),
  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await q.deleteDraft(input.id, ctx.user.id);
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: "Draft not found." });
      return res;
    }),
});

// ── files ───────────────────────────────────────────────────────────────────
export { sanitizeBasename } from "./upload";

const filesRouter = router({
  /**
   * Chunked upload proxy (see server/upload.ts).
   *
   * The storage bucket has no CORS policy, so a browser cannot PUT to a signed
   * URL directly, and the tRPC body cap is 128 KB — so the client sends the
   * file in chunks under that cap. A failure at any step throws, and the client
   * never reports a successful upload that did not land.
   */
  begin: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(200),
        contentType: z.string().min(1).max(120),
        total: z.number().int().min(1).max(2000),
      }),
    )
    .mutation(({ ctx, input }) => {
      try {
        return beginUpload({ ...input, userId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  chunk: protectedProcedure
    .input(
      z.object({
        uploadId: z.uuid(),
        index: z.number().int().min(0).max(2000),
        data: z.string().min(1),
      }),
    )
    .mutation(({ ctx, input }) => {
      try {
        return putChunk({ ...input, userId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  finish: protectedProcedure
    .input(z.object({ uploadId: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await finishUpload({ ...input, userId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  abort: protectedProcedure
    .input(z.object({ uploadId: z.uuid() }))
    .mutation(({ ctx, input }) => abortUpload(ctx.user.id, input.uploadId)),

  uploadUrl: protectedProcedure
    .input(z.object({ name: z.string().min(1).max(200), contentType: z.string().min(1).max(120) }))
    .mutation(async ({ ctx, input }) => {
      const key = `${crypto.randomUUID()}-${sanitizeBasename(input.name)}`;
      try {
        const { uploadUrl, publicPath } = await storagePutUrl(key, input.contentType, {
          ownerId: ctx.user.id,
        });
        return { key, uploadUrl, publicPath };
      } catch (e) {
        if (e instanceof StorageError && e.code === "failed") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "That file type is not accepted. Allowed: png, jpeg, gif, webp, avif, pdf, txt, csv, json, mp3, wav, mp4, webm.",
          });
        }
        throw e;
      }
    }),

  /**
   * Server-side upload proxy.
   *
   * The storage bucket has no CORS policy, so a browser cannot PUT to a signed
   * URL directly. The bytes come here as base64, the server PUTs them to the
   * signed URL, then commits the file. A failure at any step throws — the client
   * never reports a successful upload that did not land.
   */
  upload: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(200),
        contentType: z.string().min(1).max(120),
        data: z.string().min(1),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const bytes = Buffer.from(input.data, "base64");
      if (bytes.length === 0) throw new TRPCError({ code: "BAD_REQUEST", message: "Empty file." });
      if (bytes.length > 60 * 1024 * 1024) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "File is larger than 60 MB." });
      }

      const key = `${crypto.randomUUID()}-${sanitizeBasename(input.name)}`;
      let uploadUrl: string;
      try {
        ({ uploadUrl } = await storagePutUrl(key, input.contentType, { ownerId: ctx.user.id }));
      } catch (e) {
        if (e instanceof StorageError && e.code === "failed") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "That file type is not accepted. Allowed: png, jpeg, gif, webp, avif, pdf, txt, csv, json, mp3, wav, mp4, webm.",
          });
        }
        throw e;
      }

      const put = await fetch(uploadUrl, {
        method: "PUT",
        headers: { "content-type": input.contentType },
        body: bytes,
        signal: AbortSignal.timeout(120_000),
      });
      if (!put.ok) {
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: `Storage rejected the upload (HTTP ${put.status}). The file was not saved.`,
        });
      }

      const record = await storageCommit(key, { ownerId: ctx.user.id, name: input.name });
      return {
        key,
        url: `/app-storage/${key}`,
        name: input.name,
        size: Number(record.size ?? bytes.length),
        contentType: record.contentType ?? input.contentType,
      };
    }),

  commit: protectedProcedure
    .input(z.object({ key: z.string().min(1).max(400), name: z.string().min(1).max(200) }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await storageCommit(input.key, { ownerId: ctx.user.id, name: input.name });
      } catch (e) {
        if (e instanceof StorageError && e.code === "not_found") {
          throw new TRPCError({ code: "NOT_FOUND", message: "Upload not found — did the upload finish?" });
        }
        if (e instanceof StorageError && e.code === "forbidden") {
          throw new TRPCError({ code: "FORBIDDEN", message: "That key belongs to another user." });
        }
        throw e;
      }
    }),

  list: protectedProcedure.query(({ ctx }) => storageListByOwner(ctx.user.id)),

  remove: protectedProcedure
    .input(z.object({ key: z.string().min(1).max(400) }))
    .mutation(async ({ ctx, input }) => {
      try {
        return await storageDeleteOwned(ctx.user.id, input.key);
      } catch (e) {
        if (e instanceof StorageError && e.code === "forbidden") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Malformed key." });
        }
        throw e;
      }
    }),
});

// ── Community Error Board ────────────────────────────────────────────────────
const bugRouter = router({
  /** Live board. Runs the server-side weekly-reset safety net first. */
  list: protectedProcedure.query(async ({ ctx }) => {
    await bugs.ensureFreshBoard();
    const [reports, schedule, counts, admin] = await Promise.all([
      bugs.listReports(ctx.user.id, { archived: false }),
      bugs.boardSchedule(),
      bugs.boardCounts(),
      bugs.isAdmin(ctx.user.id),
    ]);
    return { reports, schedule, counts, isAdmin: admin };
  }),

  /** Archived reports — administrators only. */
  archive: protectedProcedure.query(async ({ ctx }) => {
    if (!(await bugs.isAdmin(ctx.user.id))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only administrators can read the archive." });
    }
    return bugs.listReports(ctx.user.id, { archived: true });
  }),

  create: protectedProcedure
    .input(
      z.object({
        title: z.string().trim().min(3).max(160),
        description: z.string().trim().min(5).max(4000),
        screenshotUrl: z.string().max(600).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      try {
        return await bugs.createReport({ ...input, userId: ctx.user.id });
      } catch (e) {
        throw new TRPCError({ code: "BAD_REQUEST", message: (e as Error).message });
      }
    }),

  remove: protectedProcedure
    .input(z.object({ id: z.uuid() }))
    .mutation(async ({ ctx, input }) => {
      const res = await bugs.deleteReport(input.id, { id: ctx.user.id, role: ctx.user.role });
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: res.reason ?? "Could not delete that report." });
      return res;
    }),

  setStatus: protectedProcedure
    .input(z.object({ id: z.uuid(), status: z.enum(["open", "in_progress", "fixed"]) }))
    .mutation(async ({ ctx, input }) => {
      const res = await bugs.setReportStatus(input.id, input.status, { id: ctx.user.id, role: ctx.user.role });
      if (!res.ok) throw new TRPCError({ code: "FORBIDDEN", message: res.reason ?? "Could not update that report." });
      return res;
    }),

  /** Run the weekly archive now. Administrators only. */
  runReset: protectedProcedure.mutation(async ({ ctx }) => {
    if (!(await bugs.isAdmin(ctx.user.id))) {
      throw new TRPCError({ code: "FORBIDDEN", message: "Only administrators can reset the board." });
    }
    return bugs.runWeeklyReset();
  }),
});

// Register the platform-signed weekly Error Board reset job. routers.ts is
// imported by the server entrypoint, so this runs once at boot.
registerErrorBoardJob();

export const appRouter = router({
  auth: authRouter,
  bug: bugRouter,
  profile: profileRouter,
  post: postRouter,
  reel: reelRouter,
  explore: exploreRouter,
  notification: notificationRouter,
  settings: settingsRouter,
  chat: chatRouter,
  draft: draftRouter,
  files: filesRouter,
});

export type AppRouter = typeof appRouter;