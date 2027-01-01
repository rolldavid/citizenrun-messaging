import { afterEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { ACCEPT } from '../testing/office.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// An invitation that never opens: the server gave the other one a key of this device that was used before.
// Its keys are gone, so this device stands in the group and reads nothing. That is not the end of the chat.

type Packages = ProtectedRoutes['POST /chat-packages']['answer'];
type Envelopes = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
const HOUR = 3_600;
/** One more way in which the server of `foreign` answers. */
let lowers = (_account: Uuid, _route: string, answer: unknown): unknown => answer;
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
  lowers = (_account, _route, answer) => answer;
});

/** The server says that Ann has lost a change, though there was none: she begins the next period. */
async function breaks(ann: Device, chat: Uuid): Promise<void> {
  const place = ann.chat(chat).status?.place ?? 0;
  await ann.engine.kept.move(async (move) => {
    await ann.engine.kept.open(chat);
    const lost = move.took(await ann.engine.core.chats.skip(chat, place, true, world.office.now));
    move.changeChat(chat, { status: lost.status });
  });
  await ann.engine.sync();
}

/** They write to each other. Then the server loses the chat, and has only a used key of Ben to give. */
async function usedKeys(isLost = true): Promise<{
  ann: Device;
  ben: Device;
  chat: Uuid;
  lies: { on: boolean };
}> {
  const lies = { on: false };
  const seen = new Map<Uuid, string>();
  lyingServer(world, (_account, route, answer) => {
    if (route !== 'POST /chat-packages') return answer;
    const { packages } = answer as Packages;
    if (lies.on) {
      return { packages: packages.map((one) => ({ ...one, package: seen.get(one.device) ?? '' })) };
    }
    for (const one of packages) seen.set(one.device, one.package);
    return answer;
  });
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await world.pass(60);
  if (isLost) world.office.chats.delete(chat);
  lies.on = true;
  if (isLost) await ann.write(chat, 'three');
  else await breaks(ann, chat);
  await world.pass(HOUR);
  return { ann, ben, chat, lies };
}
/** The first invitation the server gives to Ben is one that was made for somebody else. */
async function foreign(): Promise<{ ann: Device; ben: Device; chat: Uuid; lies: { to: string } }> {
  const lies = { to: '' };
  const others: object[] = [];
  lyingServer(world, (account, route, answer) => {
    if (!route.endsWith('/invitation')) return lowers(account, route, answer);
    if (account === lies.to) return { ...others[0], place: (answer as { place: number }).place };
    others.push(answer);
    return answer;
  });
  const ann = await world.device('ann');
  const ben = await world.device('ben');
  const stranger = await world.device('stranger');
  await stranger.write(await stranger.engine.begin(ann.account), 'hello');
  await ann.engine.sync();
  lies.to = ben.account;
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  expect(ben.chat(chat).status).toBeNull();
  return { ann, ben, chat, lies };
}
const hours = async (count: number, ...all: Device[]): Promise<void> => {
  for (let hour = 0; hour < count; hour += 1) {
    for (const one of all) await one.engine.look();
    await world.pass(HOUR);
  }
};

