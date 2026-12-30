import { Buffer } from 'node:buffer';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { checkFollow, checkHistory, checkLookup } from './check.ts';
import type { LogPool } from './database.ts';
import { journalKey, openPage, sealPage } from './journal.ts';
import { isSigned, newSecrets, StateSigner } from './keys.ts';
import { allowReading, migrateLog } from './schema.ts';
import {
  accountName,
  Databases,
  handleName,
  holds,
  keysOf,
  listOf,
  readerOf,
  Shelf,
  START,
  there,
  world,
} from './testing/world.ts';
import type { SignedState } from './keys.ts';
import type { World } from './testing/world.ts';
import {
  acceptLostJournal,
  beginLog,
  changedSince,
  LOG_LIMITS,
  runLog,
  standing,
} from './writer.ts';

const databases = new Databases();
// After each test and not at the end, where fifty of them would take longer than a hook may.
afterEach(() => databases.end());

const fails = (code: string): object =>
  expect.objectContaining({ name: 'LogError', code }) as object;
const ADA = accountName(1);
const BEN = accountName(2);
/** What a proof says of a handle that was given up. */
const NOBODY = { type: 'handle', account: '00000000-0000-0000-0000-000000000000' };
// Secrets with which the leaf of ADA stands beside those of BEN, or on the other side of the root.
const NEAR = 1;
const FAR = 5;

async function fresh(): Promise<World> {
  return world((await databases.make()).pool);
}

/** Puts one change into the log as an epoch of its own. */
async function log(at: World, ...changes: Parameters<World['app']['set']>[]): Promise<void> {
  for (const change of changes) {
    at.app.set(...change);
  }
  at.clock.now += 60;
  expect(await runLog(at)).toMatchObject({ end: 'quiet', refused: 0 });
}

const rows = async (at: { pool: LogPool }, text: string): Promise<unknown[]> => {
  const client = await at.pool.connect();
  try {
    return (await client.query(text)).rows;
  } finally {
    client.release();
  }
};

