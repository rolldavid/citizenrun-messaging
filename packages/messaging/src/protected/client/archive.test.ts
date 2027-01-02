import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ProtectedError } from '../types.ts';
import type { ProtectedContent } from '../types.ts';
import { ServerRefusal } from './http-post.ts';
import { chatsOf } from './chats.ts';
import { CLIENT_PACE } from './pace.ts';

// The sealed copy: what is written goes into it by itself, what is deleted leaves it, and several devices write to
// one without losing or doubling anything.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const wordsOf = (content: ProtectedContent): string =>
  content.t === 'text' ? (content.body ?? '') : '?';
/**
 * What a copy holds, as somebody with this device's keys reads it from the server. `mayBeClosed`: a piece that
 * does not open is passed over.
 */
async function inCopy(
  device: Device,
  mayBeClosed = false,
): Promise<{ texts: string[]; chats: number; contacts: number }> {
  const copy = world.office.copies.current(device.account);
  const { core } = device.engine;
  const texts: string[] = [];
  const counts = { chats: 0, contacts: 0 };
  for (const [number, { data }] of [...(copy?.pieces ?? [])].toSorted(([a], [b]) => a - b)) {
    if (number === 0) continue;
    const bytes = new Uint8Array(Buffer.from(data, 'base64url'));
    const read = () => device.engine.kept.look(() => core.recovery.read(number, bytes));
    const piece = await read().catch((error: unknown) => {
      if (mayBeClosed && error instanceof ProtectedError) return null;
      throw error;
    });
    for (const line of piece?.lines ?? []) {
      if (line.a === 'text') texts.push(wordsOf(line.line.content));
      else counts[line.a === 'chat' ? 'chats' : 'contacts'] += 1;
    }
  }
  return { texts, ...counts };
}
async function talk(): Promise<{ ann: Device; ben: Device; chat: string }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  return { ann, ben, chat };
}
async function connected(ann: Device): Promise<Device> {
  const web = await world.device('ann', 'Browser');
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(ann.engine).readCode({ text });
  await chatsOf(ann.engine).connect({ request });
  await world.pass(120);
  return web;
}
const stateOf = async (device: Device) => {
  const { recovery, ...rest } = await device.engine.places.copy();
  return { ...rest, state: recovery.state, front: recovery.copy?.front ?? null };
};

