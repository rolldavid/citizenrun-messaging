import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// A text was on its way when its author deleted the conversation. Whatever the server says of it then,
// and later, it does not come back to the screen it was deleted from.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});
const DAY = 86_400;

async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'before');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  return { ann, ben, chat };
}
/** The server has the text, and its author hears nothing of it. */
async function writeUnanswered(ann: Device, chat: Uuid, body: string): Promise<void> {
  world.office.hasFrames = false;
  let isGone = false;
  world.office.fault = (route) => {
    if (isGone) return 'lost';
    isGone = route.endsWith('/texts');
    return isGone ? 'unanswered' : null;
  };
  await ann.write(chat, body);
  await world.settled();
}

describe('a text on its way when its conversation is deleted', () => {
  it.each([false, true])(
    'stays away when the server loses the chat, and has it again (written to meanwhile: %s)',
    async (isWritten) => {
      const { ann, ben, chat } = await pair();
      await writeUnanswered(ann, chat, 'it arrived');
      const { chats } = world.office;
      const there = chats.get(chat);
      if (there === undefined) throw new Error('no chat');
      chats.delete(chat);
      world.office.fault = () => null;
      world.office.hasFrames = true;
      await ann.engine.deleteChat(chat);
      await world.pass(600);
      expect(await ann.lines(chat)).toEqual([]);
      if (isWritten) {
        await ann.write(chat, 'meanwhile');
        await world.pass(3_600);
      }
      // A server has one chat of two people, and it is the first one again.
      for (const [id, { kind }] of chats) if (kind === 'dm') chats.delete(id);
      chats.set(chat, there);
      await world.pass(3_600);
      await ann.write(chat, 'afterwards');
      await world.pass(DAY);
      for (const who of [ben, ann, ben, ann]) await who.engine.sync();
      const shown = await ann.reads(chat);
      expect(shown.filter((line) => line.endsWith('it arrived'))).toEqual([]);
      expect(shown).toContain('me: afterwards');
      expect(await ben.reads(chat)).toContain('other: afterwards');
    },
  );

  it('never goes when it was only written down, whenever the connection comes', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    await ann.write(chat, 'sealed');
    await ann.write(chat, 'only written down');
    await ann.engine.deleteChat(chat);
    await ann.restart();
    await world.pass(DAY);
    world.office.fault = () => null;
    await world.pass(DAY);
    for (const who of [ben, ann]) await who.engine.sync();
    expect(await ann.lines(chat)).toEqual([]);
    expect(await ben.reads(chat)).toEqual(['other: before']);
  });

  it('stays away on another device of its author that was away', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(60);
    let isAway = true;
    await writeUnanswered(ann, chat, 'it arrived');
    await ann.engine.deleteChat(chat);
    world.office.hasFrames = true;
    world.office.fault = (_route, device) => (isAway && device === web.id ? 'lost' : null);
    await world.pass(3_600);
    isAway = false;
    await world.pass(3_600);
    for (const who of [ann, web, ann, web]) await who.engine.sync();
    expect(await ann.lines(chat)).toEqual([]);
    expect(await web.reads(chat)).toEqual([]);
    await ben.write(chat, 'an answer');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['other: an answer']);
    expect(await web.reads(chat)).toEqual(['other: an answer']);
  });
});
