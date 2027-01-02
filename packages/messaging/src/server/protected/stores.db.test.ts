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
  carryStores,
  givePart,
  leaveStores,
  mayEndAsker,
  openStore,
  readStoresAside,
  renewStoresAside,
  replayStoresAside,
  replayStoresBack,
  sessionsForYes,
  setStoresAside,
  settleStoresSince,
  storesOfSession,
  storesOfYes,
} from './stores.ts';
import type { AsideCause, PartKeys } from './stores.ts';
import { PROTECTED_PART_TABLES } from './tables.ts';
import { secondPhone } from './testing/chats.ts';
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
    browser = null,
  }: {
    version?: number | null;
    now?: Date;
    by?: PartKeys;
    browser?: { name: string; system: string } | null;
  } = {},
) =>
  db().transaction((tx) =>
    givePart(tx, by, {
      accountId: account,
      sessionId: session,
      store,
      version,
      isFirst: version === null,
      browser,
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
  cause: AsideCause = null,
) => db().transaction((tx) => setStoresAside(tx, { accountId: account, which, cause, now }));
const everywhere = (one: Session, now = NOW) => aside(one, { keep: [] }, now);
/** The person of this session signs out in it: its row goes, and with it what it asked. */
const leaves = ({ account, session }: Session) =>
  db().transaction(async (tx) => {
    const left = await storesOfYes(tx, { accountId: account, sessionId: session });
    await tx.execute(
      sql`delete from chat_store_asks
          where account_id = ${account}::uuid and session_id = ${session}::uuid`,
    );
    await leaveStores(tx, { accountId: account, stores: left });
    return left;
  });
const waiting = ({ account, session }: Session, now = NOW) =>
  db().transaction((tx) => readStoresAside(tx, { accountId: account, sessionId: session, now }));
/** Who asked last, as the question on the screen names it. */
const askedLast = async ({ account }: Session, store: Uuid): Promise<Uuid> => {
  const [row] = await db().execute<{ by: Uuid | null }>(
    sql`select session_id as by from chat_store_asks
        where account_id = ${account}::uuid and store_id = ${store}::uuid and opened_at is null
        order by asked_at desc limit 1`,
    'objects',
  );
  return row?.by ?? randomUUID();
};
/** The yes, for the session that the question names or for another one. */
const open = async (one: Session, store: Uuid, now = NOW, forSession?: Uuid) => {
  const session = forSession ?? (await askedLast(one, store));
  const input = { accountId: one.account, sessionId: one.session, store, forSession: session, now };
  return db().transaction((tx) => openStore(tx, input));
};
const days = (count: number) => later(count * DAY_MS);
/** Somebody who has the mailbox: a session of the account, and no device. */
const signedIn = ({ account }: Session): Session => ({ account, session: randomUUID() });

/** Whoever has a session starts fresh, with a list of their own. */
async function startsFresh({ account }: Session, comer?: Phone): Promise<Phone> {
  const other = comer ?? (await phone(account, 'web'));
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
    const done = await aside(ann, { keep: [mine] });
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
    expect(await waiting(ann, days(1))).toEqual([
      { store, asideAt: NOW, askedAt: days(1), session: thief.session, browser: null },
    ]);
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
    await ask(thief, own, { version: 2 });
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
        return setStoresAside(other, {
          ...{ accountId: ann.account, which: { keep: [] }, cause: null, now: NOW },
        });
      });
      const { account: accountId, session: sessionId } = ann;
      const asked = {
        accountId,
        sessionId,
        store,
        version: null,
        isFirst: true,
        browser: null,
        now: NOW,
      };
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
      db().transaction((tx) =>
        replayStoresAside(tx, { accountId: ann.account, ...said, cause: null, now }),
      );
    expect(await again(days(28))).toBe(2);
    expect(await again(days(29))).toBe(0);
    for (const store of [known, late]) {
      expect(await ask(ann, store, { version: 2, now: days(57) })).toEqual({ state: 'aside' });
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
      replayStoresAside(tx, { accountId: ann.account, ...said, cause: null, now: NOW }),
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
        replayStoresAside(tx, {
          ...{ accountId: ann.account, stores, identity: null, cause: null, now: NOW },
        }),
      );
    expect(await replay([])).toBe(0);
    expect(await replay([store, store])).toBe(1);
    // Set aside while there was no list: no device can say yes.
    await ask(ann, store, { version: 2 });
    expect(await open(ann, store)).toEqual({ ok: false, code: 'not_found' });
  });

  it('gives thirty new days to every store that was aside in the backup, and none back that was over', async () => {
    const [ann, ben] = [await firstPhone(db()), await firstPhone(db())];
    await db().execute(sql`delete from chat_stores`);
    const [late, over, mine, his] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await partOf(ann, over);
    await everywhere(ann);
    for (const store of [late, mine]) await partOf(ann, store, { now: days(10) });
    await aside(ann, { keep: [mine] }, days(10));
    await partOf(ben, his);
    await everywhere(ben, days(20));
    // The backup is of the 39th day: one day was left.
    const since = days(39);
    const renew = (now: Date) =>
      db().transaction((tx) => renewStoresAside(tx, { asideAfter: days(9), now }));
    expect(await renew(since)).toBe(2);
    expect(await renew(days(41))).toBe(2);
    expect(await ask(ann, late, { version: 2, now: days(70) })).toEqual({ state: 'aside' });
    expect(await open(ann, late, days(70))).toEqual({ ok: true });
    expect(await ask(ben, his, { version: 2, now: days(71) })).toEqual({ state: 'over' });
    expect(await ask(ann, over, { version: 2, now: days(41) })).toEqual({ state: 'over' });
    expect(await ask(ann, mine, { version: 2, now: days(41) })).toMatchObject({ state: 'open' });
  });
});