describe('an honest log', () => {
  it('proves the newest value, the history, a state and that nothing was taken out', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)], [handleName('Ada.L'), holds(1)]);
    await log(at, [BEN, listOf('ben', 1)]);
    await log(at, [ADA, listOf('ada', 2)]);
    const reader = readerOf(at);
    const keys = await keysOf(at);

    const newest = there(await reader.lookup(ADA));
    expect(newest.state.epoch).toBe(3);
    expect(newest.time).toBe(START + 180);
    expect(await checkLookup(keys, ADA, newest)).toEqual({
      value: listOf('ada', 2),
      version: 2,
      epoch: 3,
    });
    // A handle is the same in capital letters.
    const handle = there(await reader.lookup(handleName('ada.l')));
    expect(await checkLookup(keys, handleName('ADA.L'), handle)).toMatchObject({ value: holds(1) });

    const history = there(await reader.history(ADA));
    expect(await checkHistory(keys, ADA, history)).toEqual({
      newest: 2,
      complete: true,
      entries: [
        { value: listOf('ada', 2), version: 2, epoch: 3 },
        { value: listOf('ada', 1), version: 1, epoch: 1 },
      ],
    });
    const zero = there(await reader.state(0));
    expect(await reader.state()).toMatchObject({ state: newest.state });
    expect(await reader.state(4)).toBeNull();
    expect(await checkFollow(keys, zero.state, await reader.follow(0, 3))).toEqual(newest.state);
    const one = there(await reader.state(1));
    expect(await checkFollow(keys, one.state, await reader.follow(1, 2))).toEqual(
      there(await reader.state(2)).state,
    );
    expect(await reader.lookup(accountName(99))).toBeNull();
    expect(await reader.history(accountName(99))).toBeNull();
  });

  it('refuses a proof for another name, another key, another state or with a changed byte', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)], [BEN, listOf('ben', 1)]);
    const reader = readerOf(at);
    const keys = await keysOf(at);
    const proof = there(await reader.lookup(ADA));
    await expect(checkLookup(keys, BEN, proof)).rejects.toEqual(fails('invalid'));
    const other = await keysOf(await fresh());
    await expect(checkLookup({ ...keys, vrf: other.vrf }, ADA, proof)).rejects.toEqual(
      fails('invalid'),
    );
    await expect(checkLookup({ ...keys, signers: other.signers }, ADA, proof)).rejects.toEqual(
      fails('invalid'),
    );
    await expect(checkLookup(keys, ADA, { ...proof, time: proof.time + 1 })).rejects.toEqual(
      fails('invalid'),
    );
    const bytes = Buffer.from(proof.bytes);
    bytes[200] = (bytes[200] ?? 0) ^ 1;
    await expect(checkLookup(keys, ADA, { ...proof, bytes })).rejects.toEqual(
      expect.objectContaining({ name: 'LogError' }),
    );
  });

  it('makes no epoch without a change and signs the same state again after a while', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    const before = there(await readerOf(at).state());
    await log(at, [ADA, listOf('ada', 1)]);
    expect(await readerOf(at).state()).toEqual(before);
    at.clock.now += LOG_LIMITS.signAgainSeconds;
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 0 });
    const after = there(await readerOf(at).state());
    expect(after.state).toEqual(before.state);
    expect(after.time).toBe(at.clock.now);
    expect(isSigned(after, (await keysOf(at)).vrf, [at.signer.publicKey])).toBe(true);
  });

  it('says which list is the newest, when it came in at the latest, and how fresh that is', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    await log(at, [BEN, listOf('ben', 1)]);
    at.clock.now += LOG_LIMITS.signAgainSeconds;
    await runLog(at);
    const keys = await keysOf(at);
    const proof = there(await readerOf(at).lookup(ADA));
    const found = await checkLookup(keys, ADA, proof);
    expect(found).toMatchObject({ value: listOf('ada', 1), epoch: 1 });
    expect(proof.time).toBe(at.clock.now);
    const entered = there(await readerOf(at).state(found.epoch));
    expect(entered.time).toBe(START + 60);
    expect(isSigned(entered, keys.vrf, keys.signers)).toBe(true);
  });

  it('gives a device what it has not seen, and says when something is left out', async () => {
    const at = await fresh();
    for (let number = 1; number <= 5; number += 1) {
      await log(at, [ADA, listOf('ada', number)]);
    }
    const keys = await keysOf(at);
    const reader = readerOf(at);
    const since = there(await reader.history(ADA, 3));
    expect((await checkHistory(keys, ADA, since, 3)).entries.map((one) => one.version)).toEqual([
      5, 4,
    ]);
    await expect(checkHistory(keys, ADA, since, 2)).rejects.toEqual(fails('gap'));
    expect((await checkHistory(keys, ADA, there(await reader.history(ADA, 5)), 5)).newest).toBe(5);
  });

  it('empties what stood under a name that was given up, and lets a handle go to somebody else', async () => {
    const at = await fresh();
    const name = handleName('mayor');
    await log(at, [name, holds(1)], [ADA, listOf('ada', 1)]);
    await log(at, [name, null], [ADA, null], [BEN, null]);
    await log(at, [name, holds(2)]);
    const keys = await keysOf(at);
    const reader = readerOf(at);
    expect((await checkLookup(keys, name, there(await reader.lookup(name)))).value).toEqual(
      holds(2),
    );
    // The new holder is not told who had it before.
    const { entries } = await checkHistory(keys, name, there(await reader.history(name)));
    expect(entries.map((one) => one.version)).toEqual([3, 2]);
    expect(await checkLookup(keys, ADA, there(await reader.lookup(ADA)))).toMatchObject({
      value: { number: 0 },
    });
    expect(await reader.lookup(BEN)).toBeNull();
    expect(
      await rows(at, `SELECT epoch FROM log_values WHERE value = '' ORDER BY epoch`),
    ).toHaveLength(2);
  });

  it('proves a name at every step that was given up twice and taken again', async () => {
    const at = await fresh();
    const name = handleName('mayor');
    const keys = await keysOf(at);
    const reader = readerOf(at);
    const proven = async (): Promise<unknown[]> => {
      const { value } = await checkLookup(keys, name, there(await reader.lookup(name)));
      const { entries } = await checkHistory(keys, name, there(await reader.history(name)));
      expect(entries[0]?.value).toEqual(value);
      return entries.map((one) => one.value);
    };

    await log(at, [name, holds(1)]);
    expect(await proven()).toEqual([holds(1)]);
    await log(at, [name, null], [BEN, listOf('ben', 1)]);
    expect(await proven()).toEqual([NOBODY]);
    // The same again beside another change, as after a process that ended or after a restore.
    await log(at, [name, null], [BEN, listOf('ben', 2)]);
    expect(await proven()).toEqual([NOBODY]);
    await log(at, [name, null], [ADA, null], [BEN, listOf('ben', 3)]);
    expect(await proven()).toEqual([NOBODY]);
    await log(at, [name, holds(2)]);
    expect(await proven()).toEqual([holds(2), NOBODY]);
    await log(at, [name, null], [BEN, listOf('ben', 4)]);
    await log(at, [name, null], [BEN, listOf('ben', 5)]);
    await log(at, [name, holds(1)]);
    expect((await proven()).slice(0, 2)).toEqual([holds(1), NOBODY]);
  });

  it('logs that a handle was given up, also when it hears of the next holder alone', async () => {
    const at = await fresh();
    const name = handleName('mayor');
    await log(at, [name, holds(1)], [BEN, listOf('ben', 1)]);
    // The log was off while the handle became free and went on.
    await log(at, [name, holds(2)], [BEN, listOf('ben', 2)]);
    const { entries } = await checkHistory(
      await keysOf(at),
      name,
      there(await readerOf(at).history(name)),
    );
    expect(entries.map((one) => one.value)).toEqual([holds(2), NOBODY]);
    expect(await rows(at, `SELECT 1 FROM log_values WHERE value = ''`)).toHaveLength(1);
    // The same holder again is no change.
    const before = there(await readerOf(at).state());
    await log(at, [name, holds(2)]);
    expect(await readerOf(at).state()).toEqual(before);
  });

  it('holds no name in its rows and says none in an error', async () => {
    const at = await fresh();
    const name = handleName('somebody');
    await log(at, [name, holds(77)]);
    const stored = JSON.stringify(
      await rows(at, 'SELECT encode(name, $$escape$$) AS name, * FROM log_values'),
    );
    expect(stored).not.toContain('somebody');
    expect([...at.shelf.pages.values()].some((page) => page.includes('somebody'))).toBe(false);
    await rows(at, 'ALTER TABLE log_nodes DISABLE TRIGGER USER');
    await rows(at, 'DELETE FROM log_nodes');
    const error: unknown = await readerOf(at)
      .lookup(name)
      .catch((thrown: unknown) => thrown);
    expect(error).toEqual(fails('damaged'));
    expect(inspect(error)).not.toMatch(/somebody|00000077|736f6d65626f6479/);
  });
});

