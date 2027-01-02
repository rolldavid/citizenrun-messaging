import { describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { randomFrom } from '../testing/random.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Two devices write one sealed copy while requests and answers are lost, pages end in the middle and one of the
// two is taken off. A piece goes only with the front that names it: one that no front names is there
// and lost to everybody, once the device that wrote it has gone. So in the end a passkey alone, with no device
// left, has to bring back every text. A run is told by its seed. More of them: PROTECTED_SEEDS=1000:500.

const [FROM = 1, COUNT = 40] = (process.env['PROTECTED_SEEDS'] ?? '')
  .split(':')
  .map(Number)
  .filter(Boolean);
/** Seeds that found something once. They run with the first ones. */
const FOUND = process.env['PROTECTED_SEEDS'] === undefined ? [100_030_055, 100_030_226] : [];
const WRITE = 'POST /chat-copy/pieces';
const TROUBLES = [
  [429, 'rate_limited'],
  [500, 'internal'],
  [503, 'protected_paused'],
] as const;

/** How often each thing really came to pass. One that never does tests nothing. */
const happened = new Map<string, number>();
const did = (what: string): void => void happened.set(what, (happened.get(what) ?? 0) + 1);

/** The texts that are there. Of one that was taken back a device may keep a line, and a new one has none. */
const wordsIn = (lines: readonly string[]): string[] =>
  lines
    .map((line) => line.replace(/^\w+: /, ''))
    .filter((words) => !words.startsWith('('))
    .toSorted();

async function run(seed: number): Promise<void> {
  const random = randomFrom(seed);
  const world = new World();
  const { office } = world;
  const ann = await world.device('ann');
  const ben = await world.device('ben');
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(60);

  // What reaches the server of the copy, and that no piece ever comes without a front.
  const { write } = office.copies.routes;
  const alone: number[][] = [];
  office.copies.routes.write = (account, device, pieces) => {
    const numbers = pieces.map(({ number }) => number);
    if (!numbers.includes(0)) alone.push(numbers);
    if (numbers.length > 1) did('a piece with its front');
    write(account, device, pieces);
  };

  let faults = 0;
  office.fault = (route, device) => {
    if (device === ben.id || faults === 0 || random(100) >= faults) return null;
    // Chats have a scene of their own: here only what has to do with the copy goes wrong.
    if (!route.includes('/chat-copy')) return null;
    const kind = random(4);
    const what = (['lost', 'unanswered', 'unanswered', 'refused'] as const)[kind] ?? 'lost';
    if (route === WRITE) did(`a write ${what}`);
    if (what !== 'refused') return what;
    const [status, code] = random.of(TROUBLES);
    return new ServerRefusal(status, code, status === 429 ? 1 + random(30) : null);
  };

  const mine: { device: Device; isOn: boolean }[] = [{ device: ann, isOn: true }];
  const alive = (): Device[] => mine.filter(({ isOn }) => isOn).map(({ device }) => device);
  const open = async (device: Device): Promise<void> => {
    if (device.isOver) await device.restart();
  };
  const connect = async (): Promise<void> => {
    await open(ann);
    faults = 0;
    const web = await world.device('ann', `Browser ${String(mine.length)}`);
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    mine.push({ device: web, isOn: true });
    await world.pass(120);
    did('a browser is connected');
  };

  const taken: { by: Device; message: Uuid }[] = [];
  let words = 0;
  const steps: Record<string, () => Promise<void>> = {
    writes: async () => {
      const device = random.of([ben, ...alive()]);
      await open(device);
      words += 1;
      const message = await device.write(chat, `text ${String(words)}`);
      if (random(4) === 0) taken.push({ by: device, message });
    },
    takes_back: async () => {
      const one = taken.pop();
      if (one === undefined || one.by.isOver) return;
      await one.by.engine.remove(one.by.shown(chat), one.message).catch(() => undefined);
      did('a text is taken back');
    },
    ends: async () => {
      const device = random.of(alive());
      await open(device);
      words += 1;
      await ben.write(chat, `text ${String(words)}`);
      device.diesAt = device.moments + 1 + random(40);
      await world.pass(120);
      device.diesAt = Infinity;
      if (!device.isOver) return;
      did('a page ended');
    },
    goes_wrong: () => {
      faults = random.of([0, 30, 60, 100]);
      return Promise.resolve();
    },
    new_key: () => {
      const copy = office.copies.current(ann.account);
      if (copy !== null) copy.isDue = true;
      did('a new key');
      return Promise.resolve();
    },
    connects: async () => {
      if (alive().length === 1) await connect();
    },
    takes_off: async () => {
      const web = alive().find((one) => one !== ann);
      if (web === undefined) return;
      const { id } = web.isOver ? { id: null } : web;
      if (id === null) return;
      // Whatever it has sent last has no other writer from here on.
      if (random(2) === 0) web.kill();
      await open(ann);
      await chatsOf(ann.engine)
        .removeDevice({ device: id })
        .catch(() => undefined);
      const isGone = !office.devicesOf(ann.account).includes(id);
      for (const one of mine) if (isGone && one.device === web) one.isOn = false;
      if (isGone) {
        if (!web.isOver) web.kill();
        did('a browser is taken off');
      }
    },
  };
  const names = ['writes', 'writes', 'writes', ...Object.keys(steps)];
  await connect();
  for (let step = 0; step < 24; step += 1) {
    await steps[random.of(names)]?.();
    await world.pass(random.of([0, 5, 20, 120, 900]));
  }

  // The server is well again, and everybody has time.
  faults = 0;
  for (const device of [ben, ...alive()]) await open(device);
  for (let hour = 0; hour < 4; hour += 1) await world.pass(3_600);
  // Six hours after it came a browser looks at the copy once more. One that began just now may finish.
  const sinces = await Promise.all(
    alive().map(async (device) => (await device.engine.places.copy()).waitsSince),
  );
  if (sinces.some((since) => since !== null && since > office.now - 60)) await world.pass(600);
  // Nothing says that something waits while nobody works on it.
  for (const device of alive()) expect((await device.engine.places.copy()).waitsSince).toBe(null);
  const truth = wordsIn(await ben.reads(chat));
  expect(truth).toEqual(expect.arrayContaining(['one', 'two']));
  expect(wordsIn(await ann.reads(chat))).toEqual(truth);
  expect(alone).toEqual([]);

  // No device is left. What the copy has is all there is.
  for (const device of alive()) device.kill();
  office.chats.get(chat)?.envelopes.splice(0);
  const fresh = await world.device('ann', 'New browser');
  await fresh.engine.places.comeBack(fresh.touch(1), null);
  await world.pass(900);
  expect(wordsIn(await fresh.reads(chat))).toEqual(truth);
  expect(world.unforeseen).toEqual([]);
}

describe('a copy that two devices write over a bad server', () => {
  it(
    'brings every text back to a passkey alone',
    async () => {
      const failed: string[] = [];
      const seeds = [...Array.from({ length: COUNT }, (_, at) => FROM + at), ...FOUND];
      for (const seed of seeds) {
        await run(seed).catch((error: unknown) => {
          failed.push(`seed ${String(seed)}: ${error instanceof Error ? error.message : 'broke'}`);
        });
      }
      expect(failed).toEqual([]);
      for (const what of [
        'a piece with its front',
        'a write lost',
        'a write unanswered',
        'a write refused',
        'a page ended',
        'a text is taken back',
        'a new key',
        'a browser is connected',
        'a browser is taken off',
      ]) {
        expect([what, (happened.get(what) ?? 0) > 0]).toEqual([what, true]);
      }
    },
    Math.max(60_000, (COUNT + FOUND.length) * 3_000),
  );
});
