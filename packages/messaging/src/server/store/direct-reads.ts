import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { UNREAD_COUNT_CAP } from '../../messages/constants.ts';
import type { DmPolicy } from '../../schemas/dm-policy.ts';
import type { UnreadMessageCounts } from '../../schemas/messages.ts';
import { ConcurrentRepeatError } from '../direct.ts';
import type { StartCounts } from '../direct.ts';
import { uuidFloor } from '../ids.ts';
import type { Db, Tx } from './database.ts';
import type { Host } from './host.ts';
import { microInstant as instantText } from './sql.ts';
import { conversations, users } from './tables.ts';
import { visibility } from './visible.ts';

// What is read of conversations between two people: ids, counts, states and times, and no word of what
// they wrote.

const DAY_MS = 24 * 60 * 60 * 1000;

const c = alias(conversations, 'c');
const o = alias(users, 'o');

/** A conversation with the viewer's member row and the other member, as the common load reads it. */
export type ConversationRow = {
  id: string;
  userA: string;
  userB: string;
  status: 'request' | 'active' | 'declined';
  requestedBy: string;
  declinedAt: Date | null;
  lastMessageAt: Date | null;
  lastMessageId: string | null;
  lastSenderId: string | null;
  createdAt: Date;
  viewer: {
    userId: string;
    lastReadId: string | null;
    muted: boolean;
    clearedAt: Date | null;
    /** c.last_message_at > the viewer's cleared_at, compared in SQL. */
    lastMessageAfterCleared: boolean;
  };
  other: {
    userId: string;
    status: 'active' | 'suspended' | 'deleting';
    lastReadId: string | null;
    clearedAt: Date | null;
    dmPolicy: DmPolicy;
    followsViewer: boolean;
  };
};

type ConversationDbRow = {
  id: string;
  userA: string;
  userB: string;
  status: ConversationRow['status'];
  requestedBy: string;
  declinedAt: string | null;
  lastMessageAt: string | null;
  lastMessageId: string | null;
  lastSenderId: string | null;
  createdAt: string;
  vLastReadId: string | null;
  vMuted: boolean;
  vClearedAt: string | null;
  vLastAfterCleared: boolean;
  oId: string;
  oStatus: ConversationRow['other']['status'];
  oDmPolicy: DmPolicy;
  oLastReadId: string | null;
  oClearedAt: string | null;
  oFollowsViewer: boolean;
};

function dateOrNull(value: string | null): Date | null {
  return value === null ? null : new Date(value);
}

/**
 * A cleared_at as a Date, rounded up to the next millisecond when it has microseconds. A Date holds
 * milliseconds only, and a thread read with a truncated time would show a message created at the
 * cleared instant itself (the reset of a declined request clears to the newest message's time).
 */
function clearedDate(value: string | null): Date | null {
  const date = dateOrNull(value);
  if (value === null || date === null) {
    return null;
  }
  const micros = value.slice(-4, -1);
  return micros === '000' ? date : new Date(date.getTime() + 1);
}

function conversationRowOf(viewerId: string, row: ConversationDbRow): ConversationRow {
  const createdAt = dateOrNull(row.createdAt);
  if (createdAt === null) {
    throw new Error('A conversation row has no created_at.');
  }
  return {
    id: row.id,
    userA: row.userA,
    userB: row.userB,
    status: row.status,
    requestedBy: row.requestedBy,
    declinedAt: dateOrNull(row.declinedAt),
    lastMessageAt: dateOrNull(row.lastMessageAt),
    lastMessageId: row.lastMessageId,
    lastSenderId: row.lastSenderId,
    createdAt,
    viewer: {
      userId: viewerId,
      lastReadId: row.vLastReadId,
      muted: row.vMuted,
      clearedAt: clearedDate(row.vClearedAt),
      lastMessageAfterCleared: row.vLastAfterCleared,
    },
    other: {
      userId: row.oId,
      status: row.oStatus,
      lastReadId: row.oLastReadId,
      clearedAt: clearedDate(row.oClearedAt),
      dmPolicy: row.oDmPolicy,
      followsViewer: row.oFollowsViewer,
    },
  };
}

export type LastMessageFact = {
  id: string;
  senderId: string;
  status: 'processing' | 'sent' | 'hidden' | 'blocked';
  hasMedia: boolean;
  /** A video or a file; a photo is not in it. */
  attachment: 'video' | 'file' | null;
  sharedType: 'post' | 'office' | 'person' | 'user' | null;
  removed: boolean;
};

