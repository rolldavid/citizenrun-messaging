import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// Ann comes back with her passkey while Ben's application is open and he does nothing at all: he presses nothing, and
// does not look away and back. His device lets hers in all the same, and both have what the other one wrote.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

type Two = { ann: Device; ben: Device; chat: Uuid; id: Uuid };
/** Her phone is lost, and he has written to it. */
async function lost(): Promise<Two> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(600);
  const { id } = ann;
  ann.kill();
  await ben.write(chat, 'she has not read this');
  await world.pass(3_600);
  world.office.asked();
  return { ann, ben, chat, id };
}
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).map((line) => line.replace(/^(me|other): /u, ''));

describe('somebody who comes back while the other one does nothing', () => {
  it.each(['in place of the phone', 'beside it'])(
    'is let in at once and writes: %s',
    async (how) => {
      const { ben, chat, id } = await lost();
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), how === 'beside it' ? null : id);
      await fresh.write(chat, 'I am back');
      await world.pass(20);
      const all = ['one', 'two', 'she has not read this', 'I am back'];
      expect(await words(ben, chat)).toEqual(all);
      await world.pass(60);
      expect(await words(fresh, chat)).toEqual(all);
      await world.pass(3_600);
      expect(await words(fresh, chat)).toEqual(all);
    },
  );

  it('is let in within a minute when the frame was lost and the chat is on his screen', async () => {
    const { ben, chat, id } = await lost();
    const isOnScreen = async (seconds: number): Promise<void> => {
      for (let at = 0; at < seconds; at += 30) {
        await chatsOf(ben.engine).inFront({ chat: ben.shown(chat) });
        await world.pass(30);
      }
    };
    world.office.hasFrames = false;
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), id);
    await fresh.write(chat, 'I am back');
    await world.pass(15);
    world.office.hasFrames = true;
    expect(await words(ben, chat)).not.toContain('I am back');
    await isOnScreen(60);
    expect(await words(ben, chat)).toContain('I am back');
    // An open page costs one request each time, however often the application says so.
    world.office.asked();
    await isOnScreen(300);
    for (let at = 0; at < 5; at += 1) await chatsOf(ben.engine).inFront({ chat: ben.shown(chat) });
    expect(world.office.asked(ben.account)).toEqual(Array(11).fill('GET /chat-queues'));
  });

  it.each(['she has blocked him', 'he has blocked her'])(
    'and nobody is told when %s',
    async (how) => {
      const { ben, id } = await lost();
      const fresh = await world.device('ann', 'New browser');
      world.office.blocks.add(
        how === 'he has blocked her'
          ? `${ben.account} ${fresh.account}`
          : `${fresh.account} ${ben.account}`,
      );
      await fresh.engine.places.comeBack(fresh.touch(1), id);
      await world.pass(60);
      expect(world.office.asked(ben.account)).toEqual([]);
    },
  );

  it('has a text once after a second return, when it had been sent again after the first one', async () => {
    const { ben, chat, id } = await lost();
    const first = await world.device('ann', 'New browser');
    await first.engine.places.comeBack(first.touch(1), id);
    await world.pass(3_700);
    await first.write(chat, 'I am back');
    await world.pass(300);
    const all = ['one', 'two', 'she has not read this', 'I am back'];
    expect(await words(first, chat)).toEqual(all);
    const { id: browser } = first;
    first.kill();
    const second = await world.device('ann', 'Another browser');
    await second.engine.places.comeBack(second.touch(1), browser);
    await world.pass(300);
    for (const who of [second, ben]) expect(await words(who, chat)).toEqual(all);
  });

  it('hears nothing of a fresh start, and the one who started afresh goes on without a request', async () => {
    const { ben, chat } = await lost();
    const fresh = await world.device('ann', 'New phone');
    const chats = chatsOf(fresh.engine);
    await chats.startFresh(null);
    await world.pass(60);
    // An invitation by him would be one of somebody this phone does not know yet.
    expect(world.office.asked(ben.account)).toEqual([]);
    expect(await chats.list(null)).toMatchObject([
      { chat, other: ben.account, state: 'active', isRequest: false },
    ]);
    await Promise.all([ben.write(chat, 'from ben'), fresh.write(chat, 'from ann')]);
    await world.pass(600);
    for (const who of [ben, fresh]) {
      const all = await words(who, chat);
      expect(all).toEqual(expect.arrayContaining(['from ann', 'from ben']));
    }
  });
});
