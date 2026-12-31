import { sql } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { after, bytesParam } from './bytes.ts';
import type { CopyIn } from './copy.ts';
import { deviceLists, readDeviceList } from './devices.ts';
import { holdIdentity } from './identities.ts';
import type { EntryRefusal, WaitAfterReturn } from './devices.ts';
import type { ProtectedHost } from './host.ts';

// How a new device gets onto the list. It leaves its keys here under a random id; the old one scans
// a code, reads them and hands in the entry that lets it in. The server carries offer and answer and
// can stand in for neither device: the code holds the hash of the one and the key of the other.

/** Pairings of one account that wait at the same time. */
const PAIRINGS_OPEN_MAX = 5;

export type PairingRefusal =
  /** It is not there, is over, or was used. */
  | 'pairing_over'
  /** It cannot be opened: too large, too many, or from a device that is on the list already. */
  | 'pairing_invalid';

async function ownGroup(tx: Tx, accountId: string): Promise<{ id: Uuid; lists: number } | null> {
  // index: chat_queues_account
  const [own] = await tx.execute<{ id: Uuid; lists: string }>(
    sql`select id, lists from chat_queues where account_id = ${accountId}::uuid`,
    'objects',
  );
  return own === undefined ? null : { id: own.id, lists: Number(own.lists) };
}

export function pairings(host: Pick<ProtectedHost, 'checks' | 'emit' | 'endSessions' | 'isOpen'>) {
  const { addEntry } = deviceLists(host);

  /** The new device asks. One session has one pairing: a new one takes the place of the last. */
  async function openPairing(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      request: string;
      offer: Uint8Array;
      now: Date;
    },
  ): Promise<{ ok: true; expiresAt: Date } | { ok: false; code: PairingRefusal | 'list_changed' }> {
    const { accountId, sessionId, request, offer, now } = input;
    if (offer.length > PROTECTED_BYTES_MAX.linkOffer) {
      return { ok: false, code: 'pairing_invalid' };
    }
    if ((await holdIdentity(tx, accountId)) === null) {
      return { ok: false, code: 'list_changed' };
    }
    // index: chat_devices_session
    const [listed] = await tx.execute<{ one: number }>(
      sql`select 1 as one from chat_devices where session_id = ${sessionId}::uuid`,
      'objects',
    );
    if (listed !== undefined) {
      return { ok: false, code: 'pairing_invalid' };
    }
    // index: chat_pairings_session, chat_pairings_account
    await tx.execute<never>(
      sql`delete from chat_pairings
          where session_id = ${sessionId}::uuid
             or (account_id = ${accountId}::uuid and expires_at <= ${at(now)})`,
    );
    const [open] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from chat_pairings where account_id = ${accountId}::uuid`,
      'objects',
    );
    if ((open?.n ?? 0) >= PAIRINGS_OPEN_MAX) {
      return { ok: false, code: 'pairing_invalid' };
    }
    const expiresAt = after(now, PROTECTED_LIMITS.linkSeconds);
    // index: chat_pairings_pkey
    const made = await tx.execute<never>(
      sql`insert into chat_pairings (id, account_id, session_id, offer, expires_at)
          values (${request}::uuid, ${accountId}::uuid, ${sessionId}::uuid,
                  ${bytesParam(offer)}, ${at(expiresAt)})
          on conflict do nothing`,
    );
    if (made.rowCount !== 1) {
      return { ok: false, code: 'pairing_invalid' };
    }
    await host.emit(tx, { t: 'chat_devices', u: accountId });
    return { ok: true, expiresAt };
  }

  /**
   * The old device lets the new one in: the entry, the answer and whatever `alongside` stores count
   * together or not at all. `alongside` brings the new device into the own group and gives the place of
   * that change; it throws to refuse. The entry moves the number of the lists in that group, which the
   * old device cannot know yet: it says the one from before, and `alongside` gets the one of now.
   */
  async function approvePairing(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      request: string;
      entry: Uint8Array;
      expected: number;
      answer: Uint8Array;
      /** The number of the lists in the own group, as the old device knows it. */
      lists: number;
      /** `own`: the group of the own devices; null when there is none. */
      alongside: (own: { id: Uuid; lists: number } | null) => Promise<number>;
      /** The key of the sealed copy for the new device, or a first copy. */
      copy?: CopyIn;
      now: Date;
    },
  ): Promise<
    | { ok: true; number: number; place: number }
    | { ok: false; code: PairingRefusal | EntryRefusal }
    | WaitAfterReturn
  > {
    const { accountId, sessionId, request, entry, expected, answer, lists, alongside, now } = input;
    const { copy = null } = input;
    // Before the pairing, as everything that changes a list.
    await holdIdentity(tx, accountId);
    // index: chat_pairings_pkey
    const [pairing] = await tx.execute<{ sessionId: string }>(
      sql`select session_id as "sessionId" from chat_pairings
          where id = ${request}::uuid and account_id = ${accountId}::uuid
            and used_at is null and expires_at > ${at(now)}
          for update`,
      'objects',
    );
    if (pairing === undefined) {
      return { ok: false, code: 'pairing_over' };
    }
    if (answer.length > PROTECTED_BYTES_MAX.linkAnswer) {
      return { ok: false, code: 'pairing_invalid' };
    }
    const before = await ownGroup(tx, accountId);
    if (before !== null && before.lists !== lists) {
      return { ok: false, code: 'list_changed' };
    }
    const letIn = { request, sessionId: pairing.sessionId };
    const added = await addEntry(tx, { accountId, sessionId, entry, expected, letIn, copy, now });
    if (!added.ok) {
      return added;
    }
    // The new device has as long again to fetch the answer, from the end it knows of: twenty minutes from
    // the code on, however late in the first ten the old one answered.
    const place = await alongside(await ownGroup(tx, accountId));
    await tx.execute<never>(
      sql`update chat_pairings
          set answer = ${bytesParam(answer)}, place = ${place}, used_at = ${at(now)},
              expires_at = expires_at + make_interval(secs => ${PROTECTED_LIMITS.linkSeconds})
          where id = ${request}::uuid`,
    );
    return { ...added, place };
  }

  return { openPairing, approvePairing };
}

export type StoredPairing = {
  offer: Uint8Array;
  /** Set once the old device let the new one in. */
  answer: Uint8Array | null;
  /** Where in the own group the invitation of the new device waits. */
  place: number | null;
  /** The whole list, once the new device stands on it. */
  entries: Uint8Array[];
};

/** A pairing as the two devices read it: the one that asked, and those on the list. */
export async function readPairing(
  db: Db | Tx,
  input: { accountId: string; sessionId: Uuid; request: string; now: Date },
): Promise<StoredPairing | null> {
  const { accountId, sessionId, request, now } = input;
  // index: chat_pairings_pkey, chat_devices_session
  const [row] = await db.execute<
    Pick<StoredPairing, 'offer' | 'answer'> & { place: string | null }
  >(
    sql`select p.offer, p.answer, p.place
        from chat_pairings p
        where p.id = ${request}::uuid and p.account_id = ${accountId}::uuid
          and p.expires_at > ${at(now)}
          and (p.session_id = ${sessionId}::uuid
            or exists (select 1 from chat_devices d
                       where d.session_id = ${sessionId}::uuid and d.account_id = p.account_id))`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  const list = row.answer !== null ? await readDeviceList(db, { accountId }) : null;
  const place = row.place === null ? null : Number(row.place);
  return { ...row, place, entries: list?.entries ?? [] };
}
