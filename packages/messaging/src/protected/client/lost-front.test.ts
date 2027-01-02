import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { CLIENT_PACE } from './pace.ts';

// A device is taken off, and the front of the copy that the new key names is nowhere any more: the one who was taken
// off wrote over it, unseen by the others. What the open devices have has to be in the copy all the same, or whoever
// comes back with a passkey alone finds less than there was.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const HOUR = 3_600;

const WRITE = 'POST /chat-copy/pieces';
type Talk = { ann: Device; web: Device; ben: Device; chat: Uuid };

async function connect(ann: Device, name: string): Promise<Device> {
  const web = await world.device('ann', name);
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(ann.engine).readCode({ text });
  await chatsOf(ann.engine).connect({ request });
  await world.pass(120);
  return web;
}
async function talk(): Promise<Talk> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(60);
  return { ann, ben, chat, web: await connect(ann, 'Browser') };
}
const copyAt = (ann: Device) => {
  const copy = world.office.copies.current(ann.account);
  if (copy === null) throw new Error('there is no copy');
  return copy;
};
/** Ann has seen a front of the browser, which has written since, and she takes it off without another look. */
async function locked({ ann, web, ben, chat }: Talk): Promise<void> {
  const { office } = world;
  // She looks, and what she writes is lost.
  office.fault = (route, device) => (device === ann.id && route === WRITE ? 'lost' : null);
  await web.write(chat, 'of the browser');
  await world.pass(60);
  await ann.write(chat, 'of the phone');
  await world.pass(HOUR);
  const known = copyAt(ann).pieces.get(0);
  expect(known?.by).toBe(web.id);
  expect((await ann.engine.core.recovery.state(office.now)).copy?.front).toBe(known?.revision);
  office.fault = (route, device) =>
    device === ann.id && route.includes('/chat-copy') ? 'lost' : null;
  for (const body of ['three', 'four']) {
    await web.write(chat, `${body} of the browser`);
    await ben.write(chat, `${body} of ben`);
    await world.pass(60);
  }
  expect(copyAt(ann).pieces.get(0)?.revision).toBeGreaterThan((known?.revision ?? 0) + 1);
  const { id } = web;
  await chatsOf(ann.engine).removeDevice({ device: id });
  web.kill();
  expect(copyAt(ann).pieces.get(0)?.revision).toBeLessThan(known?.revision ?? 0);
  office.fault = () => null;
}
/** No device is left, and the chat itself gives nothing either. */
async function comesBack({ ann, chat }: Talk, other?: Device): Promise<Device> {
  for (const device of [ann, other]) device?.kill();
  world.office.chats.get(chat)?.envelopes.splice(0);
  const fresh = await world.device('ann', 'New browser');
  await fresh.engine.places.comeBack(fresh.touch(1), null);
  await world.pass(900);
  return fresh;
}
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).toSorted();

describe('a server that fails on the copy alone', () => {
  it.each(['while nothing else happens', 'after a device was taken off'])(
    'is asked less and less often: %s',
    async (when) => {
      const all = await talk();
      const { ann, web, chat } = all;
      const { office } = world;
      const isOfCopy = (route: string): boolean => route.includes('/chat-copy');
      await ann.write(chat, 'not in the copy yet');
      office.fault = (route, device) => (device === ann.id && isOfCopy(route) ? 'lost' : null);
      if (when !== 'while nothing else happens') {
        await chatsOf(ann.engine).removeDevice({ device: web.id });
        web.kill();
      }
      office.asked();
      await world.pass(HOUR);
      expect(office.asked(ann.account).filter(isOfCopy).length).toBeLessThan(15);
      await world.pass(HOUR);
      const second = office.asked(ann.account).filter(isOfCopy);
      expect(second.length).toBeGreaterThan(0);
      expect(second.length).toBeLessThan(5);
    },
  );
});

