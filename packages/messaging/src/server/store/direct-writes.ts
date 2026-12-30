import { sql } from 'drizzle-orm';
import { decideAction, decideExisting, startMode } from '../../messages/policy.ts';
import type { ActionResult, ConversationAction, ExistingResult } from '../../messages/policy.ts';
import type { StartMode } from '../../schemas/messages.ts';
import { ConcurrentRepeatError, planFromExisting } from '../direct.ts';
import type { SendPlan } from '../direct.ts';
import type { Db, Tx } from './database.ts';
import {
  assertNotWrittenMeanwhile,
  directReads,
  isVisibleMessage,
  requestCounts,
} from './direct-reads.ts';
import type { ConversationRow } from './direct-reads.ts';
import { insertMessage, removeMessage } from './direct-text.ts';
import type { MessageRow } from './direct-text.ts';
import type { Host } from './host.ts';
import { timeOf } from './sql.ts';

// What two people do to their conversation: a first message, every further one, and accept, decline,
// read, mute, delete and remove. The row of the conversation is held from the first look to the end of
// the transaction, so two of these on one conversation follow one another, and everybody is told
// inside of it.

export type PairRow = {
  id: string;
  status: 'active' | 'request' | 'declined';
  requestedBy: string;
  declinedAt: Date | null;
};

/** The conversation of two people, or null; the pair is ordered in SQL. */
export async function readPairId(
  db: Db | Tx,
  viewerId: string,
  userId: string,
): Promise<string | null> {
  // index: conversations_pair_key
  const [row] = await db.execute<{ id: string }>(
    sql`select id from conversations
        where user_a = least(${viewerId}::uuid, ${userId}::uuid)
          and user_b = greatest(${viewerId}::uuid, ${userId}::uuid)`,
    'objects',
  );
  return row?.id ?? null;
}