describe('the yes to one session', () => {
  const laptop = { name: 'Firefox', system: 'Windows' };

  it('says which one asked, and gives the part to no other', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const part = await partOf(ann, store);
    await everywhere(ann);
    // Somebody has a copy of the browser's files and the mailbox, and asks at the same time.
    const [owner, thief] = [signedIn(ann), signedIn(ann)];
    await ask(thief, store, { version: 2 });
    await ask(owner, store, { version: 2, browser: laptop, now: later(1_000) });
    expect(await waiting(ann)).toEqual([
      { store, asideAt: NOW, askedAt: later(1_000), session: owner.session, browser: laptop },
      { store, asideAt: NOW, askedAt: NOW, session: thief.session, browser: null },
    ]);
    expect(await open(ann, store, later(2_000), owner.session)).toEqual({ ok: true });
    for (let start = 0; start < 2; start += 1) {
      expect(await ask(thief, store, { version: 2 })).toEqual({ state: 'aside' });
      expect(await partOf(owner, store, { version: 2 })).toBe(part);
    }
    // The other one is a question of its own, and a yes to it is another yes.
    expect(await waiting(ann)).toMatchObject([{ store, session: thief.session, browser: null }]);
    expect(await open(ann, store, NOW, owner.session)).toEqual({ ok: false, code: 'not_found' });
  });

  it('holds for one that did ask, whoever asks after it', async () => {
    const ann = await firstPhone(db());
    const [store, other] = [randomUUID(), randomUUID()];
    for (const each of [store, other]) await partOf(ann, each);
    await everywhere(ann);
    const [owner, thief] = [signedIn(ann), signedIn(ann)];
    await ask(owner, store, { version: 2 });
    for (let n = 1; n < 4; n += 1) await ask(thief, store, { version: 2, now: later(n) });
    await ask(ann, other, { version: 2 });
    for (const session of [randomUUID(), ann.session]) {
      expect(await open(ann, store, NOW, session)).toEqual({ ok: false, code: 'not_found' });
    }
    expect(await open(ann, store, NOW, owner.session)).toEqual({ ok: true });
    expect(await ask(owner, store, { version: 2 })).toMatchObject({ state: 'open' });
    expect(await ask(thief, store, { version: 2 })).toEqual({ state: 'aside' });
  });

  it('has room for a few that ask, and a new one pushes none out', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    const few = PROTECTED_LIMITS.askersPerStore;
    const first = signedIn(ann);
    await ask(first, store, { version: 2 });
    const many = Array.from({ length: few + 4 }, () => ask(signedIn(ann), store, { version: 2 }));
    expect(new Set((await Promise.all(many)).map(({ state }) => state))).toEqual(
      new Set(['aside']),
    );
    await ask(first, store, { version: 2, now: later(5_000) });
    const asking = await waiting(ann);
    expect(asking).toHaveLength(few);
    expect(asking[0]).toMatchObject({ session: first.session, askedAt: later(5_000) });
  });

  it('holds as long as the session, and after it the browser may ask again at any time', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const part = await partOf(ann, store);
    await everywhere(ann);
    const owner = signedIn(ann);
    await ask(owner, store, { version: 2 });
    expect(await open(ann, store)).toEqual({ ok: true });
    expect(await partOf(owner, store, { version: 2, now: days(200) })).toBe(part);
    // Signed out in the browser itself, and in again a long time after.
    const again = signedIn(ann);
    expect(await ask(again, store, { version: 2, now: days(300) })).toEqual({ state: 'aside' });
    expect(await waiting(ann, days(300))).toMatchObject([{ store, session: again.session }]);
    expect(await open(ann, store, days(300))).toEqual({ ok: true });
    expect(await partOf(again, store, { version: 2, now: days(301) })).toBe(part);
  });

  it('is taken back by "Log out everywhere" and by the end of that session from elsewhere', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    const opened = async (now: Date) => {
      const one = signedIn(ann);
      await ask(one, store, { version: 2, now });
      expect(await open(ann, store, now)).toEqual({ ok: true });
      return one;
    };
    const first = await opened(days(1));
    expect((await everywhere(ann, days(50))).stores).toEqual([store]);
    expect(await ask(first, store, { version: 2, now: days(51) })).toEqual({ state: 'aside' });
    const second = await opened(days(52));
    await partOf(second, store, { version: 2, now: days(52) });
    expect((await aside(ann, { sessionId: second.session }, days(53))).stores).toEqual([store]);
    expect(await ask(second, store, { version: 2, now: days(54) })).toEqual({ state: 'aside' });
    expect(await ask(second, store, { version: 2, now: days(83) })).toEqual({ state: 'over' });
  });

  it('can be given by the list of now, once a device of it had the part by that yes', async () => {
    const ann = await firstPhone(db());
    const [store, unused] = [randomUUID(), randomUUID()];
    const browser = await phone(ann.account, 'web');
    for (const each of [store, unused]) await partOf(browser, each);
    await everywhere(ann);
    for (const each of [store, unused]) {
      await ask(browser, each, { version: 2 });
      expect(await open(ann, each)).toEqual({ ok: true });
    }
    // The phone is lost, and the browser begins a list of its own.
    await startsFresh(ann, browser);
    await partOf(browser, store, { version: 2 });
    for (const each of [store, unused]) await ask(signedIn(ann), each, { version: 2 });
    expect(await waiting(browser)).toMatchObject([{ store }]);
    expect(await open(browser, unused)).toEqual({ ok: false, code: 'not_found' });
    expect(await open(browser, store)).toEqual({ ok: true });
  });
});

