import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';

import { isSigned, newSecrets } from './keys.ts';
import type { SignedState } from './keys.ts';
import {
  accountName,
  Databases,
  keysOf,
  listOf,
  readerOf,
  START,
  there,
  world,
} from './testing/world.ts';
import type { World } from './testing/world.ts';
import { witness, WITNESS_LIMITS } from './witness.ts';
import type { WitnessKeys, WitnessRecord, WitnessSource } from './witness.ts';
import { runLog } from './writer.ts';
import { writeState } from './witness-http.ts';

const databases = new Databases();
// After each test and not at the end, where fifty of them would take longer than a hook may.
afterEach(() => databases.end());

const ADA = accountName(1);
const BEN = accountName(2);
const secrets = newSecrets();
const begun = async (start = START): Promise<World> =>
  world((await databases.make()).pool, secrets, undefined, start);

async function log(at: World, ...changes: Parameters<World['app']['set']>[]): Promise<void> {
  for (const change of changes) {
    at.app.set(...change);
  }
  at.clock.now += 60;
  expect(await runLog(at)).toMatchObject({ end: 'quiet', refused: 0 });
}

/** A witness that is run again and again, and keeps its record in between. */
class Outside {
  record: WitnessRecord | null = null;
  readonly keys: WitnessKeys;
  source: WitnessSource;
  constructor(keys: WitnessKeys, source: WitnessSource) {
    this.keys = keys;
    this.source = source;
  }
  async run(now: number) {
    const { record, result } = await witness({
      keys: this.keys,
      source: this.source,
      record: this.record,
      now,
    });
    this.record = record;
    return result;
  }
}
const good = (one: Outside): SignedState => there(there(one.record).good);

/** Two logs under the same secrets that differ in their second entry. The first epoch is the same. */
async function twoLogs() {
  const [honest, other] = [await begun(), await begun()];
  for (const at of [honest, other]) await log(at, [ADA, listOf('ada', 1)]);
  const outside = new Outside(await keysOf(honest), readerOf(honest));
  expect(await outside.run(START + 60)).toMatchObject({ type: 'begins', epoch: 1 });
  await log(honest, [BEN, listOf('ben', 1)]);
  await log(other, [BEN, listOf('somebody in between', 1)]);
  return { honest, other, outside };
}