describe('a dishonest server', () => {
  it('that shows two lists is found by whoever compares one epoch', async () => {
    const secrets = newSecrets();
    const forAda = await world((await databases.make()).pool, secrets);
    const forCem = await world((await databases.make()).pool, secrets);
    await log(forAda, [BEN, listOf('ben', 1)]);
    await log(forCem, [BEN, listOf('somebody in between', 1)]);
    const keys = await keysOf(forAda);
    const one = there(await readerOf(forAda).lookup(BEN));
    const other = there(await readerOf(forCem).lookup(BEN));
    // Each alone is in order.
    expect((await checkLookup(keys, BEN, one)).value).toEqual(listOf('ben', 1));
    expect((await checkLookup(keys, BEN, other)).value).toEqual(listOf('somebody in between', 1));
    // Together they are proof, and both are signed.
    expect(other.state.epoch).toBe(one.state.epoch);
    expect(other.state.root).not.toBe(one.state.root);
    await expect(checkLookup({ ...keys, first: one.state }, BEN, other)).rejects.toEqual(
      fails('split'),
    );
    // Nor can one of them go over into the other.
    await log(forCem, [ADA, listOf('ada', 1)]);
    await expect(checkFollow(keys, one.state, await readerOf(forCem).follow(1, 2))).rejects.toEqual(
      fails('invalid'),
    );
  });

  /** A log whose tree has the same shape each time, and all of its leaves changed by hand. */
  async function damaged(secret: number): Promise<{ at: World; seen: SignedState }> {
    const names = Buffer.alloc(32, secret).toString('base64');
    const at = await world((await databases.make()).pool, { ...newSecrets(), names });
    await log(at, [BEN, listOf('ben', 1)]);
    await log(at, [BEN, listOf('ben', 2)]);
    const seen = there(await readerOf(at).state());
    await rows(
      at,
      `UPDATE log_nodes SET node = overlay(node placing '\\x00000000' from length(node) - 3)
       WHERE octet_length(key) = 34`,
    );
    at.app.set(ADA, listOf('ada', 1));
    return { at, seen };
  }

  it('makes no epoch out of rows that were changed by hand', async () => {
    const { at, seen } = await damaged(NEAR);
    await expect(runLog(at)).rejects.toEqual(fails('invalid'));
    expect(await readerOf(at).state()).toEqual(seen);
  });

  it('that changed rows elsewhere in the tree still makes a true epoch, and no proof for them', async () => {
    const { at, seen } = await damaged(FAR);
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 1 });
    const keys = await keysOf(at);
    const follow = await readerOf(at).follow(2, 3);
    expect((await checkFollow(keys, seen.state, follow)).epoch).toBe(3);
    const lie = there(await readerOf(at).lookup(BEN));
    await expect(checkLookup(keys, BEN, lie)).rejects.toEqual(fails('invalid'));
  });

  it('cannot take an entry back', async () => {
    const at = await fresh();
    await log(at, [BEN, listOf('ben', 1)]);
    await log(at, [BEN, listOf('somebody in between', 1)]);
    const keys = await keysOf(at);
    const seen = there(await readerOf(at).state());

    // A log written anew without the entry does not follow from what was seen.
    const anew = await world((await databases.make()).pool, {
      names: at.names.bytes.toString('base64'),
      signer: newSecrets().signer,
    });
    await log(anew, [BEN, listOf('ben', 1)]);
    await log(anew, [ADA, listOf('ada', 1)]);
    await log(anew, [ADA, listOf('ada', 2)]);
    const signers = [at.signer.publicKey, anew.signer.publicKey];
    await expect(
      checkFollow({ ...keys, signers }, seen.state, await readerOf(anew).follow(2, 3)),
    ).rejects.toEqual(fails('invalid'));
    // Ben's own device remembers that there were two entries.
    const history = there(await readerOf(anew).history(BEN, 2));
    await expect(checkHistory({ ...keys, signers }, BEN, history, 2)).rejects.toEqual(
      fails('older'),
    );
  });

  it('cannot hide a removal behind the newest state', async () => {
    const at = await fresh();
    await log(at, [BEN, listOf('ben', 1)]);
    const before = there(await readerOf(at).lookup(BEN));
    await log(at, [BEN, listOf('ben', 2)]);
    const keys = await keysOf(at);
    const now = there(await readerOf(at).lookup(BEN));
    // The older proof under the newest state.
    await expect(checkLookup(keys, BEN, { ...now, bytes: before.bytes })).rejects.toEqual(
      fails('invalid'),
    );
    // The older proof with its own state is as old as it says, and signed as such.
    expect(before.state.epoch).toBeLessThan(now.state.epoch);
    await expect(checkLookup({ ...keys, first: now.state }, BEN, before)).rejects.toEqual(
      fails('older'),
    );
    // The removal is taken out of the values: what is proved then does not hold.
    await rows(at, 'ALTER TABLE log_values DISABLE TRIGGER USER');
    await rows(at, 'DELETE FROM log_values WHERE epoch = 2');
    const lie = there(await readerOf(at).lookup(BEN));
    await expect(checkLookup(keys, BEN, lie)).rejects.toEqual(fails('invalid'));
  });
});

