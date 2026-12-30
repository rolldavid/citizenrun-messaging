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
  /** What waits for the person `u` has changed. */
  | { t: 'unread'; u: string };

/** What the notifications are told, by ids alone. Whoever writes a notice looks at everything again. */
export type RoomNotice =
  | { event: 'discussion_added'; userId: string; roomId: string }
  | { event: 'room_reply'; messageId: string }
  | { event: 'group_active'; roomId: string };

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

export type Host = {
  /** SQL: neither of the two has blocked the other; true when nobody is looking. */
  visibleTo: (viewerId: string | null, authorId: AnyColumn | SQL) => SQL;
  /** SQL: whether messages can be sent at all now, as the database says it and not as remembered. */
  sendsOpen: SQL;
  records: Records;
  /** Of the people to be added without asking, those who may be now; null while none are. */
  mayFillNow: (
    tx: Tx,
    input: { subject: DiscussionSubjectRef; userIds: readonly string[] },
  ) => Promise<readonly string[] | null>;
  /** An id for a new row, in the application's own form. */
  newId: () => string;
  /** Tells the other servers, once the transaction is committed and not before. */
  emit: (tx: Tx, note: ServerNote) => Promise<void>;
  /**
   * Tells the notifications: with `tx` only if it is committed, and with `throttle` at most once in so
   * many seconds for that key.
   */
  notify: (
    notice: RoomNotice,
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
  /** These people have read the room, each up to a place: the notices of answers to them are settled. */
  settleReplies: (
    db: Db,
    roomId: string,
    readers: ReadonlyMap<string, { position: number }>,
  ) => Promise<void>;
  /** Takes back the notice of an invitation that waits no longer. */
  settleInvitation: (tx: Tx, input: { userId: string; invitationId: string }) => Promise<void>;
};
