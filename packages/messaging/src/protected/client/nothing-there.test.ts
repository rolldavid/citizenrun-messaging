import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// "This account has no devices" is a word of the server that nobody can check. Taken for true it would give a
// person whose devices are hidden from them another identity, and every contact a warning.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const older = (device: Device): void => {
  device.mayBegin = false;
};
const stateOf = (who: Device) => chatsOf(who.engine).device(null);

describe('an account of which the server says that it has no devices', () => {
  it('begins no list by itself, however often it is asked', async () => {
    const ann = await world.device('ann', 'iPhone', older);
    for (const wait of [60, 3_600]) {
      await chatsOf(ann.engine).sync(null);
      await world.pass(wait);
    }
    await ann.restart();
    expect(await stateOf(ann)).toMatchObject({ state: 'new', hasOthers: false, hasNoList: true });
    expect(world.office.asked()).not.toContain('POST /chat-devices/entries');
    expect(world.office.people.size).toBe(0);
  });
  it('begins one when the person says so', async () => {
    const ann = await world.device('ann', 'iPhone', older);
    await chatsOf(ann.engine).startFresh(null);
    expect(await stateOf(ann)).toMatchObject({ state: 'active', hasNoList: false });
    // Nobody asks again after that, also when the answer was lost.
    const ben = await world.device('ben', 'iPhone', older);
    world.office.fault = (route) => (route === 'POST /chat-devices/entries' ? 'unanswered' : null);
    await expect(chatsOf(ben.engine).startFresh(null)).rejects.toMatchObject({ code: 'no_answer' });
    world.office.fault = () => null;
    await ben.restart();
    expect(await stateOf(ben)).toMatchObject({ state: 'active' });
  });
  it('begins one at once on the page that has just made the account', async () => {
    const ann = await world.device('ann');
    expect(await stateOf(ann)).toMatchObject({ state: 'active', hasNoList: false });
  });
  it('is none of those with other devices', async () => {
    await world.device('ann');
    const web = await world.device('ann', 'Browser', older);
    expect(await stateOf(web)).toMatchObject({ state: 'new', hasOthers: true, hasNoList: false });
  });
});

describe('a page that may begin a list by itself', () => {
  /** A server that names no device of the account, and says so of a passkey. */
  const says = (hasRecoveryKey: boolean | undefined): void => {
    const { office } = world;
    const host = office.host.bind(office);
    office.host = (session) => {
      const own = host(session);
      const none = { identity: null, version: 0, entries: [], proof: null };
      const empty = { ...none, devices: [], packagesLeft: 0, hasRecoveryKey };
      const isNone = (): boolean => !office.people.has(session.account);
      return {
        ...own,
        request: (request) =>
          isNone() && request.method === 'GET' && request.path === '/chat-devices'
            ? Promise.resolve(empty as never)
            : own.request(request),
      };
    };
  };
  it.each([true, undefined])('does not where a passkey may be there (%s)', async (what) => {
    says(what);
    const ann = await world.device('ann');
    await world.pass(3_600);
    expect(await stateOf(ann)).toMatchObject({ state: 'new', hasNoList: true });
    expect(world.office.asked()).not.toContain('POST /chat-devices/entries');
    // The person can say so.
    await chatsOf(ann.engine).startFresh(null);
    expect(await stateOf(ann)).toMatchObject({ state: 'active', hasNoList: false });
  });
});

describe('two browsers of one person, and no list', () => {
  it.each([true, false])(
    'never replace what the other one has just begun (looked meanwhile: %s)',
    async (isLate) => {
      const one = await world.device('ann', 'Browser', older);
      const two = await world.device('ann', 'Another', older);
      await chatsOf(one.engine).sync(null);
      await chatsOf(two.engine).sync(null);
      if (isLate) {
        // The other one begins between the two looks of the same press.
        let looks = 0;
        world.office.fault = (route, device) => {
          if (device === two.id && route === 'GET /chat-devices' && (looks += 1) === 2)
            void chatsOf(one.engine)
              .startFresh({ isFirst: true })
              .catch(() => undefined);
          return null;
        };
        const end = await chatsOf(two.engine)
          .startFresh({ isFirst: true })
          .then(
            () => 'begun',
            (error: unknown) => (error as { code: string }).code,
          );
        await world.pass(60);
        expect(['begun', 'begun_elsewhere']).toContain(end);
      } else {
        await chatsOf(one.engine).startFresh({ isFirst: true });
        await expect(chatsOf(two.engine).startFresh({ isFirst: true })).rejects.toMatchObject({
          code: 'begun_elsewhere',
        });
      }
      expect(world.office.asked()).not.toContain('POST /chat-devices/reset');
      expect(world.office.people.get(one.account)?.entries).toHaveLength(1);
      // Whoever sees the other one now may still give it up.
      if (isLate) return;
      expect(await stateOf(two)).toMatchObject({ state: 'new', hasOthers: true, hasNoList: false });
      await chatsOf(two.engine).startFresh(null);
      expect(await stateOf(two)).toMatchObject({ state: 'active' });
    },
  );
});

describe('what a page is told of this device while the server is asked once more', () => {
  const seen = async (who: Device, work: () => Promise<unknown>) => {
    const all = new Set<string>();
    world.office.fault = () => {
      all.add(JSON.stringify(who.engine.device));
      return null;
    };
    const before = JSON.stringify(who.engine.device);
    const running = work();
    for (let n = 0; n < 200; n += 1) {
      all.add(JSON.stringify(who.engine.device));
      await Promise.resolve();
    }
    await running;
    world.office.fault = () => null;
    all.delete(before);
    all.delete(JSON.stringify(who.engine.device));
    return [...all];
  };
  it('is the last answer, until the new one is there', async () => {
    const ann = await world.device('ann', 'iPhone', older);
    await chatsOf(ann.engine).sync(null);
    expect(await stateOf(ann)).toMatchObject({ state: 'new', hasNoList: true });
    expect(await seen(ann, () => chatsOf(ann.engine).sync(null))).toEqual([]);
    expect(await stateOf(ann)).toMatchObject({ state: 'new', hasNoList: true });
  });
  it('is the last answer also when no new one comes', async () => {
    const ann = await world.device('ann', 'iPhone', older);
    await chatsOf(ann.engine).sync(null);
    world.office.fault = () => 'lost';
    await chatsOf(ann.engine).sync(null);
    expect(await stateOf(ann)).toMatchObject({ state: 'new', hasNoList: true });
  });
  it('comes with news when it changes, and with none when it does not', async () => {
    const ann = await world.device('ann', 'iPhone', older);
    await world.pass(60);
    const count = (): number => ann.news.filter(({ type }) => type === 'devices').length;
    const before = count();
    await chatsOf(ann.engine).sync(null);
    expect(count()).toBe(before);
    // Another device begins the list.
    await world.device('ann', 'Phone');
    await chatsOf(ann.engine).sync(null);
    expect(await stateOf(ann)).toMatchObject({ hasOthers: true, hasNoList: false });
    expect(count()).toBe(before + 1);
  });
});