describe('a witness', () => {
  it('takes the first state as its beginning and follows from there', async () => {
    const at = await begun();
    await log(at, [ADA, listOf('ada', 1)]);
    const outside = new Outside(await keysOf(at), readerOf(at));
    expect(await outside.run(at.clock.now)).toMatchObject({ type: 'begins', epoch: 1 });
    expect(await outside.run(at.clock.now)).toMatchObject({ type: 'follows', epoch: 1, steps: 0 });
    for (const number of [2, 3, 4]) await log(at, [ADA, listOf('ada', number)]);
    expect(await outside.run(at.clock.now)).toMatchObject({ type: 'follows', epoch: 4, steps: 3 });
    expect(good(outside)).toEqual(await readerOf(at).state(null));
  });

  it('goes on over as many answers as it takes', async () => {
    const at = await begun();
    await log(at, [ADA, listOf('ada', 1)]);
    const reader = readerOf(at);
    let asked = 0;
    const outside = new Outside(await keysOf(at), {
      state: (epoch) => reader.state(epoch),
      follow: (from) => {
        asked += 1;
        return reader.follow(from, from + 1);
      },
    });
    await outside.run(at.clock.now);
    for (const number of [2, 3, 4]) await log(at, [ADA, listOf('ada', number)]);
    expect(await outside.run(at.clock.now)).toMatchObject({ type: 'follows', epoch: 4, steps: 3 });
    expect(asked).toBe(3);
  });

  it('shows two roots of one epoch, both signed, and says so until a person has looked', async () => {
    const { honest, other, outside } = await twoLogs();
    expect(await outside.run(honest.clock.now)).toMatchObject({ type: 'follows', epoch: 2 });
    const before = good(outside);

    outside.source = readerOf(other);
    const found = await outside.run(other.clock.now);
    if (found.type !== 'broken') throw new Error('it has to be found');
    expect(found).toMatchObject({ isSameEpoch: true, known: before });
    expect(found.other.state.epoch).toBe(2);
    expect(found.other.state.root).not.toBe(before.state.root);
    for (const state of [found.known, found.other]) {
      expect(isSigned(state, outside.keys.vrf, outside.keys.signers)).toBe(true);
    }
    // The good state is still the one before, also when the log is the honest one again.
    outside.source = readerOf(honest);
    expect(await outside.run(honest.clock.now)).toEqual(found);
    expect(good(outside)).toEqual(before);
  });

  it('finds a log that was written anew and has grown since', async () => {
    const { honest, other, outside } = await twoLogs();
    await outside.run(honest.clock.now);
    const before = good(outside);
    await log(other, [ADA, listOf('ada', 2)]);
    outside.source = readerOf(other);
    // Its step does not follow, and the root it has now for the known epoch is the better evidence.
    expect(await outside.run(other.clock.now)).toMatchObject({
      ...{ type: 'broken', isSameEpoch: true, known: before },
      other: { state: { epoch: 2 } },
    });
    expect(good(outside)).toEqual(before);
  });

  it('finds it as well when the server keeps the other root to itself', async () => {
    const { honest, other, outside } = await twoLogs();
    await outside.run(honest.clock.now);
    await log(other, [ADA, listOf('ada', 2)]);
    const reader = readerOf(other);
    outside.source = {
      state: (epoch) => (epoch === null ? reader.state() : readerOf(honest).state(epoch)),
      follow: (from, to) => reader.follow(from, to),
    };
    expect(await outside.run(other.clock.now)).toMatchObject({
      ...{ type: 'broken', isSameEpoch: false, known: good(outside) },
      other: { state: { epoch: 3 } },
    });
  });

  it('does not take a missing answer for a proof, and is late after a day', async () => {
    const { honest, outside } = await twoLogs();
    await outside.run(honest.clock.now);
    const before = good(outside);
    const reader = readerOf(honest);
    const newest = there(await reader.state());
    const away = (): Promise<never> => Promise.reject(new Error('away'));
    const saying = (state: SignedState | null): WitnessSource => ({
      state: () => Promise.resolve(state),
      follow: away,
    });
    const now = honest.clock.now;
    const changed = Buffer.from(newest.signature);
    changed[7] = (changed[7] ?? 0) ^ 1;
    const early = there(await reader.state(1));
    for (const [source, reason] of [
      [{ state: away, follow: away }, 'no_answer'],
      [saying(null), 'no_answer'],
      [saying({ ...newest, signature: changed }), 'not_signed'],
      [saying({ ...newest, state: { epoch: 9, root: newest.state.root } }), 'not_signed'],
      [saying(early), 'behind'],
    ] as const) {
      outside.source = source;
      expect(await outside.run(now)).toEqual({ type: 'waits', reason, isLate: false });
      expect(await outside.run(now + WITNESS_LIMITS.lateSeconds)).toMatchObject({ isLate: false });
      expect(await outside.run(now + WITNESS_LIMITS.lateSeconds + 1)).toMatchObject({
        ...{ type: 'waits', isLate: true },
      });
      expect(good(outside)).toEqual(before);
    }
    // An answer that breaks off, is empty or belongs to another place.
    await log(honest, [ADA, listOf('ada', 2)]);
    for (const answer of [
      Buffer.alloc(0),
      Buffer.of(1, 0, 0, 0, 0),
      (await reader.follow(2, 3)).subarray(0, -5),
      await reader.follow(1, 3),
    ]) {
      outside.source = { state: () => reader.state(), follow: () => Promise.resolve(answer) };
      expect(await outside.run(honest.clock.now)).toMatchObject({ reason: 'no_answer' });
      expect(good(outside)).toEqual(before);
    }
    outside.source = reader;
    expect(await outside.run(honest.clock.now)).toMatchObject({ type: 'follows', epoch: 3 });
  });

  it('says when a log stands still, and takes no time from the future', async () => {
    const at = await begun();
    await log(at, [ADA, listOf('ada', 1)]);
    const outside = new Outside(await keysOf(at), readerOf(at));
    const { now } = at.clock;
    await outside.run(now);
    const { freshSeconds, aheadSeconds, lateSeconds } = WITNESS_LIMITS;
    expect(await outside.run(now + freshSeconds)).toMatchObject({ type: 'follows' });
    expect(await outside.run(now + freshSeconds + 1)).toMatchObject({
      reason: 'old',
      isLate: false,
    });
    expect(await outside.run(now + lateSeconds + 1)).toMatchObject({ reason: 'old', isLate: true });
    // Signed again it is fresh, and nothing has to be proved.
    at.clock.now += lateSeconds;
    await runLog(at);
    expect(await outside.run(at.clock.now)).toMatchObject({ type: 'follows', steps: 0 });
    expect(await outside.run(at.clock.now - aheadSeconds - 1)).toMatchObject({
      reason: 'not_signed',
    });
  });

  it('that never had an answer is late a day after it began', async () => {
    const at = await begun();
    const away = (): Promise<never> => Promise.reject(new Error('away'));
    const outside = new Outside(await keysOf(at), { state: away, follow: away });
    expect(await outside.run(START)).toMatchObject({ type: 'waits', isLate: false });
    expect(await outside.run(START + 86_401)).toMatchObject({ type: 'waits', isLate: true });
    expect(there(outside.record).good).toBeNull();
  });
});

