import { afterEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World, say, settled } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Two people begin a chat at the same moment. One of them is faster, and whatever the other one has asked
// by then goes by what is over. Each request in turn is held until the chat of the faster one stands.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const DAY = 86_400;
const listOf = (who: Device) => chatsOf(who.engine).list(null);
const wordsOf = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).map((line) => line.replace(/^\w+: /, ''));

type Start = { slow: Device[]; fast: Device; chatOf: (who: Device) => Promise<Uuid> };
/** Both sides write. The request `at` of the slower side waits until the faster one has begun. */
async function run(begin: () => Promise<Start>, at: number): Promise<number> {
  world = new World();
  const { slow, fast, chatOf } = await begin();
  const send = async (who: Device, text: string): Promise<void> => {
    const chat = await chatOf(who);
    await who.engine.send({ chat, message: world.newMessage(), content: say(text) });
  };
  /** A request of these days, not the one that was declined. */
  const isBegun = (): boolean =>
    [...world.office.chats.values()].some(
      ({ kind, declinedAt }) => kind === 'dm' && declinedAt === null,
    );
  let requests = 0;
  const slower = { isLate: false };
  world.office.onItsWay = async (route, device, isAnswer) => {
    // Once the slower side has begun it is not the slower one.
    if (isAnswer || device === fast.id || slower.isLate || isBegun()) return;
    requests += 1;
    if (requests !== at) return;
    slower.isLate = true;
    await send(fast, 'from the faster');
    while (!isBegun()) await settled();
    // The server had found the old chat, and waited for the new one to be stored.
    if (route.endsWith('/texts')) throw new ServerRefusal(409, 'request_not_accepted');
  };
  await Promise.all(slow.map((who, one) => send(who, `from the slower ${String(one)}`)));
  await world.pass(120);
  if (!slower.isLate) return requests;
  const all = [...slow, fast];
  const texts = ['from the faster', ...slow.map((_, one) => `from the slower ${String(one)}`)];
  const asked = new Set<Uuid>();
  for (const who of all) {
    // Nobody has refused anything: a text waits until its author accepts the other one's request.
    const waiting = await who.engine.kept.outgoing(who.engine.kept.chatOf(await chatOf(who)));
    for (const { state, refusal } of waiting) expect([state, refusal]).toEqual(['waiting', null]);
    const [chat, ...others] = await listOf(who);
    expect(others).toEqual([]);
    if (chat?.isRequest !== true || asked.has(who.account)) continue;
    asked.add(who.account);
    await who.engine.accept(chat.chat);
  }
  expect(asked.size).toBe(1);
  await world.pass(600);
  for (const who of all) {
    expect(await listOf(who)).toHaveLength(1);
    const words = await wordsOf(who, await chatOf(who));
    expect(words.filter((word) => word !== 'hello').sort()).toEqual(texts);
    expect(who.engine.state).toBe('ready');
  }
  expect(world.unforeseen).toEqual([]);
  return requests;
}
async function everyRequest(begin: () => Promise<Start>): Promise<void> {
  const count = await run(begin, Infinity);
  expect(count).toBeGreaterThan(2);
  for (let at = 1; at <= count; at += 1) await run(begin, at);
}

const second = async (old: Device, name: string): Promise<Device> => {
  const fresh = await world.device(name, 'Browser');
  const { text } = await chatsOf(fresh.engine).showCode(null);
  const { request } = await chatsOf(old.engine).readCode({ text });
  await chatsOf(old.engine).connect({ request });
  await world.pass(60);
  return fresh;
};
/**
 * Ann has asked, Ben has declined, and she may ask again. `isUnheard`: she never had a list of the server
 * with her chat in it, and by now the server has dropped it.
 */
async function declined(isUnheard = false) {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  if (isUnheard) {
    world.office.fault = (route, device) =>
      device === ann.id && route === 'GET /chat-queues' ? 'lost' : null;
  }
  await ann.write(chat, 'hello');
  await ben.engine.sync();
  await ben.engine.deleteChat(chat);
  if (isUnheard) {
    world.office.chats.delete(chat);
    world.office.fault = () => null;
  }
  await world.pass(31 * DAY);
  // A device that came after the old chat had ended knows nothing of it: there a screen begins with the
  // person.
  const chatOf = (who: Device): Promise<Uuid> =>
    (who.engine.kept.chats.get(chat)?.people.length ?? 0) > 0
      ? Promise.resolve(chat)
      : who.engine.begin(who.account === ben.account ? ann.account : ben.account);
  return { ann, ben, chatOf };
}

describe('a text whose chat was overtaken', () => {
  it('waits for the other request when it is the first between two people', () =>
    everyRequest(async () => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chatOf = (who: Device) => who.engine.begin(who === ben ? ann.account : ben.account);
      return { slow: [ann], fast: ben, chatOf };
    }));

  it('waits for it after a declined request, whoever of the two is faster', async () => {
    await everyRequest(async () => {
      const { ann, ben, chatOf } = await declined();
      return { slow: [ann], fast: ben, chatOf };
    });
    await everyRequest(async () => {
      const { ann, ben, chatOf } = await declined();
      return { slow: [ben], fast: ann, chatOf };
    });
  }, 60_000);

  it('waits for it after a declined request that no list of the server ever named here', async () => {
    await everyRequest(async () => {
      const { ann, ben, chatOf } = await declined(true);
      return { slow: [ann], fast: ben, chatOf };
    });
  }, 60_000);

  it('waits for it on each of two devices that write at once', async () => {
    await everyRequest(async () => {
      const { ann, ben, chatOf } = await declined();
      return { slow: [ann, await second(ann, 'ann')], fast: ben, chatOf };
    });
    await everyRequest(async () => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const web = await second(ann, 'ann');
      const chatOf = (who: Device) => who.engine.begin(who === ben ? ann.account : ben.account);
      return { slow: [ann, web], fast: ben, chatOf };
    });
  }, 60_000);
});

describe('a chat that is replaced at this very moment', () => {
  it.each(['send', 'deleteChat'] as const)('loses nothing of "%s"', async (what) => {
    const runAt = async (at: number): Promise<number> => {
      world = new World();
      const { ann, ben, chatOf } = await declined();
      world.office.hasFrames = false;
      await ben.write(await chatOf(ben), 'from ben');
      const chat = await chatOf(ann);
      const { kept } = ann.engine;
      const move = kept.move.bind(kept);
      let moves = 0;
      let done: Promise<unknown> = Promise.resolve();
      // It is asked for while the move `at` is under way, and comes after it.
      kept.move = (work) => {
        const answer = move(work);
        moves += 1;
        if (moves === at) {
          const message = world.newMessage();
          done =
            what === 'send'
              ? ann.engine.send({ chat, message, content: say('from ann') })
              : ann.engine.deleteChat(chat);
          done.catch(() => undefined);
        }
        return answer;
      };
      await ann.engine.sync();
      const count = moves;
      await done;
      await world.settled();
      if (at > count) return count;
      const words = (await wordsOf(ann, await chatOf(ann))).join();
      if (what === 'send') expect(words).toContain('from ann');
      else expect(words).not.toContain('hello');
      expect(world.unforeseen).toEqual([]);
      return count;
    };
    const count = await runAt(Infinity);
    expect(count).toBeGreaterThan(2);
    for (let at = 1; at <= count; at += 1) await runAt(at);
  });
});
