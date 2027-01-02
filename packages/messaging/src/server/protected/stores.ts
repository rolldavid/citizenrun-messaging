import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { idList, timestamptz as at } from '../store/params.ts';
import { after, bytesOfHex, bytesParam } from './bytes.ts';
import { holdDeviceOfSession } from './sessions.ts';

// The server's part of the key of a browser's store. It opens nothing by itself: the other key lies in the
// browser and cannot be taken out of it. It is worked out each time from the key of the server, the account
// and the store, and stored nowhere, neither here nor there: whoever has the browser needs a live session of
// the account as well, and after a restore of the database the part is the same.
//
// "Log out everywhere" sets the stores of the other browsers aside instead of having them deleted: for
// thirty days a device of the list opens them again, and a mere sign-in does not. An end that nobody chose
// from elsewhere changes nothing: a session that ran out, a sign-out in the browser itself, a ban.
//
// The yes is for one session that asked, and for no other: somebody who copied the browser's files could ask
// beside its owner. For every other session the store stays aside, and may be asked about at any time.
// Whoever copied the session with the files is that session for the server. Once the person signs out in the
// session that has the yes, the store is open as any other is: that person may have no device any more that
// could say the next one.
//
// No row is taken away but with its account, also when its time is over: a store the server does not know
// counts as one from after a backup, and gets its part.
//
// Locks, after the rows of the account and of the session, which the application holds in this order: the
// devices of the account, only then its stores by id, and after a store who asked for it.

/** The keys of the server, by their versions from 1 on. One that stores were sealed with is never dropped. */
export type PartKeys = { newest: number; keyOf: (version: number) => Uint8Array | null };

export type GivenPart =
  { state: 'open'; version: number; part: Uint8Array } | { state: 'aside' | 'over' | 'none' };

const KEY_BYTES = 32;
const DAY_SECONDS = 86_400;
/** Both ids after it are 16 bytes, so that no two pairs are the same input. */
const LABEL = 'private chats, part of a store, 2\0';

const idBytes = (id: Uuid): Uint8Array => bytesOfHex(id.replaceAll('-', '').toLowerCase());

function partOf(key: Uint8Array, account: Uuid, store: Uuid): Uint8Array {
  return createHmac('sha256', key)
    .update(LABEL)
    .update(idBytes(account))
    .update(idBytes(store))
    .digest();
}

const bytesOrNull = (bytes: Uint8Array | null) =>
  bytes === null ? sql`null::bytea` : bytesParam(bytes);

const asideEnds = (asideAt: Date): Date => after(asideAt, PROTECTED_LIMITS.storeAsideSeconds);

/**
 * Why a store was set aside: by a list that somebody began anew, or, as null, because its person closed it. Only the
 * first can be given back without a yes, and a closing of the person always counts more.
 */
export type AsideCause = 'fresh_start' | null;

/** One that waits for a yes, and one of the sessions that asked for it. */
export type StoreAside = {
  store: Uuid;
  asideAt: Date;
  askedAt: Date;
  session: Uuid;
  browser: StoreBrowser | null;
};

/** For the question on a screen. Short words of the application's own, never what a browser sent. */
export type StoreBrowser = { name: string; system: string };

