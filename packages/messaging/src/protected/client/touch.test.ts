import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// A device that is new on the list takes off none that was there first, and adds no passkey: that takes the
// touch of one that is on the list. The person touches it, and presses again.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** Ann has a phone with a passkey, and a browser that came back with it beside the phone. */
async function two(): Promise<{ phone: Device; web: Device }> {
  const phone = await world.device('ann');
  const ben = await world.device('ben');
  const chat = await phone.engine.begin(ben.account);
  await phone.write(chat, 'one');
  await world.pass(60);
  expect(await phone.engine.addPasskey(phone.touch(1))).toBe(true);
  await world.pass(60);
  const web = await world.device('ann', 'Browser');
  await web.engine.comeBack(web.touch(1), null);
  await world.pass(60);
  return { phone, web };
}
const devicesOf = async (who: Device): Promise<Uuid[]> =>
  (await chatsOf(who.engine).devices(null)).map(({ device }) => device);
const passkeysOf = async (who: Device): Promise<Uuid[]> =>
  (await who.engine.copy()).recovery.passkeys.map(({ device }) => device);
const needsTouch = { code: 'passkey_needed' };

describe('the touch of a passkey', () => {
  it('lets a new device add another one, and only one', async () => {
    const { web } = await two();
    await expect(web.engine.addPasskey(web.touch(2))).rejects.toMatchObject(needsTouch);
    const [first] = await passkeysOf(web);
    expect(await web.engine.checkPasskey(web.touch(1))).toEqual({ passkey: first, opens: true });
    expect(await web.engine.addPasskey(web.touch(2))).toBe(true);
    await world.pass(60);
    expect(await passkeysOf(web)).toHaveLength(2);
    await expect(web.engine.addPasskey(web.touch(3))).rejects.toMatchObject(needsTouch);
  });

  it('lets a new device take off one that was there first', async () => {
    const { phone, web } = await two();
    const chats = chatsOf(web.engine);
    await expect(chats.removeDevice({ device: phone.id })).rejects.toMatchObject(needsTouch);
    // Nothing waits for it, and nothing says that it is on its way.
    expect((await chats.devices(null)).map(({ isLeaving }) => isLeaving)).toEqual([false, false]);
    await web.engine.checkPasskey(web.touch(1));
    await chats.removeDevice({ device: phone.id });
    await world.pass(60);
    expect(await devicesOf(web)).toEqual([web.id]);
    expect((await web.engine.copy()).recovery.state).toBe('ready');
  });

  it('takes a passkey off the list, also the very one that was touched', async () => {
    const { phone } = await two();
    expect(await phone.engine.addPasskey(phone.touch(2))).toBe(true);
    await world.pass(60);
    const [first = '', second = ''] = await passkeysOf(phone);
    await expect(phone.engine.removePasskey(first)).rejects.toMatchObject(needsTouch);
    await phone.engine.checkPasskey(phone.touch(2));
    await phone.engine.removePasskey(first);
    await world.pass(60);
    expect(await passkeysOf(phone)).toEqual([second]);
    expect((await phone.engine.copy()).recovery.state).toBe('ready');
    // It brings nobody back any more, and the other one does.
    const late = await world.device('ann', 'Old passkey');
    await expect(late.engine.comeBack(late.touch(1), null)).rejects.toThrow();
    const back = await world.device('ann', 'New browser');
    await back.engine.comeBack(back.touch(2), null);
    await world.pass(60);
    await phone.engine.checkPasskey(phone.touch(2));
    await phone.engine.removePasskey(second);
    await world.pass(600);
    expect((await phone.engine.copy()).recovery).toMatchObject({ state: 'off', passkeys: [] });
  });

  it('stands for two minutes, and not for a page that was opened anew', async () => {
    const { phone, web } = await two();
    await web.engine.checkPasskey(web.touch(1));
    await world.pass(121);
    const remove = () => chatsOf(web.engine).removeDevice({ device: phone.id });
    await expect(remove()).rejects.toMatchObject(needsTouch);
    await web.engine.checkPasskey(web.touch(1));
    web.kill();
    await web.restart();
    await expect(remove()).rejects.toMatchObject(needsTouch);
  });

  it('of a passkey that is on no list says so', async () => {
    const { phone } = await two();
    const none = { passkey: null, opens: false };
    expect(await phone.engine.checkPasskey(phone.touch(7))).toEqual(none);
  });

  it('keeps nobody from what the device may do alone, whatever the server gives for it', async () => {
    const { phone, web } = await two();
    for (const row of world.office.copies.passkeysOf(phone.account)) row.sealed = 'AAAA';
    await phone.engine.checkPasskey(phone.touch(1));
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    await world.pass(60);
    expect(await devicesOf(phone)).toEqual([phone.id]);
  });

  it('says later what nobody knew when the passkey was added', async () => {
    const ann = await world.device('ann');
    world.office.fault = (route) => (route === 'GET /chat-copy' ? 'lost' : null);
    await expect(ann.engine.addPasskey(ann.touch(1))).rejects.toThrow();
    expect((await ann.engine.copy()).recovery.state).toBe('unfinished');
    world.office.fault = () => null;
    expect(await ann.engine.checkPasskey(ann.touch(1))).toMatchObject({ opens: true });
    await world.pass(60);
    expect((await ann.engine.copy()).recovery.state).toBe('ready');
  });
});
