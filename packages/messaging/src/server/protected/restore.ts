import { sql } from 'drizzle-orm';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { bytesParam } from './bytes.ts';

// What a restore of the database asks for, once, before the chats open again. The devices of people are
// ahead of a database that was put back: they have fetched places it does not know, and have used what
// it would give out a second time. (`replayEntry` puts back what was lost of the lists of devices.)

/**
 * Stands where the hash of a token stands that takes a text away. Nobody has such a token, so a row with
 * it and without bytes is a mark and no text that somebody took away.
 */
export const MARK_HASH: Uint8Array = new Uint8Array(48);

const TENTHS = 100;
/** The numbers of periods have fewer digits than places: seconds since then. */
const PERIODS_SINCE = Date.UTC(2026, 0, 1);

/** Takes away what may be used once and was handed out since the backup: nobody can tell which. */
export async function dropUsedOnce(
  tx: Tx,
): Promise<{ packages: number; pairings: number; proofs: number }> {
  // Every device sees that it has none left, and gives new ones. The last resort may be used again.
  const packages = await tx.execute<never>(
    sql`delete from chat_key_packages where not last_resort`,
  );
  const pairings = await tx.execute<never>(sql`delete from chat_pairings`);
  const proofs = await tx.execute<never>(sql`delete from chat_device_proofs`);
  return {
    packages: packages.rowCount ?? 0,
    pairings: pairings.rowCount ?? 0,
    proofs: proofs.rowCount ?? 0,
  };
}

/**
 * Leaves an empty text in the next chats after `after`, in the order of their ids. Null as `next`: these
 * were the last.
 *
 * Its place is above every place that was ever given out: the time of the restore in tenths of a second,
 * for no chat gets ten texts a second all its life. So whoever was ahead of the backup asks from there
 * on, sees by the gap that something was lost, and gets everything that comes after. What waited before
 * it is still handed out. It is of no period or epoch but that of the chat, moves no hint and wakes
 * nobody. The chat stays in its period. The next one gets a number above every one that was ever given, by
 * the same reasoning: else a device could take it for one it was in, with other keys. The same call leaves a second one: whoever calls notes that it was done.
 */
export async function markRestored(
  tx: Tx,
  input: { now: Date; after: Uuid | null; chats: number },
): Promise<{ next: Uuid | null; marked: number }> {
  const { now, chats } = input;
  const above = Math.floor(now.getTime() / TENTHS);
  const period = Math.max(1, Math.floor((now.getTime() - PERIODS_SINCE) / 1_000));
  // index: chat_queues_pkey, chat_envelopes_pkey
  const marked = await tx.execute<{ id: string }>(
    sql`with held as (
          select id, period, epoch, greatest(head_place + 1, ${above}) as place from chat_queues
          where ${input.after}::uuid is null or id > ${input.after}::uuid
          order by id limit ${chats} for no key update
        ), marks as (
          insert into chat_envelopes
            (queue_id, place, period, epoch, kind, message_id, remove_hash, created_at)
          select id, place, period, epoch, 'text', gen_random_uuid(), ${bytesParam(MARK_HASH)},
                 ${at(now)}
          from held
        )
        update chat_queues q set head_place = held.place, next_period = greatest(q.period + 1, ${period}) from held where q.id = held.id
        returning q.id`,
    'objects',
  );
  const last = marked
    .map(({ id }) => id)
    .sort()
    .at(-1);
  return { next: marked.length < chats ? null : (last ?? null), marked: marked.length };
}