/**
 * The part for a store of the account of a live session. The application holds the account's row (`for no
 * key update`, as whoever signs out everywhere does first), checks the session and holds its row in the
 * same transaction (`for key share`): else a new store could come in while somebody signs out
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
    browser: StoreBrowser | null;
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
    const [row] = await tx.execute<{ asideAt: Date | null; openedAt: Date | null }>(
      sql`select aside_at as "asideAt", opened_at as "openedAt" from chat_stores
          where account_id = ${accountId}::uuid and id = ${store}::uuid for no key update`,
      'objects',
    );
    return row;
  };
  let row = await read();
  if (row === undefined) {
    const { storesPerAccount: few, storesKnownPerAccount: all } = PROTECTED_LIMITS;
    // index: users_pkey. One after the other, or many at once would all be counted as the last one.
    await tx.execute<never>(
      sql`select 1 from users where id = ${accountId}::uuid for no key update`,
    );
    if (!(await hasRoom(tx, accountId, isFirst ? few : all, now))) return { state: 'none' };
    await tx.execute<never>(
      sql`insert into chat_stores (account_id, id, known_at)
          values (${accountId}::uuid, ${store}::uuid, ${at(now)})
          on conflict (account_id, id) do nothing`,
    );
    row = await read();
  }
  if (row !== undefined && row.asideAt !== null) {
    if (!(await hasYes(tx, input))) {
      if (row.openedAt === null && asideEnds(new Date(row.asideAt)) <= now) {
        return { state: 'over' };
      }
      await noteAsk(tx, input);
      return { state: 'aside' };
    }
    await followList(tx, input);
  }
  // Whose it is now, for the day that session is ended from another device.
  await tx.execute<never>(
    sql`update chat_stores set session_id = ${sessionId}::uuid
        where account_id = ${accountId}::uuid and id = ${store}::uuid
          and session_id is distinct from ${sessionId}::uuid`,
  );
  return { state: 'open', version, part: partOf(key, accountId, store) };
}

type OfStore = { accountId: Uuid; sessionId: Uuid; store: Uuid };

/** Whether a device of the list said yes to this session, since the store was set aside. */
async function hasYes(tx: Tx, { accountId, sessionId, store }: OfStore): Promise<boolean> {
  // index: chat_store_asks_pkey
  const rows = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_store_asks
        where account_id = ${accountId}::uuid and store_id = ${store}::uuid
          and session_id = ${sessionId}::uuid and opened_at is not null`,
    'objects',
  );
  return rows.length > 0;
}

/**
 * Notes that this session waits for a yes. With the store's row held, so that no more come in than there is
 * room for: one more is not asked about, and pushes none out that was there before.
 */
async function noteAsk(
  tx: Tx,
  {
    accountId,
    sessionId,
    store,
    browser,
    now,
  }: OfStore & { browser: StoreBrowser | null; now: Date },
): Promise<void> {
  const [name, system] = [browser?.name ?? null, browser?.system ?? null];
  // index: chat_store_asks_pkey
  await tx.execute<never>(
    sql`insert into chat_store_asks (account_id, store_id, session_id, asked_at, browser, system)
        select ${accountId}::uuid, ${store}::uuid, ${sessionId}::uuid, ${at(now)},
               ${name}::text, ${system}::text
        where (select count(*) from chat_store_asks
               where account_id = ${accountId}::uuid and store_id = ${store}::uuid
                 and session_id <> ${sessionId}::uuid) < ${PROTECTED_LIMITS.askersPerStore}
        on conflict (account_id, store_id, session_id) do update
          set asked_at = excluded.asked_at, browser = excluded.browser, system = excluded.system`,
  );
}

/**
 * The session that got the yes has a device on the list of now, which another one may have replaced since:
 * from here on a device of this list may say the next yes. Else a browser that was let in once would be
 * shut for good after its next sign-out.
 */
async function followList(tx: Tx, { accountId, sessionId, store }: OfStore): Promise<void> {
  // index: chat_devices_session, chat_identities_current, chat_stores_pkey
  await tx.execute<never>(
    sql`update chat_stores s set aside_identity = i.identity from chat_identities i
        where s.account_id = ${accountId}::uuid and s.id = ${store}::uuid
          and i.account_id = s.account_id and i.state = 'current'
          and s.aside_identity is distinct from i.identity
          and exists (select 1 from chat_devices d
                      where d.session_id = ${sessionId}::uuid and d.account_id = s.account_id
                        and d.status = 'active')`,
  );
}

/** Aside, and still to be opened: for thirty days, or at any time where a yes was given before. */
const mayBeOpened = (now: Date) =>
  sql`(s.aside_at > ${at(after(now, -PROTECTED_LIMITS.storeAsideSeconds))} or s.opened_at is not null)`;

/**
 * Those that are over take no room, and only some new ones come in a day: else somebody with a session could
 * use it up for good. Those that were set aside since are not among these: whoever signs out everywhere gets
 * rid of what a stranger has used up of the day.
 */
async function hasRoom(tx: Tx, accountId: Uuid, most: number, now: Date): Promise<boolean> {
  // index: chat_stores_pkey
  const [row] = await tx.execute<{ count: number; fresh: number }>(
    sql`select count(*) filter (where s.aside_at is null or ${mayBeOpened(now)})::int as count,
               count(*) filter (where s.aside_at is null
                                  and s.known_at > ${at(after(now, -DAY_SECONDS))})::int as fresh
        from chat_stores s where s.account_id = ${accountId}::uuid`,
    'objects',
  );
  return (row?.count ?? 0) < most && (row?.fresh ?? 0) < PROTECTED_LIMITS.newStoresPerDay;
}

/**
 * The stores that a yes has opened for this session. Where its own person signs out in it, here or
 * everywhere, the application asks for them in the transaction that ends it, once it holds the session's row
 * (`for update`) and before the row is gone: what was asked and answered goes with it. Then `leaveStores`.
 */
export async function storesOfYes(
  tx: Tx,
  { accountId, sessionId }: { accountId: Uuid; sessionId: Uuid },
): Promise<Uuid[]> {
  // index: chat_store_asks_session
  const rows = await tx.execute<{ id: Uuid }>(
    sql`select store_id as id from chat_store_asks
        where session_id = ${sessionId}::uuid and account_id = ${accountId}::uuid
          and opened_at is not null order by store_id`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

/**
 * The open stores that had their part last in this session: those of the browser it is in, for "Log out
 * everywhere" where the page names none. It says so still when the session is gone.
 */
export async function storesOfSession(
  tx: Tx,
  { accountId, sessionId }: { accountId: Uuid; sessionId: Uuid },
): Promise<Uuid[]> {
  // index: chat_stores_pkey
  const rows = await tx.execute<{ id: Uuid }>(
    sql`select id from chat_stores
        where account_id = ${accountId}::uuid and session_id = ${sessionId}::uuid
          and aside_at is null order by id`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

/**
 * These stores are open for every session of the account again, as they were before they were set aside. After
 * the session is gone that had the yes, and before `setStoresAside`, which keeps them. One that was set aside anew
 * since the yes stays closed.
 */
export async function leaveStores(
  tx: Tx,
  { accountId, stores }: { accountId: Uuid; stores: readonly Uuid[] },
): Promise<void> {
  if (stores.length === 0) return;
  // index: chat_stores_pkey
  const left = await tx.execute<{ id: Uuid }>(
    sql`with held as (
          select id from chat_stores
          where account_id = ${accountId}::uuid and id = any(${idList(stores)}) and opened_at is not null
          order by id for update
        )
        update chat_stores s
        set aside_at = null, aside_identity = null, opened_at = null, aside_cause = null
        from held where s.account_id = ${accountId}::uuid and s.id = held.id
        returning s.id`,
    'objects',
  );
  await forgetAsks(
    tx,
    accountId,
    left.map(({ id }) => id),
  );
}

/**
 * The same person signed in over the session of this browser, which is gone: what it had is the new one's. So an
 * end of that one from another device finds the store, and a yes stays one. `stores` are those of `storesOfYes`.
 */
export async function carryStores(
  tx: Tx,
  input: { accountId: Uuid; from: Uuid; to: Uuid; stores: readonly Uuid[]; now: Date },
): Promise<void> {
  const { accountId, from, to, stores, now } = input;
  // index: chat_stores_pkey
  await tx.execute<never>(
    sql`with held as (
          select id from chat_stores
          where account_id = ${accountId}::uuid and session_id = ${from}::uuid order by id for update
        )
        update chat_stores s set session_id = ${to}::uuid
        from held where s.account_id = ${accountId}::uuid and s.id = held.id`,
  );
  if (stores.length === 0) return;
  // index: chat_stores_pkey, chat_store_asks_pkey
  await tx.execute<never>(
    sql`insert into chat_store_asks (account_id, store_id, session_id, asked_at, opened_at)
        select s.account_id, s.id, ${to}::uuid, ${at(now)}, ${at(now)} from chat_stores s
        where s.account_id = ${accountId}::uuid and s.id = any(${idList(stores)})
          and s.opened_at is not null
        on conflict (account_id, store_id, session_id) do nothing`,
  );
}

/**
 * In the transaction that ends sessions, after they are gone. `keep`: "Log out everywhere", and the stores of the
 * page that pressed: the one it names, or else those of `storesOfSession`, and those of `storesOfYes`.
 * `sessionId`: one session was ended from another device. One that is set aside already keeps its own thirty
 * days, and one that a yes had opened gets new ones. What a fresh start had set aside is from now on closed by its
 * person, when `cause` says so, and keeps its days; a fresh start changes nothing in one that is aside.
 *
 * A backup knows nothing of it, so the application writes the answer beside its backups, sealed, for it
 * names an account; `replayStoresAside` takes it back in after a restore. There is no end to how many it
 * names, so an entry of a fixed size takes them in groups. Every yes before it is worth nothing any more.
 */
export async function setStoresAside(
  tx: Tx,
  input: {
    accountId: Uuid;
    which: { keep: readonly Uuid[] } | { sessionId: Uuid };
    cause: AsideCause;
    now: Date;
  },
): Promise<{ stores: Uuid[]; identity: Uint8Array | null }> {
  const { accountId, which, cause, now } = input;
  const those =
    'sessionId' in which
      ? sql`session_id = ${which.sessionId}::uuid`
      : sql`id <> all(${idList(which.keep)})`;
  const identity = await identityNow(tx, accountId);
  const stores = await close(tx, { accountId, those, cause, identity, now });
  return { stores, identity };
}

async function identityNow(tx: Tx, accountId: Uuid): Promise<Uint8Array | null> {
  // index: chat_identities_current
  const [current] = await tx.execute<{ identity: Uint8Array }>(
    sql`select identity from chat_identities
        where account_id = ${accountId}::uuid and state = 'current'`,
    'objects',
  );
  return current?.identity ?? null;
}

/** Open for every session, or for the one that got a yes. */
const isOpen = sql`(aside_at is null or opened_at is not null)`;

/** Sets `those` of them aside that are open, and takes the other cause off those that are aside by it. */
async function close(
  tx: Tx,
  input: {
    accountId: Uuid;
    those: SQL;
    cause: AsideCause;
    identity: Uint8Array | null;
    now: Date;
  },
): Promise<Uuid[]> {
  const { accountId, those, cause, identity, now } = input;
  // index: chat_stores_pkey
  const closed = await tx.execute<{ id: Uuid }>(
    sql`with held as (
          select id, ${isOpen} as open from chat_stores
          where account_id = ${accountId}::uuid and ${those}
            and (${isOpen} or (aside_cause is not null and ${cause}::text is null))
          order by id for update
        )
        update chat_stores s
        set aside_at = case when held.open then ${at(now)} else s.aside_at end,
            aside_identity = case when held.open then ${bytesOrNull(identity)}
                                  else s.aside_identity end,
            opened_at = null, aside_cause = ${cause}::text
        from held where s.account_id = ${accountId}::uuid and s.id = held.id
        returning s.id`,
    'objects',
  );
  const stores = closed.map(({ id }) => id);
  await forgetAsks(tx, accountId, stores);
  return stores;
}

/** Open for every session again. */
async function giveBack(tx: Tx, accountId: Uuid, those: SQL): Promise<Uuid[]> {
  // index: chat_stores_pkey
  const given = await tx.execute<{ id: Uuid }>(
    sql`with held as (
          select id from chat_stores
          where account_id = ${accountId}::uuid and aside_cause = 'fresh_start' and ${those}
          order by id for update
        )
        update chat_stores s
        set aside_at = null, aside_identity = null, opened_at = null, aside_cause = null
        from held where s.account_id = ${accountId}::uuid and s.id = held.id
        returning s.id`,
    'objects',
  );
  const stores = given.map(({ id }) => id);
  await forgetAsks(tx, accountId, stores);
  return stores;
}

/**
 * For "This wasn't me": `since` is when the first of the ways to sign in was added that are taken off. Stores the
 * server has known only since then are closed as by their person, for one of them may be the stranger's. Those a
 * fresh start closed since then are open again. What the person closed stays closed.
 */
export async function settleStoresSince(
  tx: Tx,
  { accountId, since, now }: { accountId: Uuid; since: Date; now: Date },
): Promise<{ aside: Uuid[]; back: Uuid[]; identity: Uint8Array | null }> {
  // All of them at once, by id, so that the two steps below hold them in no other order.
  await tx.execute<never>(
    sql`select 1 from chat_stores where account_id = ${accountId}::uuid
          and (${isOpen} or aside_cause is not null) order by id for update`,
  );
  const identity = await identityNow(tx, accountId);
  const those = sql`known_at >= ${at(since)}`;
  const aside = await close(tx, { accountId, those, cause: null, identity, now });
  const back = await giveBack(
    tx,
    accountId,
    sql`aside_at >= ${at(since)} and (known_at is null or known_at < ${at(since)})`,
  );
  return { aside, back, identity };
}

async function forgetAsks(tx: Tx, accountId: Uuid, stores: readonly Uuid[]): Promise<void> {
  if (stores.length === 0) return;
  // index: chat_store_asks_pkey
  await tx.execute<never>(
    sql`delete from chat_store_asks
        where account_id = ${accountId}::uuid and store_id = any(${idList(stores)})`,
  );
}

/**
 * After a restore, for each answer of `setStoresAside` that was given since the backup. A store the
 * backup does not have is one again, and set aside. All of them get thirty days from now: one may have
 * been opened again in between, and nobody loses chats by a restore. May be said again, and in the order in which
 * they were given: a closing of the person counts more than a fresh start, whichever comes first.
 */
export async function replayStoresAside(
  tx: Tx,
  input: {
    accountId: Uuid;
    stores: readonly Uuid[];
    identity: Uint8Array | null;
    cause: AsideCause;
    now: Date;
  },
): Promise<number> {
  const { accountId, stores, identity, cause, now } = input;
  if (stores.length === 0) return 0;
  // index: chat_stores_pkey
  const done = await tx.execute<{ id: Uuid }>(
    sql`insert into chat_stores as s (account_id, id, aside_at, aside_identity, aside_cause)
        select ${accountId}::uuid, given.id, ${at(now)}, ${bytesOrNull(identity)}, ${cause}::text
        from (select distinct unnest(${idList(stores)}) as id order by id) given
        on conflict (account_id, id) do update
          set aside_at = excluded.aside_at, aside_identity = excluded.aside_identity,
              opened_at = null, aside_cause = excluded.aside_cause
          where s.aside_at is null or s.opened_at is not null
            or (s.aside_cause is not null and excluded.aside_cause is null)
        returning s.id`,
    'objects',
  );
  await forgetAsks(
    tx,
    accountId,
    done.map(({ id }) => id),
  );
  return done.length;
}

/**
 * After a restore, for the stores that `settleStoresSince` gave back since the backup: how many were still aside by
 * a fresh start. One that the backup does not have is open anyway.
 */
export async function replayStoresBack(
  tx: Tx,
  { accountId, stores }: { accountId: Uuid; stores: readonly Uuid[] },
): Promise<number> {
  if (stores.length === 0) return 0;
  return (await giveBack(tx, accountId, sql`id = any(${idList(stores)})`)).length;
}

/**
 * After a restore: thirty days from now for every store that was set aside after `asideAfter`, which is
 * thirty days before the backup. One may have been opened since, and the database does not know it. May be
 * said again.
 */
export async function renewStoresAside(
  tx: Tx,
  { asideAfter, now }: { asideAfter: Date; now: Date },
): Promise<number> {
  // Read whole: once after a restore, while nobody is served.
  const done = await tx.execute<never>(
    sql`update chat_stores set aside_at = ${at(now)}
        where aside_at > ${at(asideAfter)} and opened_at is null`,
  );
  return done.rowCount ?? 0;
}

/**
 * The sessions that wait for a yes, each with its store, the one that asked last first. For a session with
 * a listed device. The application leaves out those whose session is over, and says when the others signed
 * in.
 */
export async function readStoresAside(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; now: Date },
): Promise<StoreAside[]> {
  const { accountId, now } = input;
  if ((await holdDeviceOfSession(tx, input)) === null) return [];
  // index: chat_stores_pkey, chat_identities_current
  const rows = await tx.execute<
    Omit<StoreAside, 'browser'> & { name: string | null; system: string | null }
  >(
    sql`select s.id as store, s.aside_at as "asideAt", a.asked_at as "askedAt",
               a.session_id as session, a.browser as name, a.system
        from chat_stores s
        join chat_identities i on i.account_id = s.account_id and i.state = 'current'
                              and i.identity = s.aside_identity
        join chat_store_asks a on a.account_id = s.account_id and a.store_id = s.id
                              and a.opened_at is null
        where s.account_id = ${accountId}::uuid and ${mayBeOpened(now)}
        order by a.asked_at desc`,
    'objects',
  );
  return rows.map(({ store, session, asideAt, askedAt, name, system }) => ({
    ...{ store, session, asideAt: new Date(asideAt), askedAt: new Date(askedAt) },
    browser: name === null || system === null ? null : { name, system },
  }));
}

/**
 * The sessions in which a device could say the yes for this store now, but for the one that asks: of a device that
 * counts on the list under which the store was set aside. `device` is the one the store belongs to, where the
 * application knows it: that browser is closed itself, also where its person signed in there a second time. For
 * the words in the closed browser; the application leaves out those whose session is over. None once the thirty
 * days are over, for then nobody can say it.
 */
export async function sessionsForYes(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; store: Uuid; device: Uuid | null; now: Date },
): Promise<Uuid[]> {
  const { accountId, sessionId, store, device, now } = input;
  // index: chat_stores_pkey, chat_identities_current, chat_devices_account
  const rows = await tx.execute<{ id: Uuid }>(
    sql`select d.session_id as id from chat_stores s
        join chat_identities i on i.account_id = s.account_id and i.state = 'current'
                              and i.identity = s.aside_identity
        join chat_devices d on d.account_id = s.account_id and d.status = 'active'
                           and d.session_id is not null and d.session_id <> ${sessionId}::uuid
                           and d.id is distinct from ${device}::uuid
        where s.account_id = ${accountId}::uuid and s.id = ${store}::uuid and ${mayBeOpened(now)}
        order by d.session_id`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

/**
 * After a no: whether the device of this session may end another one, `ofSession`, that waits for the store. The
 * application ends it in the same transaction, as it ends any one from another device, and what it asked goes with
 * it. The store stays aside as it was and keeps its days. Nobody ends their own session by this.
 */
export async function mayEndAsker(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; store: Uuid; ofSession: Uuid; now: Date },
): Promise<{ ok: true } | { ok: false; code: 'device_not_active' | 'not_found' }> {
  const { accountId, sessionId, store, ofSession, now } = input;
  if ((await holdDeviceOfSession(tx, input)) === null) {
    return { ok: false, code: 'device_not_active' };
  }
  if (!(await holdAside(tx, { accountId, store, now }))) return { ok: false, code: 'not_found' };
  // index: chat_store_asks_pkey
  const asks = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_store_asks
        where account_id = ${accountId}::uuid and store_id = ${store}::uuid
          and session_id = ${ofSession}::uuid and session_id <> ${sessionId}::uuid
          and opened_at is null`,
    'objects',
  );
  return asks.length > 0 ? { ok: true } : { ok: false, code: 'not_found' };
}

