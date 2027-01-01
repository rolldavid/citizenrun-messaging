import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { lyingServer, World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// A request for keys whose answer is lost is asked again as the same one: it takes nothing more.

const KEYS = 'POST /chat-packages';
let world = new World();
let ann: Device;
let ben: Device;
type Answer = ProtectedRoutes['POST /chat-packages']['answer'];
let isLying = false;
let change: (answer: Answer) => Answer = (answer) => answer;
beforeEach(async () => {
  isLying = false;
  world = new World();
  lyingServer(world, (account, route, answer) =>
    isLying && account === ann.account && route === KEYS ? change(answer) : answer,
  );
  [ann, ben] = [await world.device('ann'), await world.device('ben')];
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const loses = (how: 'lost' | 'unanswered', times = Infinity): void => {
  let left = times;
  world.office.fault = (route, device) => {
    if (device !== ann.id || route !== KEYS || left === 0) return null;
    left -= 1;
    return how;
  };
};
const taken = (): number => world.office.keyRequests.filter(({ by }) => by === ann.id).length;
const keysLeft = (): number => world.office.packages.get(ben.id)?.length ?? 0;
async function hasCome(chat: Uuid): Promise<void> {
  expect(await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat))).toEqual([]);
  await ben.engine.sync();
  expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual(['other: hello']);
}

describe('a request for keys whose answer is lost', () => {
  it.each(['lost', 'unanswered'] as const)(
    'costs one of the day, however often it is asked again: %s',
    async (how) => {
      const before = keysLeft();
      loses(how, 5);
      const chat = await ann.engine.begin(ben.account);
      await ann.write(chat, 'hello');
      await world.pass(13 * 60);
      await hasCome(chat);
      expect(taken()).toBe(1);
      expect(keysLeft()).toBe(before - 1);
    },
  );
  it('is still the same one after the application was opened again', async () => {
    loses('unanswered');
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    for (let at = 0; at < 6; at += 1) {
      await ann.restart();
      await world.pass(60);
    }
    world.office.fault = () => null;
    await ann.restart();
    await world.settled();
    await hasCome(chat);
    expect(taken()).toBe(1);
  });
  it('is another one once the server has forgotten it, and three of them are the day', async () => {
    loses('unanswered');
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(3 * 3_600);
    expect(taken()).toBe(3);
    const ids = world.office.keyRequests.map(({ request }) => request);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('is over with its answer: keys nobody can use come no second time', async () => {
    const own = world.office.packages.get(ann.id)?.[0]?.package ?? '';
    isLying = true;
    change = ({ packages }) => ({ packages: packages.map((one) => ({ ...one, package: own })) });
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    isLying = false;
    await world.pass(120);
    await hasCome(chat);
    const ids = world.office.keyRequests.map(({ request }) => request);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
  it('gives the key of a device that has gone, and the text goes to the others all the same', async () => {
    const web = await world.device('ben', 'Laptop');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(30);
    loses('unanswered', 1);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    expect(taken()).toBe(1);
    await chatsOf(ben.engine).removeDevice({ device: web.id });
    await world.pass(120);
    await hasCome(chat);
    const [there] = [...world.office.chats.values()].filter(({ kind }) => kind === 'dm');
    expect(there?.members.map(({ device }) => device).sort()).toEqual([ann.id, ben.id].sort());
  });
});
