import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Whom this person has not accepted stays a request, whatever the server says, and however many of them
// there are, they keep nobody's own chats waiting.

type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Invitation = ProtectedRoutes['GET /chat-queues/{id}/invitation']['answer'];
type Lie = (account: Uuid, route: string, answer: never) => unknown;

const DAY = 86_400;
let world = new World();
let lie: Lie | null = null;
beforeEach(() => {
  world = new World();
  lie = null;
  lyingServer(world, (account, route, answer) => lie?.(account, route, answer) ?? answer);
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const rounds = async (...all: Device[]): Promise<void> => {
  for (const one of all) {
    await one.engine.sync();
    await world.settled();
  }
};
const rowOf = async (who: Device, chat: Uuid) =>
  (await chatsOf(who.engine).list(null)).find((one) => one.chat === who.engine.kept.chatOf(chat));
/** What the server says of everybody's chats. */
const says =
  (change: Partial<Queues['queues'][number]>): Lie =>
  (_account, route, answer) => {
    if (route !== 'GET /chat-queues') return answer;
    const { queues, nextCursor } = answer as Queues;
    return { queues: queues.map((one) => ({ ...one, ...change })), nextCursor };
  };

async function asked() {
  const ann = await world.device('ann');
  const eve = await world.device('eve');
  const chat = await eve.engine.begin(ann.account);
  await eve.write(chat, 'You have won a prize');
  await rounds(ann);
  return { ann, eve, chat };
}

describe('a request nobody has accepted', () => {
  it('stays one after it has ended at the server', async () => {
    const { ann, chat } = await asked();
    expect(await rowOf(ann, chat)).toMatchObject({ state: 'request', isRequest: true });
    ann.kill();
    world.office.now += 31 * DAY;
    await ann.restart();
    await rounds(ann);
    expect(world.office.chats.has(chat)).toBe(false);
    expect(await rowOf(ann, chat)).toMatchObject({
      state: 'request',
      isRequest: true,
      hasEnded: true,
    });
  });

  it('stays one when the server forgets it once, and takes what comes then', async () => {
    const { ann, eve, chat } = await asked();
    const kept = world.office.chats.get(chat);
    world.office.chats.delete(chat);
    await rounds(ann);
    if (kept !== undefined) world.office.chats.set(chat, kept);
    await rounds(ann);
    await eve.write(chat, 'Second text').catch(() => undefined);
    await rounds(eve, ann);
    expect(await rowOf(ann, chat)).toMatchObject({ state: 'request', isRequest: true });
    await ann.engine.accept(chat);
    await world.pass(60);
    expect(await rowOf(ann, chat)).toMatchObject({ state: 'active', isRequest: false });
  });

  it('writes to nobody before it is accepted, also after its end', async () => {
    const { ann, chat } = await asked();
    world.office.chats.delete(chat);
    await rounds(ann);
    await ann.write(chat, 'who is this');
    await world.pass(60);
    expect((await ann.engine.kept.outgoing(ann.engine.kept.chatOf(chat)))[0]).toMatchObject({
      state: 'waiting',
      waitsFor: { reason: 'request' },
    });
  });

  it('can be accepted after its end, and the next text begins another chat', async () => {
    const { ann, eve, chat } = await asked();
    world.office.chats.delete(chat);
    await rounds(ann);
    await ann.engine.accept(chat);
    await ann.write(chat, 'who is this');
    await world.pass(60);
    await rounds(eve, ann);
    expect(await rowOf(ann, chat)).toMatchObject({ isRequest: false, hasEnded: false });
    expect(await eve.reads(chat)).toContain('other: who is this');
  });

  it('tells the server of the yes, whatever that said of the request', async () => {
    const { ann, eve, chat } = await asked();
    lie = says({ isRequest: false });
    await rounds(ann);
    await ann.engine.accept(chat);
    lie = null;
    await world.pass(60);
    await rounds(ann);
    expect(world.office.chats.get(chat)?.asked).toBeNull();
    expect(await rowOf(ann, chat)).toMatchObject({ isRequest: false });
    await ann.write(chat, 'yes?');
    await rounds(eve);
    expect(await eve.reads(chat)).toContain('other: yes?');
  });
});

describe('a chat that was accepted', () => {
  it('is no request because the server says so', async () => {
    const { ann, eve, chat } = await asked();
    await ann.engine.accept(chat);
    await ann.write(chat, 'yes?');
    await rounds(eve, ann);
    lie = says({ isRequest: true });
    await rounds(ann, eve);
    expect(await rowOf(ann, chat)).toMatchObject({ state: 'active', isRequest: false });
    expect(await rowOf(eve, chat)).toMatchObject({ state: 'active', isRequest: false });
  });
});

describe('many strangers', () => {
  const READS = /^(?:GET |POST \/chat-queues\/envelopes|POST \/chat-identities)/u;
  /** The server gives an account so many answers a minute. */
  const isLimited = (who: Device): void => {
    let used: number[] = [];
    world.office.fault = (route, device) => {
      if (device !== who.id || !READS.test(route)) return null;
      used = used.filter((at) => at > world.office.now - 60);
      const [first = 0] = used;
      if (used.length >= 240) {
        return new ServerRefusal(429, 'rate_limited', 60 - (world.office.now - first));
      }
      used.push(world.office.now);
      return null;
    };
  };
  it.each([true, false])(
    'keep no text of a known chat waiting, cannot be opened: %s',
    async (isBad) => {
      const ann = await world.device('ann');
      const ben = await world.device('ben');
      const chat = await ann.engine.begin(ben.account);
      await ann.write(chat, 'one');
      await rounds(ben);
      await ben.engine.accept(chat);
      await ben.write(chat, 'two');
      await rounds(ann);
      world.office.hasFrames = false;
      const strange = new Set<string>();
      for (let at = 0; at < 130; at += 1) {
        const eve = await world.device(`e${String(at)}`);
        const begun = await eve.engine.begin(ann.account);
        strange.add(begun);
        await eve.write(begun, 'buy this');
        eve.kill();
      }
      await ben.write(chat, 'The house is on fire');
      lie = (account, route, answer) =>
        isBad && account === ann.account && [...strange].some((one) => route.includes(`${one}/inv`))
          ? { ...(answer as Invitation), welcome: 'AAAA' }
          : answer;
      isLimited(ann);
      void ann.engine.sync();
      await world.settled();
      expect(await ann.reads(chat)).toContain('other: The house is on fire');
      for (const text of ['and now', 'and later']) {
        await world.pass(600);
        await ben.write(chat, text);
        void ann.engine.sync();
        await world.pass(5);
        expect(await ann.reads(chat)).toContain(`other: ${text}`);
      }
      expect(ann.engine.state).toBe('ready');
      if (isBad) {
        await world.pass(6 * 3_600);
        world.office.asked();
        await world.pass(3_600);
        expect(world.office.asked(ann.account).length).toBeLessThan(400);
      } else {
        await world.pass(3_600);
        expect((await chatsOf(ann.engine).list(null)).length).toBe(131);
      }
    },
    60_000,
  );
});
