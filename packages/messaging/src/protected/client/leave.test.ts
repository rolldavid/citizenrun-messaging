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
    // In the hour after a return the server lets nobody make the next key of the copy.
    await world.pass(3_600);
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
    await world.pass(3_600);
    await chatsOf(web.engine).leave({ withoutCopy: false });
    await world.pass(300);
    await chatsOf(phone.engine).leave({ withoutCopy: false });
    expect(hasLeft(phone)).toBe(true);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    expect(await words(fresh, chat)).toEqual(['me: one', 'other: two']);
  });

  it('says so in the hour after a return, when the copy has no key for what is new', async () => {
    const { phone, web, chat } = await three();
    await chatsOf(web.engine).leave({ withoutCopy: false });
    await world.pass(300);
    await phone.write(chat, 'three');
    await world.pass(300);
    const leaves = () => chatsOf(phone.engine).leave({ withoutCopy: false });
    await expect(leaves()).rejects.toMatchObject({ code: 'copy_behind' });
    expect(hasLeft(phone)).toBe(false);
    // After it the copy gets everything by itself.
    await world.pass(2 * 3_600);
    await leaves();
    expect(hasLeft(phone)).toBe(true);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    expect(await words(fresh, chat)).toEqual(['me: one', 'other: two', 'me: three']);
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

describe('a device that leaves while something is on its way', () => {
  async function talk(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await world.pass(60);
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await ben.write(chat, 'two');
    await world.pass(60);
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(3_600);
    return { ann, ben, chat };
  }
  const leave = (who: Device): Promise<string> =>
    chatsOf(who.engine)
      .leave({ withoutCopy: false })
      .then(
        () => 'left',
        (error: unknown) => (error as { code?: string }).code ?? String(error),
      );
  const back = async (chat: Uuid): Promise<string[]> => {
    const fresh = await world.device('ann', 'Later');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(3_600);
    return words(fresh, chat);
  };

  it('fetches once more before a wish goes by itself that had to wait', async () => {
    const { ann, ben, chat } = await talk();
    world.office.fault = (_, device) => (device === ann.id ? 'lost' : null);
    expect(await leave(ann)).toBe('no_answer');
    await ben.write(chat, 'while away');
    await world.pass(600);
    world.office.fault = () => null;
    await world.pass(900);
    expect(hasLeft(ann)).toBe(true);
    expect(await back(chat)).toEqual(['me: one', 'other: two', 'other: while away']);
  });
  it('sends and keeps what was written while the wish waited', async () => {
    const { ann, ben, chat } = await talk();
    world.office.fault = (_, device) => (device === ann.id ? 'lost' : null);
    expect(await leave(ann)).toBe('no_answer');
    void ann.write(chat, 'my own').catch(() => undefined);
    await world.pass(600);
    world.office.fault = () => null;
    await world.pass(900);
    expect(hasLeft(ann)).toBe(true);
    expect(await words(ben, chat)).toContain('other: my own');
    expect(await back(chat)).toEqual(['me: one', 'other: two', 'me: my own']);
  });
  it.each([true, false])(
    'asks first when a text was not sent yet (with a passkey: %s)',
    async (has) => {
      const { ann, ben, chat } = await talk();
      if (!has) {
        const [passkey = ''] = (await ann.engine.places.copy()).recovery.passkeys.map(
          ({ device }) => device,
        );
        await ann.engine.places.checkPasskey(ann.touch(1));
        await ann.engine.places.removePasskey(passkey);
        await world.pass(60);
      }
      world.office.fault = (route, device) =>
        device === ann.id && route.startsWith('POST /chat-queues') ? 'lost' : null;
      void ann.write(chat, 'waits').catch(() => undefined);
      await world.pass(5);
      expect(await leave(ann)).toBe('copy_behind');
      expect(hasLeft(ann)).toBe(false);
      world.office.fault = () => null;
      await world.pass(900);
      expect(hasLeft(ann)).toBe(false);
      expect(await words(ben, chat)).toContain('other: waits');
    },
  );
});
