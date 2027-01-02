import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ProtectedError } from '../types.ts';
import type { ArchiveLine, Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { namesOf } from './names.ts';

// A device of the list can put anything into the sealed copy before it is taken off, and a later version may write
// lines that this one does not know. One of them costs nobody the lines beside it, and never holds up the copy.

let world = new World();
afterEach(() => {
  const { unforeseen } = world;
  world = new World();
  expect(unforeseen).toEqual([]);
});

const HOUR = 3_600;
const HASH = 'ab'.repeat(48);
const SOMEBODY = '00000000-0000-4000-8000-00000000abcd';

type Talk = { ann: Device; web: Device; ben: Device; chat: Uuid };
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
  const web = await world.device('ann', 'Browser');
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(ann.engine).readCode({ text });
  await chatsOf(ann.engine).connect({ request });
  await world.pass(120);
  return { ann, ben, chat, web };
}
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).toSorted();
const told = async (who: Device) => {
  const { state, isBehind, isDamaged, isComing } = await chatsOf(who.engine).copy(null);
  return { state, isBehind, isDamaged, isComing };
};
const FINE = { state: 'ready', isBehind: false, isDamaged: false, isComing: false };
/** No device is left, and the chat itself gives nothing either. */
async function back({ ann, chat }: Talk, lost: readonly Device[]): Promise<Device> {
  for (const one of lost) one.kill();
  world.office.chats.get(chat)?.envelopes.splice(0);
  expect(ann.isOver).toBe(true);
  const fresh = await world.device('ann', 'New browser');
  await fresh.engine.places.comeBack(fresh.touch(1), null);
  await world.pass(900);
  return fresh;
}
const contact = { identity: HASH, listNumber: 1, listHash: HASH, firstSeen: 1, comparedAt: null };
const named = { handle: null, name: null, picture: null };
const text = { chat: SOMEBODY, message: SOMEBODY, from: SOMEBODY, time: 1, files: [] };
const ODD: Record<string, object> = {
  'of a kind nobody knows': { a: 'x', line: { chat: 1 } },
  'of a kind nobody knows, and nothing else': { a: 'x' },
  'a text of nothing': { a: 'text' },
  'a text that is null': { a: 'text', line: null },
  'a text in another shape': { a: 'text', line: { chat: 1, message: 2, from: [], time: 'x' } },
  'a text without words': { a: 'text', line: { ...text, content: null } },
  'a text with other files': { a: 'text', line: { ...text, content: { t: 'text' }, files: [5] } },
  'a contact of nothing': { a: 'contact' },
  'a contact without a name': { a: 'contact', note: { account: SOMEBODY, ...contact } },
  'a contact without a list': { a: 'contact', note: { account: SOMEBODY, ...named } },
  'a contact whose list has no entry': {
    ...{ a: 'contact', note: { account: SOMEBODY, ...contact, ...named, listNumber: 0 } },
  },
  'a contact with a number below none': {
    ...{ a: 'contact', note: { account: SOMEBODY, ...contact, ...named, listNumber: -1 } },
  },
  'a contact whose list is longer than any': {
    ...{ a: 'contact', note: { account: SOMEBODY, ...contact, ...named, listNumber: 2 ** 52 } },
  },
  'a contact that is nobody': { a: 'contact', note: { account: 'x', ...contact, ...named } },
  'a chat of nothing': { a: 'chat' },
  'a chat without people': { a: 'chat', note: { chat: SOMEBODY, kind: 'dm', person: null } },
  'a very long one': { a: 'x', line: 'x'.repeat(40_000) },
};