describe('the copy of the chats', () => {
  it('is there after a passkey was added, with all that was written before', async () => {
    const { ann } = await talk();
    expect(await stateOf(ann)).toMatchObject({ state: 'only_this_device', front: null });
    expect(await ann.engine.places.addPasskey(ann.touch(1))).toMatchObject({ opens: true });
    await world.pass(60);
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', isFilling: false });
    expect(await inCopy(ann)).toEqual({ texts: ['one', 'two'], chats: 1, contacts: 1 });
  });

  it('takes in what is written later, and once', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    await ann.write(chat, 'three');
    await ben.write(chat, 'four');
    await world.pass(60);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three', 'four']);
    world.office.asked();
    await ann.restart();
    await world.pass(600);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three', 'four']);
    expect(world.office.asked(ann.account)).not.toContain('POST /chat-copy/pieces');
  });

  it('loses what is deleted here, or taken back by its author', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    const wrong = await ben.write(chat, 'a mistake');
    await world.pass(60);
    expect((await inCopy(ann)).texts).toContain('a mistake');
    await ben.engine.remove(ben.shown(chat), wrong);
    await world.pass(60);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two']);
    await ann.engine.deleteChat(ann.shown(chat));
    await world.pass(60);
    expect((await inCopy(ann)).texts).toEqual([]);
  });

  it('goes on when an answer was lost, and holds nothing twice', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    for (const what of ['unanswered', 'lost'] as const) {
      let left = 1;
      world.office.fault = (route) =>
        route === 'POST /chat-copy/pieces' && left-- > 0 ? what : null;
      await ann.write(chat, what);
      await world.pass(900);
    }
    world.office.fault = () => null;
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'unanswered', 'lost']);
    expect(await stateOf(ann)).toMatchObject({ state: 'ready' });
  });

  it('gets the next key when the server says that it is due, and asks no more than it should', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const copy = world.office.copies.current(ann.account);
    if (copy === null) throw new Error('there is no copy');
    copy.isDue = true;
    await ann.write(chat, 'three');
    await world.pass(120);
    expect(copy).toMatchObject({ version: 2, isDue: false });
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three']);

    // It takes every key and says at once that the next one is due.
    world.office.asked();
    Object.defineProperty(copy, 'isDue', { get: () => true, set: () => undefined });
    await ann.write(chat, 'four');
    await world.pass(24 * 3_600);
    const asked = world.office.asked(ann.account).filter((route) => route === 'POST /chat-copy');
    expect(asked.length).toBeLessThanOrEqual(200);
    expect(await ann.reads(chat)).toContain('me: four');
    expect(ann.engine.state).toBe('ready');
  });

  it('is closed for now, and the chats go on', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    world.office.hasCopies = false;
    await ann.write(chat, 'three');
    await world.pass(120);
    expect(ann.engine.state).toBe('ready');
    expect(await ben.reads(chat)).toContain('other: three');
    world.office.hasCopies = true;
    await world.pass(2 * 3_600);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three']);
  });

  it.each(['hers', 'his'])(
    'does not keep a text of %s that only a browser had, and that was taken back since',
    async (whose) => {
      const { ann, ben, chat } = await talk();
      const web = await connected(ann);
      await ann.engine.places.addPasskey(ann.touch(1));
      await world.pass(600);
      const { id } = ann;
      ann.kill();
      const author = whose === 'hers' ? web : ben;
      const message = await author.write(chat, 'taken back');
      await world.pass(300);
      expect((await inCopy(web)).texts).toContain('taken back');
      if (whose === 'his') web.kill();
      await author.engine.remove(author.shown(chat), message);
      await world.pass(2);
      if (!web.isOver) web.kill();
      await ann.restart();
      await world.pass(600);
      expect((await inCopy(ann)).texts).toEqual(['one', 'two']);
      expect(world.office.devicesOf(ann.account)).toContain(id);
      ann.kill();
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null);
      await world.pass(600);
      expect((await fresh.reads(chat)).join()).not.toContain('taken back');
    },
  );

  it('says since when something has not got into it, after a day and not before', async () => {
    const { ann, ben, chat } = await talk();
    const said = async () => {
      const { state, waitsSince } = await chatsOf(ann.engine).copy(null);
      return { state, waitsSince };
    };
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    expect(await said()).toEqual({ state: 'ready', waitsSince: null });
    expect((await ann.engine.places.copy()).waitsSince).toBe(null);
    const { id } = ann;
    world.office.fault = (route, device) =>
      device === id && route.startsWith('POST /chat-copy') ? 'lost' : null;
    await ann.write(chat, 'three');
    const since = world.office.now;
    // Neither another text nor another start of the application begins the day anew.
    for (let hour = 0; hour < 23; hour += 1) {
      await world.pass(3_600);
      if (hour % 6 === 0) await ben.write(chat, `at ${String(hour)}`);
      if (hour === 11) await ann.restart();
      expect(await said()).toEqual({ state: 'ready', waitsSince: null });
    }
    await ann.restart();
    await world.pass(3_700);
    const told = await said();
    expect(told.state).toBe('stale');
    expect(Math.abs((told.waitsSince ?? 0) - since)).toBeLessThan(60);
    world.office.fault = () => null;
    await world.pass(2 * 3_600);
    expect(await said()).toEqual({ state: 'ready', waitsSince: null });
    expect((await ann.engine.places.copy()).waitsSince).toBe(null);
    expect((await inCopy(ann)).texts).toEqual(
      expect.arrayContaining(['three', 'at 0', 'at 6', 'at 12', 'at 18']),
    );
  });

  it('waits for the hour after somebody came back, and says nothing of it', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const copy = world.office.copies.current(ann.account);
    if (copy === null) throw new Error('there is no copy');
    copy.isDue = true;
    const end = world.office.now + 3_000;
    world.office.fault = (route) =>
      route === 'POST /chat-copy' && world.office.now < end
        ? new ServerRefusal(429, 'wait_after_return', end - world.office.now)
        : null;
    world.office.asked();
    await ann.write(chat, 'three');
    await world.pass(2_500);
    const asked = world.office.asked(ann.account).filter((route) => route === 'POST /chat-copy');
    expect(asked).toHaveLength(1);
    expect(ann.engine.state).toBe('ready');
    await world.pass(1_000);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three']);
  });
});

