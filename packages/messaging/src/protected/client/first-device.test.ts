import { afterEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// A first text to somebody without a device waits here, and goes soon after there is one.

const HOUR = 3_600;
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const reasonOf = async (ann: Device, chat: Uuid): Promise<string | undefined> =>
  (await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat)))[0]?.waitsFor?.reason;
const isIn = async (ann: Device, chat: Uuid): Promise<boolean> =>
  (await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat))).length === 0;
/** Seconds until the text has gone. `each`: what happens in every one of them. */
async function until(
  ann: Device,
  chat: Uuid,
  each: (second: number) => Promise<void> = () => Promise.resolve(),
): Promise<number> {
  for (let second = 0; second < 2 * HOUR; second += 1) {
    if (await isIn(ann, chat)) return second;
    await each(second);
    await world.pass(1);
  }
  return Infinity;
}
async function waits(seconds: number): Promise<{ ann: Device; chat: Uuid }> {
  const ann = await world.device('ann');
  const chat = await ann.engine.begin(world.account('ben'));
  await ann.write(chat, 'hello');
  await world.pass(seconds);
  expect(await reasonOf(ann, chat)).toBe('no_protected_device');
  return { ann, chat };
}
/** As the application says it: every half minute. */
const inFront =
  (ann: Device, chat: Uuid) =>
  async (second: number): Promise<void> => {
    if (second % 30 === 0) await chatsOf(ann.engine).inFront({ chat: ann.shown(chat) });
  };

describe('a first text to somebody who has no device yet', () => {
  it.each([40, 130, 700, 6 * HOUR])(
    'goes within half a minute while the chat is in front, after %s seconds of waiting',
    async (seconds) => {
      const { ann, chat } = await waits(seconds);
      const before = await until(ann, chat, async (second) => {
        if (second === 45) await world.device('ben');
        await inFront(ann, chat)(second);
      });
      expect(before - 45).toBeLessThanOrEqual(36);
    },
  );
  it('goes within the pauses of before when nobody looks', async () => {
    const { ann, chat } = await waits(700);
    await world.device('ben');
    expect(await until(ann, chat)).toBeLessThanOrEqual(310);
  });
  it('looks for that person alone, takes no keys, and no more often whoever says it', async () => {
    const { ann, chat } = await waits(700);
    world.office.asked();
    const asked: string[] = [];
    for (let second = 0; second < 40; second += 1) {
      await chatsOf(ann.engine).inFront({ chat: ann.shown(chat) });
      asked.push(...world.office.asked(ann.account));
    }
    expect(asked).toEqual(['POST /chat-identities']);
    await world.pass(20);
    world.office.asked();
    await chatsOf(ann.engine).inFront({ chat: ann.shown(chat) });
    expect(world.office.asked(ann.account)).toEqual(['POST /chat-identities']);
    expect(world.office.keyRequests).toEqual([]);
  });
  it('asks for nobody in a chat whose text waits for something else, or that has none', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(60);
    world.office.asked();
    await chatsOf(ann.engine).inFront({ chat: ann.shown(chat) });
    // Only what is new: a frame may have been lost.
    expect(world.office.asked()).toEqual(['GET /chat-queues']);
  });
});

describe('a device that is on its list and has left no keys yet', () => {
  /** Ben's device is on its list, and its keys do not arrive before he comes back. */
  async function halfThere(ann: Device): Promise<Device> {
    world.office.fault = (route) => (route === 'POST /chat-devices/packages' ? 'lost' : null);
    const ben = await world.device('ben');
    await chatsOf(ann.engine).sync(null);
    await world.settled();
    return ben;
  }
  it('is asked for them again a few seconds later, and not after half an hour', async () => {
    const { ann, chat } = await waits(700);
    const ben = await halfThere(ann);
    expect(await reasonOf(ann, chat)).toBe('keys_missing');
    expect(world.office.emptyKeyRequests).toHaveLength(1);
    world.office.fault = () => null;
    await ben.engine.look();
    await world.settled();
    expect(await until(ann, chat)).toBeLessThanOrEqual(16);
  });
  it.each(['opens the chat', 'comes back to the application'])(
    'is asked for them at once when it was slow and this person %s',
    async (how) => {
      const { ann, chat } = await waits(700);
      const ben = await halfThere(ann);
      // Nobody looks for an hour: the pauses have grown by then.
      await world.pass(HOUR);
      const asked = world.office.emptyKeyRequests.length;
      expect(asked).toBeGreaterThan(4);
      expect(asked).toBeLessThan(9);
      world.office.fault = () => null;
      await ben.engine.look();
      await world.pass(300);
      expect(await isIn(ann, chat)).toBe(false);
      const chats = chatsOf(ann.engine);
      if (how === 'opens the chat') {
        await chats.thread({ chat: ann.shown(chat), before: null, limit: 9 });
      } else await chats.sync(null);
      expect(await until(ann, chat)).toBeLessThanOrEqual(5);
    },
  );
  it('is asked for them within minutes when nobody looks', async () => {
    const { ann, chat } = await waits(700);
    const ben = await halfThere(ann);
    await world.pass(60);
    world.office.fault = () => null;
    await ben.engine.look();
    expect(await until(ann, chat)).toBeLessThanOrEqual(130);
  });
  it('is asked for them later that day when nobody looks', async () => {
    const { ann, chat } = await waits(700);
    const ben = await halfThere(ann);
    await world.pass(6 * HOUR);
    world.office.fault = () => null;
    await ben.engine.look();
    await world.pass(7 * HOUR);
    expect(await isIn(ann, chat)).toBe(true);
  });
  it('is asked for them within hours, however often this person has looked', async () => {
    const { ann, chat } = await waits(700);
    const ben = await halfThere(ann);
    const lookFor = async (hours: number): Promise<void> => {
      for (let at = 0; at < hours * 12; at += 1) {
        await chatsOf(ann.engine).sync(null);
        await world.pass(300);
      }
    };
    await lookFor(4);
    world.office.fault = () => null;
    await ben.engine.look();
    await lookFor(5);
    expect(await isIn(ann, chat)).toBe(true);
  });
  it('is asked a few times that day, however often this person looks', async () => {
    const { ann, chat } = await waits(700);
    // Ben's device is off all day: else it would make new keys every few minutes, and this is about what Ann asks.
    (await halfThere(ann)).kill();
    for (let at = 0; at < 23; at += 1) {
      await chatsOf(ann.engine).sync(null);
      await world.pass(HOUR);
      // It goes on waiting, and asks nobody on the first day.
      const [text] = await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat));
      expect(text?.state).toBe('waiting');
    }
    expect(world.office.emptyKeyRequests.length).toBeLessThanOrEqual(14);
    expect(await reasonOf(ann, chat)).toMatch(/^keys_/u);
  });
});
