import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';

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
