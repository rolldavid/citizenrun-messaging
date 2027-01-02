import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ServerRefusal } from './http-post.ts';

// A server that is only bad or slow: nobody has to press anything.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const outOf = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.engine.kept.outgoing(who.engine.kept.chatOf(chat))).map(({ state }) => state);

describe('a text that is held up for no reason of its own', () => {
  it('goes the day after, when lost answers have used up the questions for keys', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /chat-packages' ? 'unanswered' : null;
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(23 * 3_600);
    world.office.fault = () => null;
    expect(await outOf(ann, chat)).toEqual(['waiting']);
    // Nobody opens the application until the day is over.
    world.office.now += 5 * 3_600;
    for (let hour = 0; hour < 6; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
    }
    expect(await outOf(ann, chat)).toEqual([]);
    await ben.engine.sync();
    expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual(['other: hello']);
  });

  it('goes the day after also when it was encrypted, and refused, for a chat the server lost since', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const { office } = world;
    const chat = await ann.engine.begin(ben.account);
    /** The chat as it was before its first change. */
    const parts: Parameters<typeof office.chats.set>[1][] = [];
    office.fault = (route) => {
      const now = office.chats.get(chat);
      if (route === 'POST /chat-queues/{id}/changes' && now !== undefined && parts.length === 0) {
        parts.push(structuredClone(now));
      }
      return null;
    };
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await world.pass(60);
    for (const who of [ann, ben]) {
      await who.engine.look();
      await world.pass(60);
    }
    const [older] = parts;
    // Set back to before the first change: nobody can go on in it, and the keys for another are not given.
    if (older === undefined) throw new Error('There is no chat.');
    expect(office.chats.get(chat)?.epoch).toBeGreaterThan(older.epoch);
    office.chats.set(chat, older);
    // The first try is lost, and the next one is refused: the server has less of the chat. For two hours it gives
    // no keys for another, and then it does not even answer.
    let tries = 0;
    const until = office.now + 2 * 3_600;
    office.fault = (route, device) => {
      if (route === 'POST /chat-packages') {
        return office.now < until ? new ServerRefusal(429, 'rate_limited', 600) : 'unanswered';
      }
      const isIt = device === ann.id && route === 'POST /chat-queues/{id}/texts';
      return isIt && (tries += 1) === 1 ? 'lost' : null;
    };
    await ann.write(chat, 'three');
    await ann.write(chat, 'four');
    await world.pass(4 * 3_600);
    office.chats.delete(chat);
    await world.pass(19 * 3_600);
    office.fault = () => null;
    expect(await outOf(ann, chat)).toEqual(['waiting', 'waiting']);
    const [first] = await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat));
    expect(first?.sealed?.isBack).toBe(true);
    // Nobody opens the application until the day is over, and the server takes its id no more.
    office.now += 2 * 3_600;
    for (let hour = 0; hour < 10; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
    }
    expect((await outOf(ann, chat)).includes('refused')).toBe(false);
    await ben.engine.look();
    expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: three');
  });

  it('goes when the request of the other one is found, however late that is', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    world.office.hasFrames = false;
    await ben.write(await ben.engine.begin(ann.account), 'from ben');
    // Ann's own request is refused because of his, and the list with his does not come through.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'GET /chat-queues' ? 'lost' : null;
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'from ann');
    await world.pass(3_600);
    world.office.fault = () => null;
    await ann.engine.look();
    await world.pass(3_600);
    expect(await ann.reads(chat)).toEqual(['other: from ben', 'me: from ann ...']);
    expect(await outOf(ann, chat)).toEqual(['waiting']);
    await ann.engine.accept(chat);
    await world.pass(60);
    await ben.engine.look();
    await world.pass(60);
    expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual([
      'me: from ben',
      'other: from ann',
    ]);
  });
});