describe('a chat whose invitation never opens', () => {
  it('goes on once this person writes', async () => {
    const { ann, ben, chat, lies } = await usedKeys();
    lies.on = false;
    await ben.write(chat, 'from ben');
    await hours(3, ann, ben);
    expect(await ann.reads(chat)).toContain('other: from ben');
    await ann.write(chat, 'from ann');
    await hours(1, ann, ben);
    expect(await ben.reads(chat)).toContain('other: from ann');
  });

  it('begins nothing by itself, and one period once this person writes', async () => {
    const { ann, ben, chat, lies } = await usedKeys();
    // Her new chat asks him, and does not open. His own text of before waits, and takes no key of hers.
    await hours(3, ann, ben);
    const keys = 'POST /chat-packages';
    const periods = 'POST /chat-queues/{id}/periods';
    const byItself = world.office.asked(ben.account);
    expect(byItself.filter((route) => route === keys || route === periods)).toEqual([]);
    lies.on = false;
    await ben.write(chat, 'from ben');
    await hours(3, ann, ben);
    // It begins behind the newest text that stands there: the server takes the first try.
    const asked = world.office.asked(ben.account);
    expect(asked.filter((route) => route === periods)).toHaveLength(1);
    expect(asked.filter((route) => route === keys)).toHaveLength(1);
    expect(await ann.reads(chat)).toContain('other: from ben');
  });

  it('goes on when no answer came to the period this person began, and the old invitation is still named', async () => {
    const { ann, ben, chat, lies } = await foreign();
    await ben.engine.accept(chat);
    // The connection ends with the request, and Ben's device hears nothing for a while.
    world.office.fault = (route, device) => {
      if (device !== ben.id) return null;
      if (world.office.chats.get(chat)?.period === 2) return 'lost';
      return route.endsWith('/periods') ? 'unanswered' : null;
    };
    await ben.write(chat, 'from ben');
    for (let hour = 0; hour < 6 && world.office.chats.get(chat)?.period !== 2; hour += 1) {
      await hours(1, ben);
    }
    expect(world.office.chats.get(chat)?.period).toBe(2);
    expect(ben.chat(chat).status).toBeNull();
    lies.to = '';
    world.office.fault = () => null;
    await hours(3, ann, ben);
    expect(await ann.reads(chat)).toContain('other: from ben');
    await ann.write(chat, 'from ann');
    await hours(1, ann, ben);
    expect(await ben.reads(chat)).toContain('other: from ann');
  });

  it.each([false, true])(
    'goes on in another chat when the server has lost that one, opened anew: %s',
    async (isAnew) => {
      const { ann, ben, lies } = await usedKeys();
      lies.on = false;
      const list = await chatsOf(ben.engine).list(null);
      const [asks] = list.filter(({ isRequest }) => isRequest);
      // The server hears the yes, and nothing after it before the chat is lost.
      world.office.fault = (route, device) =>
        device === ben.id && route !== ACCEPT ? 'lost' : null;
      if (asks !== undefined) await ben.engine.accept(asks.chat);
      await world.settled();
      for (const [id, { kind }] of [...world.office.chats]) {
        if (kind === 'dm') world.office.chats.delete(id);
      }
      world.office.fault = () => null;
      const theirs = await ben.engine.begin(ann.account);
      await ben.write(theirs, 'from ben');
      if (isAnew) await ben.restart();
      await hours(3, ann, ben);
      const now = await ann.engine.begin(ben.account);
      expect(await ann.reads(now)).toContain('other: from ben');
      // Two chats were lost one after the other, and in the second one Ben had not written: he asks again.
      await ann.engine.accept(now);
      await ann.write(now, 'from ann');
      await hours(1, ann, ben);
      expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: from ann');
    },
  );

  it('hides nothing that comes after it was deleted, however far the server said that it goes', async () => {
    const { ann, ben, chat, lies } = await foreign();
    await ben.engine.accept(chat);
    await world.settled();
    ben.engine.heard(chat, 30);
    await world.settled();
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) });
    await world.settled();
    lies.to = '';
    await ben.write(chat, 'from ben');
    await hours(3, ann, ben);
    expect(await ann.reads(chat)).toContain('other: from ben');
    await ann.write(chat, 'from ann');
    await hours(3, ann, ben);
    expect(world.office.chats.get(chat)?.envelopes.length).toBeLessThan(30);
    const seen = await ben.reads(chat);
    expect(seen).toContain('other: from ann');
    expect(seen).not.toContain('other: one');
  });

  it('keeps the end it was deleted at, when one answer names a lower one and the server the true one', async () => {
    const { ann, ben, chat, lies } = await foreign();
    await ben.engine.accept(chat);
    await ann.write(chat, 'two');
    await ann.write(chat, 'three');
    await world.settled();
    const end = world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0;
    ben.engine.heard(chat, end);
    await world.settled();
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) });
    await world.settled();
    const { cleared } = ben.chat(chat);
    expect(cleared).toBeGreaterThanOrEqual(end);
    lies.to = '';
    // The first answer with what stands there names a lower end. A frame has named the true one since.
    let isLow = true;
    lowers = (account, route, answer) => {
      if (!isLow || account !== ben.account || route !== 'POST /chat-queues/envelopes')
        return answer;
      const { queues, more } = answer as Envelopes;
      isLow = queues.length === 0;
      if (isLow) return answer;
      ben.engine.heard(chat, end);
      return { queues: queues.map((one) => ({ ...one, envelopes: [], head: 1 })), more };
    };
    await ben.write(chat, 'from ben');
    await hours(3, ann, ben);
    expect(isLow).toBe(false);
    expect(ben.chat(chat).cleared).toBeGreaterThanOrEqual(end);
    await ann.write(chat, 'from ann');
    await hours(2, ann, ben);
    const seen = await ben.reads(chat);
    expect(seen).toContain('other: from ann');
    for (const words of ['one', 'two', 'three']) expect(seen).not.toContain(`other: ${words}`);
  });

  it('goes on in another chat when that one is lost before it was ever open', async () => {
    const { ann, ben, chat, lies } = await foreign();
    // He is about to begin the next period when the server loses the chat.
    await ben.engine.accept(chat);
    world.office.fault = (route, device) =>
      device === ben.id && route.endsWith('/people') ? 'lost' : null;
    await hours(2, ben);
    world.office.chats.delete(chat);
    lies.to = '';
    world.office.fault = () => null;
    await hours(2, ben);
    await ben.write(await ben.engine.begin(ann.account), 'from ben');
    await hours(3, ann, ben);
    expect(await ann.reads(await ann.engine.begin(ben.account))).toContain('other: from ben');
  });

  it('goes on once this person has said yes, though nobody writes here', async () => {
    const { ann, ben, lies } = await usedKeys();
    lies.on = false;
    const list = await chatsOf(ben.engine).list(null);
    const [asks] = list.filter(({ isRequest }) => isRequest);
    if (asks !== undefined) await ben.engine.accept(asks.chat);
    await hours(3, ann, ben);
    const theirs = await ann.engine.begin(ben.account);
    await ann.write(theirs, 'from ann');
    await hours(2, ann, ben);
    const all = await Promise.all(
      (await chatsOf(ben.engine).list(null)).map(({ chat }) => ben.reads(chat)),
    );
    expect(all.flat()).toContain('other: from ann');
  });

  it('begins nothing by itself before that', async () => {
    const { ben, lies } = await usedKeys();
    lies.on = false;
    world.office.asked();
    await hours(24, ben);
    const asked = world.office.asked(ben.account);
    expect(asked.filter((route) => /periods|protected-chats|accept|\/read$/.test(route))).toEqual(
      [],
    );
    expect(asked.filter((route) => route.endsWith('/invitation')).length).toBeLessThan(8);
  });

  it.each(['ben', 'ann'])('goes on in the period after it, whoever writes: %s', async (first) => {
    const { ann, ben, chat, lies } = await usedKeys(false);
    expect(world.office.chats.get(chat)?.period).toBeGreaterThan(1);
    expect(ben.chat(chat).status?.state).toBe('broken');
    lies.on = false;
    await hours(3, ann, ben);
    const [one, two] = first === 'ben' ? [ben, ann] : [ann, ben];
    await one.write(chat, 'after it');
    await hours(3, ann, ben);
    await two.write(chat, 'an answer');
    await hours(3, ann, ben);
    expect(await two.reads(chat)).toContain('other: after it');
    expect(await one.reads(chat)).toContain('other: an answer');
  });
  it('does not make the two begin one period after the other', async () => {
    const { ann, ben } = await usedKeys(false);
    world.office.asked();
    await hours(24, ann, ben);
    const asked = world.office.asked().filter((route) => route.includes('/periods'));
    expect(asked.length).toBeLessThan(40);
  });
});