describe('a piece and the front that names it', () => {
  const { copyWriteBytes, copyPieceBytes } = CLIENT_PACE;
  afterEach(() => {
    Object.assign(CLIENT_PACE, { copyWriteBytes, copyPieceBytes });
  });
  it('go in one request, however large they are together', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    Object.assign(CLIENT_PACE, { copyWriteBytes: 4_096, copyPieceBytes: 3_000 });
    ann.kill();
    await ann.restart();
    const bodies = Array.from({ length: 8 }, (_, at) => `${String(at)} ${'long '.repeat(200)}`);
    for (const body of bodies) await ann.write(chat, body);
    await world.pass(3_600);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', ...bodies]);
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', isBehind: false, closed: 0 });
  });
  it('are written only after a look at the server when there is a new key', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const copy = world.office.copies.current(ann.account);
    if (copy === null) throw new Error('there is no copy');
    copy.isDue = true;
    world.office.asked();
    await ann.write(chat, 'three');
    await world.pass(120);
    const asked = world.office.asked(ann.account).filter((route) => route.includes('/chat-copy'));
    const turned = asked.indexOf('POST /chat-copy');
    expect(turned).toBeGreaterThanOrEqual(0);
    expect(asked[turned + 1]).toBe('GET /chat-copy');
    // Nothing goes under the new key before that look. What may be read after it is another matter.
    expect(asked.indexOf('POST /chat-copy/pieces', turned)).toBeGreaterThan(turned + 1);
    expect(asked.filter((route) => route.startsWith('POST')).at(-1)).toBe('POST /chat-copy/pieces');
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three']);
  });
});

describe('a piece without an answer', () => {
  it.each([
    ['the server has it', 'unanswered'],
    ['the server never got it', 'lost'],
  ] as const)('is settled after the application was closed: %s', async (_name, fault) => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    world.office.fault = (route) => (route === 'POST /chat-copy/pieces' ? fault : null);
    await ann.write(chat, 'three');
    await world.pass(120);
    ann.kill();
    world.office.fault = () => null;
    await ann.restart();
    await ann.write(chat, 'four');
    await world.pass(600);
    expect(await inCopy(ann)).toMatchObject({ texts: ['one', 'two', 'three', 'four'] });
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', closed: 0, isFull: false });
  });

  it('is settled too when what the server shows names a place behind the newest list', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const { recovery } = ann.engine.core;
    const number = Math.max(...(world.office.copies.current(ann.account)?.pieces.keys() ?? []));
    const before = { found: recovery.found.bind(recovery), state: recovery.state.bind(recovery) };
    const said: boolean[] = [];
    recovery.state = async (now) => {
      const view = await before.state(now);
      const inDoubt = said.includes(false) ? [] : [number];
      return view.copy === null ? view : { ...view, copy: { ...view.copy, inDoubt } };
    };
    recovery.found = (one, bytes) => {
      said.push(bytes !== null);
      if (bytes !== null) return Promise.reject(new ProtectedError('list_older'));
      return before.found(one, bytes);
    };
    // One answer is lost, and it looks again at what there is.
    let left = 1;
    world.office.fault = (route) =>
      route === 'POST /chat-copy/pieces' && left-- > 0 ? 'lost' : null;
    await ann.write(chat, 'three');
    await world.pass(600);
    // Once as it is, once after the own list was asked for, and then it counts as nothing.
    expect(said).toEqual([true, true, false]);
    expect(await inCopy(ann)).toMatchObject({ texts: ['one', 'two', 'three'] });
  });

  it('is said when the front takes no more, and that it is over', async () => {
    const { ann, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const { recovery } = ann.engine.core;
    const front = recovery.front.bind(recovery);
    recovery.front = () => Promise.reject(new ProtectedError('archive_full'));
    await ann.write(chat, 'three');
    await world.pass(600);
    expect(await stateOf(ann)).toMatchObject({ isFull: true });
    recovery.front = front;
    await world.pass(3_600);
    expect(await stateOf(ann)).toMatchObject({ isFull: false });
    expect(await inCopy(ann)).toMatchObject({ texts: ['one', 'two', 'three'] });
  });
});

