import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { askedEngine, chatsOf, chatsThrough } from './chats.ts';
import type { ProtectedChats } from './chats.ts';
import { oneOfMany } from './one-of-many.ts';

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
  expect(await phone.engine.places.addPasskey(phone.touch(1))).toMatchObject({ opens: true });
  await world.pass(60);
  const web = await world.device('ann', 'Browser');
  await web.engine.places.comeBack(web.touch(1), null);
  await world.pass(60);
  return { phone, web };
}
const devicesOf = async (who: Device): Promise<Uuid[]> =>
  (await chatsOf(who.engine).devices(null)).map(({ device }) => device);
const passkeysOf = async (who: Device): Promise<Uuid[]> =>
  (await who.engine.places.copy()).recovery.passkeys.map(({ device }) => device);
const needsTouch = { code: 'passkey_needed' };

describe('the touch of a passkey', () => {
  it('lets a new device add another one, and only one', async () => {
    const { web } = await two();
    await expect(web.engine.places.addPasskey(web.touch(2))).rejects.toMatchObject(needsTouch);
    const [first] = await passkeysOf(web);
    expect(await web.engine.places.checkPasskey(web.touch(1))).toEqual({
      passkey: first,
      opens: true,
    });
    expect(await web.engine.places.addPasskey(web.touch(2))).toMatchObject({ opens: true });
    await world.pass(60);
    expect(await passkeysOf(web)).toHaveLength(2);
    await expect(web.engine.places.addPasskey(web.touch(3))).rejects.toMatchObject(needsTouch);
  });

  it('lets a new device take off one that was there first', async () => {
    const { phone, web } = await two();
    const chats = chatsOf(web.engine);
    await expect(chats.removeDevice({ device: phone.id })).rejects.toMatchObject(needsTouch);
    // Nothing waits for it, and nothing says that it is on its way.
    expect((await chats.devices(null)).map(({ isLeaving }) => isLeaving)).toEqual([false, false]);
    await web.engine.places.checkPasskey(web.touch(1));
    await chats.removeDevice({ device: phone.id });
    await world.pass(60);
    expect(await devicesOf(web)).toEqual([web.id]);
    expect((await web.engine.places.copy()).recovery.state).toBe('ready');
  });

  it('takes a passkey off the list, also the very one that was touched', async () => {
    const { phone } = await two();
    // After the hour in which only the one that came back changes the list.
    await world.pass(3_600);
    expect(await phone.engine.places.addPasskey(phone.touch(2))).toMatchObject({ opens: true });
    await world.pass(60);
    const [first = '', second = ''] = await passkeysOf(phone);
    await expect(phone.engine.places.removePasskey(first)).rejects.toMatchObject(needsTouch);
    await phone.engine.places.checkPasskey(phone.touch(2));
    await phone.engine.places.removePasskey(first);
    await world.pass(60);
    expect(await passkeysOf(phone)).toEqual([second]);
    expect((await phone.engine.places.copy()).recovery.state).toBe('ready');
    // It brings nobody back any more, and the other one does.
    const late = await world.device('ann', 'Old passkey');
    await expect(late.engine.places.comeBack(late.touch(1), null)).rejects.toThrow();
    const back = await world.device('ann', 'New browser');
    await back.engine.places.comeBack(back.touch(2), null);
    await world.pass(60);
    await phone.engine.places.checkPasskey(phone.touch(2));
    await phone.engine.places.removePasskey(second);
    await world.pass(600);
    expect((await phone.engine.places.copy()).recovery).toMatchObject({
      state: 'off',
      passkeys: [],
    });
  });

  it('stands for two minutes, and not for a page that was opened anew', async () => {
    const { phone, web } = await two();
    await web.engine.places.checkPasskey(web.touch(1));
    await world.pass(121);
    const remove = () => chatsOf(web.engine).removeDevice({ device: phone.id });
    await expect(remove()).rejects.toMatchObject(needsTouch);
    await web.engine.places.checkPasskey(web.touch(1));
    web.kill();
    await web.restart();
    await expect(remove()).rejects.toMatchObject(needsTouch);
  });

  it('of a passkey that is on no list says so', async () => {
    const { phone } = await two();
    const none = { passkey: null, opens: false };
    expect(await phone.engine.places.checkPasskey(phone.touch(7))).toEqual(none);
  });

  it('keeps nobody from what the device may do alone, whatever the server gives for it', async () => {
    const { phone, web } = await two();
    // After the hour in which only the one that came back changes the list.
    await world.pass(3_600);
    for (const row of world.office.copies.passkeysOf(phone.account)) row.sealed = 'AAAA';
    await phone.engine.places.checkPasskey(phone.touch(1));
    await chatsOf(phone.engine).removeDevice({ device: web.id });
    await world.pass(60);
    expect(await devicesOf(phone)).toEqual([phone.id]);
  });

  it('says later what nobody knew when the passkey was added', async () => {
    const ann = await world.device('ann');
    world.office.fault = (route) => (route === 'GET /chat-copy' ? 'lost' : null);
    await expect(ann.engine.places.addPasskey(ann.touch(1))).rejects.toThrow();
    expect((await ann.engine.places.copy()).recovery.state).toBe('unfinished');
    world.office.fault = () => null;
    expect(await ann.engine.places.checkPasskey(ann.touch(1))).toMatchObject({ opens: true });
    await world.pass(60);
    expect((await ann.engine.places.copy()).recovery.state).toBe('ready');
  });
});

