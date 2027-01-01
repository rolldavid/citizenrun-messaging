import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// "Remove private chats from this browser": the device goes off the list, and then everything from the device.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

type Three = { phone: Device; web: Device; ben: Device; chat: Uuid };
async function three(): Promise<Three> {
  const [phone, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await phone.engine.begin(ben.account);
  await phone.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await phone.engine.places.addPasskey(phone.touch(1));
  await world.pass(60);
  const web = await world.device('ann', 'Browser');
  await web.engine.places.comeBack(web.touch(1), null);
  await world.pass(300);
  return { phone, web, ben, chat };
}
const listOf = async (who: Device): Promise<Uuid[]> =>
  (await chatsOf(who.engine).devices(null)).map(({ device }) => device);
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).filter((line) => !line.startsWith('('));
const rowsOf = async (who: Device, chat: Uuid): Promise<number> =>
  (await who.disk.list('texts', who.engine.kept.chatOf(chat))).length;
const hasLeft = (who: Device): boolean => who.news.some(({ type }) => type === 'left');

describe('a device that leaves', () => {
  it('goes off the list and keeps nothing, and the others go on', async () => {
    const { phone, web, ben, chat } = await three();
    await web.write(chat, 'three');
    await world.pass(60);
    await chatsOf(web.engine).leave({ withoutCopy: false });
    expect(hasLeft(web)).toBe(true);
    await world.pass(300);
    expect(await listOf(phone)).toEqual([phone.id]);
    await phone.write(chat, 'four');
    await ben.write(chat, 'five');
    await world.pass(300);
    const all = ['me: one', 'other: two', 'me: three', 'me: four', 'other: five'];
    expect(await words(phone, chat)).toEqual(all);
    // The passkey still brings everything back.
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    expect(await words(fresh, chat)).toEqual(all);
    // And the browser that left may come back too, as another device.
    await web.open();
    expect((await chatsOf(web.engine).device(null)).state).toBe('new');
  });

  it('may be the last one, and comes back with the passkey', async () => {
    const { phone, web, chat } = await three();
    await chatsOf(web.engine).leave({ withoutCopy: false });
    await world.pass(300);
    await chatsOf(phone.engine).leave({ withoutCopy: false });
    expect(hasLeft(phone)).toBe(true);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    expect(await words(fresh, chat)).toEqual(['me: one', 'other: two']);
  });

  it('says so when something of it is not in the copy', async () => {
    const { web, chat } = await three();
    world.office.fault = (route) => (route === 'POST /chat-copy/pieces' ? 'lost' : null);
    await web.write(chat, 'three');
    await world.pass(60);
    const leave = (withoutCopy: boolean) => chatsOf(web.engine).leave({ withoutCopy });
    await expect(leave(false)).rejects.toThrow();
    expect(await listOf(web)).toContain(web.id);
    await leave(true);
    expect(hasLeft(web)).toBe(true);
  });

  it.each(['lost', 'unanswered'] as const)(
    'leaves by itself when a request is %s',
    async (what) => {
      for (let at = 0; at < 8; at += 1) {
        world = new World();
        const { phone, web } = await three();
        let left = at;
        world.office.fault = (_, device) => (device === web.id && left-- === 0 ? what : null);
        await chatsOf(web.engine)
          .leave({ withoutCopy: true })
          .catch(() => undefined);
        await world.pass(900);
        expect([at, hasLeft(web)]).toEqual([at, true]);
        expect([at, await listOf(phone)]).toEqual([at, [phone.id]]);
      }
    },
  );

  it('goes on when the page is closed at any moment', async () => {
    const ends = { stays: 0, left: 0 };
    for (let at = 1; at < 40; at += 2) {
      world = new World();
      const { phone, web, chat } = await three();
      web.diesAt = web.moments + at;
      void chatsOf(web.engine)
        .leave({ withoutCopy: true })
        .catch(() => undefined);
      await world.settled();
      web.kill();
      web.diesAt = Infinity;
      await web.open();
      void web.engine.look().catch(() => undefined);
      await world.pass(900);
      const isListed = (await listOf(phone)).includes(web.id);
      // Either nothing of it has happened, or all of it.
      ends[isListed ? 'stays' : 'left'] += 1;
      expect([at, hasLeft(web), (await rowsOf(web, chat)) > 0]).toEqual([at, !isListed, isListed]);
    }
    expect(Math.min(ends.stays, ends.left)).toBeGreaterThan(0);
  });

  it('keeps what it has when another device took it off', async () => {
    const { phone, web, chat } = await three();
    // For an hour only the one that came back changes the list.
    await world.pass(3_600);
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    await world.pass(300);
    expect((await chatsOf(web.engine).device(null)).state).toBe('removed');
    expect(hasLeft(web)).toBe(false);
    expect(await words(web, chat)).toEqual(['me: one', 'other: two']);
  });
});
