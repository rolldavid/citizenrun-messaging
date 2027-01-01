import { afterEach, describe, expect, it } from 'vitest';
import { kit } from '../testing/kit.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Whether a chat waits for this person's yes is a fact of its own. Only the person changes it: no state of
// the group does, no list of devices, no new period, and nothing the server says.

const DAY = 86_400;
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** Ada has asked. Ben has seen it, and has said nothing. */
async function asked(): Promise<{ ada: Device; ben: Device; chat: Uuid }> {
  const [ada, ben] = [await world.device('ada'), await world.device('ben')];
  const chat = await ada.engine.begin(ben.account);
  await ada.write(chat, 'one');
  await ben.engine.sync();
  return { ada, ben, chat };
}
const viewOf = async (who: Device, chat: Uuid) => {
  const all = await chatsOf(who.engine).list(null);
  return all.find((one) => one.chat === who.engine.kept.chatOf(chat));
};
const isAskedAtServer = (chat: Uuid): boolean => world.office.chats.get(chat)?.asked != null;
/**
 * Ben's screen offers "Accept", what he wrote waits for that, and nobody has said yes for him. While his own
 * list does not name this device, that is the nearer reason.
 */
async function isStillAsked(
  ben: Device,
  chat: Uuid,
  reasons: readonly string[] = ['request'],
): Promise<void> {
  expect(await viewOf(ben, chat)).toMatchObject({ isRequest: true });
  expect(ben.engine.kept.chats.get(chat)).toMatchObject({ pending: null });
  for (const { state, waitsFor } of await ben.engine.kept.outgoing(chat)) {
    if (state === 'ask_again') continue;
    expect(state).toBe('waiting');
    expect(reasons).toContain(waitsFor?.reason);
  }
  expect(isAskedAtServer(chat)).toBe(true);
}
const notAsked = (queue: object): object => ({ ...queue, isRequest: false });
const lost = (queue: { head?: number }): object => ({
  ...queue,
  ended: queue.head,
  lostChange: true,
});
/** The server names other devices for somebody, and the true ones again. */
async function lies(of: Uuid): Promise<{ begin: () => void; end: () => void }> {
  const { office } = world;
  const { entries = [] } = office.people.get(of) ?? {};
  const say = (given: readonly string[], version: number): void => {
    office.people.set(of, { entries: [...given], version });
    for (const one of office.chats.values()) if (one.people.has(of)) one.people.set(of, version);
  };
  const input = { account: of, deviceClass: 'web', keep: 'session' } as const;
  const stranger = await kit().cores(900)({ ...input, records: [], log: null });
  await stranger.begin(office.now);
  const { entry } = await stranger.lists.first(office.now);
  return {
    begin: () => {
      // Only a server that lies gives the change to a device that stands on no list any more.
      office.givesToAnyone = true;
      say([Buffer.from(entry).toString('base64url')], 9_000);
    },
    end: () => {
      say(entries, 9_001);
    },
  };
}

