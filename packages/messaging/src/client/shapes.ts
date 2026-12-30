import type { ChatKind, ChatPreview } from '../schemas/chats.ts';
import type { AttachmentKind, ChatAttachment } from '../schemas/attachments.ts';

// What a client reads, as the answers say it. How the application shows an account (`Person`) and a
// public record or a post (`Shared`) is its own, and nothing here looks into either.

/** The message an answer belongs to. Everything but its id is null when the viewer may not see it. */
export type RoomReply<Person> = {
  messageId: string;
  position: number | null;
  author: Person | null;
  /** The first words of its text; null when it has none. */
  text: string | null;
  /** What it carries beside its text. */
  attachment: AttachmentKind | null;
};

/** A message of a room as the viewer sees it. */
export type RoomMessage<Person, Shared> = {
  id: string;
  /** Null until it has its place in the room: only its author sees such a one. */
  position: number | null;
  /** The key it was sent with, for its author only. */
  sendKey: string | null;
  /** Null for a removed message and for a deleted account. */
  author: Person | null;
  own: boolean;
  sentAt: string;
  /** `processing`, `held` and `blocked` are told to its author only. */
  status: 'processing' | 'sent' | 'held' | 'blocked' | 'removed';
  body: string | null;
  replyTo: RoomReply<Person> | null;
  attachment: ChatAttachment | null;
  shared: Shared | null;
  canRemove: boolean;
};

/** A part of a room, by rising position. */
export type RoomPage<Person, Shared> = {
  messages: RoomMessage<Person, Shared>[];
  /** The viewer's own that have no place yet. */
  pending: RoomMessage<Person, Shared>[];
  hasBefore: boolean;
  hasAfter: boolean;
  revision: number;
};

/** What has changed in a room since a revision. */
export type RoomChanges<Person, Shared> = {
  changed: RoomMessage<Person, Shared>[];
  /** Those the viewer may not see any more. */
  removedIds: string[];
  revision: number;
  more: boolean;
  /** Too much has changed: the room is read again. */
  reset: boolean;
};

/** What the list of chats relies on of a row. */
export type ChatRow = {
  kind: ChatKind;
  id: string;
  title: string;
  activityAt: string;
  preview: ChatPreview | null;
  unread: boolean;
  muted: boolean;
};

export type ChatsPage<Row extends ChatRow> = {
  threads: Row[];
  nextCursor: string | null;
  asOf: string;
  addedByFollowsAt: string | null;
  joinsOpen: boolean;
  refreshSeconds: number;
};