describe('a line that gets longer', () => {
  it('goes into another piece when its own has no room for it, and stands once', async () => {
    const ann = await world.device('ann');
    const people: string[] = [];
    for (let at = 0; at < 60; at += 1) {
      const who = await world.device(`p${String(at)}`);
      people.push(who.account);
      await ann.write(await ann.engine.begin(who.account), 'one');
    }
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(600);
    const name = '\u{1F600}'.repeat(70);
    await chatsOf(ann.engine).sawNames({
      people: people.map((account, at) => ({ account, handle: `p${String(at)}`, name })),
    });
    await world.pass(600);
    const copy = world.office.copies.current(ann.account);
    const ids: string[] = [];
    for (const [number, { data }] of copy?.pieces ?? []) {
      if (number === 0) continue;
      const bytes = new Uint8Array(Buffer.from(data, 'base64url'));
      const { lines } = await ann.engine.kept.look(() =>
        ann.engine.core.recovery.read(number, bytes),
      );
      expect(Buffer.byteLength(JSON.stringify(lines))).toBeLessThanOrEqual(
        CLIENT_PACE.copyPieceBytes,
      );
      ids.push(...lines.flatMap((line) => (line.a === 'contact' ? [line.note.account] : [])));
    }
    expect(ids.toSorted()).toEqual(people.toSorted());
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', closed: 0, isFull: false });
  });
});

/** The server gives bytes that are nothing for every piece, and this device comes to look at the newest one. */
async function unreadable(device: Device, write: () => Promise<unknown>) {
  const copy = world.office.copies.current(device.account);
  if (copy === null) throw new Error('there is no copy');
  const good = new Map([...copy.pieces].filter(([number]) => number !== 0));
  for (const [number, piece] of good) copy.pieces.set(number, { ...piece, data: 'AAAA' });
  let left = 1;
  world.office.fault = (route) =>
    route === 'POST /chat-copy/pieces' && left-- > 0 ? 'lost' : null;
  await write();
  return { copy, good };
}
describe('a piece that does not open for a while', () => {
  it('is said, and what it had is written once more', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    await unreadable(ann, () => ben.write(chat, 'three'));
    await world.pass(600);
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', closed: 1, isFull: false });
    expect((await inCopy(ann, true)).texts.toSorted()).toEqual(['one', 'three', 'two']);
  });

  // What it had is written once more meanwhile, so the text stands in two pieces. It opens again under the next key.
  it.each([
    { isLate: false, isClosedBetween: false },
    { isLate: false, isClosedBetween: true },
    { isLate: true, isClosedBetween: false },
    { isLate: true, isClosedBetween: true },
  ])(
    'loses what was deleted here in that time (written again before: $isLate, closed in between: $isClosedBetween)',
    async ({ isLate, isClosedBetween }) => {
      const { ann, ben, chat } = await talk();
      await ann.engine.places.addPasskey(ann.touch(1));
      const wrong = await ben.write(chat, 'a mistake');
      await world.pass(60);
      expect((await inCopy(ann)).texts).toContain('a mistake');
      const { copy, good } = await unreadable(ann, () => ben.write(chat, 'three'));
      await world.pass(isLate ? 600 : 1);
      await ben.engine.remove(ben.shown(chat), wrong);
      await world.pass(600);
      expect((await stateOf(ann)).closed).toBeGreaterThan(0);
      expect((await inCopy(ann, true)).texts).not.toContain('a mistake');
      if (isClosedBetween) {
        ann.kill();
        await ann.restart();
        await world.pass(60);
      }
      for (const [number, piece] of good) copy.pieces.set(number, piece);
      copy.isDue = true;
      await ben.write(chat, 'four');
      await world.pass(600);
      expect(await stateOf(ann)).toMatchObject({ state: 'ready', closed: 0 });
      expect((await inCopy(ann)).texts).not.toContain('a mistake');
      ann.kill();
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null);
      await world.pass(600);
      const shown = await fresh.reads(chat);
      expect(shown).toContain('other: three');
      expect(shown.join()).not.toContain('a mistake');
    },
  );

  it('shows a text once that stands in two pieces, and not again after it was deleted', async () => {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const { copy, good } = await unreadable(ann, () => ben.write(chat, 'three'));
    await world.pass(600);
    expect((await inCopy(ann, true)).texts.toSorted()).toEqual(['one', 'three', 'two']);
    ann.kill();
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(600);
    const shown = ['me: one', 'other: three', 'other: two'];
    expect((await fresh.reads(chat)).filter((line) => shown.includes(line)).toSorted()).toEqual(
      shown,
    );
    await chatsOf(fresh.engine).deleteChat({ chat: fresh.shown(chat), upTo: null });
    await world.pass(60);
    for (const [number, piece] of good) copy.pieces.set(number, piece);
    copy.isDue = true;
    await ben.write(chat, 'four');
    await world.pass(4_000);
    expect(await stateOf(fresh)).toMatchObject({ state: 'ready', closed: 0 });
    expect(await fresh.reads(chat)).toEqual(['other: four']);
    expect((await inCopy(fresh)).texts).toEqual(['four']);
  });
});

