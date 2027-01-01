import { createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { idList, timestamptz as at } from '../store/params.ts';
import { after, bytesOfHex, bytesParam } from './bytes.ts';
import { holdDeviceOfSession } from './sessions.ts';

// The server's part of the key of a browser's store. It opens nothing by itself: the other key lies in the
// browser and cannot be taken out of it. It is worked out each time and stored nowhere, neither here nor
// there, so whoever has the browser needs a live session of the account as well.
//
// "Log out everywhere" sets the stores of the other browsers aside instead of having them deleted: for
// thirty days a device of the list opens them again, and a mere sign-in does not. An end that nobody chose
// from elsewhere changes nothing: a session that ran out, a sign-out in the browser itself, a ban.
//
// No row is taken away but with its account, also when its time is over: a store the server does not know
// counts as one from after a backup, and gets its part.
//
// Locks, after the session's row, which the application holds: the devices of the account, and only then
// its stores by id.

/** The keys of the server, by their versions from 1 on. One that stores were sealed with is never dropped. */
export type PartKeys = { newest: number; keyOf: (version: number) => Uint8Array | null };

export type GivenPart =
  { state: 'open'; version: number; part: Uint8Array } | { state: 'aside' | 'over' | 'none' };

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

const bytesOrNull = (bytes: Uint8Array | null) =>
  bytes === null ? sql`null::bytea` : bytesParam(bytes);

const asideEnds = (asideAt: Date): Date => after(asideAt, PROTECTED_LIMITS.storeAsideSeconds);

/**
 * The part for a store of the account of a live session. The application checks the session and holds its
 * row in the same transaction (`for key share`): else a new store could come in while somebody signs out
 * everywhere, and stay open. A store the server does not know is one from after the backup that was
 * restored, for no row is ever taken away: it gets its part and is known again.
 */
export async function givePart(
  tx: Tx,
  keys: PartKeys,
  input: {
    accountId: Uuid;
    sessionId: Uuid;
    store: Uuid;
    version: number | null;
    isFirst: boolean;
    now: Date;
  },
): Promise<GivenPart> {
  const { accountId, sessionId, store, isFirst, now } = input;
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
    const { storesPerAccount: few, storesKnownPerAccount: all } = PROTECTED_LIMITS;
    if (!(await hasRoom(tx, accountId, isFirst ? few : all))) return { state: 'none' };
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
  // Whose it is now, for the day that session is ended from another device.
  await tx.execute<never>(
    sql`update chat_stores set session_id = ${sessionId}::uuid
        where account_id = ${accountId}::uuid and id = ${store}::uuid and aside_at is null
          and session_id is distinct from ${sessionId}::uuid`,
  );
  const value = await valueOf(tx, accountId);
  return { state: 'open', version, part: partOf(key, accountId, value, store) };
}

async function hasRoom(tx: Tx, accountId: Uuid, most: number): Promise<boolean> {
  // index: chat_stores_pkey
  const [row] = await tx.execute<{ count: number }>(
    sql`select count(*)::int as count from chat_stores where account_id = ${accountId}::uuid`,
    'objects',
  );
  return (row?.count ?? 0) < most;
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
 * In the transaction that ends sessions, after they are gone. `keep`: "Log out everywhere", and the store
 * of the page that pressed. `sessionId`: one session was ended from another device. One that is set aside
 * already keeps its own thirty days.
 *
 * A backup knows nothing of it, so the application writes the answer beside its backups, sealed, for it
 * names an account; `replayStoresAside` takes it back in after a restore. It names at most
 * `storesKnownPerAccount` stores.
 */
export async function setStoresAside(
  tx: Tx,
  input: { accountId: Uuid; which: { keep: Uuid | null } | { sessionId: Uuid }; now: Date },
): Promise<{ stores: Uuid[]; identity: Uint8Array | null }> {
  const { accountId, which, now } = input;
  const those =
    'sessionId' in which
      ? sql`session_id = ${which.sessionId}::uuid`
      : sql`(${which.keep}::uuid is null or id <> ${which.keep}::uuid)`;
  // index: chat_identities_current
  const [current] = await tx.execute<{ identity: Uint8Array }>(
    sql`select identity from chat_identities
        where account_id = ${accountId}::uuid and state = 'current'`,
    'objects',
  );
  const identity = current?.identity ?? null;
  // index: chat_stores_pkey
  const gone = await tx.execute<{ id: Uuid }>(
    sql`with held as (
          select id from chat_stores
          where account_id = ${accountId}::uuid and aside_at is null and ${those}
          order by id for update
        )
        update chat_stores s
        set aside_at = ${at(now)}, asked_at = null, aside_identity = ${bytesOrNull(identity)}
        from held where s.account_id = ${accountId}::uuid and s.id = held.id
        returning s.id`,
    'objects',
  );
  return { stores: gone.map(({ id }) => id), identity };
}

/**
 * After a restore, for each answer of `setStoresAside` that was given since the backup. A store the
 * backup does not have is one again, and set aside. All of them get thirty days from now: one may have
 * been opened again in between, and nobody loses chats by a restore. May be said again.
 */
export async function replayStoresAside(
  tx: Tx,
  input: { accountId: Uuid; stores: readonly Uuid[]; identity: Uint8Array | null; now: Date },
): Promise<number> {
  const { accountId, stores, identity, now } = input;
  if (stores.length === 0) return 0;
  // index: chat_stores_pkey
  const done = await tx.execute<never>(
    sql`insert into chat_stores as s (account_id, id, aside_at, aside_identity)
        select ${accountId}::uuid, given.id, ${at(now)}, ${bytesOrNull(identity)}
        from (select distinct unnest(${idList(stores)}) as id order by id) given
        on conflict (account_id, id) do update
          set aside_at = excluded.aside_at, aside_identity = excluded.aside_identity, asked_at = null
          where s.aside_at is null`,
  );
  return done.rowCount ?? 0;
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