describe('a log that was set back', () => {
  /** Two epochs, a backup, three more. */
  async function setBack(): Promise<{ at: World; back: World; roots: unknown[] }> {
    const made = await databases.make();
    const secrets = newSecrets();
    const at = await world(made.pool, secrets);
    await log(at, [ADA, listOf('ada', 1)], [handleName('ada'), holds(1)]);
    await log(at, [BEN, listOf('ben', 1)]);
    await databases.close(made.pool);
    const copy = await databases.make(made.name);
    const on = { ...at, pool: databases.connect(made.name) };
    await log(on, [ADA, listOf('ada', 2)]);
    await log(on, [handleName('ada'), null]);
    await log(on, [BEN, listOf('ben', 2)]);
    const back = await world(copy.pool, secrets, at.shelf);
    back.clock.now = at.clock.now;
    return {
      at: on,
      back,
      roots: await rows(on, 'SELECT epoch, root, step FROM log_epochs ORDER BY 1'),
    };
  }

  it('comes forward to the very same states before it makes a new one', async () => {
    const { at, back, roots } = await setBack();
    expect(there(await readerOf(back).state()).state.epoch).toBe(2);
    // The application was set back as well, and wants an entry that the log has gone past.
    back.app.set(BEN, listOf('ben', 1));
    expect(await runLog(back)).toMatchObject({ end: 'quiet', caughtUp: 3, epochs: 0, refused: 1 });
    expect(back.app.refused).toMatchObject([{ why: 'list_behind' }]);
    expect(await rows(back, 'SELECT epoch, root, step FROM log_epochs ORDER BY 1')).toEqual(roots);
    expect(await readerOf(back).state()).toEqual(await readerOf(at).state());
    expect(await rows(back, `SELECT 1 FROM log_values WHERE value = ''`)).toHaveLength(1);
    // And goes on from there.
    const seen = there(await readerOf(at).state());
    await log(back, [BEN, listOf('ben', 3)]);
    expect(
      (await checkFollow(await keysOf(back), seen.state, await readerOf(back).follow(5, 6))).epoch,
    ).toBe(6);
  });

  it('comes forward to every epoch that anybody was shown', async () => {
    const made = await databases.make();
    const secrets = newSecrets();
    const at = await world(made.pool, secrets);
    at.app.set(ADA, listOf('ada', 1));
    await databases.close(made.pool);
    const copy = await databases.make(made.name);
    const on = { ...at, pool: databases.connect(made.name) };
    // The process ends as the page goes outside, somebody asks, and then the database is lost.
    const put = at.shelf.put.bind(at.shelf);
    at.shelf.put = () => Promise.reject(new Error('the process ended'));
    await expect(runLog(on)).rejects.toThrow('the process ended');
    const shown = there(await readerOf(on).state());
    at.shelf.put = put;
    // After the restore somebody else is the first to change something.
    const back = await world(copy.pool, secrets, at.shelf);
    await log(back, [BEN, listOf('ben', 1)]);
    const { state } = there(await readerOf(back).state(shown.state.epoch));
    expect(state).toEqual(shown.state);
  });

  it('names what changed since a time, to be asked for again', async () => {
    const { at, back } = await setBack();
    await runLog(back);
    const since = there(await readerOf(at).state(2)).time + 1;
    const named = await changedSince(back, since);
    expect(named).toHaveLength(3);
    expect(named).toEqual(expect.arrayContaining([ADA, BEN, handleName('ada')]));
    expect(await changedSince(back, at.clock.now + 1)).toEqual([]);
    expect(await changedSince(back, at.clock.now)).toEqual([BEN]);
    // It looks as far as the journal goes, and says how far the database is behind it.
    const still = await setBack();
    expect(await standing(still.back)).toEqual({ epoch: 2, journal: 5, stopped: null });
    expect(await standing(still.at)).toEqual({ epoch: 5, journal: 5, stopped: null });
    expect(await changedSince(still.back, since)).toHaveLength(3);
    expect(await standing(still.back)).toMatchObject({ epoch: 2 });
    // Without the pages nobody can say it.
    back.shelf.pages.clear();
    await expect(changedSince(back, since)).rejects.toEqual(fails('gap'));
  });

  it('stands still when the pages in between are gone, until a person decides', async () => {
    const { back } = await setBack();
    const keys = [...back.shelf.pages.keys()].sort();
    back.shelf.pages.delete(there(keys[2]));
    expect(await runLog(back)).toMatchObject({ end: 'journal_gap' });
    await expect(readerOf(back).lookup(ADA)).rejects.toEqual(fails('stopped'));
    expect(await runLog(back)).toMatchObject({ end: 'journal_gap', epochs: 0 });
  });

  it('goes on when a listing comes late, and never stands still for it', async () => {
    const at = await fresh();
    const first = at.shelf.first.bind(at.shelf);
    await log(at, [ADA, listOf('ada', 1)]);
    const old = await first();
    await log(at, [ADA, listOf('ada', 2)]);
    // The page is there, and the list of the store does not have it yet, or none at all.
    for (const late of [old, null]) {
      at.shelf.first = () => Promise.resolve(late);
      expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 0 });
      expect(await readerOf(at).lookup(ADA)).not.toBeNull();
    }
    // Something new does not wait for the listing either.
    at.shelf.first = () => Promise.resolve(old);
    await log(at, [ADA, listOf('ada', 3)]);
    at.shelf.first = first;
    expect(await runLog(at)).toMatchObject({ end: 'quiet', caughtUp: 0 });
    expect(there(await readerOf(at).state()).state.epoch).toBe(3);
  });

  it('goes on by itself once a page that was missing is there again', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    await log(at, [ADA, listOf('ada', 2)]);
    const [key, page] = there([...at.shelf.pages].sort()[0]);
    at.shelf.pages.delete(key);
    expect(await runLog(at)).toMatchObject({ end: 'journal_gap' });
    at.app.set(BEN, listOf('ben', 1));
    expect(await runLog(at)).toMatchObject({ end: 'journal_gap', epochs: 0 });
    await expect(readerOf(at).lookup(ADA)).rejects.toEqual(fails('stopped'));
    at.shelf.pages.set(key, page);
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 1 });
    expect(await readerOf(at).lookup(ADA)).not.toBeNull();
  });

  it('says that a page is missing when the store lists one it cannot give', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    const get = at.shelf.get.bind(at.shelf);
    at.shelf.get = () => Promise.resolve(null);
    expect(await runLog(at)).toMatchObject({ end: 'journal_gap' });
    at.shelf.get = get;
    expect(await runLog(at)).toMatchObject({ end: 'quiet' });
  });

  it('that went on without its journal is a split, and gives out nothing more', async () => {
    const { at, back } = await setBack();
    const apart = { ...back, store: new Shelf() };
    await rows(back, `UPDATE log_epochs SET journal_state = 'dropped' WHERE epoch > 0`);
    await log(apart, [BEN, listOf('somebody in between', 1)]);
    // Now the store outside is asked again: it is further, and the next page belongs to another tree.
    expect(await runLog(back)).toMatchObject({ end: 'split' });
    await expect(readerOf(back).state()).rejects.toEqual(fails('stopped'));
    await acceptLostJournal(back.pool);
    expect(await runLog(back)).toMatchObject({ end: 'split' });
    expect(await runLog(at)).toMatchObject({ end: 'quiet' });
  });

  it('is not begun anew beside its journal unnoticed', async () => {
    const { back } = await setBack();
    const empty = (await databases.make()).pool;
    await migrateLog(empty);
    await expect(beginLog({ ...back, pool: empty, names: (await fresh()).names })).rejects.toEqual(
      fails('damaged'),
    );
    // With its own secret it is the same log, and comes forward from the first epoch.
    const again = { ...back, pool: empty };
    await beginLog(again);
    expect(await runLog(again)).toMatchObject({ end: 'quiet', caughtUp: 5 });
  });

  it('takes no page that another key has signed', async () => {
    const { back } = await setBack();
    const key = journalKey(3);
    const { state: before } = there(await readerOf(back).state());
    const { vrf } = await keysOf(back);
    const page = openPage(back.names, vrf, 3, there(back.shelf.pages.get(key)));
    const stranger = new StateSigner(newSecrets().signer);
    const state = { epoch: 3, root: page.root.toString('hex') };
    const signature = stranger.sign(vrf, state, page.time);
    const theirs = { ...page, signer: stranger.name, signature };
    const ours = there(back.shelf.pages.get(key));
    back.shelf.pages.set(key, sealPage(back.names, vrf, theirs));
    expect(await runLog(back)).toMatchObject({ end: 'wrong_key', caughtUp: 0 });
    expect(await rows(back, 'SELECT epoch::int FROM log_head')).toEqual([{ epoch: before.epoch }]);
    await expect(readerOf(back).state()).rejects.toEqual(fails('stopped'));
    // With the true page in its place it goes on.
    back.shelf.pages.set(key, ours);
    expect(await runLog(back)).toMatchObject({ end: 'quiet', caughtUp: 3 });
    // A key that was in use before is no stranger.
    const known = await setBack();
    const older = await keysOf(known.back);
    const signer = new StateSigner(newSecrets().signer);
    expect(await runLog({ ...known.back, signer, olderSigners: older.signers })).toMatchObject({
      end: 'quiet',
      caughtUp: 3,
    });
  });

  it('neither goes on from a state it did not sign, nor signs it', async () => {
    const at = await fresh();
    await log(at, [BEN, listOf('ben', 1)]);
    const [before] = await rows(at, 'SELECT signed_at, signature FROM log_epochs WHERE epoch = 1');
    // Somebody who may write there, and has no key that signs.
    await rows(at, 'ALTER TABLE log_epochs DISABLE TRIGGER USER');
    await rows(
      at,
      `UPDATE log_epochs SET root = decode(repeat('ab', 32), 'hex'), journal_state = 'dropped'
       WHERE epoch = 1`,
    );
    at.shelf.pages.clear();
    at.clock.now += LOG_LIMITS.signAgainSeconds;
    expect(await runLog(at)).toMatchObject({ end: 'unproven' });
    at.app.set(ADA, listOf('ada', 1));
    expect(await runLog(at)).toMatchObject({ end: 'unproven', epochs: 0 });
    await expect(readerOf(at).state()).rejects.toEqual(fails('stopped'));
    expect(await rows(at, 'SELECT signed_at, signature FROM log_epochs WHERE epoch = 1')).toEqual([
      before,
    ]);
  });

  it('is not begun a second time after its database and its journal were lost', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    const { pool } = await databases.make();
    await migrateLog(pool);
    at.shelf.pages.clear();
    await expect(beginLog({ ...at, pool })).rejects.toEqual(fails('no_log'));
    expect(await rows({ pool }, 'SELECT 1 FROM log_head')).toEqual([]);
  });

  it('stands still when it is behind what was shown, and its pages are lost', async () => {
    const { at, back } = await setBack();
    back.app.newest = there(await readerOf(at).state()).state;
    // Pages 4 and 5 are gone: what is left ends at 3, and another epoch 4 must not be made.
    for (const epoch of [4, 5]) {
      back.shelf.pages.delete(journalKey(epoch));
    }
    expect(await runLog(back)).toMatchObject({ end: 'journal_gap', caughtUp: 1 });
    await acceptLostJournal(back.pool);
    back.app.set(BEN, listOf('ben', 9));
    expect(await runLog(back)).toMatchObject({ end: 'journal_gap', epochs: 0 });
    // Another state than the one that was shown under the number: that is no gap.
    back.app.newest = { epoch: 3, root: 'ab'.repeat(32) };
    expect(await runLog(back)).toMatchObject({ end: 'unproven' });
  });

  it('stands still under another key that signs, and goes on when its own is back', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    const before = there(await readerOf(at).state());
    at.app.set(BEN, listOf('ben', 1));
    at.clock.now += LOG_LIMITS.signAgainSeconds;
    const signer = new StateSigner(newSecrets().signer);
    for (let runs = 0; runs < 2; runs += 1) {
      expect(await runLog({ ...at, signer })).toMatchObject({ end: 'wrong_key', epochs: 0 });
      await expect(readerOf(at).state()).rejects.toEqual(fails('stopped'));
    }
    // A loss that is none cannot be accepted, and nothing was signed with the other key.
    await acceptLostJournal(at.pool);
    await expect(readerOf(at).state()).rejects.toEqual(fails('stopped'));
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 1 });
    const { signer: name, state } = there(await readerOf(at).state());
    expect({ name, epoch: state.epoch }).toEqual({ name: before.signer, epoch: 2 });
  });

  it('stands still beside a wrong note of what was shown, and goes on when that is right', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    await log(at, [BEN, listOf('ben', 1)]);
    const right = at.app.newest;
    for (const epoch of [1, 2]) {
      at.app.newest = { epoch, root: 'ab'.repeat(32) };
      expect(await runLog(at)).toMatchObject({ end: 'unproven' });
      await expect(readerOf(at).state()).rejects.toEqual(fails('stopped'));
      // The note stays as it is, for a person to look at.
      expect(at.app.newest).toEqual({ epoch, root: 'ab'.repeat(32) });
      at.app.newest = epoch === 1 ? right : null;
      expect(await runLog(at)).toMatchObject({ end: 'quiet' });
      expect(at.app.newest).toEqual(right);
      expect(await readerOf(at).lookup(BEN)).not.toBeNull();
    }
  });

  it('gives out nothing while it comes forward to what it was stopped for', async () => {
    const { at, back } = await setBack();
    const newest = there(await readerOf(at).state()).state;
    back.app.newest = { ...newest, root: 'ab'.repeat(32) };
    expect(await runLog(back)).toMatchObject({ end: 'unproven', caughtUp: 3 });
    await expect(readerOf(back).state()).rejects.toEqual(fails('stopped'));
    back.app.newest = newest;
    expect(await runLog(back)).toMatchObject({ end: 'quiet', caughtUp: 0 });
  });

  it('notes what it is about to show before anybody can see it', async () => {
    const at = await fresh();
    at.app.set(ADA, listOf('ada', 1));
    const saw = at.app.saw.bind(at.app);
    at.app.saw = (state) =>
      state.epoch === 1 ? Promise.reject(new Error('the other database is away')) : saw(state);
    await expect(runLog(at)).rejects.toThrow('the other database is away');
    expect(there(await readerOf(at).state()).state.epoch).toBe(0);
    at.app.saw = saw;
    expect(await runLog(at)).toMatchObject({ end: 'quiet', caughtUp: 1 });
    // An application that was set back learns it again.
    expect(at.app.newest).toEqual(there(await readerOf(at).state()).state);
    at.app.newest = null;
    await runLog(at);
    expect(at.app.newest).toMatchObject({ epoch: 1 });
  });

  it('goes on after its journal was lost and a person said so', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    at.shelf.pages.clear();
    expect(await runLog(at)).toMatchObject({ end: 'journal_gap' });
    await acceptLostJournal(at.pool);
    await log(at, [ADA, listOf('ada', 2)]);
    expect(at.shelf.pages.size).toBe(1);
  });
});

