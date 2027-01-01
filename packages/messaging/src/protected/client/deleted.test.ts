import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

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

describe('a deleted text in a chat that then counts as over', () => {
  // The keys fall due for renewal while it is under way, so that something else of the chat waits beside it.
  const cases = (['the chat is there again', 'Ben unblocks'] as const).flatMap((then) =>
    (['lost', 'unanswered'] as const).flatMap((fault) =>
      [false, true].map((isAgain) => [then, fault, isAgain] as const),
    ),
  );
  it.each(cases)(
    'does not hold up what is written later: %s, the text was %s, sent again: %s',
    async (then, fault, isAgain) => {
      const { ann, ben, chat } = await pair();
      const { office } = world;
      office.hasFrames = false;
      await ben.write(chat, 'yes');
      await ann.engine.look();
      await world.settled();
      const due = ann.chat(chat).status?.renewAt ?? 0;
      await world.pass(due - office.now - 60);
      const isHers = (device: Uuid): boolean => device === ann.id;
      if (isAgain) {
        office.fault = (route, device) =>
          isHers(device) && route.endsWith('/texts')
            ? new ServerRefusal(403, 'cannot_write', null)
            : null;
        await ann.write(chat, 'deleted');
        await world.settled();
      }
      office.fault = (route, device) => {
        if (!isHers(device)) return null;
        if (route.endsWith('/texts')) return fault;
        return route.includes('state') || route.endsWith('/changes') ? 'lost' : null;
      };
      if (isAgain) {
        const [refused] = await ann.engine.kept.outgoing(chat);
        if (refused?.state !== 'refused') throw new Error('It was not refused.');
        await chatsOf(ann.engine).sendAgain({ message: refused.message });
      } else await ann.write(chat, 'deleted');
      await world.settled();
      await world.pass(760);
      await ann.engine.look();
      await world.settled();
      office.fault = (_route, device) => (isHers(device) ? 'lost' : null);
      await ann.engine.deleteChat(chat);
      await world.settled();
      const there = office.chats.get(chat);
      if (there === undefined) throw new Error('There is no chat.');
      if (then === 'Ben unblocks') office.blocks.add(`${ben.account} ${ann.account}`);
      else office.chats.delete(chat);
      office.fault = () => null;
      await ann.engine.look();
      await world.settled();
      await world.pass(3_600);
      office.blocks.clear();
      office.chats.set(chat, there);
      await ann.engine.look();
      await world.settled();
      await world.pass(600);

      await ann.write(await ann.engine.begin(ben.account), 'later');
      for (let hour = 0; hour < 2; hour += 1) {
        for (const who of [ann, ben]) {
          await who.engine.look();
          await world.settled();
        }
        await world.pass(3_600);
      }
      const his = await Promise.all([...ben.engine.kept.chats.keys()].map((id) => ben.reads(id)));
      expect(his.flat()).toContain('other: later');
    },
  );
});
