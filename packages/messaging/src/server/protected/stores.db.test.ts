import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import { databaseProblems } from '../store/check.ts';
import { testDatabase } from '../store/testing/database.ts';
import { DAY_MS, NOW, later, user } from '../store/testing/world.ts';
import { deviceLists } from './devices.ts';
import {
  givePart,
  openStore,
  readStoresAside,
  replayStoresAside,
  setStoresAside,
} from './stores.ts';
import type { PartKeys } from './stores.ts';
import { PROTECTED_PART_TABLES } from './tables.ts';
import { SECONDS, firstPhone, host, phone } from './testing/world.ts';
import type { Phone } from './testing/world.ts';

const db = testDatabase({
  also: [
    new URL('./testing/schema.sql', import.meta.url),
    new URL('./testing/schema-parts.sql', import.meta.url),
  ],
});
const values = [randomBytes(32), randomBytes(32)];
const keys: PartKeys = { newest: 2, keyOf: (version) => values[version - 1] ?? null };
type Session = { account: Uuid; session: Uuid };

/** A page asks: with `version` for a store that is sealed already. */
const ask = (
  { account, session }: Session,
  store: Uuid,
  {
    version = null,
    now = NOW,
    by = keys,
  }: { version?: number | null; now?: Date; by?: PartKeys } = {},
) =>
  db().transaction((tx) =>
    givePart(tx, by, {
      accountId: account,
      sessionId: session,
      store,
      version,
      isFirst: version === null,
      now,
    }),
  );
const partOf = async (...asked: Parameters<typeof ask>): Promise<string> => {
  const given = await ask(...asked);
  if (given.state !== 'open') throw new Error(given.state);
  expect(given.part).toHaveLength(32);
  return Buffer.from(given.part).toString('hex');
};
const aside = (
  { account }: Session,
  which: Parameters<typeof setStoresAside>[1]['which'],
  now = NOW,
) => db().transaction((tx) => setStoresAside(tx, { accountId: account, which, now }));
const everywhere = (one: Session, now = NOW) => aside(one, { keep: null }, now);
const waiting = ({ account, session }: Session, now = NOW) =>
  db().transaction((tx) => readStoresAside(tx, { accountId: account, sessionId: session, now }));
const open = ({ account, session }: Session, store: Uuid, now = NOW) =>
  db().transaction((tx) => openStore(tx, { accountId: account, sessionId: session, store, now }));
const days = (count: number) => later(count * DAY_MS);
/** Somebody who has the mailbox: a session of the account, and no device. */
const signedIn = ({ account }: Session): Session => ({ account, session: randomUUID() });

/** Whoever has a session starts fresh, with a list of their own. */
async function startsFresh({ account }: Session): Promise<Phone> {
  const other = await phone(account, 'web');
  const { entry } = await other.core.lists.first(SECONDS);
  const { resetIdentity } = deviceLists(host);
  const done = await db().transaction((tx) =>
    resetIdentity(tx, {
      accountId: account,
      sessionId: other.session,
      entry,
      signedInAt: NOW,
      now: NOW,
    }),
  );
  expect(done).toMatchObject({ ok: true });
  await other.core.lists.accepted(entry);
  return other;
}