describe('the questions about passkeys', () => {
  /** A page that runs the chats of a device, and another one beside it. */
  function pagesOf(device: Device): { asks: ProtectedChats; close: () => Promise<void> } {
    let count = 0;
    const pages = [0, 1].map(() =>
      oneOfMany({
        host: {
          locks: navigator.locks,
          openChannel: (name) => new BroadcastChannel(name),
          newId: () => `${device.id} ${String((count += 1))} ${String(Math.random())}`,
          later: () => () => undefined,
        },
        name: `chats ${device.id}`,
        open: () =>
          Promise.resolve({ ...askedEngine(device.engine), close: () => Promise.resolve() }),
        onNews: () => undefined,
      }),
    );
    const [, second] = pages;
    if (second === undefined) throw new Error('There is no second page.');
    return {
      asks: chatsThrough(second),
      close: async () => {
        for (const page of pages) await page.close();
      },
    };
  }

  it('are answered to another page, and leave nothing of the secret there', async () => {
    const ann = await world.device('ann');
    const { asks, close } = pagesOf(ann);
    const secret = ann.touch(1);
    const { passkey, opens } = await asks.addPasskey({ secret });
    expect([opens, secret]).toMatchObject([true, { output: new Uint8Array(32) }]);
    await world.pass(60);
    expect(await asks.copy(null)).toMatchObject({
      ...{ state: 'ready', needsTouch: false, isComing: false, isBehind: false, closed: 0 },
      passkeys: [{ device: passkey, addedBy: ann.id, isChecked: true, isLeaving: false }],
    });
    await close();
    const web = await world.device('ann', 'Browser');
    const other = pagesOf(web);
    expect(await other.asks.comeBack({ secret: web.touch(1), gone: null })).toEqual({ passkey });
    await world.pass(60);
    const { returned } = await other.asks.device(null);
    expect(returned).toEqual({ until: expect.any(Number) as number, passkey });
    expect((await other.asks.copy(null)).needsTouch).toBe(true);
    const places = await other.asks.devices(null);
    expect(places.map(({ addedBy }) => addedBy)).toEqual([ann.id, passkey]);
    await other.asks.settleReturn(null);
    expect((await other.asks.device(null)).returned).toBeNull();
    await expect(other.asks.removePasskey({ passkey: passkey ?? '' })).rejects.toMatchObject(
      needsTouch,
    );
    await other.close();
  });

  it('say what has changed: the devices, or the copy', async () => {
    const ann = await world.device('ann');
    await world.pass(60);
    const kinds = (who: Device) => who.news.splice(0).map(({ type }) => type);
    kinds(ann);
    await ann.engine.look();
    expect(kinds(ann)).not.toContain('devices');
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    expect(kinds(ann)).toEqual(expect.arrayContaining(['devices', 'copy']));
    const web = await world.device('ann', 'Browser');
    await web.engine.places.comeBack(web.touch(1), null);
    await world.pass(60);
    expect(kinds(ann)).toContain('devices');
    kinds(web);
    await web.engine.places.settleReturn();
    expect(kinds(web)).toEqual(['devices']);
  });

  it('look at the copy once more when the person wants it', async () => {
    const ann = await world.device('ann');
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    world.office.asked();
    await chatsOf(ann.engine).seeCopy(null);
    expect(world.office.asked()).toContain('GET /chat-copy');
  });
});