describe('a browser that a yes let in', () => {
  /** With the yes of the phone in its first session after it was set aside. */
  const letIn = async (ann: Phone, store: Uuid): Promise<Session> => {
    await partOf(ann, store);
    await everywhere(ann);
    const browser = signedIn(ann);
    await ask(browser, store, { version: 2 });
    expect(await open(ann, store)).toEqual({ ok: true });
    await partOf(browser, store, { version: 2 });
    return browser;
  };

  it('is one like any other once its own person signs out in it', async () => {
    const ann = await firstPhone(db());
    const [store, other] = [randomUUID(), randomUUID()];
    const browser = await letIn(ann, store);
    await partOf(ann, other);
    expect(await leaves(browser)).toEqual([store]);
    expect(await ask(signedIn(ann), store, { version: 2 })).toMatchObject({ state: 'open' });
    expect(await ask(signedIn(ann), other, { version: 2 })).toMatchObject({ state: 'open' });
    // And "Log out everywhere" closes it as it does any other.
    expect((await everywhere(ann, days(1))).stores.sort()).toEqual([store, other].sort());
    expect(await ask(signedIn(ann), store, { version: 2, now: days(1) })).toEqual({
      state: 'aside',
    });
  });

  it('stays open where that person signs out everywhere, and no other does', async () => {
    const ann = await firstPhone(db());
    const [store, other] = [randomUUID(), randomUUID()];
    const browser = await letIn(ann, store);
    await partOf(ann, other);
    const keep = await leaves(browser);
    expect((await aside(browser, { keep })).stores).toEqual([other]);
    expect(await ask(signedIn(ann), store, { version: 2 })).toMatchObject({ state: 'open' });
    expect(await ask(signedIn(ann), other, { version: 2 })).toEqual({ state: 'aside' });
  });

  it('stays closed for a session that only asked, and for one of another account', async () => {
    const [ann, ben] = [await firstPhone(db()), await firstPhone(db())];
    const store = randomUUID();
    const browser = await letIn(ann, store);
    const comer = signedIn(ann);
    await ask(comer, store, { version: 2 });
    expect(await leaves(comer)).toEqual([]);
    expect(await leaves({ account: ben.account, session: browser.session })).toEqual([]);
    expect(await ask(signedIn(ann), store, { version: 2 })).toEqual({ state: 'aside' });
  });

  it('is that of the next session where the same person signs in over the one it had', async () => {
    const ann = await firstPhone(db());
    const [store, plain] = [randomUUID(), randomUUID()];
    const browser = await letIn(ann, store);
    await partOf(browser, plain);
    const next = signedIn(ann);
    await db().transaction(async (tx) => {
      const of = { accountId: ann.account, sessionId: browser.session };
      const stores = await storesOfYes(tx, of);
      await tx.execute(
        sql`delete from chat_store_asks where session_id = ${browser.session}::uuid`,
      );
      const pair = { from: browser.session, to: next.session };
      await carryStores(tx, { accountId: ann.account, ...pair, stores, now: days(1) });
    });
    // Nobody is asked again, and it is the yes of that session alone.
    expect(await ask(next, store, { version: 2, now: days(1) })).toMatchObject({ state: 'open' });
    expect(await ask(browser, store, { version: 2, now: days(1) })).toEqual({ state: 'aside' });
    // Ended from another device before that page asked for anything: both of its stores close.
    const { stores } = await aside(ann, { sessionId: next.session }, days(2));
    expect(stores.sort()).toEqual([store, plain].sort());
  });

  it('is known by the session that had its part last, as long as it is open', async () => {
    const ann = await firstPhone(db());
    const [store, plain] = [randomUUID(), randomUUID()];
    const browser = await letIn(ann, store);
    await partOf(browser, plain);
    await partOf(ann, randomUUID());
    const mine = () =>
      db().transaction((tx) =>
        storesOfSession(tx, { accountId: ann.account, sessionId: browser.session }),
      );
    expect(await mine()).toEqual([plain]);
    await leaves(browser);
    expect((await mine()).sort()).toEqual([store, plain].sort());
    await everywhere(ann);
    expect(await mine()).toEqual([]);
  });

  it('asks nobody any more once it is open for all', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    const browser = await letIn(ann, store);
    await ask(signedIn(ann), store, { version: 2 });
    expect(await waiting(ann)).toHaveLength(1);
    await leaves(browser);
    expect(await waiting(ann)).toEqual([]);
  });
});

