import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer, settled } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// The order of the texts is the server's word, given to each device alone. Two people who were given two
// orders read two conversations, and the next text of either shows it. Texts that crossed do not.

type Fetched = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];

let world = new World();
/** From here on Ann is told that this place comes after the one behind it. */
let turnedAt = Infinity;
beforeEach(() => {
  world = new World();
  turnedAt = Infinity;
  const other = (place: number): number =>
    place === turnedAt ? place + 1 : place === turnedAt + 1 ? turnedAt : place;
  lyingServer(world, (account, route, answer) => {
    if (account !== world.account('ann')) return answer;
    if (route.endsWith('/texts')) return { place: other((answer as { place: number }).place) };
    if (!route.endsWith('/envelopes')) return answer;
    const { queues, ...rest } = answer as Fetched;
    const turned = queues.map((queue) => ({
      ...queue,
      // One who lies about the order does not contradict himself in the same answer.
      head: Math.max(queue.head, ...queue.envelopes.map((one) => other(one.place))),
      envelopes: queue.envelopes
        .map((one) => ({ ...one, place: other(one.place) }))
        .sort((a, b) => a.place - b.place),
    }));
    return { ...rest, queues: turned };
  });
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const differs = async (who: Device, chat: Uuid): Promise<boolean> =>
  (await chatsOf(who.engine).list(null)).find((one) => one.chat === chat)?.orderDiffers ?? false;

async function two() {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'hello');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'hi');
  await world.pass(60);
  return { ann, ben, chat };
}

describe('the order of the texts', () => {
  it('is said to differ when one of two people was given another one', async () => {
    const { ann, ben, chat } = await two();
    world.office.hasFrames = false;
    await ann.write(chat, 'Shall I keep the house?');
    await ben.engine.sync();
    await ben.write(chat, 'Yes');
    const first = world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0;
    turnedAt = first;
    await ann.write(chat, 'Or shall I sell it?');
    await ann.engine.sync();
    await ben.engine.sync();
    expect((await ann.reads(chat)).slice(-2)).toEqual(['me: Or shall I sell it?', 'other: Yes']);
    expect((await ben.reads(chat)).slice(-2)).toEqual(['me: Yes', 'other: Or shall I sell it?']);
    // Ann had read the answer before she wrote, and says where it stood. She hears it with his next text.
    expect([await differs(ann, chat), await differs(ben, chat)]).toEqual([false, true]);
    await ben.write(chat, 'Good');
    await ann.engine.sync();
    expect(await differs(ann, chat)).toBe(true);
    // It stays said after the application was closed, and goes with the conversation.
    await ben.restart();
    expect(await differs(ben, chat)).toBe(true);
    await ben.engine.deleteChat(chat);
    expect(ben.chat(chat).orderDiffersAt).toBeNull();
  });

  it('is the same for texts that merely crossed', async () => {
    const { ann, ben, chat } = await two();
    for (let at = 0; at < 6; at += 1) {
      world.office.hasFrames = at % 2 === 0;
      await Promise.all([
        ann.write(chat, `ann ${String(at)}`),
        ben.write(chat, `ben ${String(at)}`),
        ann.write(chat, `ann ${String(at)} again`),
      ]);
      if (at % 3 === 0) await ann.engine.sync();
      await settled();
    }
    world.office.hasFrames = true;
    for (const who of [ann, ben]) await who.engine.sync();
    await ann.write(chat, 'last');
    await ben.write(chat, 'last too');
    await world.pass(60);
    expect([await differs(ann, chat), await differs(ben, chat)]).toEqual([false, false]);
  });

  it('is the same after a text was taken away, a deletion and a new period', async () => {
    const { ann, ben, chat } = await two();
    const gone = await ann.write(chat, 'not this');
    await world.pass(60);
    await ann.engine.remove(chat, gone);
    await ben.write(chat, 'what was it');
    await world.pass(60);
    await ann.engine.deleteChat(chat);
    await ben.write(chat, 'hello?');
    await ann.write(chat, 'I am here');
    await world.pass(60);
    ben.kill();
    const fresh = await world.device('ben', 'New phone');
    await fresh.engine.startFresh();
    await ann.write(chat, 'on your new phone');
    await world.pass(600);
    // A device that begins anew knows nobody. The server's word that it is no request is not enough.
    await fresh.engine.accept(chat);
    await fresh.write(chat, 'yes');
    await world.pass(60);
    expect((await ann.reads(chat)).at(-1)).toBe('other: yes');
    expect([await differs(ann, chat), await differs(fresh, chat)]).toEqual([false, false]);
  });
});
