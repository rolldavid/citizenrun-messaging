import type { AnyColumn, SQL } from 'drizzle-orm';
import type { DiscussionRecord, DiscussionSubjectRef, RecordRoom } from '../subject.ts';
import type { Db, Tx } from './database.ts';

// What the store asks of the application it runs in. Each part works in the transaction it is given
// and takes no connection of its own: a second one would wait for the locks the first one holds.

/** What the servers tell each other when something changed: ids and numbers, and never a word. */
export type ServerNote =
  /** A room stands at the revision `v`. `g`: it is a group; `z`: what was read is out of date. */
  | { t: 'room'; r: string; v: number; g?: 1; z?: 1 }
  /** The person `u` was answered in the room `r`. */
  | { t: 'room_reply'; u: string; r: string; v: number }
  /** The person `u` is no longer in the room `r`. */
  | { t: 'room_out'; u: string; r: string }
  /** The message `m` of the conversation `c` is new to the person `u`, or was removed. */
  | { t: 'message'; u: string; c: string; m: string }
  /** The conversation `c` with the person `u` was read by the other one, up to the message `m`. */
  | { t: 'read'; u: string; c: string; m: string }
  /** A request in the conversation `c` came to the person `u`, or their own was accepted. */
  | { t: 'request'; u: string; c: string }
  /** What waits for the person `u` has changed. */
  | { t: 'unread'; u: string };

/** What the notifications are told, by ids alone. Whoever writes a notice looks at everything again. */
export type RoomNotice =
  | { event: 'discussion_added'; userId: string; roomId: string }
  | { event: 'room_reply'; messageId: string }
  | { event: 'group_active'; roomId: string };

/** The same about a conversation of two people. */
export type DirectNotice =
  /** It is active from now on, which happens once; `userId` is who did not make it so. */
  | { event: 'chat_started'; conversationId: string; userId: string }
  | { event: 'message'; messageId: string; recipientId: string };

/** What the application knows about the public records behind its discussions. */
export type Records = {
  /** The record each subject leads to now, by subjectKey. One that names nothing is left out. */
  readDiscussionRecords: (
    db: Db | Tx,
    subjects: readonly DiscussionSubjectRef[],
    now: Date,
  ) => Promise<ReadonlyMap<string, DiscussionRecord>>;
  /** Every id a record goes by, its own among them: an exit or a ban under one holds for all. */
  readRecordIds: (
    db: Db | Tx,
    records: readonly DiscussionSubjectRef[],
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  /** The rooms of each record, the one that stands for it first. */
  readRecordRooms: (
    db: Db | Tx,
    records: readonly DiscussionSubjectRef[],
  ) => Promise<ReadonlyMap<string, readonly RecordRoom[]>>;
  /** SQL: the id of the record that stands now for a person's; null when there is none. */
  standingPerson: (personId: SQL) => SQL;
};

/**
 * What still needs a text that would be cleared: a report that is open or was decided a short while
 * ago, or the order of a court. Each is a condition within the statement that clears, so that nothing
 * can come between the look and the change: an `exists (…)`, or something in parentheses. The argument
 * is the name of the row in that statement.
 */
export type Keeps = {
  /** SQL: a report on a message of a room, or the copy another report made of it, needs the message. */
  reportOnMessage: (message: SQL, now: Date) => SQL;
  /** SQL: a message of a room, or the whole room it is in, is kept for a court. */
  holdOnMessage: (message: SQL) => SQL;
  /** SQL: a report on a room needs it. */
  reportOnRoom: (room: SQL, now: Date) => SQL;
  /** SQL: a room is kept for a court. */
  holdOnRoom: (room: SQL) => SQL;
  /** SQL: a report in the conversation of a message between two people needs the message. */
  reportOnDirect: (message: SQL) => SQL;
  /**
   * SQL: a message between two people is kept for a court, from the time that is asked for: also while
   * no copy is made yet. Who asks for it holds the row of the conversation first.
   */
  holdOnDirect: (message: SQL) => SQL;
};

export type Host = {
  /** SQL: neither of the two has blocked the other; true when nobody is looking. */
  visibleTo: (viewerId: string | null, authorId: AnyColumn | SQL) => SQL;
  /** SQL: whether one person follows another one. */
  followsUser: (followerId: SQL, userId: SQL) => SQL;
  /**
   * The application lets the viewer write no further message into this active conversation before the
   * other one has answered.
   */
  awaitsReply: (
    tx: Tx,
    input: { viewerId: string; conversationId: string; otherId: string },
  ) => Promise<boolean>;
  /** SQL: whether messages can be sent at all now, as the database says it and not as remembered. */
  sendsOpen: SQL;
  records: Records;
  /** Of the people to be added without asking, those who may be now; null while none are. */
  mayFillNow: (
    tx: Tx,
    input: { subject: DiscussionSubjectRef; userIds: readonly string[] },
  ) => Promise<readonly string[] | null>;
  /** An id for a new row: a version 7 uuid, for the store counts what is new by them. */
  newId: () => string;
  /** Tells the other servers, once the transaction is committed and not before. */
  emit: (tx: Tx, note: ServerNote) => Promise<void>;
  /**
   * Tells the notifications: with `tx` only if it is committed, and with `throttle` at most once in so
   * many seconds for that key.
   */
  notify: (
    notice: RoomNotice | DirectNotice,
    options: { tx?: Tx; throttle?: { seconds: number; key: string } },
  ) => Promise<unknown>;
  /** Notes why a message is held: the list of words it hit, or the reason of a report. */
  flagMessage: (
    tx: Tx,
    input: { messageId: string; source: 'keyword' | 'reports'; label: string; now: Date },
  ) => Promise<void>;
  /** Marks what was reported or found about a message as answered: it was taken away. */
  settleFlags: (
    tx: Tx,
    input: { messageId: string; adminId: string | null; now: Date },
  ) => Promise<void>;
  /** Deletes what the checks said of messages that go for good. */
  dropFlags: (tx: Tx, messageIds: readonly string[]) => Promise<void>;
  keeps: Keeps;
  /** These people have read the room, each up to a place: the notices of answers to them are settled. */
  settleReplies: (
    db: Db,
    roomId: string,
    readers: ReadonlyMap<string, { position: number }>,
  ) => Promise<void>;
  /** The person has read the conversation: the notice that it began is settled. */
  settleNewChat: (tx: Tx, input: { userId: string; conversationId: string }) => Promise<void>;
  /** Takes back the notice of an invitation that waits no longer. */
  settleInvitation: (tx: Tx, input: { userId: string; invitationId: string }) => Promise<void>;
};
