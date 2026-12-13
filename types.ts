export type AuthorDTO = {
  userId: string;
  username: string;
  displayName: string;
  avatarUrl: string | null;
  isPrivate: boolean;
};

export type MediaDTO = {
  id: string;
  type: string;
  url: string;
  width: number | null;
  height: number | null;
  duration: number | null;
};

export type PostDTO = {
  id: string;
  caption: string | null;
  location: string | null;
  audience: string;
  isDraft: boolean;
  createdAt: string | Date;
  author: AuthorDTO;
  media: MediaDTO[];
  likeCount: number;
  commentCount: number;
  liked: boolean;
  saved: boolean;
};

export type ReelDTO = {
  id: string;
  videoUrl: string;
  coverUrl: string | null;
  caption: string | null;
  hashtags: string | null;
  duration: number | null;
  createdAt: string | Date;
  author: AuthorDTO;
  likeCount: number;
  commentCount: number;
  liked: boolean;
  saved: boolean;
};

export type CommentDTO = {
  id: string;
  body: string;
  createdAt: string | Date;
  parentId: string | null;
  author: AuthorDTO;
  replies: CommentDTO[];
};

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
  deletedAt: string | Date | null;
  createdAt: string | Date;
  attachments: AttachmentDTO[];
  replyTo: { id: string; body: string | null; type: string; senderName: string } | null;
  call: { kind: string; status: string; durationSec: number | null } | null;
};

export type ConversationDTO = {
  id: string;
  isGroup: boolean;
  title: string | null;
  lastMessageAt: string | Date;
  peer: ChatUser | null;
  participants: ChatUser[];
  lastMessage: { body: string | null; type: string; senderId: string; createdAt: string | Date } | null;
  unreadCount: number;
  lastReadAt: string | Date | null;
  peerLastReadAt: string | Date | null;
};

export type ProfileDTO = {
  userId: string;
  username: string;
  displayName: string;
  bio: string | null;
  website: string | null;
  avatarUrl: string | null;
  coverUrl: string | null;
  isPrivate: boolean;
};
