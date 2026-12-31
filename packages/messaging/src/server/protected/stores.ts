import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { after, bytesOfHex, bytesParam } from './bytes.ts';
import { holdDeviceOfSession } from './sessions.ts';

// The server's part of the key of a browser's store. It opens nothing by itself: the other key lies in the
// browser and cannot be taken out of it. It is worked out each time and stored nowhere, neither here nor
// there, so whoever has the browser needs a live session of the account as well.
//
// "Log out everywhere" sets the stores of the other browsers aside instead of having them deleted: for
// thirty days a device of the list opens them again, and a mere sign-in does not.

/** The keys of the server, by their versions from 1 on. One that stores were sealed with is never dropped. */
export type PartKeys = { newest: number; keyOf: (version: number) => Uint8Array | null };

export type GivenPart =
  | { state: 'open'; version: number; part: Uint8Array }
  | { state: 'aside' | 'over' | 'none' };

const KEY_BYTES = 32;
const VALUE_BYTES = 32;
/** Every field after it has a fixed length, so that no two inputs are the same bytes. */
const LABEL = 'private chats, part of a store, 1\0';

const idBytes = (id: Uuid): Uint8Array => bytesOfHex(id.replaceAll('-', '').toLowerCase());

function partOf(key: Uint8Array, account: Uuid, value: Uint8Array, store: Uuid): Uint8Array {
  return createHmac('sha256', key)
    .update(LABEL)
    .update(idBytes(account))
    .update(value)
    .update(idBytes(store))
    .digest();
}

const asideEnds = (asideAt: Date): Date => after(asideAt, PROTECTED_LIMITS.storeAsideSeconds);

/**
 * The part for a store of the account of a live session, which the application has checked. A store the
 * server does not know is one from after the backup that was restored, for no row is ever taken away: it
 * gets its part and is known again.
 */
export async function givePart(
  tx: Tx,
  keys: PartKeys,
  input: { accountId: Uuid; store: Uuid; version: number | null; isFirst: boolean; now: Date },
): Promise<GivenPart> {
  const { accountId, store, isFirst, now } = input;
  const version = input.version ?? keys.newest;
  const key = keys.keyOf(version);
  if (key === null) return { state: 'none' };
  if (key.length < KEY_BYTES) throw new RangeError('The key of the parts is too short.');

  const read = async () => {
    // index: chat_stores_pkey
    const [row] = await tx.execute<{ asideAt: Date | null }>(
      sql`select aside_at as "asideAt" from chat_stores
          where account_id = ${accountId}::uuid and id = ${store}::uuid`,
      'objects',
    );
    return row;
  };
  let row = await read();
  if (row === undefined) {
    if (isFirst && !(await hasRoom(tx, accountId))) return { state: 'none' };
    await tx.execute<never>(
      sql`insert into chat_stores (account_id, id) values (${accountId}::uuid, ${store}::uuid)
          on conflict (account_id, id) do nothing`,
    );
    row = await read();
  }
  if (row !== undefined && row.asideAt !== null) {
    const asideAt = new Date(row.asideAt);
    if (asideEnds(asideAt) <= now) return { state: 'over' };
    await tx.execute<never>(
      sql`update chat_stores set asked_at = ${at(now)}
          where account_id = ${accountId}::uuid and id = ${store}::uuid and aside_at is not null`,
    );
    return { state: 'aside' };
  }
  const value = await valueOf(tx, accountId);
  return { state: 'open', version, part: partOf(key, accountId, value, store) };
}

async function hasRoom(tx: Tx, accountId: Uuid): Promise<boolean> {
  // index: chat_stores_pkey
  const [row] = await tx.execute<{ count: number }>(
    sql`select count(*)::int as count from chat_stores where account_id = ${accountId}::uuid`,
    'objects',
  );
  return (row?.count ?? 0) < PROTECTED_LIMITS.storesPerAccount;
}

