import { afterEach, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// The server gives no more than so many bytes of the copy in one answer, whatever number of pieces was asked for.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

it('gives a passkey alone the newest texts first, and all of them without a pause', async () => {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ann.engine.places.addPasskey(ann.touch(1));
  for (let at = 0; at < 1_200; at += 1) {
    await ann.write(chat, `${String(at)} ${'word '.repeat(4 + ((at * 7) % 27))}`);
    if (at % 40 === 0) await world.pass(60);
  }
  await world.pass(3_600);
  const truth = await ann.reads(chat);
  expect(truth.length).toBe(1_201);

  // No device is left, and the chat itself gives nothing either.
  ann.kill();
  world.office.chats.get(chat)?.envelopes.splice(0);
  const READ = 'GET /chat-copy/pieces';
  const comes = async (name: string, answers: number): Promise<typeof ann> => {
    let left = answers;
    world.office.fault = (route) => (route === READ && (left -= 1) < 0 ? 'lost' : null);
    const fresh = await world.device('ann', name);
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.settled();
    return fresh;
  };
  const whole = await comes('New browser', Infinity);
  expect(await whole.reads(chat)).toEqual(truth);

  // The connection is lost on the way, and the page is closed.
  whole.kill();
  const half = await comes('Newer browser', 2);
  const has = await half.reads(chat);
  expect(has.length).toBeGreaterThan(200);
  expect(has.length).toBeLessThan(1_000);
  expect(has).toEqual(truth.slice(-has.length));
  expect((await chatsOf(half.engine).copy(null)).isComing).toBe(true);
  world.office.fault = () => null;
  await half.restart();
  await world.pass(30);
  expect(await half.reads(chat)).toEqual(truth);
}, 180_000);