describe('a list that somebody began anew', () => {
  const freshStart = (one: Session, now: Date) => aside(one, { keep: [] }, now, 'fresh_start');
  const notMe = ({ account }: Session, since: Date, now: Date) =>
    db().transaction((tx) => settleStoresSince(tx, { accountId: account, since, now }));
  const stateOf = async (one: Session, store: Uuid, now: Date) =>
    (await ask(signedIn(one), store, { version: 2, now })).state;
  const rowOf = async ({ account }: Session, store: Uuid) => {
    const [row] = await db().execute<{ cause: string | null; days: number | null }>(
      sql`select aside_cause as cause,
                 (extract(epoch from aside_at - ${NOW.toISOString()}::timestamptz) / 86400)::int as days
          from chat_stores where account_id = ${account}::uuid and id = ${store}::uuid`,
      'objects',
    );
    return row;
  };

  it('closes the browsers, and "This wasn\'t me" opens those again that were there before', async () => {
    const ann = await firstPhone(db());
    const [before, his, hers] = [randomUUID(), randomUUID(), randomUUID()];
    await partOf(ann, before);
    await partOf(signedIn(ann), his, { now: days(2) });
    expect((await freshStart(ann, days(3))).stores.sort()).toEqual([before, his].sort());
    for (const store of [before, his]) expect(await stateOf(ann, store, days(3))).toBe('aside');
    await partOf(signedIn(ann), hers, { now: days(4) });

    const done = await notMe(ann, days(1), days(5));
    expect(done.back).toEqual([before]);
    expect(done.aside.sort()).toEqual([his, hers].sort());
    expect(await rowOf(ann, before)).toEqual({ cause: null, days: null });
    expect(await stateOf(ann, before, days(5))).toBe('open');
    // Nothing was opened that the stranger knew, and one that was aside already keeps its days.
    expect(await rowOf(ann, his)).toEqual({ cause: null, days: 3 });
    expect(await rowOf(ann, hers)).toEqual({ cause: null, days: 5 });
    for (const store of [his, hers]) expect(await stateOf(ann, store, days(5))).toBe('aside');
    expect(await notMe(ann, days(1), days(6))).toMatchObject({ aside: [], back: [] });
  });

  it('opens nothing that the person closed, whichever came first', async () => {
    const ann = await firstPhone(db());
    const [first, second, opened] = [randomUUID(), randomUUID(), randomUUID()];
    await partOf(ann, first);
    expect((await everywhere(ann, days(2))).stores).toEqual([first]);
    await partOf(ann, second);
    await partOf(ann, opened);
    expect((await freshStart(ann, days(3))).stores.sort()).toEqual([second, opened].sort());
    // Named again, so that it stands in the log beside the backups, and its days go on.
    expect((await everywhere(ann, days(4))).stores.sort()).toEqual([second, opened].sort());
    expect(await rowOf(ann, second)).toEqual({ cause: null, days: 3 });
    expect((await freshStart(ann, days(5))).stores).toEqual([]);
    expect(await notMe(ann, days(1), days(6))).toMatchObject({ aside: [], back: [] });
    for (const store of [first, second]) expect(await stateOf(ann, store, days(6))).toBe('aside');
  });

  it('takes a yes away, and what that had opened is given back open', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await everywhere(ann);
    await ask(signedIn(ann), store, { version: 2 });
    expect(await open(ann, store)).toEqual({ ok: true });
    expect((await freshStart(ann, days(2))).stores).toEqual([store]);
    expect(await stateOf(ann, store, days(2))).toBe('aside');
    expect((await notMe(ann, days(1), days(3))).back).toEqual([store]);
    expect(await stateOf(ann, store, days(3))).toBe('open');
  });

  it('from before the way was added is not undone, nor what a yes has opened since made less', async () => {
    const ann = await firstPhone(db());
    const store = randomUUID();
    await partOf(ann, store);
    await freshStart(ann, days(1));
    await freshStart(ann, days(3));
    expect(await rowOf(ann, store)).toEqual({ cause: 'fresh_start', days: 1 });
    expect(await notMe(ann, days(2), days(4))).toMatchObject({ aside: [], back: [] });
    const browser = signedIn(ann);
    await ask(browser, store, { version: 2, now: days(4) });
    expect(await open(ann, store, days(4))).toEqual({ ok: true });
    const stores = await db().transaction((tx) =>
      storesOfYes(tx, { accountId: ann.account, sessionId: browser.session }),
    );
    await db().transaction((tx) => leaveStores(tx, { accountId: ann.account, stores }));
    expect(await rowOf(ann, store)).toEqual({ cause: null, days: null });
  });

  it('comes back from the log of a restore in the order in which it happened', async () => {
    const ann = await firstPhone(db());
    const [one, two, unknown] = [randomUUID(), randomUUID(), randomUUID()];
    for (const store of [one, two]) await partOf(ann, store);
    const replay = (stores: Uuid[], cause: AsideCause) =>
      db().transaction((tx) =>
        replayStoresAside(tx, {
          ...{ accountId: ann.account, stores, identity: null, cause, now: days(9) },
        }),
      );
    const back = (stores: Uuid[]) =>
      db().transaction((tx) => replayStoresBack(tx, { accountId: ann.account, stores }));
    expect(await replay([one, two, unknown], 'fresh_start')).toBe(3);
    expect(await replay([two], null)).toBe(1);
    expect(await replay([two], 'fresh_start')).toBe(0);
    expect(await back([one, two, unknown, randomUUID()])).toBe(2);
    expect(await back([one, two, unknown])).toBe(0);
    expect(await stateOf(ann, one, days(9))).toBe('open');
    expect(await stateOf(ann, two, days(9))).toBe('aside');
    expect(await back([])).toBe(0);
  });

  it('touches nobody else', async () => {
    const [ann, ben] = [await firstPhone(db()), await firstPhone(db())];
    const store = randomUUID();
    await partOf(ben, store);
    await freshStart(ben, days(2));
    expect(await notMe(ann, days(1), days(3))).toMatchObject({ aside: [], back: [] });
    expect(await rowOf(ben, store)).toEqual({ cause: 'fresh_start', days: 2 });
  });
});