/** Holds a store about which a device of the list of now can still decide. False where there is none. */
async function holdAside(
  tx: Tx,
  { accountId, store, now }: { accountId: Uuid; store: Uuid; now: Date },
): Promise<boolean> {
  // index: chat_stores_pkey, chat_identities_current
  const held = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_stores s
        join chat_identities i on i.account_id = s.account_id and i.state = 'current'
                              and i.identity = s.aside_identity
        where s.account_id = ${accountId}::uuid and s.id = ${store}::uuid and ${mayBeOpened(now)}
        for no key update of s`,
    'objects',
  );
  return held.length > 0;
}

/**
 * Gives a store its part again, in the session that asked, `forSession`, as the question named it.
 * Only for a session with a device of the very list that was current when the store was set aside: whoever
 * has the mailbox alone can sign in and begin a new list, and gets nothing by that. The application makes
 * sure that `forSession` lives, and holds its row as with the part.
 */
export async function openStore(
  tx: Tx,
  input: { accountId: Uuid; sessionId: Uuid; store: Uuid; forSession: Uuid; now: Date },
): Promise<{ ok: true } | { ok: false; code: 'device_not_active' | 'not_found' }> {
  const { accountId, store, forSession, now } = input;
  if ((await holdDeviceOfSession(tx, input)) === null) {
    return { ok: false, code: 'device_not_active' };
  }
  if (!(await holdAside(tx, { accountId, store, now }))) return { ok: false, code: 'not_found' };
  // index: chat_store_asks_pkey
  const opened = await tx.execute<never>(
    sql`update chat_store_asks set opened_at = ${at(now)}
        where account_id = ${accountId}::uuid and store_id = ${store}::uuid
          and session_id = ${forSession}::uuid and opened_at is null`,
  );
  if ((opened.rowCount ?? 0) === 0) return { ok: false, code: 'not_found' };
  await tx.execute<never>(
    sql`update chat_stores set opened_at = ${at(now)}
        where account_id = ${accountId}::uuid and id = ${store}::uuid`,
  );
  return { ok: true };
}
