import { sql } from 'drizzle-orm';
import type { Uuid } from '../../protected/types.ts';
import { isIdUntilNow } from '../direct.ts';
import type { Tx } from '../store/database.ts';
import { directReads } from '../store/direct-reads.ts';
import { directWrites } from '../store/direct-writes.ts';
import type { ProtectedHost } from './host.ts';
import { isInChat, readQueue } from './queues.ts';

// What a person says about a chat of two: up to which message it was read, and that it is deleted. Both
// only ever move on.

export function chatPoints(host: Pick<ProtectedHost, 'emit' | 'store'>) {
  const { loadConversationForViewer } = directReads(host.store);
  const { clearConversation } = directWrites(host.store);

  /** Nothing is noted, and nobody is told, while the chat is a request. */
  async function noteRead(
    tx: Tx,
    input: { queueId: string; accountId: string; message: Uuid; now: Date },
  ): Promise<{ ok: true } | { ok: false; code: 'not_found' | 'id_out_of_window' }> {
    const { queueId, accountId, message, now } = input;
    if (!isIdUntilNow(message, now)) {
      return { ok: false, code: 'id_out_of_window' };
    }
    const conversationId = (await readQueue(tx, queueId))?.conversationId ?? null;
    const row =
      conversationId === null
        ? null
        : await loadConversationForViewer(tx, {
            viewerId: accountId,
            conversationId,
            forUpdate: true,
          });
    if (row === null) {
      return { ok: false, code: 'not_found' };
    }
    if (row.status !== 'active') {
      return { ok: true };
    }
    // Compared as uuids: those of version 7 are in the order of their time. index: chat_people_pkey
    const moved = await tx.execute<never>(
      sql`insert into chat_people as mine (queue_id, account_id, read_message)
          values (${queueId}::uuid, ${accountId}::uuid, ${message}::uuid)
          on conflict (queue_id, account_id) do update set read_message = excluded.read_message
          where mine.read_message is null or mine.read_message < excluded.read_message`,
    );
    if (moved.rowCount === 1) {
      const read = { t: 'chat_read', q: queueId, m: message } as const;
      await host.emit(tx, { ...read, u: accountId, o: true });
      await host.emit(tx, { ...read, u: row.other.userId, o: false });
    }
    return { ok: true };
  }

  /**
   * Deletes the chat for this person up to a place, also when the other one is blocked. The other's copy
   * stays. A request that waits for this person is declined, and who asked is told nothing.
   */
  async function clearChat(
    tx: Tx,
    input: { queueId: string; accountId: string; place: number; now?: Date },
  ): Promise<{ ok: true } | { ok: false; code: 'not_found' }> {
    const { queueId, accountId, place, now } = input;
    const conversationId = (await readQueue(tx, queueId))?.conversationId ?? null;
    if (conversationId === null || !(await isInChat(tx, queueId, accountId))) {
      return { ok: false, code: 'not_found' };
    }
    // What the two may have written before in the open goes with it. Of somebody blocked it is gone.
    await clearConversation(tx, { viewerId: accountId, conversationId, ...(now && { now }) });
    // index: chat_people_pkey, chat_queues_pkey
    const [moved] = await tx.execute<{ place: string }>(
      sql`insert into chat_people as mine (queue_id, account_id, cleared_place)
          select q.id, ${accountId}::uuid, least(${place}, q.head_place)
          from chat_queues q where q.id = ${queueId}::uuid
          on conflict (queue_id, account_id) do update set cleared_place = excluded.cleared_place
          where mine.cleared_place < excluded.cleared_place
          returning mine.cleared_place as place`,
      'objects',
    );
    if (moved !== undefined) {
      const h = Number(moved.place);
      await host.emit(tx, { t: 'chat_cleared', u: accountId, q: queueId, h });
    }
    return { ok: true };
  }

  return { noteRead, clearChat };
}