describe('a request nobody has accepted', () => {
  it.each([false, true])(
    'stays one when a false list takes the device out, closed meanwhile: %s',
    async (isClosed) => {
      const { ada, ben, chat } = await asked();
      const lie = await lies(ben.account);
      lie.begin();
      // Hers goes by the false list, and takes his device out.
      await ada.write(chat, 'two');
      await world.pass(60);
      await ben.engine.sync();
      const step = async (reasons?: readonly string[]): Promise<void> => {
        if (isClosed) await ben.restart();
        await isStillAsked(ben, chat, reasons);
      };
      expect(ben.chat(chat).status?.state).toBe('out');
      await step();
      const message = await ben.write(chat, 'from ben');
      await step(['request', 'not_in']);
      lie.end();
      for (let hour = 0; hour < 6; hour += 1) {
        await world.pass(600);
        await ben.engine.look();
        await world.settled();
        await step();
      }
      // She brings him in again with her next text. It is no answer of his.
      await ada.write(chat, 'three');
      await world.pass(600);
      await ben.engine.look();
      await step();
      await ben.engine.accept(chat);
      await world.pass(3_600);
      expect(isAskedAtServer(chat)).toBe(false);
      expect(await viewOf(ben, chat)).toMatchObject({ isRequest: false });
      expect(await ben.engine.kept.outgoing(chat)).toEqual([]);
      expect(await ada.reads(chat)).toContain('other: from ben');
      expect(message).not.toBe('');
      await ada.write(chat, 'four');
      await world.pass(60);
      expect(await ben.reads(chat)).toContain('other: four');
    },
  );

  it.each([false, true])(
    'stays one when a change is said to be lost and she begins anew, called a request: %s',
    async (isCalled) => {
      const told: string[] = [];
      const now = { lies: false };
      const ofBen: { account: Uuid | null } = { account: null };
      lyingServer(world, (account, route, answer: object | null) => {
        if (route.endsWith('/read')) told.push(route);
        if (answer === null || !('queues' in answer) || account !== ofBen.account) return answer;
        const queues = answer.queues as { head?: number }[];
        if (route === 'GET /chat-queues') {
          return isCalled ? answer : { ...answer, queues: queues.map(notAsked) };
        }
        return now.lies ? { ...answer, queues: queues.map(lost) } : answer;
      });
      const { ada, ben, chat } = await asked();
      ofBen.account = ben.account;
      now.lies = true;
      await ada.write(chat, 'two');
      await world.pass(60);
      await ben.engine.sync();
      now.lies = false;
      expect(ben.chat(chat).status?.state).toBe('broken');
      const step = async (): Promise<void> => {
        await isStillAsked(ben, chat);
        await ben.engine.markRead(chat, { chat: chat, order: 10_000 });
        await world.settled();
        expect(told).toEqual([]);
      };
      await step();
      await world.pass(DAY / 4);
      await ben.engine.look();
      await step();
      await ada.write(chat, 'three');
      await world.pass(600);
      await step();
      // The server forgets the chat, and she begins another one. That is no answer of his either.
      world.office.chats.delete(chat);
      await world.pass(60);
      await ada.write(chat, 'four');
      await world.pass(600);
      await ada.engine.look();
      await ben.engine.look();
      const other = ada.engine.kept.chatOf(chat);
      expect(other).not.toBe(chat);
      expect(isAskedAtServer(other)).toBe(true);
      expect(await viewOf(ben, other)).toMatchObject({ isRequest: true, state: 'request' });
      expect(await ben.reads(other)).toContain('other: four');
      await ben.engine.markRead(other, { chat: other, order: 10_000 });
      await ben.restart();
      expect(await viewOf(ben, other)).toMatchObject({ isRequest: true, state: 'request' });
      expect(told).toEqual([]);
      // It is his to say.
      await ben.engine.accept(other);
      await ben.write(other, 'from ben');
      await world.pass(600);
      expect(await ada.reads(other)).toContain('other: from ben');
      expect(await viewOf(ben, other)).toMatchObject({ isRequest: false });
    },
  );

  it('is one again when the server says so of a chat this person has never written in', async () => {
    const [ada, ben] = [await world.device('ada'), await world.device('ben')];
    const chat = await ada.engine.begin(ben.account);
    await ada.write(chat, 'one');
    // As a store may stand that an older client wrote: the group is on, and nobody has said yes.
    await ben.engine.sync();
    await ben.engine.kept.move(async (move) => {
      await ben.engine.kept.open(chat);
      const now = world.office.now;
      const { request } = await ben.engine.core.chats.status(chat, now);
      const { status } = move.took(await ben.engine.core.chats.acceptRequest(chat, request, now));
      move.changeChat(chat, { status, isRequest: false, isAccepted: true });
      move.changeChat(chat, { isAccepted: false });
    });
    expect(await viewOf(ben, chat)).toMatchObject({ isRequest: false });
    await ben.write(chat, 'from ben');
    await world.pass(600);
    await isStillAsked(ben, chat);
    await ben.engine.accept(chat);
    await world.pass(600);
    expect(await ada.reads(chat)).toEqual(['me: one', 'other: from ben']);
  });

  it('is not made of a chat in which this person has written', async () => {
    const { ada, ben, chat } = await asked();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await world.pass(60);
    world.office.fault = (route, device) =>
      device === ada.id && route.endsWith('/texts')
        ? new ServerRefusal(409, 'request_not_accepted')
        : null;
    await ada.write(chat, 'three');
    await world.pass(DAY / 2);
    expect(await viewOf(ada, chat)).toMatchObject({ isRequest: false });
    world.office.fault = () => null;
    await world.pass(DAY / 4);
    await ada.engine.look();
    await world.pass(60);
    expect(await ben.reads(chat)).toContain('other: three');
  });
});