describe('the server’s part of the key of a browser', () => {
  it('is the same each time, and another one for everything else', async () => {
    const ann = await firstPhone(db());
    const ben = await firstPhone(db());
    const [store, other] = [randomUUID(), randomUUID()];
    const part = await partOf(ann, store);
    expect(await partOf(ann, store)).toBe(part);
    // Another sign-in, and a page that names the version it was sealed with.
    expect(await partOf(signedIn(ann), store.toUpperCase(), { version: 2 })).toBe(part);
    const others = [
      await partOf(ann, store, { version: 1 }),
      await partOf(ann, other),
      await partOf(ben, store),
      await partOf(ann, store, { by: { newest: 2, keyOf: () => randomBytes(32) } }),
    ];
    expect(new Set([part, ...others]).size).toBe(5);
  });

  it('is worked out from the key of the server, the account and the store, and nothing else', async () => {
    const [account, store] = [randomUUID(), randomUUID()];
    await db().execute(sql`insert into users (id) values (${account}::uuid)`);
    const bytes = (id: Uuid) => Buffer.from(id.replaceAll('-', ''), 'hex');
    const part = createHmac('sha256', values[1] ?? '')
      .update('private chats, part of a store, 2\0')
      .update(Buffer.concat([bytes(account), bytes(store)]))
      .digest('hex');
    expect(await partOf({ account, session: randomUUID() }, store)).toBe(part);
  });

  // In the document as well: whoever works the part out elsewhere holds theirs against it.
  it('is the one of the example', async () => {
    const account = '0f1e2d3c-4b5a-4978-8695-a4b3c2d1e0f1';
    const store = '12345678-9abc-4def-8123-456789abcdef';
    await db().execute(sql`insert into users (id) values (${account}::uuid)`);
    const by = { newest: 1, keyOf: () => Uint8Array.from({ length: 32 }, (_, at) => at) };
    expect(await partOf({ account, session: randomUUID() }, store, { by })).toBe(
      '11984321da56aa11791a3256c25ca9b9c1b2e7f705394b1b8a25372e4f7831cc',
    );
  });

  it('is the same for two pages that ask at once for the first one of an account', async () => {
    const one = { account: await user(db()), session: randomUUID() };
    const store = randomUUID();
    const parts = await Promise.all([1, 2, 3, 4].map(() => partOf(one, store)));
    expect(new Set(parts).size).toBe(1);
  });

  it('is written down nowhere', async () => {
    const ann = await firstPhone(db());
    const part = await partOf(ann, randomUUID());
    const [row] = await db().execute<{ all: string }>(
      sql`select string_agg(s::text, '') as all from chat_stores s`,
      'objects',
    );
    expect(row?.all).toContain(ann.account);
    expect(row?.all).not.toContain(part);
  });

  it('is not given with a key the server does not have, nor with a short one', async () => {
    const ann = await firstPhone(db());
    expect(await ask(ann, randomUUID(), { version: 3 })).toEqual({ state: 'none' });
    const short: PartKeys = { newest: 1, keyOf: () => randomBytes(16) };
    await expect(ask(ann, randomUUID(), { by: short })).rejects.toThrow(RangeError);
  });

  it('has an end for new stores of one account, and none for those that are sealed', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const part = await partOf(ann, store);
    await db().execute(
      sql`insert into chat_stores (account_id, id)
          select ${ann.account}::uuid, gen_random_uuid()
          from generate_series(2, ${PROTECTED_LIMITS.storesPerAccount})`,
    );
    expect(await ask(ann, randomUUID())).toEqual({ state: 'none' });
    expect(await partOf(ann, store)).toBe(part);
    // One of after the backup that was restored.
    expect(await ask(ann, randomUUID(), { version: 2 })).toMatchObject({ state: 'open' });
    const { storesPerAccount: few, storesKnownPerAccount: all } = PROTECTED_LIMITS;
    await db().execute(
      sql`insert into chat_stores (account_id, id)
          select ${ann.account}::uuid, gen_random_uuid() from generate_series(${few + 2}::int, ${all}::int)`,
    );
    expect(await ask(ann, randomUUID(), { version: 2 })).toEqual({ state: 'none' });
    expect(await partOf(ann, store, { version: 2 })).toBe(part);
    expect((await everywhere(ann)).stores).toHaveLength(all);
    // Those that are over take no room, and no row goes.
    expect(await ask(ann, randomUUID(), { now: days(29) })).toEqual({ state: 'none' });
    expect(await ask(ann, randomUUID(), { now: days(30) })).toMatchObject({ state: 'open' });
    expect(await ask(ann, store, { version: 2, now: days(30) })).toEqual({ state: 'over' });
  });
});