/** Made with the first store of an account. Two that come at once get the same one. */
async function valueOf(tx: Tx, accountId: Uuid): Promise<Uint8Array> {
  const read = async () => {
    // index: chat_store_values_pkey
    const [row] = await tx.execute<{ value: Uint8Array }>(
      sql`select value from chat_store_values where account_id = ${accountId}::uuid`,
      'objects',
    );
    return row?.value;
  };
  const found = await read();
  if (found !== undefined) return found;
  await tx.execute<never>(
    sql`insert into chat_store_values (account_id, value)
        values (${accountId}::uuid, ${bytesParam(randomBytes(VALUE_BYTES))})
        on conflict (account_id) do nothing`,
  );
  const made = await read();
  if (made === undefined) throw new Error('The value of an account was not stored.');
  return made;
}

/**
 * "Log out everywhere": in the transaction that ends the sessions. `keep` is the store of the page that
 * pressed. One that is set aside already keeps its own thirty days.
 */
export async function setStoresAside(
  tx: Tx,
  input: { accountId: Uuid; keep: Uuid | null; now: Date },
): Promise<number> {
  const { accountId, keep, now } = input;
  // index: chat_stores_pkey, chat_identities_current
  const gone = await tx.execute<never>(
    sql`update chat_stores
        set aside_at = ${at(now)}, asked_at = null,
            aside_identity = (select identity from chat_identities
                              where account_id = ${accountId}::uuid and state = 'current')
        where account_id = ${accountId}::uuid and aside_at is null
          and (${keep}::uuid is null or id <> ${keep}::uuid)`,
  );
  return gone.rowCount ?? 0;
}

/** The stores that wait for a yes, the one that asked last first. For a session with a listed device. */
export async function readStoresAside(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; now: Date },
): Promise<{ store: Uuid; asideAt: Date; askedAt: Date }[]> {
  const { accountId, now } = input;
  if ((await holdDeviceOfSession(tx, input)) === null) return [];
  // index: chat_stores_pkey, chat_identities_current
  const rows = await tx.execute<{ store: Uuid; asideAt: Date; askedAt: Date }>(
    sql`select s.id as store, s.aside_at as "asideAt", s.asked_at as "askedAt" from chat_stores s
        join chat_identities i on i.account_id = s.account_id and i.state = 'current'
                              and i.identity = s.aside_identity
        where s.account_id = ${accountId}::uuid and s.asked_at is not null
          and s.aside_at > ${at(after(now, -PROTECTED_LIMITS.storeAsideSeconds))}
        order by s.asked_at desc`,
    'objects',
  );
  return rows.map(({ store, asideAt, askedAt }) => ({
    store,
    asideAt: new Date(asideAt),
    askedAt: new Date(askedAt),
  }));
}

/**
 * Gives a store its part again. Only for a session with a device of the very list that was current when
 * the store was set aside: whoever has the mailbox alone can sign in and begin a new list, and gets
 * nothing by that.
 */
export async function openStore(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; store: Uuid; now: Date },
): Promise<{ ok: true } | { ok: false; code: 'device_not_active' | 'not_found' }> {
  const { accountId, store, now } = input;
  if ((await holdDeviceOfSession(tx, input)) === null) {
    return { ok: false, code: 'device_not_active' };
  }
  // index: chat_stores_pkey, chat_identities_current
  const opened = await tx.execute<never>(
    sql`update chat_stores s set aside_at = null, aside_identity = null, asked_at = null
        from chat_identities i
        where s.account_id = ${accountId}::uuid and s.id = ${store}::uuid
          and s.aside_at > ${at(after(now, -PROTECTED_LIMITS.storeAsideSeconds))}
          and i.account_id = s.account_id and i.state = 'current'
          and i.identity = s.aside_identity`,
  );
  return (opened.rowCount ?? 0) === 1 ? { ok: true } : { ok: false, code: 'not_found' };
}
