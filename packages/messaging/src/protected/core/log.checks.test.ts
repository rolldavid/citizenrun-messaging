import { Buffer } from 'node:buffer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runLog } from '../../../../key-log/src/server/writer.ts';
import type { Proof } from '../../../../key-log/src/server/reader.ts';
import {
  Databases,
  keysOf,
  readerOf,
  START,
  there,
  world,
} from '../../../../key-log/src/server/testing/world.ts';
import type { World } from '../../../../key-log/src/server/testing/world.ts';
import { realKit } from '../../server/protected/testing/real-core.ts';
import type {
  ListEntryView,
  LogKeys,
  LogName,
  LogProof,
  LogValue,
  ProtectedCore,
  SignedEntry,
  Uuid,
} from '../types.ts';

// The real core reads the proofs of the real log, which lies in Postgres.

const ANN = '0a000000-0000-4000-8000-00000000000a';
const BEN = '0b000000-0000-4000-8000-00000000000b';
const DAY = 86_400;
const NOW = START;
const PASSKEY = {
  type: 'prf',
  credential: 'Y3JlZGVudGlhbA',
  output: new Uint8Array(32).fill(9),
} as const;
const nameOf = (account: Uuid): LogName => ({ type: 'account', account });
const inLog = ({ identity, number, hash }: ListEntryView): LogValue => ({
  type: 'account',
  identity,
  number,
  listHash: hash,
});

const databases = new Databases();
let log: World;
let keys: LogKeys;

/** One minute later the job runs. */
async function write(...changes: [LogName, LogValue | null][]): Promise<void> {
  for (const [name, value] of changes) log.app.set(name, value);
  log.clock.now += 60;
  await runLog(log);
}
const sent = (proof: Proof): LogProof => ({
  ...proof,
  bytes: new Uint8Array(proof.bytes),
  signature: new Uint8Array(proof.signature),
});
const lookup = async (name: LogName) => sent(there(await readerOf(log).lookup(name)));

type Person = { core: ProtectedCore; entries: SignedEntry[] };
async function person(account: Uuid): Promise<Person> {
  const core = await realKit.cores(1)({
    account,
    deviceClass: 'web',
    keep: 'trusted',
    records: [],
    log: keys,
  });
  await core.begin(NOW);
  const first = await core.lists.first(NOW);
  await core.lists.accepted(first.entry);
  return { core, entries: [first] };
}
const learn = async (of: Person, from: Person, handle: string | null = null) => {
  const { account } = from.core.device;
  return of.core.lists.learn({
    account,
    entries: from.entries.map(({ entry }) => entry),
    proof: await lookup(nameOf(account)),
    handle: handle === null ? null : { handle, proof: await lookup({ type: 'handle', handle }) },
    now: log.clock.now,
  });
};
/** What a device asks for once a day: what came since the entry it checked last. */
const own = async ({ core }: Person, name: LogName) => {
  const proof = there(await readerOf(log).history(name, await core.log.checked(name)));
  return core.log.own(name, sent(proof), log.clock.now);
};

beforeAll(async () => {
  const { pool } = await databases.make();
  log = await world(pool);
  const { vrf, first, signers } = await keysOf(log);
  keys = {
    vrf: new Uint8Array(vrf),
    first,
    signers: signers.map((key) => new Uint8Array(Buffer.from(key, 'base64'))),
  };
});
afterAll(() => databases.end());

describe('the real core and the real log', () => {
  it('take a person in, follow the list, and find what is not the own', async () => {
    const [ann, ben] = [await person(ANN), await person(BEN)];
    const [annsFirst, bensFirst] = [there(ann.entries[0]), there(ben.entries[0])];
    const handle: LogName = { type: 'handle', handle: 'ben' };
    await write(
      [nameOf(ANN), inLog(annsFirst.view)],
      [nameOf(BEN), inLog(bensFirst.view)],
      [handle, { type: 'handle', account: BEN }],
    );
    const before = await lookup(nameOf(BEN));
    const learned = await learn(ann, ben, 'ben');
    expect(learned.contact.list?.number).toBe(1);
    await expect(
      ann.core.lists.learn({
        account: BEN,
        entries: [bensFirst.entry],
        proof: await lookup(nameOf(ANN)),
        handle: null,
        now: NOW,
      }),
    ).rejects.toMatchObject({ code: 'log_proof_invalid' });

    // Ben's list grows. The server may not keep that back once the log has it.
    const second = await ben.core.recovery.create(PASSKEY, log.clock.now);
    await ben.core.lists.accepted(second.entry);
    const { list } = await ben.core.lists.contact(BEN, NOW);
    const { identity, number, hash } = there(list);
    await write([nameOf(BEN), { type: 'account', identity, number, listHash: hash }]);
    await expect(learn(ann, ben)).rejects.toMatchObject({ code: 'list_older' });
    ben.entries.push({ ...bensFirst, entry: second.entry });
    expect((await learn(ann, ben)).contact.list?.number).toBe(2);
    // The proof from before is a true one, and says nothing about now.
    await expect(ann.core.log.lookup(nameOf(BEN), before, log.clock.now)).rejects.toMatchObject({
      code: 'list_older',
    });

    expect(await own(ben, nameOf(BEN))).toMatchObject({ result: 'fine', values: [{}, {}] });
    expect(await ben.core.log.checked(nameOf(BEN))).toBe(2);
    expect(await own(ben, handle)).toMatchObject({ result: 'fine' });
    // Another handle for Ben, and his old one for nobody.
    await write([handle, null]);
    expect(await own(ben, handle)).toMatchObject({
      result: 'not_there_yet',
      values: [{ value: null }],
    });

    // The server puts a new identity in Ben's place. Ann takes it, and Ben is told.
    const thief = await person(BEN);
    await write([nameOf(BEN), inLog(there(thief.entries[0]).view)]);
    expect((await learn(ann, thief)).contact.identityChangedAt).toBe(log.clock.now);
    expect(await own(ben, nameOf(BEN))).toMatchObject({ result: 'foreign_entry' });
  });

  it('settle a state that somebody named, and refuse one that stands still', async () => {
    const cat = await person('0c000000-0000-4000-8000-00000000000c');
    await write([nameOf(cat.core.device.account), inLog(there(cat.entries[0]).view)]);
    const known = there(await readerOf(log).state(1));
    const given = { ...known, signature: new Uint8Array(known.signature) };
    expect((await cat.core.log.settle(given)).split).toEqual([]);
    expect(await cat.core.log.unsettled()).toEqual([]);
    expect(await cat.core.log.newest()).toEqual(known.state);
    await expect(
      cat.core.log.settle({ ...given, state: { ...known.state, epoch: 2 } }),
    ).rejects.toMatchObject({ code: 'log_proof_invalid' });
    const name = nameOf(cat.core.device.account);
    const proof = await lookup(name);
    await expect(cat.core.log.lookup(name, proof, NOW + DAY)).rejects.toMatchObject({
      code: 'list_older',
    });
    // An hour without a change, and the newest state is signed once more.
    log.clock.now += DAY;
    await runLog(log);
    const { value } = await cat.core.log.lookup(name, await lookup(name), log.clock.now);
    expect(value).toMatchObject({ type: 'account', number: 1 });
  });
});