describe('a copy whose named front is lost', () => {
  it('has every text of the open device again, without anybody doing anything', async () => {
    const all = await talk();
    const { ann, chat } = all;
    await locked(all);
    const { version } = copyAt(ann);
    await world.pass(4 * HOUR);
    const truth = await words(ann, chat);
    expect(truth.length).toBe(8);
    expect(copyAt(ann).pieces.get(0)?.by).toBe(ann.id);
    expect(copyAt(ann).version).toBe(version);
    expect(await chatsOf(ann.engine).copy(null)).toMatchObject({ state: 'ready' });
    const fresh = await comesBack(all);
    expect(await words(fresh, chat)).toEqual(truth);
  });

  it('goes on by another device as well when the one that took the browser off is lost', async () => {
    const all = await talk();
    const { ann, chat } = all;
    const second = await connect(ann, 'Second browser');
    await locked(all);
    ann.kill();
    await world.pass(4 * HOUR);
    await second.write(chat, 'goes on');
    await world.pass(HOUR);
    const truth = await words(second, chat);
    expect(truth.length).toBe(9);
    const fresh = await comesBack(all, second);
    expect(await words(fresh, chat)).toEqual(truth);
  });
});

describe('a copy that was written over by a device that went', () => {
  /** The browser empties every piece, as one that lies can and one that joins small ones does. */
  async function empties({ ann, web }: Talk): Promise<void> {
    const { core, kept } = web.engine;
    await web.engine.sync();
    const { pieces } = copyAt(ann);
    const numbers = [...pieces.keys()].filter((number) => number > 0);
    const made = await kept.move(async (move) => {
      const all = [];
      for (const number of numbers) {
        const revision = (pieces.get(number)?.revision ?? 0) + 1;
        const piece = { number, revision, lines: [] };
        all.push(move.took(await core.recovery.piece(piece, world.office.now)));
      }
      const data = JSON.stringify({ v: 1, base: [], names: {} });
      all.push(move.took(await core.recovery.front(data, world.office.now)));
      return all;
    });
    const sent = made.map(({ number, revision, key, bytes }) => ({
      ...{ number, revision, key },
      data: toBase64Url(bytes),
    }));
    world.office.copies.routes.write(ann.account, web.id, sent);
  }

  it.each(['is known to the phone', 'is known to nobody'])(
    'has every text of the open device again when the last front of before %s',
    async (what) => {
      const all = await talk();
      const { ann, web, chat } = all;
      const { office } = world;
      if (what === 'is known to nobody') {
        office.fault = (route, device) => (device === ann.id && route === WRITE ? 'lost' : null);
        await web.write(chat, 'of the browser');
        await ann.write(chat, 'of the phone');
        await world.pass(HOUR);
      }
      office.fault = (route, device) =>
        device === ann.id && route.includes('/chat-copy') ? 'lost' : null;
      await empties(all);
      const { id } = web;
      web.kill();
      await chatsOf(ann.engine).removeDevice({ device: id });
      office.fault = () => null;
      await world.pass(4 * HOUR);
      const truth = await words(ann, chat);
      expect(truth.length).toBe(what === 'is known to nobody' ? 4 : 2);
      const fresh = await comesBack(all);
      expect(await words(fresh, chat)).toEqual(truth);
      // The chat and the person in it are there again as well.
      expect(await chatsOf(fresh.engine).list(null)).toHaveLength(1);
    },
  );
});