/** The pair row, locked for this transaction, or null. */
export async function lockPair(tx: Tx, viewerId: string, userId: string): Promise<PairRow | null> {
  // index: conversations_pair_key
  const [row] = await tx.execute<{
    id: string;
    status: PairRow['status'];
    requestedBy: string;
    declinedAt: string | Date | null;
  }>(
    sql`select id, status, requested_by as "requestedBy", declined_at as "declinedAt"
        from conversations
        where user_a = least(${viewerId}::uuid, ${userId}::uuid)
          and user_b = greatest(${viewerId}::uuid, ${userId}::uuid)
        for update`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  return {
    id: row.id,
    status: row.status,
    requestedBy: row.requestedBy,
    declinedAt: row.declinedAt === null ? null : new Date(row.declinedAt),
  };
}

/** The conversation a message is in, or null when there is no such message. */
export async function readConversationOf(db: Db | Tx, messageId: string): Promise<string | null> {
  // index: messages_pkey
  const [found] = await db.execute<{ conversationId: string }>(
    sql`select conversation_id as "conversationId" from messages where id = ${messageId}::uuid`,
    'objects',
  );
  return found?.conversationId ?? null;
}

/** A send that may go on: where it goes, and what it does to the conversation. */
export type PlannedSend = { ok: true; conversationId: string; otherId: string; plan: SendPlan };
export type RefusedSend = Extract<ExistingResult, { ok: false }>;

/** What a message carries once the application has looked at it and taken its upload. */
export type PreparedMessage = {
  status: 'processing' | 'sent' | 'hidden';
  uploadId: string | null;
  /** Set exactly for a message that waits for its file. */
  mediaKey: string | null;
  /** Called when the row of the message is there, for what refers to it. */
  stored?: () => Promise<void>;
};

type Done = { ok: true };
type Refused = Extract<ActionResult, { ok: false }>;

export function directWrites(
  host: Pick<
    Host,
    'awaitsReply' | 'emit' | 'followsUser' | 'newId' | 'notify' | 'settleNewChat' | 'visibleTo'
  >,
) {
  const { emit: emitEvent, newId, settleNewChat } = host;
  const { loadConversationForViewer } = directReads(host);

  /** A new pair row with both member rows, requested by `viewerId`; null when the other user's start won the pair. */
  async function insertPair(
    tx: Tx,
    args: { viewerId: string; userId: string; status: 'active' | 'request' },
  ): Promise<string | null> {
    const { viewerId, userId, status } = args;
    // index: conversations_pair_key
    const [row] = await tx.execute<{ id: string }>(
      sql`insert into conversations (id, user_a, user_b, status, requested_by)
          values (${newId()}::uuid, least(${viewerId}::uuid, ${userId}::uuid),
                  greatest(${viewerId}::uuid, ${userId}::uuid), ${status}, ${viewerId}::uuid)
          on conflict (user_a, user_b) do nothing
          returning id`,
      'objects',
    );
    if (row === undefined) {
      return null;
    }
    // The message that follows sets the viewer's read marker.
    await tx.execute(
      sql`insert into conversation_members (conversation_id, user_id)
          values (${row.id}::uuid, ${viewerId}::uuid), (${row.id}::uuid, ${userId}::uuid)`,
    );
    return row.id;
  }

  /** What a message into a held conversation does to it, or why it may not go. */
  async function planExisting(
    tx: Tx,
    input: {
      viewerId: string;
      otherId: string;
      messageId: string;
      pair: PairRow;
      startModeForViewer: StartMode;
      viaStart: boolean;
      now: Date;
    },
  ): Promise<PlannedSend | RefusedSend> {
    const { viewerId, otherId, messageId, pair, startModeForViewer, viaStart, now } = input;
    // A request that waited on the lock behind its own twin answers as the repeat.
    await assertNotWrittenMeanwhile(tx, messageId);
    const counted =
      pair.status === 'active' ? 0 : ((await requestCounts(tx, [pair.id])).get(pair.id) ?? 0);
    const helpGate =
      pair.status === 'active' &&
      (await host.awaitsReply(tx, { viewerId, conversationId: pair.id, otherId }));
    const decided = decideExisting({
      dmsOpen: true,
      visible: true,
      status: pair.status,
      viewerIsRequester: pair.requestedBy === viewerId,
      declinedAt: pair.declinedAt,
      now,
      requesterMessagesSinceStart: counted,
      startModeForViewer,
      helpGate,
      viaStart,
    });
    if (!decided.ok) {
      return decided;
    }
    const plan = planFromExisting(decided.effect, viewerId, otherId);
    return { ok: true, conversationId: pair.id, otherId, plan };
  }

  /**
   * Holds a conversation the viewer sees and says what their message does to it. Throws
   * ConcurrentRepeatError when the same message was written while this one waited: the caller starts
   * over and answers as for a repeat.
   */
  async function planSend(
    tx: Tx,
    input: { viewerId: string; conversationId: string; messageId: string; now: Date },
  ): Promise<PlannedSend | RefusedSend> {
    const { viewerId, conversationId, messageId, now } = input;
    const row = await loadConversationForViewer(tx, { viewerId, conversationId, forUpdate: true });
    if (row === null) {
      return { ok: false, code: 'not_found' };
    }
    return planExisting(tx, {
      viewerId,
      otherId: row.other.userId,
      messageId,
      pair: row,
      startModeForViewer: startMode(row.other.dmPolicy, row.other.followsViewer),
      viaStart: false,
      now,
    });
  }

  /**
   * The same for a message to a person, who may have no conversation with the viewer yet: then it is
   * made. `inTurn` waits until nobody else starts one for this viewer, and `mayStart` counts what they
   * started today and gives the state it begins in; both throw to refuse.
   */
  async function planStart(
    tx: Tx,
    input: {
      viewerId: string;
      recipientId: string;
      messageId: string;
      /** What the recipient lets the viewer start. */
      mode: StartMode;
      now: Date;
      inTurn: () => Promise<void>;
      mayStart: () => Promise<'active' | 'request'>;
    },
  ): Promise<PlannedSend | RefusedSend> {
    const { viewerId, recipientId, messageId, mode, now, inTurn, mayStart } = input;
    let pair = await lockPair(tx, viewerId, recipientId);
    if (pair === null) {
      await inTurn();
      // The same start, sent twice, has made it by now.
      pair = await lockPair(tx, viewerId, recipientId);
    }
    if (pair === null) {
      const status = await mayStart();
      const id = await insertPair(tx, { viewerId, userId: recipientId, status });
      if (id !== null) {
        return {
          ok: true,
          conversationId: id,
          otherId: recipientId,
          plan: { resulting: status, created: true, stateChange: null },
        };
      }
      // Both started at once: continue with the row that won.
      pair = await lockPair(tx, viewerId, recipientId);
      if (pair === null) {
        throw new Error('A pair row that conflicted on insert is gone.');
      }
    }
    return planExisting(tx, {
      viewerId,
      otherId: recipientId,
      messageId,
      pair,
      startModeForViewer: mode,
      viaStart: true,
      now,
    });
  }

  /**
   * Writes a planned message into its held conversation, with the change of state it makes, the
   * sender's read marker and everything that is told of it. `prepare` looks at the content and takes
   * the upload, under the same lock, and throws to refuse.
   */
  async function writePlanned(
    tx: Tx,
    input: {
      viewerId: string;
      planned: PlannedSend;
      message: {
        id: string;
        body: string | null;
        shared: { type: NonNullable<MessageRow['sharedType']>; id: string } | null;
      };
      prepare: () => Promise<PreparedMessage>;
    },
  ): Promise<{ status: PreparedMessage['status'] }> {
    const { viewerId, planned, message, prepare } = input;
    const { conversationId, otherId, plan } = planned;
    const { id, body, shared } = message;
    const c = sql`${conversationId}::uuid`;

    // A repeat under the lock.
    await assertNotWrittenMeanwhile(tx, id);
    const { status, uploadId, mediaKey, stored } = await prepare();

    // The reset or restart of a declined conversation.
    if (plan.stateChange !== null) {
      const change = plan.stateChange;
      // index: conversations_pkey
      await tx.execute(
        sql`update conversations
            set status = ${change.status}, declined_at = null,
                requested_by = ${change.requestedBy}::uuid
            where id = ${c}`,
      );
      // index: conversation_members_pkey; messages_thread
      await tx.execute(
        sql`update conversation_members
            set cleared_at = (select max(created_at) from messages where conversation_id = ${c})
            where conversation_id = ${c} and user_id = ${change.clearMemberId}::uuid`,
      );
    }

    // created_at takes the database default.
    const { inserted } = await insertMessage(tx, {
      id,
      conversationId,
      senderId: viewerId,
      body,
      uploadId,
      mediaKey,
      sharedType: shared?.type ?? null,
      sharedId: shared?.id ?? null,
      status,
    });
    if (!inserted) {
      throw new ConcurrentRepeatError();
    }
    await stored?.();

    // The sender's own read marker.
    // index: conversation_members_pkey
    await tx.execute(
      sql`update conversation_members set last_read_id = greatest(last_read_id, ${id}::uuid)
          where conversation_id = ${c} and user_id = ${viewerId}::uuid`,
    );

    await emitEvent(tx, { u: viewerId, t: 'message', c: conversationId, m: id });
    await emitEvent(tx, { u: viewerId, t: 'unread' });
    if (status !== 'processing') {
      if (plan.resulting === 'active') {
        await emitEvent(tx, { u: otherId, t: 'message', c: conversationId, m: id });
      } else {
        await emitEvent(tx, { u: otherId, t: 'request', c: conversationId });
      }
      await emitEvent(tx, { u: otherId, t: 'unread' });
    }

    if (plan.resulting === 'active' && (plan.created || plan.stateChange !== null)) {
      // The conversation is active from this message on, which happens once.
      await host.notify({ event: 'chat_started', conversationId, userId: otherId }, { tx });
    }
    if (status === 'sent' && plan.resulting === 'active') {
      await host.notify({ event: 'message', messageId: id, recipientId: otherId }, { tx });
    }
    return { status };
  }

  /** Holds a conversation the viewer sees and decides what an action does to it. */
  async function act(
    tx: Tx,
    action: ConversationAction,
    input: { viewerId: string; conversationId: string },
  ): Promise<
    | { ok: true; row: ConversationRow; effect: Extract<ActionResult, { ok: true }>['effect'] }
    | Refused
  > {
    const { viewerId, conversationId } = input;
    const row = await loadConversationForViewer(tx, { viewerId, conversationId, forUpdate: true });
    if (row === null) {
      return { ok: false, code: 'not_found' };
    }
    const decided = decideAction(action, {
      visible: true,
      status: row.status,
      viewerIsRequester: row.requestedBy === viewerId,
    });
    return decided.ok ? { ok: true, row, effect: decided.effect } : decided;
  }

  /** Declines the held request at `now`, or by the database's clock, silently: who asked is told nothing. */
  async function applyDecline(tx: Tx, row: ConversationRow, now?: Date): Promise<void> {
    const viewerId = row.viewer.userId;
    // index: conversations_pkey
    await tx.execute(
      sql`update conversations set status = 'declined', declined_at = ${timeOf(now)}
          where id = ${row.id}::uuid and status = 'request'`,
    );
    // greatest ignores a null: a conversation with no last message leaves the marker as it is.
    // index: conversation_members_pkey
    await tx.execute(
      sql`update conversation_members
          set last_read_id = greatest(last_read_id, ${row.lastMessageId}::uuid)
          where conversation_id = ${row.id}::uuid and user_id = ${viewerId}::uuid`,
    );
    await emitEvent(tx, { u: viewerId, t: 'unread' });
  }

  /** The recipient accepts a request; an active conversation answers with no change. */
  async function acceptConversation(
    tx: Tx,
    input: { viewerId: string; conversationId: string },
  ): Promise<Done | Refused> {
    const acted = await act(tx, 'accept', input);
    if (!acted.ok || acted.effect !== 'activate') {
      return acted.ok ? { ok: true } : acted;
    }
    const { row } = acted;
    // index: conversations_pkey
    await tx.execute(
      sql`update conversations set status = 'active'
          where id = ${row.id}::uuid and status = 'request'`,
    );
    // The requester's view becomes active; the conversation moves to the viewer's inbox.
    await emitEvent(tx, { u: row.requestedBy, t: 'request', c: row.id });
    await emitEvent(tx, { u: input.viewerId, t: 'unread' });
    await host.notify(
      { event: 'chat_started', conversationId: row.id, userId: row.requestedBy },
      { tx },
    );
    return { ok: true };
  }

  /** The recipient declines a request, silently. */
  async function declineConversation(
    tx: Tx,
    input: { viewerId: string; conversationId: string; now?: Date },
  ): Promise<Done | Refused> {
    const acted = await act(tx, 'decline', input);
    if (!acted.ok) {
      return acted;
    }
    await applyDecline(tx, acted.row, input.now);
    return { ok: true };
  }

  /** Moves the viewer's read marker forward to a message they may see, and never back. */
  async function markConversationRead(
    tx: Tx,
    input: { viewerId: string; conversationId: string; messageId: string },
  ): Promise<Done | Refused | { ok: false; code: 'message_not_visible' }> {
    const { viewerId, messageId } = input;
    const acted = await act(tx, 'read', input);
    if (!acted.ok) {
      return acted;
    }
    const { row } = acted;
    const visible = await isVisibleMessage(tx, {
      conversationId: row.id,
      viewerId,
      clearedAt: row.viewer.clearedAt,
      messageId,
    });
    if (!visible) {
      return { ok: false, code: 'message_not_visible' };
    }
    // Compared as uuids in SQL: version 7 ids order by time.
    // index: conversation_members_pkey
    const changed = await tx.execute<{ one: number }>(
      sql`update conversation_members set last_read_id = ${messageId}::uuid
          where conversation_id = ${row.id}::uuid and user_id = ${viewerId}::uuid
            and (last_read_id is null or last_read_id < ${messageId}::uuid)
          returning 1 as one`,
      'objects',
    );
    await settleNewChat(tx, { userId: viewerId, conversationId: row.id });
    if (changed.length === 0) {
      return { ok: true };
    }
    // Nobody is told that somebody read a request or a declined conversation.
    await emitEvent(tx, { u: viewerId, t: 'unread' });
    if (row.status === 'active') {
      await emitEvent(tx, { u: row.other.userId, t: 'read', c: row.id, m: messageId });
    }
    return { ok: true };
  }

  /** Mutes or unmutes the conversation for the viewer; nobody is told. */
  async function setConversationMuted(
    tx: Tx,
    input: { viewerId: string; conversationId: string; muted: boolean },
  ): Promise<Done | Refused> {
    const { viewerId } = input;
    const acted = await act(tx, 'mute', input);
    if (!acted.ok) {
      return acted;
    }
    const { row } = acted;
    // index: conversation_members_pkey
    await tx.execute(
      sql`update conversation_members set muted = ${input.muted}
          where conversation_id = ${row.id}::uuid and user_id = ${viewerId}::uuid`,
    );
    return { ok: true };
  }

  /** Deletes the conversation for the viewer alone; an incoming request is declined by it. */
  async function clearConversation(
    tx: Tx,
    input: { viewerId: string; conversationId: string; now?: Date },
  ): Promise<Done | Refused> {
    const { viewerId } = input;
    const acted = await act(tx, 'clear', input);
    if (!acted.ok) {
      return acted;
    }
    const { row, effect } = acted;
    if (effect === 'decline') {
      await applyDecline(tx, row, input.now);
      return { ok: true };
    }
    // index: conversation_members_pkey
    await tx.execute(
      sql`update conversation_members
          set cleared_at = ${timeOf(input.now)}, last_read_id = greatest(last_read_id, ${row.lastMessageId}::uuid)
          where conversation_id = ${row.id}::uuid and user_id = ${viewerId}::uuid`,
    );
    await emitEvent(tx, { u: viewerId, t: 'unread' });
    return { ok: true };
  }

  type MessageFacts = {
    id: string;
    senderId: string;
    status: MessageRow['status'];
    removed: boolean;
  };

  /**
   * The sender removes their own message for both. `conversationId` is the one readConversationOf
   * gave for it.
   */
  async function removeOwnMessage(
    tx: Tx,
    input: { viewerId: string; conversationId: string; messageId: string },
  ): Promise<Done | Refused> {
    const { viewerId, conversationId, messageId } = input;
    const row = await loadConversationForViewer(tx, { viewerId, conversationId, forUpdate: true });
    if (row === null) {
      return { ok: false, code: 'not_found' };
    }
    // index: messages_pkey
    const [message] = await tx.execute<MessageFacts>(
      sql`select id, sender_id as "senderId", status, (deleted_at is not null) as removed
          from messages where id = ${messageId}::uuid`,
      'objects',
    );
    // A message the viewer cannot see (another member's processing or blocked photo, or one before
    // the viewer's cleared_at) answers exactly as one that does not exist.
    const visible =
      message !== undefined &&
      (await isVisibleMessage(tx, {
        conversationId: row.id,
        viewerId,
        clearedAt: row.viewer.clearedAt,
        messageId,
      }));
    if (message === undefined || !visible) {
      return { ok: false, code: 'not_found' };
    }
    const decided = decideAction(message.senderId === viewerId ? 'remove_own' : 'remove_other', {
      visible: true,
      status: row.status,
      viewerIsRequester: row.requestedBy === viewerId,
    });
    if (!decided.ok) {
      return decided;
    }
    // A removed message is removed again with no write, and nobody is told twice.
    if (message.removed) {
      return { ok: true };
    }
    await removeMessage(tx, messageId);
    // The other one only when the message was delivered. A photo that is still looked at is left to
    // whoever looks at it, who discards it.
    await emitEvent(tx, { u: viewerId, t: 'message', c: row.id, m: messageId });
    if (message.status === 'sent' || message.status === 'hidden') {
      await emitEvent(tx, { u: row.other.userId, t: 'message', c: row.id, m: messageId });
    }
    return { ok: true };
  }

  return {
    insertPair,
    planSend,
    planStart,
    writePlanned,
    acceptConversation,
    declineConversation,
    markConversationRead,
    setConversationMuted,
    clearConversation,
    removeOwnMessage,
  };
}
