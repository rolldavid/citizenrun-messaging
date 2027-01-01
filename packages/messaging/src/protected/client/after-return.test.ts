import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// For an hour after somebody came back with a passkey the server lets only that device change the list. To every
// other one it says so, and what this person pressed there goes by itself later.

const HOUR = 3_600;
const ENTRIES = 'POST /chat-devices/entries';
const RESET = 'POST /chat-devices/reset';
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** Until then the server says to these routes how long it is. */
function hourUntil(end: number, but: readonly Device[] = []): void {
  world.office.fault = (route, device) =>
    [ENTRIES, RESET].includes(route) &&
    world.office.now < end &&
    !but.some((one) => one.id === device)
      ? new ServerRefusal(429, 'wait_after_return', end - world.office.now)
      : null;
}
async function link(old: Device, name: string): Promise<Device> {
  const web = await world.device('ann', name);
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(old.engine).readCode({ text });
  await chatsOf(old.engine).connect({ request });
  await world.pass(60);
  return web;
}
const listOf = async (who: Device): Promise<string[]> =>
  (await chatsOf(who.engine).devices(null)).map(({ device }) => device);
const leavingOf = async (who: Device): Promise<string[]> =>
  (await chatsOf(who.engine).devices(null)).flatMap((one) => (one.isLeaving ? [one.device] : []));

describe('taking a device off in the hour after somebody came back', () => {
  it('says how long it is, asks no more, and goes by itself then', async () => {
    const ann = await world.device('ann');
    const web = await link(ann, 'Browser');
    const end = world.office.now + HOUR - 600;
    hourUntil(end);
    world.office.asked();
    await expect(chatsOf(ann.engine).removeDevice({ device: web.id })).rejects.toMatchObject({
      code: 'later',
      reason: 'wait_after_return',
    });
    await world.pass(60);
    expect(await leavingOf(ann)).toEqual([web.id]);
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({ changesFrom: end });
    // Neither a look nor a frame makes it ask again before.
    await chatsOf(ann.engine).sync(null);
    await world.pass(HOUR - 1_000);
    const asked = world.office.asked(ann.account).filter((route) => route === ENTRIES);
    expect(asked.length).toBeLessThanOrEqual(2);
    expect(await listOf(ann)).toEqual([ann.id, web.id]);

    await world.pass(400);
    expect(await listOf(ann)).toEqual([ann.id]);
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({ changesFrom: null });
  });

  it('is signed anew when the device that came back was there first', async () => {
    const ann = await world.device('ann');
    const [web, tablet] = [await link(ann, 'Browser'), await link(ann, 'Tablet')];
    await world.pass(8 * 24 * HOUR);
    for (const one of [web, tablet, ann]) await one.engine.sync();
    hourUntil(world.office.now + HOUR, [tablet]);
    await expect(chatsOf(ann.engine).removeDevice({ device: web.id })).rejects.toMatchObject({
      reason: 'wait_after_return',
    });
    // The number it was signed under goes to another entry.
    world.office.hasFrames = false;
    const other = await world.device('ann', 'Other');
    const { text } = await chatsOf(other.engine).showCode(null);
    const { request } = await chatsOf(tablet.engine).readCode({ text });
    await chatsOf(tablet.engine).connect({ request });
    world.office.hasFrames = true;
    await world.pass(HOUR + 60);
    expect(await listOf(ann)).toEqual([ann.id, tablet.id, other.id]);
    expect(await leavingOf(ann)).toEqual([]);
  });

  it('goes on after the application was closed, and is given up when the server says no', async () => {
    const ann = await world.device('ann');
    const web = await link(ann, 'Browser');
    hourUntil(world.office.now + HOUR);
    await expect(chatsOf(ann.engine).removeDevice({ device: web.id })).rejects.toMatchObject({
      reason: 'wait_after_return',
    });
    await ann.restart();
    expect(await leavingOf(ann)).toEqual([web.id]);
    world.office.fault = (route) =>
      route === ENTRIES ? new ServerRefusal(403, 'passkey_touch_required') : null;
    await world.pass(HOUR + 60);
    expect(await leavingOf(ann)).toEqual([]);
    world.office.fault = () => null;
    // The person presses once more.
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    expect(await listOf(ann)).toEqual([ann.id]);
  });
});

describe('a fresh start in the hour after somebody came back', () => {
  async function waits(): Promise<{ ann: Device; web: Device; end: number }> {
    const ann = await world.device('ann');
    const web = await world.device('ann', 'Browser');
    const end = world.office.now + HOUR - 600;
    hourUntil(end);
    await expect(chatsOf(web.engine).startFresh(null)).rejects.toMatchObject({
      code: 'later',
      reason: 'wait_after_return',
    });
    expect(await chatsOf(web.engine).device(null)).toMatchObject({ state: 'new', freshFrom: end });
    return { ann, web, end };
  }
  it('is kept, and asked for again by itself', async () => {
    const { ann, web } = await waits();
    world.office.asked();
    await web.restart();
    await chatsOf(web.engine).sync(null);
    await world.pass(HOUR - 700);
    expect(world.office.asked().filter((route) => route === RESET)).toEqual([]);
    await world.pass(200);
    expect(await chatsOf(web.engine).device(null)).toMatchObject({
      state: 'active',
      freshFrom: null,
    });
    expect(await listOf(web)).toEqual([web.id]);
    await ann.engine.sync();
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({ state: 'replaced' });
  });
  it('asks for a sign-in once the hour is over, and goes with the next press', async () => {
    const { web, end } = await waits();
    world.office.fault = (route) => {
      if (route !== RESET) return null;
      return world.office.now < end
        ? new ServerRefusal(429, 'wait_after_return', end - world.office.now)
        : new ServerRefusal(403, 'recent_sign_in_required');
    };
    await world.pass(HOUR);
    expect(await chatsOf(web.engine).device(null)).toMatchObject({
      state: 'new',
      freshFrom: null,
      wantsSignIn: true,
    });
    world.office.asked();
    await world.pass(HOUR);
    expect(world.office.asked().filter((route) => route === RESET)).toEqual([]);
    world.office.fault = () => null;
    await chatsOf(web.engine).startFresh(null);
    expect(await chatsOf(web.engine).device(null)).toMatchObject({
      state: 'active',
      wantsSignIn: false,
    });
  });
  it('is given up when the person connects the device instead', async () => {
    const { ann, web } = await waits();
    const { text } = await chatsOf(web.engine).showCode(null);
    world.office.fault = () => null;
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(2 * HOUR);
    expect(await listOf(ann)).toEqual([ann.id, web.id]);
    expect(await chatsOf(web.engine).device(null)).toMatchObject({
      state: 'active',
      freshFrom: null,
    });
  });
});