/** Where a page of the list ends: `t` is last_message_at as microsecond ISO text read from SQL, `i` the id. */
export type ConversationCursor = { t: string; i: string };

/**
 * The requester's messages since the request start, for each request or declined conversation
 * among `conversationIds` (0 when none). Every status counts, removed messages included.
 */
export async function requestCounts(
  db: Db | Tx,
  conversationIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (conversationIds.length === 0) {
    return counts;
  }
  // index: messages_thread
  const rows = await db.execute<{ id: string; n: number }>(
    sql`select c.id, count(m.id)::int as n
        from conversations c
        join conversation_members rm on rm.conversation_id = c.id and rm.user_id <> c.requested_by
        left join messages m on m.conversation_id = c.id and m.sender_id = c.requested_by
                            and m.created_at > coalesce(rm.cleared_at, '-infinity'::timestamptz)
        where c.id = any(${sql.param([...conversationIds])}::uuid[])
          and c.status in ('request', 'declined')
        group by c.id`,
    'objects',
  );
  for (const row of rows) {
    counts.set(row.id, row.n);
  }
  return counts;
}

/** Conversations the viewer started and their hidden or blocked messages in the last 24 hours, with the times Retry-After needs. */
export async function startCounts(
  db: Db | Tx,
  args: { viewerId: string; now: Date },
): Promise<StartCounts> {
  const floor = uuidFloor(new Date(args.now.getTime() - DAY_MS));
  const v = sql`${args.viewerId}::uuid`;
  // index: conversations_requested_by
  const [started] = await db.execute<{ n: number; oldest: string | null }>(
    sql`select count(*)::int as n,
               to_char(min(created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as oldest
        from conversations where requested_by = ${v} and id >= ${floor}::uuid`,
    'objects',
  );
  // index: messages_sender
  const [flagged] = await db.execute<{ n: number; thirdNewest: string | null }>(
    sql`select count(*)::int as n,
               to_char((array_agg(created_at order by created_at desc, id desc))[3]
                         at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "thirdNewest"
        from messages
        where sender_id = ${v} and id >= ${floor}::uuid and status in ('hidden', 'blocked')`,
    'objects',
  );
  return {
    conversationsStartedLast24h: started?.n ?? 0,
    oldestStartedAt: dateOrNull(started?.oldest ?? null),
    hiddenOrBlockedLast24h: flagged?.n ?? 0,
    thirdNewestHiddenOrBlockedAt: dateOrNull(flagged?.thirdNewest ?? null),
  };
}

/** A visible message for a member: created after the member's cleared_at, and delivered or the member's own processing or blocked photo. */
export async function isVisibleMessage(
  db: Db | Tx,
  args: { conversationId: string; viewerId: string; clearedAt: Date | null; messageId: string },
): Promise<boolean> {
  const clearedAt = args.clearedAt === null ? null : args.clearedAt.toISOString();
  // index: messages_pkey
  const rows = await db.execute<{ one: number }>(
    sql`select 1 as one from messages m
        where m.id = ${args.messageId}::uuid and m.conversation_id = ${args.conversationId}::uuid
          and m.created_at > coalesce(${clearedAt}::timestamptz, '-infinity'::timestamptz)
          and (m.status in ('sent', 'hidden')
               or (m.sender_id = ${args.viewerId}::uuid and m.status in ('processing', 'blocked')))`,
    'objects',
  );
  return rows.length > 0;
}

/** The existing row for a client id, read by primary key (no body column), or null. */
export async function findExistingMessage(
  db: Db | Tx,
  id: string,
): Promise<{ id: string; conversationId: string; senderId: string } | null> {
  // index: messages_pkey
  const [row] = await db.execute<{ id: string; conversationId: string; senderId: string }>(
    sql`select id, conversation_id as "conversationId", sender_id as "senderId"
        from messages where id = ${id}::uuid`,
    'objects',
  );
  return row ?? null;
}

/** Under the conversation lock: the id written meanwhile by another request ends this attempt. */
export async function assertNotWrittenMeanwhile(tx: Tx, id: string): Promise<void> {
  if ((await findExistingMessage(tx, id)) !== null) {
    throw new ConcurrentRepeatError();
  }
}