describe('writing', () => {
  it('lets one of two writers through', async () => {
    const at = await fresh();
    for (let number = 1; number <= 40; number += 1) {
      at.app.set(accountName(number), listOf(String(number), 1));
    }
    const runs = await Promise.all([runLog(at), runLog(at), runLog(at)]);
    expect(runs.map((run) => run.epochs).sort()).toEqual([0, 0, 1]);
    expect(runs.filter((run) => run.end === 'busy').length).toBeGreaterThan(0);
    expect(
      await rows(at, 'SELECT count(*)::int AS n, max(version)::int AS v FROM log_values'),
    ).toEqual([{ n: 40, v: 1 }]);
  });

  it('leaves nothing of an epoch whose writer ended in the middle, at any line', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    const before = there(await readerOf(at).state());
    at.app.set(BEN, listOf('ben', 1));
    let ended = 0;
    for (let lines = 1; ended < 100; lines += 1) {
      let left = lines;
      const dies: LogPool = {
        async connect() {
          const client = await at.pool.connect();
          return {
            query(text: string, values?: unknown[]) {
              left -= 1;
              // The connection is gone, and nothing says goodbye to the server.
              return left < 0 ? Promise.reject(new Error('gone')) : client.query(text, values);
            },
            release: () => {
              client.release(true);
            },
          };
        },
      };
      // A connection that closes gives its lock back a moment later.
      const run = await runLog({ ...at, pool: dies }).catch(() => null);
      if (run?.end === 'busy') {
        lines -= 1;
        continue;
      }
      const state = there(await readerOf(at).state());
      if (state.state.epoch > before.state.epoch) {
        break;
      }
      expect(state).toEqual(before);
      ended += 1;
    }
    expect(ended).toBeGreaterThan(12);
    expect((await runLog(at)).end).toBe('quiet');
    expect(await rows(at, 'SELECT epoch::int FROM log_epochs ORDER BY 1')).toEqual([
      { epoch: 0 },
      { epoch: 1 },
      { epoch: 2 },
    ]);
  });

  it('makes no second entry when the source did not learn of the first', async () => {
    const at = await fresh();
    at.app.set(ADA, listOf('ada', 1));
    at.app.forgets = true;
    await expect(runLog(at)).rejects.toThrow('the process ended');
    at.app.forgets = false;
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 0 });
    expect(await rows(at, 'SELECT epoch::int FROM log_values')).toEqual([{ epoch: 1 }]);
  });

  it('shows no epoch whose page is not outside', async () => {
    const at = await fresh();
    at.app.set(ADA, listOf('ada', 1));
    const put = at.shelf.put.bind(at.shelf);
    at.shelf.put = () => Promise.reject(new Error('the store is away'));
    await expect(runLog(at)).rejects.toThrow('the store is away');
    expect(there(await readerOf(at).state()).state.epoch).toBe(0);
    at.shelf.put = put;
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 1 });
    expect(at.shelf.pages.size).toBe(1);
  });

  it('makes the epoch of a page that is outside, whatever was wished since', async () => {
    const at = await fresh();
    at.app.set(ADA, listOf('ada', 1));
    const put = at.shelf.put.bind(at.shelf);
    // It arrived, and the answer did not.
    at.shelf.put = async (...page) => {
      await put(...page);
      throw new Error('no answer');
    };
    await expect(runLog(at)).rejects.toThrow('no answer');
    expect(there(await readerOf(at).state()).state.epoch).toBe(0);
    at.shelf.put = put;
    at.app.set(ADA, listOf('ada', 2));
    expect(await runLog(at)).toMatchObject({ end: 'quiet', caughtUp: 1, epochs: 1 });
    const { entries } = await checkHistory(
      await keysOf(at),
      ADA,
      there(await readerOf(at).history(ADA)),
    );
    expect(entries.map(({ value, epoch }) => [value, epoch])).toEqual([
      [listOf('ada', 2), 2],
      [listOf('ada', 1), 1],
    ]);
  });

  it('takes a page that arrived late for its epoch, and not its own', async () => {
    const at = await fresh();
    at.app.set(ADA, listOf('ada', 1));
    const [put, first] = [at.shelf.put.bind(at.shelf), at.shelf.first.bind(at.shelf)];
    const late: { key: string; page: Uint8Array }[] = [];
    at.shelf.put = (key, page) => {
      late.push({ key, page });
      return Promise.reject(new Error('no answer'));
    };
    await expect(runLog(at)).rejects.toThrow('no answer');
    at.shelf.put = put;
    // It comes in after this run has looked what is outside.
    at.shelf.first = async () => {
      const seen = await first();
      const { key, page } = there(late.pop());
      await put(key, page);
      at.shelf.first = first;
      return seen;
    };
    at.app.set(BEN, listOf('ben', 1));
    expect(await runLog(at)).toMatchObject({ end: 'quiet', caughtUp: 1, epochs: 1 });
    expect(await rows(at, 'SELECT epoch::int, version::int FROM log_values ORDER BY 1')).toEqual([
      { epoch: 1, version: 1 },
      { epoch: 2, version: 1 },
    ]);
  });

  it('refuses a fork and an identity that was replaced', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)], [BEN, listOf('ben', 1)]);
    await log(at, [ADA, listOf('ada after a loss', 1)]);
    at.app.set(ADA, listOf('ada', 2));
    at.app.set(BEN, listOf('ben', 1, 'another list'));
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 0, refused: 2 });
    expect(at.app.refused.map(({ why }) => why).sort()).toEqual([
      'identity_returned',
      'list_forked',
    ]);
  });

  it('puts a wish aside that is none, and holds up nobody', async () => {
    const at = await fresh();
    at.app.set(handleName('no handle'), holds(1));
    at.app.set(ADA, holds(1));
    at.app.set(BEN, listOf('ben', 1));
    expect(await runLog(at)).toMatchObject({ end: 'quiet', epochs: 1, entries: 1, refused: 2 });
    expect(at.app.refused.map(({ why }) => why)).toEqual(['malformed', 'malformed']);
    expect(await readerOf(at).lookup(BEN)).not.toBeNull();
  });

  it('takes no page of its journal away, and goes on when all but the newest are', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    await log(at, [ADA, listOf('ada', 2)]);
    at.clock.now += 400 * 24 * 3600;
    await runLog(at);
    expect(at.shelf.pages.size).toBe(2);
    at.shelf.pages.delete(there([...at.shelf.pages.keys()].sort().at(-1)));
    await log(at, [ADA, listOf('ada', 3)]);
    expect(await runLog(at)).toMatchObject({ end: 'quiet' });
  });

  it('refuses another secret, and a role that reads writes nothing', async () => {
    const made = await databases.make();
    const at = await world(made.pool);
    await log(at, [ADA, listOf('ada', 1)]);
    const other = await fresh();
    await expect(runLog({ ...at, names: other.names })).rejects.toEqual(fails('wrong_key'));
    const stranger = readerOf({ ...at, names: other.names });
    await expect(stranger.lookup(ADA)).rejects.toEqual(fails('wrong_key'));
    await expect(stranger.history(ADA)).rejects.toEqual(fails('wrong_key'));
    const role = `${made.name}_reader`;
    await rows(at, `CREATE ROLE ${role}`);
    try {
      await allowReading(at.pool, role);
      const reads: LogPool = {
        async connect() {
          const client = await at.pool.connect();
          await client.query(`SET ROLE ${role}`);
          return {
            query: (text, values) => client.query(text, values),
            release: () => {
              client.release(true);
            },
          };
        },
      };
      expect(await readerOf({ ...at, pool: reads }).lookup(ADA)).not.toBeNull();
      await expect(runLog({ ...at, pool: reads })).rejects.toThrow('permission denied');
      for (const line of [
        `UPDATE log_values SET value = ''`,
        'UPDATE log_epochs SET signed_at = 9',
        'DELETE FROM log_nodes',
      ]) {
        await expect(rows({ pool: reads }, line)).rejects.toThrow('permission denied');
      }
    } finally {
      await rows(at, `DROP OWNED BY ${role}`);
      await rows(at, `DROP ROLE ${role}`);
    }
  });

  it('takes nothing out, whoever asks', async () => {
    const at = await fresh();
    await log(at, [ADA, listOf('ada', 1)]);
    for (const line of [
      'DELETE FROM log_values',
      'TRUNCATE log_epochs',
      'DELETE FROM log_nodes',
      `UPDATE log_values SET version = 1, value = 'x'`,
      `UPDATE log_epochs SET root = sha256('x')`,
      'UPDATE log_head SET epoch = epoch - 1',
    ]) {
      await expect(rows(at, line)).rejects.toThrow(/log|value|epoch/);
    }
  });
});