describe('a large copy after somebody was taken off', () => {
  const READ = 'GET /chat-copy/pieces';

  it('is read once more beside everything else, and goes on where it stopped', async () => {
    const all = await talk();
    const { ann, web, ben, chat } = all;
    const { office } = world;
    for (let at = 0; at < 480; at += 1) {
      await ann.write(chat, `${String(at)} ${'x'.repeat(1_900)}`);
      if (at % 40 === 0) await world.pass(60);
    }
    await world.pass(HOUR);
    const count = [...copyAt(ann).pieces.keys()].filter((number) => number > 0).length;
    expect(count).toBeGreaterThan(2 * CLIENT_PACE.copyPiecesAtOnce);
    const state = async (): Promise<string> => (await chatsOf(ann.engine).copy(null)).state;
    expect(await state()).toBe('ready');

    office.asked();
    const { id } = web;
    web.kill();
    await chatsOf(ann.engine).removeDevice({ device: id });
    const reads = (): number => office.asked(ann.account).filter((route) => route === READ).length;
    // What is written meanwhile goes its way, and the copy is not called whole before each piece was read.
    let isAgain = false;
    const steps: { state: string; requests: number }[] = [];
    for (let step = 0; step < 20; step += 1) {
      await ann.write(chat, `meanwhile ${String(step)}`);
      await world.pass(5);
      expect(await ben.reads(chat)).toContain(`other: meanwhile ${String(step)}`);
      steps.push({ state: await state(), requests: reads() });
      if (!isAgain && steps.some(({ requests }) => requests > 0)) {
        isAgain = true;
        await ann.restart();
      }
      if (steps.at(-1)?.state === 'ready') break;
    }
    const requests = steps.map((one) => one.requests);
    const sum = requests.reduce((all, one) => all + one, 0);
    expect(steps.length).toBeGreaterThan(3);
    expect(steps.at(-1)?.state).toBe('ready');
    expect(steps.slice(0, -1).map((one) => one.state)).not.toContain('ready');
    expect(Math.max(...requests)).toBeLessThanOrEqual(2);
    // Each piece once, and after the restart those alone that were left.
    expect(sum).toBeGreaterThanOrEqual(count / CLIENT_PACE.copyPiecesAtOnce);
    expect(sum).toBeLessThanOrEqual(count / CLIENT_PACE.copyPiecesAtOnce + 4);
    await world.pass(24 * HOUR);
    expect(reads()).toBe(0);
  }, 60_000);
});

describe('a server that gives a device older fronts again and again', () => {
  it.each(['each one older than the last', 'always the oldest', 'none at all'])(
    'takes nothing from the copy that the open device has (%s)',
    async (how) => {
      // The fronts of before, the newest first. The browser alone gets them, in place of the one there is.
      const before: object[] = [];
      let isLying = false;
      let liesTo: () => Uuid = () => '';
      let given = 0;
      const { office } = world;
      const host = office.host.bind(office);
      office.host = (session) => {
        const own = host(session);
        return {
          ...own,
          request: async (request) => {
            const answer = await own.request(request);
            if (!isLying || session.device() !== liesTo() || request.path !== '/chat-copy')
              return answer;
            if (request.method !== 'GET') return answer;
            const { copies } = answer as { copies: { fronts: object[] }[] };
            const at = how === 'always the oldest' ? Infinity : given;
            given += 1;
            const front = before[Math.min(at, before.length - 1)];
            const fronts = how === 'none at all' || front === undefined ? [] : [front];
            return {
              ...(answer as object),
              copies: copies.map((copy) => ({ ...copy, fronts })),
            };
          },
        };
      };
      const all = await talk();
      const { ann, web, ben, chat } = all;
      const note = (): void => {
        const front = copyAt(ann).pieces.get(0);
        if (front === undefined) return;
        const { number, revision, key, data } = front;
        before.unshift({ number, revision, key, data, bytes: data.length, url: null });
      };
      web.kill();
      for (const body of ['three', 'four', 'five', 'six']) {
        note();
        await ann.write(chat, body);
        await ben.write(chat, `${body} of ben`);
        await world.pass(120);
      }
      // The next key names a front that the browser has never seen.
      copyAt(ann).isDue = true;
      await ann.write(chat, 'seven');
      await world.pass(120);
      const { version } = copyAt(ann);
      await web.restart();
      liesTo = () => web.id;
      isLying = true;
      for (let day = 0; day < 3; day += 1) {
        await web.write(chat, `day ${String(day)} of the browser`);
        await ann.write(chat, `day ${String(day)}`);
        await world.pass(24 * HOUR);
      }
      expect(given).toBeGreaterThan(5);
      // Nor does it bring about a new key: there are only so many of them.
      expect(copyAt(ann).version).toBe(version);
      const truth = await words(ann, chat);
      expect(truth.length).toBe(2 + 8 + 1 + 6);
      // Nobody is left to help: what the open phone had is there, though the browser was lied to to the end.
      isLying = false;
      const fresh = await comesBack(all, web);
      expect(await words(fresh, chat)).toEqual(truth);
    },
  );
});
