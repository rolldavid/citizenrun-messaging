import { describe, expect, it } from 'vitest';
import { chatsOf } from '../client/chats.ts';
import type { ProtectedFrame, ProtectedRoutes, Uuid } from '../types.ts';
import type { OfficeOfTests } from './office.ts';
import type { Device, WorldAt } from './world.ts';

// What the sealed copy does when a device is taken off, and what somebody gets who comes back with a passkey alone.
// The same scenes run with the server of tests in memory and with the rules of the real one on a database. What the
// server answers is a part of them, so neither can move away from the other unseen.

const HOUR = 3_600;
const DAY = 24 * HOUR;
const WRITE = 'POST /chat-copy/pieces';
type Any = WorldAt<OfficeOfTests>;

/** `empty`: what waits on the server is taken away, so that nobody gets a text but from the copy. */
export function copyScenes(newWorld: () => Any, empty: (world: Any, chat: Uuid) => unknown): void {
  type Talk = { world: Any; old: Device; ben: Device; chat: Uuid };
  async function talk(): Promise<Talk> {
    const world = newWorld();
    const [old, ben] = [await world.device('ann', 'Phone of before'), await world.device('ben')];
    const chat = await old.engine.begin(ben.account);
    await old.write(chat, 'one');
    await world.pass(60);
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await ben.write(chat, 'two');
    await world.pass(60);
    await old.engine.places.addPasskey(old.touch(1));
    await world.pass(60);
    return { world, old, ben, chat };
  }
  async function connect({ world, old }: Talk): Promise<Device> {
    const phone = await world.device('ann', 'New phone');
    const { text } = await chatsOf(phone.engine).showCode(null);
    const { request } = await chatsOf(old.engine).readCode({ text });
    await chatsOf(old.engine).connect({ request });
    await world.pass(120);
    return phone;
  }
  const isFor = (device: Device) => {
    const { id } = device;
    return (route: string, of: Uuid): boolean => of === id && route.includes('/chat-copy');
  };
  /** The front that counts for the server, and the revisions of those it gives at once. */
  async function serverSays(device: Device) {
    // It takes the place of the one this session has, so the news go on to the device.
    const onFrame = (frame: ProtectedFrame): void => {
      if (frame.type === 'chat_queue') device.engine.heard(frame.chat, frame.head);
    };
    const own = device.world.office.host({
      ...{ account: device.account, session: device.session },
      ...{ device: () => device.id, passkey: () => null, onFrame },
    });
    const answer = await own.request({
      method: 'GET',
      path: '/chat-copy',
      query: {},
      body: null,
      mostBytes: 2 ** 20,
    });
    const { copies } = answer as ProtectedRoutes['GET /chat-copy']['answer'];
    const [now] = copies;
    return { counts: now?.revisions.front, gives: now?.fronts.map(({ revision }) => revision) };
  }
  const told = async (who: Device) => {
    const { state, isBehind, isDamaged } = await chatsOf(who.engine).copy(null);
    return { state, isBehind, isDamaged };
  };
  const textsOf = async (who: Device, chat: Uuid): Promise<string[]> =>
    (await who.reads(chat))
      .map((line) => line.replace(/^\w+: /, ''))
      .filter((words) => !words.startsWith('('))
      .toSorted();
  /** No device is left, and the chat itself gives nothing either. */
  async function back({ world, chat }: Talk, lost: readonly Device[]): Promise<Device> {
    for (const one of lost) one.kill();
    await empty(world, chat);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(300);
    return fresh;
  }
  /**
   * The phone of before writes one text more into the copy, which the new phone does not see, and is taken off.
   * `own`: how many fronts the new phone has written itself before.
   */
  async function takenOff(own: number) {
    const all = await talk();
    const { world, old, ben, chat } = all;
    const { office } = world;
    const phone = await connect(all);
    await world.pass(HOUR);
    for (let time = 0; time < own; time += 1) {
      const { id } = old;
      office.fault = (route, device) => (device === id && route === WRITE ? 'lost' : null);
      await ben.write(chat, `the new phone puts in ${String(time)}`);
      await world.pass(600);
      office.fault = () => null;
      await world.pass(7 * HOUR);
      await ben.write(chat, `and the one of before ${String(time)}`);
      await world.pass(600);
    }
    await chatsOf(phone.engine).checkPasskey({ secret: phone.touch(1) });
    await world.pass(30);
    const isOfPhone = isFor(phone);
    office.fault = (route, device) => (isOfPhone(route, device) ? 'lost' : null);
    await ben.write(chat, 'the newest');
    await world.pass(30);
    await chatsOf(phone.engine).removeDevice({ device: old.id });
    old.kill();
    return { ...all, phone };
  }

  describe('a device that was taken off after it wrote unseen', () => {
    it.each([0, 1, 2])(
      'leaves the copy to the others, who wrote %i fronts themselves',
      async (own) => {
        const all = await takenOff(own);
        const { world, ben, chat, phone } = all;
        world.office.fault = () => null;
        const { counts, gives } = await serverSays(phone);
        // Without a front that counts the server gives the kept one of whoever went, and it is none of now.
        expect(counts === null).toBe(own === 0);
        expect(gives).toHaveLength(own === 0 ? 1 : 2);
        if (own > 0) expect(gives?.[0]).toBe(counts);
        await world.pass(DAY);
        await ben.write(chat, 'a day later');
        await world.pass(DAY);
        expect(await told(phone)).toMatchObject({ state: 'ready', isDamaged: false });
        const { counts: now } = await serverSays(phone);
        expect(now).toBeGreaterThan(0);
        const has = await textsOf(phone, chat);
        expect(has).toContain('a day later');
        const fresh = await back(all, [phone]);
        expect(await textsOf(fresh, chat)).toEqual(has);
      },
    );

    it.each([0, 1])(
      'and the other one is lost before it writes: who comes back is told so, for good (%i)',
      async (own) => {
        const all = await takenOff(own);
        const { world, phone } = all;
        phone.kill();
        world.office.fault = () => null;
        const fresh = await back(all, []);
        const now = await told(fresh);
        expect(now.isBehind).toBe(true);
        expect((await textsOf(fresh, all.chat)).length === 0 && now.state === 'ready').toBe(false);
        await fresh.restart();
        await world.pass(2 * DAY);
        expect((await told(fresh)).isBehind).toBe(true);
      },
    );
  });

  describe('a browser that is let in while the key of the copy is not settled', () => {
    it('gets one all the same, and what is written there alone is in the copy', async () => {
      const all = await talk();
      const { world, old, ben, chat } = all;
      const phone = await connect(all);
      // It goes by itself, and the other one makes the next key without ever hearing that it arrived.
      const isOfOld = isFor(old);
      let hasTurned = false;
      world.office.fault = (route, device) => {
        if (!isOfOld(route, device)) return null;
        if (hasTurned) return 'lost';
        hasTurned = route === 'POST /chat-copy';
        return hasTurned ? 'unanswered' : null;
      };
      await chatsOf(phone.engine).leave({ withoutCopy: true });
      phone.kill();
      await ben.write(chat, 'three');
      await world.pass(600);
      expect(hasTurned).toBe(true);
      const browser = await connect(all);
      world.office.fault = () => null;
      await ben.write(chat, 'four');
      await world.pass(2 * HOUR);
      old.kill();
      await browser.write(chat, 'five');
      await world.pass(2 * HOUR);
      expect(await told(browser)).toMatchObject({ state: 'ready', isBehind: false });
      const has = await textsOf(browser, chat);
      expect(has).toContain('five');
      const fresh = await back(all, [browser]);
      expect(await textsOf(fresh, chat)).toEqual(expect.arrayContaining(has));
    });
  });

  describe('whoever comes back with a passkey alone', () => {
    it('is told nothing when everything is there', async () => {
      const all = await talk();
      const fresh = await back(all, [all.old]);
      expect(await textsOf(fresh, all.chat)).toEqual(['one', 'two']);
      expect(await told(fresh)).toMatchObject({ state: 'ready', isBehind: false });
      await all.world.pass(DAY);
      expect(await told(fresh)).toMatchObject({ state: 'ready', isBehind: false });
    });
    it('is told nothing when there never was a chat', async () => {
      const world = newWorld();
      const old = await world.device('ann', 'Phone of before');
      await old.engine.places.addPasskey(old.touch(1));
      await world.pass(60);
      old.kill();
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null);
      await world.pass(300);
      expect(await told(fresh)).toMatchObject({ state: 'ready', isBehind: false });
    });
    it('is told when the copy was made and nothing ever came into it', async () => {
      const world = newWorld();
      const [old, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await old.engine.begin(ben.account);
      await old.write(chat, 'one');
      await world.pass(60);
      const { id } = old;
      world.office.fault = (route, device) => (device === id && route === WRITE ? 'lost' : null);
      await old.engine.places.addPasskey(old.touch(1));
      await world.pass(60);
      old.kill();
      await empty(world, chat);
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null);
      await world.pass(10);
      expect(await textsOf(fresh, chat).catch(() => [])).toEqual([]);
      expect(await told(fresh)).toMatchObject({ state: 'stale', isBehind: true });
      await world.pass(DAY);
      expect((await told(fresh)).isBehind).toBe(true);
    });
  });
}