describe('two devices and one copy', () => {
  async function two(): Promise<{ ann: Device; web: Device; ben: Device; chat: string }> {
    const { ann, ben, chat } = await talk();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(120);
    // A text brings the new device into the chat.
    await ben.write(chat, 'three');
    await world.pass(120);
    return { ann, web, ben, chat };
  }
  it('write what comes once between them', async () => {
    const { ann, web, ben, chat } = await two();
    expect(await stateOf(web)).toMatchObject({ state: 'ready' });
    for (const body of ['four', 'five']) {
      await ben.write(chat, body);
      await world.pass(120);
    }
    await web.write(chat, 'six');
    await world.pass(120);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three', 'four', 'five', 'six']);
    expect(await inCopy(web)).toEqual(await inCopy(ann));
  });

  it('lose what one of them deleted, though the other one has written it', async () => {
    const { ann, web, ben, chat } = await two();
    await ben.write(chat, 'four');
    await world.pass(5);
    // The browser alone is there, and writes it.
    ann.kill();
    await world.pass(120);
    expect((await inCopy(web)).texts).toContain('four');
    await web.engine.deleteChat(web.shown(chat));
    await world.pass(120);
    expect((await inCopy(web)).texts).not.toContain('four');
    await ann.restart();
    await world.pass(240);
    expect((await inCopy(web)).texts).toEqual([]);
    expect(await ann.reads(chat)).toEqual([]);
  });

  it('go on after one was taken off, under a key it does not have', async () => {
    const { ann, web, ben, chat } = await two();
    const before = world.office.copies.current(ann.account)?.version ?? 0;
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    await ben.write(chat, 'four');
    await world.pass(240);
    expect(world.office.copies.current(ann.account)?.version).toBeGreaterThan(before);
    expect((await inCopy(ann)).texts).toEqual(['one', 'two', 'three', 'four']);
    expect(await stateOf(ann)).toMatchObject({ state: 'ready', isBehind: false });
  });

  // The new keys go back to the front that the remaining device knows. It asks for the newest one first, and
  // where it hears nothing it writes once more what stands on it.
  it.each([true, false])(
    'lose nothing when the one that wrote last is taken off at once (the server answers: %s)',
    async (isAnswered) => {
      const { ann, web, ben, chat } = await two();
      const { id } = web;
      ann.kill();
      await web.write(chat, 'four');
      await world.pass(120);
      expect((await inCopy(web)).texts).toContain('four');
      web.kill();
      await ann.restart();
      let left = isAnswered ? 0 : 1;
      world.office.fault = (route, device) =>
        device === ann.id && route === 'GET /chat-copy' && left-- > 0 ? 'lost' : null;
      await chatsOf(ann.engine).removeDevice({ device: id });
      expect(await chatsOf(ann.engine).devices(null)).toHaveLength(1);
      await world.pass(isAnswered ? 5 : 3_600);
      const texts = ['one', 'two', 'three', 'four'];
      expect((await inCopy(ann, !isAnswered)).texts.toSorted()).toEqual(texts.toSorted());
      await ben.write(chat, 'five');
      await world.pass(240);
      expect((await inCopy(ann, !isAnswered)).texts.toSorted()).toEqual(
        [...texts, 'five'].toSorted(),
      );
    },
  );
});