describe('signing out everywhere', () => {
  it('sets every store aside but the one of the page that pressed', async () => {
    const ann = await firstPhone(db());
    const ben = await firstPhone(db());
    const [mine, other, his] = [randomUUID(), randomUUID(), randomUUID()];
    const part = await partOf(ann, mine);
    await partOf(ann, other);
    await partOf(ben, his);
    const done = await aside(ann, { keep: mine });
    expect(done.stores).toEqual([other]);
    expect(done.identity).toHaveLength(48);
    expect(await partOf(ann, mine)).toBe(part);
    expect(await ask(ben, his)).toMatchObject({ state: 'open' });
    // Signing in anew is not enough, and neither is a claim that it is empty.
    expect(await ask(signedIn(ann), other, { version: 2 })).toEqual({ state: 'aside' });
    expect(await ask(signedIn(ann), other)).toEqual({ state: 'aside' });
  });

  it('ends after thirty days for good, which a second time does not begin again', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    expect((await everywhere(ann, days(20))).stores).toEqual([]);
    expect(await ask(ann, store, { version: 2, now: days(29) })).toEqual({ state: 'aside' });
    expect(await waiting(ann, days(29))).toHaveLength(1);
    expect(await ask(ann, store, { version: 2, now: days(30) })).toEqual({ state: 'over' });
    expect(await waiting(ann, days(30))).toEqual([]);
    expect(await open(ann, store, days(30))).toEqual({ ok: false, code: 'not_found' });
    expect(await ask(ann, store, { now: days(400) })).toEqual({ state: 'over' });
  });

  it('is answered by a device of the list with one yes', async () => {
    const ann = await firstPhone(db());
    const [store, silent] = [randomUUID(), randomUUID()];
    const part = await partOf(ann, store);
    await partOf(ann, silent);
    await everywhere(ann);
    // Nobody is asked about a browser that is not used.
    expect(await waiting(ann)).toEqual([]);
    const thief = signedIn(ann);
    await ask(thief, store, { version: 2, now: days(1) });
    expect(await waiting(thief)).toEqual([]);
    expect(await open(thief, store)).toEqual({ ok: false, code: 'device_not_active' });
    expect(await waiting(ann, days(1))).toEqual([{ store, asideAt: NOW, askedAt: days(1) }]);
    expect(await open(ann, store, days(1))).toEqual({ ok: true });
    expect(await partOf(thief, store, { version: 2 })).toBe(part);
    expect(await waiting(ann, days(1))).toEqual([]);
    expect(await open(ann, store, days(1))).toEqual({ ok: false, code: 'not_found' });
    // The next time it has thirty days again.
    expect((await everywhere(ann, days(40))).stores.toSorted()).toEqual([store].toSorted());
    expect(await ask(ann, store, { version: 2, now: days(60) })).toEqual({ state: 'aside' });
  });

  it('is not answered by whoever starts fresh with the mailbox', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    const thief = await startsFresh(ann);
    await ask(thief, store, { version: 2 });
    expect(await waiting(thief)).toEqual([]);
    expect(await open(thief, store)).toEqual({ ok: false, code: 'not_found' });
    // A store of the new list is a matter of the new list.
    const own = randomUUID();
    await partOf(thief, own);
    await everywhere(ann);
    expect(await open(thief, own)).toEqual({ ok: true });
  });

  it('is not answered for another account', async () => {
    const [ann, ben] = [await firstPhone(db()), await firstPhone(db())];
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    expect(await open(ben, store)).toEqual({ ok: false, code: 'not_found' });
    expect(await ask(ann, store, { version: 2 })).toEqual({ state: 'aside' });
  });

  it('leaves no store open that came in at the same moment', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await db().execute(sql`create table if not exists test_sessions (id uuid primary key)`);
    await db().execute(sql`insert into test_sessions (id) values (${ann.session}::uuid)`);
    let ending: Promise<{ stores: Uuid[] }> | undefined;
    await db().transaction(async (tx) => {
      // What the application does before it calls.
      await tx.execute(
        sql`select 1 from test_sessions where id = ${ann.session}::uuid for key share`,
      );
      ending = db().transaction(async (other) => {
        await other.execute(sql`delete from test_sessions where id = ${ann.session}::uuid`);
        return setStoresAside(other, { accountId: ann.account, which: { keep: null }, now: NOW });
      });
      const { account: accountId, session: sessionId } = ann;
      const asked = { accountId, sessionId, store, version: null, isFirst: true, now: NOW };
      expect(await givePart(tx, keys, asked)).toMatchObject({ state: 'open' });
    });
    expect((await ending)?.stores).toEqual([store]);
  });
});

describe('ending one session from another device', () => {
  it('sets the store aside that had its part last in it, and no other', async () => {
    const ann = await firstPhone(db());
    const [laptop, office] = [signedIn(ann), signedIn(ann)];
    const [one, two] = [randomUUID(), randomUUID()];
    await partOf(laptop, one);
    await partOf(office, two);
    const again = signedIn(ann);
    await partOf(again, two, { version: 2 });
    expect((await aside(ann, { sessionId: office.session })).stores).toEqual([]);
    expect((await aside(ann, { sessionId: again.session })).stores).toEqual([two]);
    expect(await ask(laptop, one, { version: 2 })).toMatchObject({ state: 'open' });
    expect(await ask(signedIn(ann), two, { version: 2 })).toEqual({ state: 'aside' });
  });
});

