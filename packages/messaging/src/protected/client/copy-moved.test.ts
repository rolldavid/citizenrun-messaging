import { afterEach, describe, expect, it } from 'vitest';

import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';

// Another device of the same person gives the copy a new key, and this one does not know it yet when it puts
// somebody on the list: what it has signed carries keys of before.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function two(): Promise<{ phone: Device; web: Device; ben: Device; chat: Uuid }> {
  const [phone, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await phone.engine.begin(ben.account);
  await phone.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await phone.engine.places.addPasskey(phone.touch(1));
  await world.pass(60);
  const web = await world.device('ann', 'Browser');
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(phone.engine).readCode({ text });
  await chatsOf(phone.engine).connect({ request });
  await world.pass(3_600);
  return { phone, web, ben, chat };
}
/** The browser alone is open, finds that the copy needs a new key, and makes it. */
async function turns({ phone, web, chat }: { phone: Device; web: Device; chat: Uuid }) {
  const copy = world.office.copies.current(phone.account);
  if (copy === null) throw new Error('there is no copy');
  const before = copy.version;
  copy.isDue = true;
  await web.write(chat, 'two');
  await world.pass(600);
  expect(copy).toMatchObject({ version: before + 1, isDue: false });
}
const listOf = async (who: Device): Promise<Uuid[]> =>
  (await chatsOf(who.engine).devices(null)).map(({ device }) => device);

describe('a key of the copy that another device has made', () => {
  it('does not keep a device from being let in', async () => {
    const all = await two();
    const { phone, web, chat } = all;
    const tablet = await world.device('ann', 'Tablet');
    phone.kill();
    await turns(all);
    await phone.restart();
    const { text } = await chatsOf(tablet.engine).showCode(null);
    const { request } = await chatsOf(phone.engine).readCode({ text });
    await chatsOf(phone.engine).connect({ request });
    await world.pass(60);
    expect(await listOf(web)).toContain(tablet.id);
    await tablet.write(chat, 'three');
    await world.pass(60);
    expect(await phone.reads(chat)).toContain('me: three');
  });

  it('does not keep a device from being let in, when this one made two for one version', async () => {
    const all = await two();
    const { phone, web, chat } = all;
    const { id } = phone;
    const tablet = await world.device('ann', 'Tablet');
    const copy = world.office.copies.current(phone.account);
    if (copy === null) throw new Error('there is no copy');
    copy.isDue = true;
    // The first one arrives, and this device never hears of it: the next one goes with the change of the list.
    let hasTurned = false;
    world.office.fault = (route, device) => {
      if (device !== id || !route.includes('/chat-copy')) return null;
      if (route !== 'POST /chat-copy') return hasTurned ? 'lost' : null;
      if (hasTurned) return 'lost';
      hasTurned = true;
      return 'unanswered';
    };
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    expect(hasTurned).toBe(true);
    phone.kill();
    world.office.fault = () => null;
    await phone.restart();
    const { text } = await chatsOf(tablet.engine).showCode(null);
    const { request } = await chatsOf(phone.engine).readCode({ text });
    await chatsOf(phone.engine).connect({ request });
    await world.pass(60);
    await tablet.write(chat, 'three');
    await world.pass(60);
    expect(await phone.reads(chat)).toContain('me: three');
  });

  it('is asked for a few times only, and nothing of it stays', async () => {
    const { phone, web } = await two();
    const tablet = await world.device('ann', 'Tablet');
    const { id } = phone;
    world.office.fault = (route, device) =>
      device === id && route === 'POST /chat-devices/pairings/{id}'
        ? new ServerRefusal(400, 'copy_invalid')
        : null;
    const { text } = await chatsOf(tablet.engine).showCode(null);
    const { request } = await chatsOf(phone.engine).readCode({ text });
    world.office.asked();
    const connects = chatsOf(phone.engine).connect({ request });
    await expect(connects).rejects.toMatchObject({ code: 'refused' });
    const asked = world.office.asked(phone.account).filter((route) => route.includes('pairings'));
    expect(asked.length).toBeLessThanOrEqual(CLIENT_PACE.triesInARow);
    world.office.fault = () => null;
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    expect(await listOf(phone)).toEqual([phone.id]);
  });

  it('does not stop the list for good when a passkey was on its way', async () => {
    const all = await two();
    const { phone, web } = all;
    const { id } = phone;
    world.office.fault = (route, device) =>
      device === id && route === 'POST /chat-devices/entries' ? 'lost' : null;
    await expect(phone.engine.places.addPasskey(phone.touch(2))).rejects.toThrow();
    phone.kill();
    world.office.fault = () => null;
    await turns(all);
    await phone.restart();
    await world.pass(600);
    const { opens } = await phone.engine.places.addPasskey(phone.touch(2));
    expect(opens).toBe(true);
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    expect(await listOf(phone)).toEqual([phone.id]);
  });

  it.each([false, true])(
    'takes a device off without a word of the person, also behind such a passkey (asked before: %s)',
    async (isAskedBefore) => {
      const all = await two();
      const { phone, web } = all;
      const { id } = phone;
      world.office.fault = (route, device) =>
        device === id && route === 'POST /chat-devices/entries' ? 'lost' : null;
      await expect(phone.engine.places.addPasskey(phone.touch(2))).rejects.toThrow();
      const takesOff = () => chatsOf(phone.engine).removeDevice({ device: web.id });
      // Her wish stands while nobody answers.
      if (isAskedBefore) await expect(takesOff()).rejects.toThrow();
      phone.kill();
      world.office.fault = () => null;
      await turns(all);
      await phone.restart();
      if (!isAskedBefore) await takesOff();
      await world.pass(600);
      expect(await listOf(phone)).toEqual([id]);
    },
  );
});