describe('new numbers', () => {
  const few = PROTECTED_LIMITS.newStoresPerDay;

  it('count no more for the day once they were set aside', async () => {
    const ann = await firstPhone(db());
    const thief = signedIn(ann);
    for (let n = 0; n < few; n += 1) await partOf(thief, randomUUID());
    expect(await ask(ann, randomUUID())).toEqual({ state: 'none' });
    await everywhere(ann);
    for (let n = 0; n < few; n += 1) await partOf(ann, randomUUID());
    expect(await ask(ann, randomUUID())).toEqual({ state: 'none' });
  });

  it('are twenty a day for one account, and those that are known stay out of it', async () => {
    const ann = await firstPhone(db());
    const stores = Array.from({ length: few }, () => randomUUID());
    for (const store of stores) await partOf(ann, store);
    for (const version of [null, 2]) {
      expect(await ask(ann, randomUUID(), { version, now: later(DAY_MS - 1) })).toEqual({
        state: 'none',
      });
    }
    expect(await ask(ann, stores[0] ?? '', { version: 2 })).toMatchObject({ state: 'open' });
    expect(await ask(await firstPhone(db()), randomUUID())).toMatchObject({ state: 'open' });
    expect(await ask(ann, randomUUID(), { now: days(1) })).toMatchObject({ state: 'open' });
  });

  it('are not those that a restored server hears of from its log', async () => {
    const ann = await firstPhone(db());
    const stores = Array.from({ length: few + 5 }, () => randomUUID());
    const said = { accountId: ann.account, stores, identity: null, cause: null, now: NOW };
    await db().transaction((tx) => replayStoresAside(tx, said));
    expect(await ask(ann, randomUUID())).toMatchObject({ state: 'open' });
  });

  it('stay within both limits when many pages ask at once', async () => {
    const ann = await firstPhone(db());
    const many = Array.from({ length: few + 12 }, () => ask(ann, randomUUID(), { version: 2 }));
    const open = (await Promise.all(many)).filter(({ state }) => state === 'open');
    expect(open).toHaveLength(few);
    const ben = await firstPhone(db());
    await db().execute(
      sql`insert into chat_stores (account_id, id)
          select ${ben.account}::uuid, gen_random_uuid()
          from generate_series(2, ${PROTECTED_LIMITS.storesKnownPerAccount})`,
    );
    const last = Array.from({ length: 8 }, () => ask(ben, randomUUID(), { version: 2 }));
    expect((await Promise.all(last)).filter(({ state }) => state === 'open')).toHaveLength(1);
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

describe('a browser that is closed', () => {
  const forYes = (one: Session, store: Uuid, now = NOW, device: Uuid | null = null) =>
    db().transaction((tx) =>
      sessionsForYes(tx, {
        ...{ accountId: one.account, sessionId: one.session, store, device, now },
      }),
    );
  const ends = ({ account, session }: Session, store: Uuid, ofSession: Uuid, now = NOW) =>
    db().transaction((tx) =>
      mayEndAsker(tx, { accountId: account, sessionId: session, store, ofSession, now }),
    );
  /** Ann on a phone and a tablet, and a browser of hers that was logged out from elsewhere and asks again. */
  async function closed() {
    const ann = await firstPhone(db());
    const tablet = await secondPhone(db(), ann);
    const store = randomUUID();
    await partOf(ann, store);
    const { stores } = await everywhere(ann);
    expect(stores).toEqual([store]);
    const browser = signedIn(ann);
    await ask(browser, store, { version: 2 });
    return { ann, tablet, store, browser };
  }

  it('hears in which other sessions somebody can say yes', async () => {
    const { ann, tablet, store, browser } = await closed();
    const both = [ann.session, tablet.session].sort();
    expect(await forYes(browser, store)).toEqual(both);
    expect(await forYes(ann, store)).toEqual([tablet.session]);
    // Its own entry on the list, where the same browser signed in a second time, is as closed as it is.
    const { device } = tablet.core.device;
    expect(await forYes(browser, store, NOW, device)).toEqual([ann.session]);
    // One that is signed out cannot say it now.
    await db().execute(
      sql`update chat_devices set session_id = null where session_id = ${ann.session}::uuid`,
    );
    expect(await forYes(browser, store, NOW, device)).toEqual([]);
  });

  it('hears of none after thirty days, for another list, or for a store that is open', async () => {
    const { ann, store, browser } = await closed();
    expect(await forYes(browser, store, days(30))).toEqual([]);
    const plain = randomUUID();
    await partOf(ann, plain);
    expect(await forYes(browser, plain)).toEqual([]);
    const ben = await firstPhone(db());
    expect(await forYes(signedIn(ben), store)).toEqual([]);
    await startsFresh(ann);
    expect(await forYes(browser, store)).toEqual([]);
  });

  it('may have its session ended by a device of the list, and its store stays as it was', async () => {
    const { ann, store, browser } = await closed();
    expect(await ends(ann, store, browser.session, days(10))).toEqual({ ok: true });
    await leaves(browser);
    await aside(ann, { sessionId: browser.session }, days(10));
    // It waits no more, and the thirty days have not begun again.
    expect(await ends(ann, store, browser.session, days(10))).toEqual({
      ok: false,
      code: 'not_found',
    });
    expect(await waiting(ann, days(10))).toEqual([]);
    const next = signedIn(ann);
    expect(await ask(next, store, { version: 2, now: days(29) })).toEqual({ state: 'aside' });
    expect(await ask(next, store, { version: 2, now: days(30) })).toEqual({ state: 'over' });
  });

  it('has its session ended by nobody else, and no session that does not wait', async () => {
    const { ann, tablet, store, browser } = await closed();
    const none = { ok: false, code: 'not_found' };
    const thief = signedIn(ann);
    await ask(thief, store, { version: 2 });
    expect(await ends(thief, store, browser.session)).toEqual({
      ok: false,
      code: 'device_not_active',
    });
    // Another account, one that never asked, another store.
    expect(await ends(await firstPhone(db()), store, browser.session)).toEqual(none);
    expect(await ends(ann, store, tablet.session)).toEqual(none);
    expect(await ends(ann, randomUUID(), browser.session)).toEqual(none);
    // Nor their own.
    await ask(tablet, store, { version: 2 });
    expect(await ends(tablet, store, tablet.session)).toEqual(none);
    expect(await ends(ann, store, tablet.session)).toEqual({ ok: true });
    // After a yes it waits no more, and after thirty days nobody is asked.
    expect(await open(ann, store, NOW, browser.session)).toEqual({ ok: true });
    expect(await ends(ann, store, browser.session)).toEqual(none);
    const late = await closed();
    expect(await ends(late.ann, late.store, late.browser.session, days(30))).toEqual(none);
  });
});