/** The last messages' kind, sender, status and removal, by primary key; no text. */
export async function loadLastMessageFacts(
  db: Db,
  ids: readonly string[],
): Promise<Map<string, LastMessageFact>> {
  if (ids.length === 0) {
    return new Map();
  }
  // index: messages_pkey, chat_attachments_message_id_key
  const rows = await db.execute<LastMessageFact>(
    sql`select m.id, sender_id as "senderId", status, (media_key is not null) as "hasMedia",
               shared_type as "sharedType", (deleted_at is not null) as removed,
               a.kind as attachment
        from messages m left join chat_attachments a on a.message_id = m.id
        where m.id = any(${sql.param([...ids])}::uuid[])`,
    'objects',
  );
  return new Map(rows.map((row) => [row.id, row]));
}

export function directReads(host: Pick<Host, 'followsUser' | 'visibleTo'>) {
  const { visibleConversation, visibleUser } = visibility(host);

  /** The one statement of the common load; `where` picks the conversations by id. */
  function conversationStatement(viewerId: string, where: SQL, forUpdate: boolean): SQL {
    const v = sql`${viewerId}::uuid`;
    // index: conversations_pkey; conversation_members_pkey; users_pkey
    return sql`select c.id, c.user_a as "userA", c.user_b as "userB", c.status,
                      c.requested_by as "requestedBy",
                      ${instantText(sql`c.declined_at`)} as "declinedAt",
                      ${instantText(sql`c.last_message_at`)} as "lastMessageAt",
                      c.last_message_id as "lastMessageId", c.last_sender_id as "lastSenderId",
                      ${instantText(sql`c.created_at`)} as "createdAt",
                      vm.last_read_id as "vLastReadId", vm.muted as "vMuted",
                      ${instantText(sql`vm.cleared_at`)} as "vClearedAt",
                      (c.last_message_at is not null
                       and c.last_message_at > coalesce(vm.cleared_at, '-infinity'::timestamptz))
                        as "vLastAfterCleared",
                      o.id as "oId", o.status as "oStatus", o.dm_policy as "oDmPolicy",
                      om.last_read_id as "oLastReadId",
                      ${instantText(sql`om.cleared_at`)} as "oClearedAt",
                      ${host.followsUser(sql`o.id`, v)} as "oFollowsViewer"
               from ${conversations} ${c}
               join conversation_members vm on vm.conversation_id = c.id and vm.user_id = ${v}
               join ${users} ${o} on o.id = case when c.user_a = ${v} then c.user_b else c.user_a end
               join conversation_members om on om.conversation_id = c.id and om.user_id = o.id
               where ${where}
                 and ${visibleConversation(viewerId, c, o)}
                 and not (c.status = 'declined' and c.requested_by <> ${v})
               ${forUpdate ? sql`for update of c` : sql``}`;
  }

  /**
   * What every request about one conversation loads first, and holds with `forUpdate`. Null when the viewer is not a member, the
   * conversation is not visible, or the viewer declined it.
   */
  async function loadConversationForViewer(
    db: Db | Tx,
    args: { viewerId: string; conversationId: string; forUpdate: boolean },
  ): Promise<ConversationRow | null> {
    const rows = await db.execute<ConversationDbRow>(
      conversationStatement(
        args.viewerId,
        sql`c.id = ${args.conversationId}::uuid`,
        args.forUpdate,
      ),
      'objects',
    );
    const row = rows[0];
    return row === undefined ? null : conversationRowOf(args.viewerId, row);
  }

  /** The same rows, in the order of `ids`, for ids a list query already filtered; never locks. */
  async function loadConversationRows(
    db: Db | Tx,
    args: { viewerId: string; ids: readonly string[] },
  ): Promise<ConversationRow[]> {
    if (args.ids.length === 0) {
      return [];
    }
    const rows = await db.execute<ConversationDbRow>(
      conversationStatement(
        args.viewerId,
        sql`c.id = any(${sql.param([...args.ids])}::uuid[])`,
        false,
      ),
      'objects',
    );
    const byId = new Map(rows.map((row) => [row.id, conversationRowOf(args.viewerId, row)]));
    return args.ids.flatMap((id) => {
      const row = byId.get(id);
      return row === undefined ? [] : [row];
    });
  }

  /** One branch of a page: the conversations where the viewer is on `side` of the pair. */
  function pageBranch(
    viewerId: string,
    side: 'a' | 'b',
    box: SQL,
    cursor: ConversationCursor | null,
    take: number,
  ): SQL {
    const v = sql`${viewerId}::uuid`;
    const viewerColumn = side === 'a' ? sql`c.user_a` : sql`c.user_b`;
    const otherColumn = side === 'a' ? sql`c.user_b` : sql`c.user_a`;
    const t = cursor?.t ?? null;
    const i = cursor?.i ?? null;
    return sql`(select c.id, c.last_message_at,
                       to_char(c.last_message_at at time zone 'UTC',
                               'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as t
                from ${conversations} ${c}
                join conversation_members cm on cm.conversation_id = c.id and cm.user_id = ${v}
                join ${users} ${o} on o.id = ${otherColumn}
                where ${viewerColumn} = ${v}
                  and c.last_message_at is not null
                  and c.last_message_at > coalesce(cm.cleared_at, '-infinity'::timestamptz)
                  and ${box}
                  and ${visibleConversation(viewerId, c, o)}
                  and (${t}::timestamptz is null
                       or c.last_message_at < ${t}::timestamptz
                       or (c.last_message_at = ${t}::timestamptz and c.id > ${i}::uuid))
                order by c.last_message_at desc nulls last, c.id
                limit ${take})`;
  }

  async function page(
    db: Db,
    args: { viewerId: string; cursor: ConversationCursor | null; take: number },
    box: SQL,
  ): Promise<Array<{ id: string; t: string }>> {
    const { viewerId, cursor, take } = args;
    const rows = await db.execute<{ id: string; t: string }>(
      sql`select id, t from (
            ${pageBranch(viewerId, 'a', box, cursor, take)}
            union all
            ${pageBranch(viewerId, 'b', box, cursor, take)}
          ) page
          order by last_message_at desc, id
          limit ${take}`,
      'objects',
    );
    return rows.map((row) => ({ id: row.id, t: row.t }));
  }

  /** A page of the list: active conversations and the viewer's own requests, pending or declined. */
  async function inboxPage(
    db: Db,
    args: { viewerId: string; cursor: ConversationCursor | null; take: number },
  ): Promise<Array<{ id: string; t: string }>> {
    const v = sql`${args.viewerId}::uuid`;
    // index: conversations_user_a / conversations_user_b
    return page(
      db,
      args,
      sql`(c.status = 'active' or (c.status in ('request', 'declined') and c.requested_by = ${v}))`,
    );
  }

  /** A page of the incoming requests. */
  async function requestsPage(
    db: Db,
    args: { viewerId: string; cursor: ConversationCursor | null; take: number },
  ): Promise<Array<{ id: string; t: string }>> {
    const v = sql`${args.viewerId}::uuid`;
    // index: conversations_user_a / conversations_user_b
    return page(db, args, sql`(c.status = 'request' and c.requested_by <> ${v})`);
  }

  /** Unread active conversations and unread incoming requests, each capped at UNREAD_COUNT_CAP. Muted ones count. */
  async function countUnreadMessages(db: Db | Tx, userId: string): Promise<UnreadMessageCounts> {
    const v = sql`${userId}::uuid`;
    const cap = sql`${UNREAD_COUNT_CAP}::int`;
    // index: conversation_members_user
    const [row] = await db.execute<{ messages: number; requests: number }>(
      sql`select
            least(${cap}, count(*) filter (where c.status = 'active'))::int as messages,
            least(${cap}, count(*) filter (where c.status = 'request'))::int as requests
          from conversation_members cm
          join conversations c on c.id = cm.conversation_id
          join ${users} ${o} on o.id = (case when c.user_a = ${v} then c.user_b else c.user_a end)
          where cm.user_id = ${v}
            and (c.status = 'active' or (c.status = 'request' and c.requested_by <> ${v}))
            and c.last_message_id is not null
            and c.last_sender_id <> ${v}
            and c.last_message_id > coalesce(cm.last_read_id, '00000000-0000-0000-0000-000000000000'::uuid)
            and c.last_message_at > coalesce(cm.cleared_at, '-infinity'::timestamptz)
            and ${visibleUser(userId, o)}`,
      'objects',
    );
    return { messages: row?.messages ?? 0, requests: row?.requests ?? 0 };
  }

  return {
    loadConversationForViewer,
    loadConversationRows,
    inboxPage,
    requestsPage,
    countUnreadMessages,
  };
}
