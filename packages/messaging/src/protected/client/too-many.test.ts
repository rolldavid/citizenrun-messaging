import { afterEach, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Somebody writes faster than the server takes texts, or writes without a connection. What waits goes out in the
// order it was written, stands so on both screens, and goes as soon as the server has room for it.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function talk(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'first');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await world.pass(60);
  return { ann, ben, chat };
}
const numbers = async (who: Device, chat: Uuid): Promise<number[]> =>
  (await who.reads(chat)).flatMap((line) => /\d+/u.exec(line)?.map(Number) ?? []);
const upTo = (count: number): number[] => Array.from({ length: count }, (_, at) => at);

it('goes out in its order, a minute after the server has room again', async () => {
  const { ann, ben, chat } = await talk();
  const perMinute = 20;
  const taken = new Map<number, number>();
  const isText = (route: string, device: Uuid) => route.endsWith('/texts') && device === ann.id;
  world.office.fault = (route, device) => {
    if (!isText(route, device)) return null;
    const { now } = world.office;
    const minute = Math.floor(now / 60);
    const count = (taken.get(minute) ?? 0) + 1;
    taken.set(minute, count);
    return count > perMinute ? new ServerRefusal(429, 'rate_limited', 60 - (now % 60)) : null;
  };
  // For ten minutes a little more than the server takes, and some of it is refused in each of them.
  const all = 10 * 24;
  for (let at = 0; at < all; at += 1) {
    await ann.write(chat, String(at));
    await world.pass(at % 2 === 0 ? 2 : 3);
    if (at % 24 === 0) expect(await numbers(ann, chat)).toEqual(upTo(at + 1));
  }
  expect((await numbers(ben, chat)).length).toBeLessThan(all);
  await world.pass(200);
  expect(await numbers(ben, chat)).toEqual(upTo(all));
  expect(await numbers(ann, chat)).toEqual(upTo(all));
});

it('goes out in its order after a while without a connection', async () => {
  const { ann, ben, chat } = await talk();
  world.office.fault = (_, device) => (device === ann.id ? 'lost' : null);
  for (const at of upTo(3)) {
    await ann.write(chat, String(at));
    await world.pass(20);
  }
  expect(await numbers(ann, chat)).toEqual(upTo(3));
  world.office.fault = () => null;
  await ann.engine.sync();
  await ann.write(chat, '3');
  await world.pass(60);
  for (const who of [ann, ben]) expect(await numbers(who, chat)).toEqual(upTo(4));
});