describe('a line of the sealed copy that is none', () => {
  it.each(Object.keys(ODD))('costs nothing of what stands beside it: %s', async (what) => {
    const all = await talk();
    const { ann, web, ben, chat } = all;
    // From now on this browser puts it first into every piece.
    const { recovery } = web.engine.core;
    const piece = recovery.piece.bind(recovery);
    recovery.piece = (input, now) =>
      piece({ ...input, lines: [ODD[what] as ArchiveLine, ...input.lines] }, now);
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /chat-copy/pieces' ? 'lost' : null;
    await web.write(chat, 'beside it');
    await world.pass(HOUR);
    world.office.fault = () => null;
    await ben.write(chat, 'after it');
    await world.pass(HOUR);
    expect(await told(ann)).toEqual(FINE);
    await chatsOf(ann.engine).checkPasskey({ secret: ann.touch(1) });
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    web.kill();
    await world.pass(9 * HOUR);
    await ben.write(chat, 'after the removal');
    await world.pass(9 * HOUR);
    expect(await told(ann)).toMatchObject({ state: 'ready', isDamaged: false });
    const truth = await words(ann, chat);
    expect(truth).toHaveLength(5);
    const fresh = await back(all, [ann]);
    expect(await words(fresh, chat)).toEqual(truth);
    expect(await told(fresh)).toMatchObject({ state: 'ready', isComing: false });
  });

  it('of a later version stays where it is when the piece is written again', async () => {
    const all = await talk();
    const { ann, web, ben, chat } = all;
    const later = { a: 'later', line: { says: 'something new' } };
    const { recovery } = web.engine.core;
    const piece = recovery.piece.bind(recovery);
    let isOnce = false;
    recovery.piece = (input, now) => {
      const isNow = !isOnce;
      isOnce = true;
      const lines = isNow ? [later as unknown as ArchiveLine, ...input.lines] : input.lines;
      return piece({ ...input, lines }, now);
    };
    const { id } = ann;
    world.office.fault = (route, device) =>
      device === id && route === 'POST /chat-copy/pieces' ? 'lost' : null;
    await ben.write(chat, 'beside it');
    await world.pass(HOUR);
    expect(isOnce).toBe(true);
    world.office.fault = () => null;
    web.kill();
    await ben.write(chat, 'after it');
    await world.pass(HOUR);
    const read = ann.engine.core.recovery.read.bind(ann.engine.core.recovery);
    const lines: unknown[] = [];
    ann.engine.core.recovery.read = async (number, bytes) => {
      const answer = await read(number, bytes);
      lines.push(...answer.lines);
      return answer;
    };
    await ann.restart();
    const core = ann.engine.core.recovery;
    for (const [number, { data, by }] of world.office.copies.current(ann.account)?.pieces ?? []) {
      if (number === 0) continue;
      expect(by).toBe(ann.id);
      const bytes = Uint8Array.from(Buffer.from(data, 'base64url'));
      lines.push(...(await core.read(number, bytes)).lines);
    }
    expect(lines).toContainEqual(later);
  });
});

describe('half a letter', () => {
  // A picture of a face is two halves in the memory, and a program may cut between them.
  const HALF = '\ud83d';
  it.each(['a text of the other person', 'a name'])(
    'holds up nothing of the copy: %s',
    async (where) => {
      const all = await talk();
      const { ann, web, ben, chat } = all;
      if (where === 'a name') {
        const people = [{ account: ben.account, handle: 'ben', name: `Ben ${HALF}` }];
        await chatsOf(ann.engine).sawNames({ people });
      } else {
        // His application lets it through, and the core of his device does not.
        const { chats } = ben.engine.core;
        const seal = chats.seal.bind(chats);
        const refused: string[] = [];
        chats.seal = (input) =>
          seal({ ...input, content: { t: 'text', body: `half ${HALF}`, files: [] } }).catch(
            (error: unknown) => {
              refused.push(error instanceof ProtectedError ? error.code : 'another one');
              throw error;
            },
          );
        await ben.write(chat, 'half');
        await world.pass(60);
        chats.seal = seal;
        expect(new Set(refused)).toEqual(new Set(['malformed']));
      }
      await world.pass(HOUR);
      await ben.write(chat, 'after it');
      await world.pass(HOUR);
      expect(await told(ann)).toEqual(FINE);
      const truth = await words(ann, chat);
      const fresh = await back(all, [ann, web]);
      const has = await words(fresh, chat);
      expect(has).toEqual(truth);
      expect(has).toEqual(['me: one', 'other: after it', 'other: two']);
      const names = await namesOf(fresh.engine.kept, ben.account);
      if (where === 'a name') expect(names?.now).toEqual({ handle: 'ben', name: 'Ben \ufffd' });
    },
  );
});
