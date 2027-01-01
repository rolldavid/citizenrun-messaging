import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// A server that says for a while that this account has other devices. What it said once must not cost a
// person the chats and the texts of a device that was theirs all the time.

let world = new World();
beforeEach(() => {
  world = new World();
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
const deviceOf = (who: Device) => chatsOf(who.engine).device(null);
const SECONDS_OF_A_LIE = [60, 3 * 86_400];

async function two() {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await rounds(ben);
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await rounds(ann);
  /** Names a list of the account to everybody. */
  let version = 9_000;
  const say = (entries: readonly string[]): void => {
    version += 1;
    world.office.people.set(ann.account, { entries: [...entries], version });
    for (const one of world.office.chats.values()) {
      if (one.people.has(ann.account)) one.people.set(ann.account, version);
    }
  };
  const { entries: truth = [] } = world.office.people.get(ann.account) ?? {};
  const input = { account: ann.account, deviceClass: 'web', keep: 'session' } as const;
  const stranger = await kit().cores(900)({ ...input, records: [], log: null });
  await stranger.begin(world.office.now);
  const first = Buffer.from((await stranger.lists.first(world.office.now)).entry);
  return { ann, ben, chat, say, truth: [...truth], false1: [first.toString('base64url')] };
}
const both = async (ann: Device, ben: Device, chat: Uuid): Promise<void> => {
  await ann.write(chat, 'three');
  await world.pass(300);
  await rounds(ben, ann, ben);
  await ben.write(chat, 'four');
  await world.pass(300);
  await rounds(ann, ben);
  expect(await ben.reads(chat)).toEqual(expect.arrayContaining(['other: three', 'me: four']));
  expect(await ann.reads(chat)).toEqual(
    expect.arrayContaining(['me: one', 'other: two', 'me: three', 'other: four']),
  );
};

describe('a server that says no to this device for a while', () => {
  it.each([
    [403, 'device_not_active'],
    [409, 'state_old'],
  ])('%s %s: goes on by itself afterwards', async (status, code) => {
    const { ann, ben, chat } = await two();
    let isLying = true;
    world.office.fault = (_route, device) =>
      isLying && device === ann.id ? new ServerRefusal(status, code) : null;
    await rounds(ann, ann, ann);
    await world.pass(3 * 3_600);
    isLying = false;
    await world.pass(3_600);
    expect(ann.engine.state).toBe('ready');
    await both(ann, ben, chat);
  });
});

describe('another list in the place of the own one', () => {
  it.each(SECONDS_OF_A_LIE)('ends with the lie, after %s seconds', async (seconds) => {
    const { ann, ben, chat, say, truth, false1 } = await two();
    expect(await deviceOf(ann)).toMatchObject({ state: 'active', listChangedAt: null });
    say(false1);
    await ann.restart();
    await rounds(ann);
    expect(await deviceOf(ann)).toMatchObject({ state: 'replaced' });
    await world.pass(seconds);
    say(truth);
    // By itself, and visibly.
    await world.pass(3_600);
    const device = await deviceOf(ann);
    expect(device).toMatchObject({ state: 'active' });
    expect(device.listChangedAt).not.toBeNull();
    expect(ann.engine.state).toBe('ready');
    await both(ann, ben, chat);
  });

  // Whoever stands in it: the identity is another one, and this client leaves that to the core.
  it.each(['began the list', 'came by a code'])(
    'takes no text out, and puts nobody out for good, when it names a device that %s',
    async (how) => {
      const { ann, ben, chat, say, false1 } = await two();
      let who = ann;
      if (how === 'came by a code') {
        who = await world.device('ann', 'Browser');
        const { text } = await chatsOf(who.engine).showCode(null);
        const { request } = await chatsOf(ann.engine).readCode({ text });
        await chatsOf(ann.engine).connect({ request });
        await world.pass(120);
      }
      const truth = world.office.people.get(ann.account)?.entries ?? [];
      const like = new Uint8Array(Buffer.from(false1[0] ?? '', 'base64url'));
      const forged = kit().forged(like, ann.account, who.id);
      await rounds(ann, ben, who);
      say([Buffer.from(forged).toString('base64url')]);
      await who.restart();
      await rounds(who, who);
      expect(await deviceOf(who)).toMatchObject({ state: 'replaced' });
      const count = (): number => world.office.chats.get(chat)?.envelopes.length ?? 0;
      const before = count();
      await who.write(chat, 'three');
      for (let hour = 0; hour < 3; hour += 1) {
        await world.pass(3_600);
        await rounds(who);
      }
      expect(count()).toBe(before);
      expect(await deviceOf(who)).toMatchObject({ state: 'replaced' });
      say(truth);
      await world.pass(3_600);
      await rounds(who, ben, who);
      expect(await deviceOf(who)).toMatchObject({ state: 'active' });
      expect(who.engine.state).toBe('ready');
      expect(await ben.reads(chat)).toContain('other: three');
      await ben.write(chat, 'four');
      await world.pass(300);
      await rounds(who);
      expect(await who.reads(chat)).toContain('other: four');
    },
  );

  it('is seen, and over, while the application is open', async () => {
    const { ann, ben, chat, say, truth, false1 } = await two();
    say(false1);
    await rounds(ann, ann);
    say(truth);
    await world.pass(3_600);
    expect(await deviceOf(ann)).toMatchObject({ state: 'active' });
    await both(ann, ben, chat);
  });

  it('holds back no text for good when the server loses the chat meanwhile', async () => {
    const { ann, ben, chat, truth, false1 } = await two();
    // It comes in before Ann's device hears of the false list.
    await ben.write(chat, 'three');
    // The server says once that the text comes too late. It is to go once more, and the list comes first.
    world.office.fault = (route, device) =>
      route === 'POST /chat-queues/{id}/texts' && device === ann.id
        ? new ServerRefusal(409, 'epoch_over')
        : null;
    await ann.write(chat, 'four');
    expect((await ann.engine.kept.outgoing(chat))[0]?.sealed?.isBack).toBe(true);
    world.office.fault = () => null;
    // The same device under another key: nothing has to change in the chat for it.
    const like = new Uint8Array(Buffer.from(false1[0] ?? '', 'base64url'));
    const forged = Buffer.from(kit().forged(like, ann.account, ann.id)).toString('base64url');
    const { people } = world.office;
    people.set(ann.account, { entries: [forged], version: 9_001 });
    await rounds(ann, ann);
    await ann.write(chat, 'five');
    expect(ann.chat(chat).status?.state).toBe('held');
    world.office.chats.delete(chat);
    people.set(ann.account, { entries: truth, version: 9_002 });
    for (let hour = 0; hour < 6; hour += 1) {
      for (const who of [ann, ben]) await who.engine.look();
      await world.pass(3_600);
    }
    expect(await ben.reads(await ben.engine.begin(ann.account))).toEqual(
      expect.arrayContaining(['other: four', 'other: five']),
    );
  });

  it('asks the server only now and then while it lasts', async () => {
    const { ann, say, false1 } = await two();
    say(false1);
    await ann.restart();
    await world.pass(3_600);
    world.office.asked();
    await world.pass(86_400);
    const asked = world.office.asked(ann.account).length;
    expect(asked).toBeGreaterThan(12);
    expect(asked).toBeLessThan(150);
  });

  it('does not bring back a device that was taken off meanwhile', async () => {
    const { ann, say, truth, false1 } = await two();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(60);
    const linked = [...(world.office.people.get(ann.account)?.entries ?? truth)];
    say(false1);
    await web.restart();
    await rounds(web);
    expect(await deviceOf(web)).toMatchObject({ state: 'replaced' });
    say(linked);
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    await world.pass(7_200);
    expect(await deviceOf(web)).toMatchObject({ state: 'removed' });
  });
});

const LISTS = ['/chat-devices', '/chat-identities'];
describe('a device that is brought in again before it hears the true list of its own person', () => {
  it('opens the invitation once it has heard it, and not before', async () => {
    // The false list is told to her a while longer than to anybody else.
    const lie: { to: Uuid | null; entries: string[] } = { to: null, entries: [] };
    const { office } = world;
    const host = office.host.bind(office);
    office.host = (session) => {
      const own = host(session);
      return {
        ...own,
        request: async (request) => {
          const { account } = session;
          const person = office.people.get(account);
          const isToldIt = account === lie.to && LISTS.includes(request.path);
          if (!isToldIt || person === undefined) return own.request(request);
          office.people.set(account, { ...person, entries: lie.entries });
          try {
            return await own.request(request);
          } finally {
            office.people.set(account, person);
          }
        },
      };
    };
    const { ann, ben, chat, say, truth, false1 } = await two();
    office.hasFrames = false;
    Object.assign(lie, { to: ann.account, entries: false1 });
    say(false1);
    await ann.engine.heardDevices();
    await rounds(ann);
    expect(await deviceOf(ann)).toMatchObject({ state: 'replaced' });
    // He goes by the false list as well, and takes her device out.
    await ben.write(chat, 'to nobody she knows');
    await world.pass(600);
    await rounds(ben, ben);
    // He hears the true one. The change that brings her in again is lost, so he begins a new period.
    say(truth);
    let isLost = false;
    office.fault = (route) => {
      if (isLost) return 'lost';
      isLost = route.endsWith('/changes');
      return isLost ? 'unanswered' : null;
    };
    await ben.write(chat, 'to her again');
    await world.pass(120);
    expect(isLost).toBe(true);
    const there = office.chats.get(chat);
    const change = there?.envelopes.at(-1);
    if (there === undefined || change === undefined) throw new Error('no chat');
    there.envelopes = there.envelopes.map((one) =>
      one === change ? { ...one, bytes: null } : one,
    );
    office.fault = () => null;
    // A frame tells her of it. She is still told the false list then.
    office.hasFrames = true;
    office.asked();
    await world.pass(3_600);
    await rounds(ben);
    expect(there.period).toBe(2);
    // It opens once, and would be used up by a device that goes by the false list.
    expect(office.asked(ann.account).filter((one) => one.endsWith('/invitation'))).toEqual([]);
    lie.to = null;
    await world.pass(3 * 3_600);
    await rounds(ben, ann, ben, ann);
    await both(ann, ben, chat);
    expect(await ann.reads(chat)).toContain('other: to her again');
  });
});
