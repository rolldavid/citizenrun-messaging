import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// A request takes three texts, and the word that takes one of them back counts as one more. It rests until
// the other one has answered, and goes by itself then.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const HOUR = 3_600;

/** Ann has written so many texts to somebody new, Ben has seen them, and she has taken the last one back. */
async function takenBack(
  count: number,
): Promise<{ ann: Device; ben: Device; chat: Uuid; message: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  let message = '';
  for (let at = 1; at <= count; at += 1) message = await ann.write(chat, `text ${String(at)}`);
  await ben.engine.sync();
  expect(await ben.reads(chat)).toContain(`other: text ${String(count)}`);
  await ann.engine.remove(chat, message);
  await world.settled();
  return { ann, ben, chat, message };
}
async function removalOf(who: Device, chat: Uuid, message: Uuid) {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  const line = thread?.lines.find((one) => one.type === 'text' && one.message === message);
  return line?.type === 'text' ? { state: line.state, removal: line.removal } : null;
}
const hours = async (count: number, ...all: Device[]): Promise<void> => {
  for (let hour = 0; hour < count; hour += 1) {
    for (const who of all) {
      await who.engine.look();
      await world.settled();
    }
    await world.pass(HOUR);
  }
};

describe('a text of a request that is taken back', () => {
  it.each([2, 3])(
    'is gone for both once the other one has written: the last of %i',
    async (count) => {
      const { ann, ben, chat, message } = await takenBack(count);
      await ben.engine.accept(chat);
      await ben.write(chat, 'hello');
      await hours(3, ann, ben);
      expect(await ben.reads(chat)).not.toContain(`other: text ${String(count)}`);
      expect(await removalOf(ann, chat, message)).toEqual({ state: 'removed', removal: null });
      expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    },
  );
  it('is gone once the other one has only said yes and read it', async () => {
    const { ann, ben, chat, message } = await takenBack(3);
    await ben.engine.accept(chat);
    const all = { chat: ben.shown(chat), before: null, limit: 50 };
    const newest = (await chatsOf(ben.engine).thread(all))?.lines.at(-1);
    if (newest === undefined) throw new Error('Ben has no line.');
    await chatsOf(ben.engine).markRead({ chat: ben.shown(chat), upTo: newest.stands });
    await hours(3, ann, ben);
    expect(await ben.reads(chat)).not.toContain('other: text 3');
    expect(await removalOf(ann, chat, message)).toEqual({ state: 'removed', removal: null });
  });
  it('is gone once the next text of its author is taken, when no word of the yes came', async () => {
    const { ann, ben, chat, message } = await takenBack(3);
    await ben.engine.accept(chat);
    await hours(1, ann, ben);
    await ann.write(chat, 'and another');
    await hours(3, ann, ben);
    expect((await ben.reads(chat)).slice(-3)).toEqual([
      'other: text 2',
      'other: (removed)',
      'other: and another',
    ]);
    expect(await removalOf(ann, chat, message)).toEqual({ state: 'removed', removal: null });
  });
  it('stands as being taken back until then, asks for nothing, and holds up no other text', async () => {
    const { ann, ben, chat, message } = await takenBack(3);
    expect(await removalOf(ann, chat, message)).toMatchObject({ removal: 'waiting' });
    await ann.write(chat, 'one too many');
    const rows = await ann.engine.kept.outgoing(chat);
    expect(rows.map(({ state, refusal }) => [state, refusal])).toEqual([
      ['refused', 'awaiting_reply'],
      ['refused', 'awaiting_reply'],
    ]);
    world.office.asked();
    await world.pass(5 * 24 * HOUR);
    const asked = world.office.asked(ann.account);
    expect(asked.filter((route) => route.endsWith('/texts'))).toEqual([]);
    expect(await removalOf(ann, chat, message)).toMatchObject({ removal: 'waiting' });
    await ann.restart();
    expect(await removalOf(ann, chat, message)).toMatchObject({ removal: 'waiting' });
    await ben.engine.accept(chat);
    await ben.write(chat, 'hello');
    await hours(3, ann, ben);
    expect(await ben.reads(chat)).not.toContain('other: text 3');
    // What was too many is no word: it goes when its author says so.
    expect(await ben.reads(chat)).not.toContain('other: one too many');
  });
});