describe('after a restore', () => {
  it('gives the same part again from a backup of before the first store of an account', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const before = await db().execute<{ id: Uuid }>(
      sql`select id from chat_stores where account_id = ${ann.account}::uuid`,
      'objects',
    );
    expect(before).toEqual([]);
    const part = await partOf(ann, store);
    // All that the server keeps of it, and nothing but its keys comes back.
    for (const table of PROTECTED_PART_TABLES) {
      await db().execute(sql`delete from ${table} where account_id = ${ann.account}::uuid`);
    }
    expect(await partOf(signedIn(ann), store, { version: 2 })).toBe(part);
  });

  it('gives the same part again, also to a store the backup does not have', async () => {
    const ann = await firstPhone(db());
    const [old, late] = [randomUUID(), randomUUID()];
    await partOf(ann, old);
    const part = await partOf(ann, late);
    await db().execute(sql`delete from chat_stores where id = ${late}::uuid`);
    expect(await partOf(ann, late, { version: 2 })).toBe(part);
    expect((await everywhere(ann)).stores.toSorted()).toEqual([old, late].toSorted());
  });

  it('sets aside again what the log names, known or not, and may be said twice', async () => {
    const ann = await firstPhone(db());
    const [known, late, other] = [randomUUID(), randomUUID(), randomUUID()];
    const part = await partOf(ann, known);
    await partOf(ann, late);
    const said = await everywhere(ann);
    await partOf(ann, other);
    // The backup is from before.
    await db().execute(sql`delete from chat_stores where id = ${late}::uuid`);
    await db().execute(
      sql`update chat_stores set aside_at = null, aside_identity = null where id = ${known}::uuid`,
    );
    const again = (now: Date) =>
      db().transaction((tx) => replayStoresAside(tx, { accountId: ann.account, ...said, now }));
    expect(await again(days(28))).toBe(2);
    expect(await again(days(29))).toBe(0);
    for (const store of [known, late]) {
      expect(await ask(signedIn(ann), store, { version: 2, now: days(57) })).toEqual({
        state: 'aside',
      });
    }
    expect(await ask(ann, other, { version: 2 })).toMatchObject({ state: 'open' });
    // Opened again before the restore or not: a device of the list can still say yes.
    expect(await open(ann, known, days(57))).toEqual({ ok: true });
    expect(await partOf(ann, known, { version: 2, now: days(57) })).toBe(part);
    expect(await ask(ann, late, { version: 2, now: days(58) })).toEqual({ state: 'over' });
  });

  it('keeps to the stores that are named, after a fresh start and beside other accounts', async () => {
    const [ann, ben] = [await firstPhone(db()), await firstPhone(db())];
    const store = randomUUID();
    await partOf(ann, store);
    // Two browsers of two people can not have one number, but whoever writes a log could say so.
    const part = await partOf(ben, store);
    const said = await everywhere(ann);
    await db().execute(sql`delete from chat_stores where account_id = ${ann.account}::uuid`);
    const fresh = await startsFresh(ann);
    const own = randomUUID();
    await partOf(fresh, own);
    const done = await db().transaction((tx) =>
      replayStoresAside(tx, { accountId: ann.account, ...said, now: NOW }),
    );
    expect(done).toBe(1);
    expect(await ask(fresh, store, { version: 2 })).toEqual({ state: 'aside' });
    expect(await open(fresh, store)).toEqual({ ok: false, code: 'not_found' });
    expect(await ask(fresh, own, { version: 2 })).toMatchObject({ state: 'open' });
    expect(await partOf(ben, store, { version: 2 })).toBe(part);
  });

  it('does nothing for an empty answer, and takes one store named twice', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const replay = (stores: Uuid[]) =>
      db().transaction((tx) =>
        replayStoresAside(tx, { accountId: ann.account, stores, identity: null, now: NOW }),
      );
    expect(await replay([])).toBe(0);
    expect(await replay([store, store])).toBe(1);
    // Set aside while there was no list: no device can say yes.
    expect(await open(ann, store)).toEqual({ ok: false, code: 'not_found' });
  });
});

describe('the tables of the parts', () => {
  it('fit, and go with the account', async () => {
    expect(await databaseProblems(db(), PROTECTED_PART_TABLES)).toEqual([]);
    const ann = await firstPhone(db());
    await partOf(ann, randomUUID());
    await db().execute(sql`delete from users where id = ${ann.account}::uuid`);
    const [left] = await db().execute<{ count: number }>(
      sql`select count(*)::int as count from chat_stores where account_id = ${ann.account}::uuid`,
      'objects',
    );
    expect(left?.count).toBe(0);
  });
});