describe('the command', () => {
  const SCRIPT = join(import.meta.dirname, '../../../../scripts/key-log/witness.ts');

  it('reads a server, keeps its record in a file and says the result with its end', async () => {
    // The command goes by the clock of the computer.
    const start = Math.floor(Date.now() / 1000) - 600;
    const [at, other] = [await begun(start), await begun(start)];
    for (const one of [at, other]) await log(one, [ADA, listOf('ada', 1)]);
    await log(at, [BEN, listOf('ben', 1)]);
    await log(other, [BEN, listOf('somebody in between', 1)]);
    let served: World | null = at;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const number = (name: string): number => Number(url.searchParams.get(name));
      const answer = async (): Promise<unknown> => {
        const reader = readerOf(there(served));
        if (url.pathname === '/v1/chat-log/state') {
          const epoch = url.searchParams.has('epoch') ? number('epoch') : null;
          return writeState(there(await reader.state(epoch)));
        }
        if (url.pathname !== '/v1/chat-log/follow') throw new Error('no such path');
        const proof = await reader.follow(number('from'), number('to'));
        return { proof: proof.toString('base64url') };
      };
      answer().then(
        (body) => response.end(JSON.stringify(body)),
        () => response.writeHead(503).end('{}'),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const folder = await mkdtemp(join(tmpdir(), 'witness-'));
    const file = join(folder, 'record.json');
    const { vrf, signers } = await keysOf(at);
    const settings = {
      KEY_LOG_ADDRESS: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      KEY_LOG_VRF: Buffer.from(vrf).toString('base64'),
      KEY_LOG_SIGNERS: signers.join(' '),
    };
    const run = (more: Record<string, string> = {}, ...files: string[]) =>
      new Promise<{ code: unknown; said: unknown }>((resolve) => {
        const input = [SCRIPT, ...(files.length === 0 ? [file] : files)];
        execFile(execPath, input, { env: { ...settings, ...more } }, (error, out) => {
          resolve({ code: error?.code ?? 0, said: out === '' ? null : JSON.parse(out) });
        });
      });
    const held = async (): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));
    try {
      expect(await run()).toMatchObject({ code: 0, said: { type: 'begins', epoch: 2 } });
      await log(at, [ADA, listOf('ada', 2)]);
      const next = join(folder, 'next.json');
      const before = await held();
      expect(await run({}, file, next)).toMatchObject({
        code: 0,
        said: { type: 'follows', epoch: 3, steps: 1 },
      });
      expect(await held()).toEqual(before);

      served = null;
      expect(await run()).toMatchObject({ code: 0, said: { type: 'waits', reason: 'no_answer' } });
      const { good: known } = before as { good: { time: number } };
      const old = { since: 1, good: { ...known, time: known.time - 90_000 }, broken: null };
      await writeFile(next, JSON.stringify(old));
      expect(await run({}, next)).toMatchObject({ code: 1, said: { type: 'waits', isLate: true } });

      served = other;
      expect(await run()).toMatchObject({
        code: 1,
        said: { type: 'broken', isSameEpoch: true, known, other: { state: { epoch: 2 } } },
      });
      expect(await held()).toMatchObject({ good: known, broken: { isSameEpoch: true } });
      served = at;
      expect(await run()).toMatchObject({ code: 1, said: { type: 'broken' } });

      // A damaged record is not a first run, and no setting is guessed.
      await writeFile(next, '{"since": 1');
      expect(await run({}, next)).toEqual({ code: 2, said: null });
      expect(await readFile(next, 'utf8')).toBe('{"since": 1');
      expect(await run({ KEY_LOG_ADDRESS: 'http://log.example' })).toEqual({ code: 2, said: null });
      expect(await run({ KEY_LOG_VRF: '' })).toEqual({ code: 2, said: null });
    } finally {
      server.close();
      await rm(folder, { recursive: true });
    }
  });
});
