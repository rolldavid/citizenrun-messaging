import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// "Remove private chats from this browser", and then "Cancel". The only browser of a person without a passkey:
// what goes from it is gone for good.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function only(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  return { ann, ben, chat };
}
const leave = (who: Device): Promise<string> =>
  chatsOf(who.engine)
    .leave({ withoutCopy: false })
    .then(
      () => 'left',
      (error: unknown) => (error as { code?: string }).code ?? 'failed',
    );
const stay = async (who: Device): Promise<boolean> =>
  (await chatsOf(who.engine).stay(null)).isLeaving;
const isLeaving = async (who: Device): Promise<boolean | undefined> =>
  (await chatsOf(who.engine).devices(null)).find(({ isThis }) => isThis)?.isLeaving;
const hasLeft = (who: Device): boolean => who.news.some(({ type }) => type === 'left');
const paused = (): ServerRefusal => new ServerRefusal(503, 'protected_paused', null);
const ENTRIES = 'POST /chat-devices/entries';

/** Long after it: both write, and nobody has lost anything. */
async function goesOn(ann: Device, ben: Device, chat: Uuid): Promise<void> {
  await ann.engine.look();
  await world.pass(2 * 3_600);
  expect(hasLeft(ann)).toBe(false);
  expect(await isLeaving(ann)).toBe(false);
  await ann.write(chat, 'three');
  await ben.write(chat, 'four');
  await world.pass(60);
  expect(await ann.reads(chat)).toEqual(['me: one', 'other: two', 'me: three', 'other: four']);
  expect(await ben.reads(chat)).toContain('other: three');
}

describe('a device that leaves without a connection', () => {
  it.each([
    ['nobody answers', () => 'lost' as const, 5],
    ['nobody answers, a minute after the text', () => 'lost' as const, 70],
    ['the chats are paused', paused, 5],
  ])('says first that the newest text is not in the copy: %s', async (_, fault, wait) => {
    const { ann, ben, chat } = await only();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(3_600);
    let isAway = false;
    world.office.fault = (route, device) =>
      device === ann.id && (isAway || route.startsWith('POST /chat-copy')) ? fault() : null;
    await ben.write(chat, 'the newest');
    await world.pass(wait);
    isAway = true;
    expect(await leave(ann)).toBe('copy_behind');
    expect(await isLeaving(ann)).toBe(false);
    world.office.fault = () => null;
    await world.pass(900);
    expect(hasLeft(ann)).toBe(false);
    // With a copy of everything it goes without a question.
    expect(await leave(ann)).toBe('left');
    const fresh = await world.device('ann', 'Later browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    expect(await fresh.reads(chat)).toContain('other: the newest');
  });

  it('waits for it when everything is in the copy', async () => {
    const { ann } = await only();
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(3_600);
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    expect(await leave(ann)).toBe('no_answer');
    expect(await isLeaving(ann)).toBe(true);
    world.office.fault = () => null;
    await world.pass(900);
    expect(hasLeft(ann)).toBe(true);
  });
});

describe('a wish to leave that is taken back', () => {
  it.each([
    ['nobody answers', () => 'lost' as const, false],
    ['the chats are paused', paused, false],
    ['nobody answers, and the page is loaded anew after it', () => 'lost' as const, true],
    ['the chats are paused, and the page is loaded anew after it', paused, true],
  ])('is gone: %s', async (_, fault, isReloaded) => {
    const { ann, ben, chat } = await only();
    world.office.fault = (_route, device) => (device === ann.id ? fault() : null);
    expect(await leave(ann)).not.toBe('left');
    expect(await isLeaving(ann)).toBe(true);
    expect(await stay(ann)).toBe(false);
    if (isReloaded) {
      ann.kill();
      await ann.open();
    }
    await world.pass(600);
    world.office.fault = () => null;
    await goesOn(ann, ben, chat);
  });

  it('is gone when the page was loaded anew before it', async () => {
    const { ann, ben, chat } = await only();
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    await leave(ann);
    ann.kill();
    await ann.open();
    expect(await stay(ann)).toBe(false);
    world.office.fault = () => null;
    await goesOn(ann, ben, chat);
  });

  it('is gone when the server takes the change of the list not now', async () => {
    const { ann, ben, chat } = await only();
    world.office.fault = (route) => (route === ENTRIES ? paused() : null);
    await leave(ann);
    expect(await stay(ann)).toBe(false);
    world.office.fault = () => null;
    await goesOn(ann, ben, chat);
    // The number of its list is free, and another change takes it.
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(60);
    expect((await chatsOf(ann.engine).copy(null)).passkeys).toHaveLength(1);
  });

  it('ends the press that still waits', async () => {
    const { ann, ben, chat } = await only();
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    const pressed = leave(ann);
    expect(await stay(ann)).toBe(false);
    expect(await pressed).toBe('stays');
    world.office.fault = () => null;
    await goesOn(ann, ben, chat);
  });

  it('says that it goes when the change may be at the server', async () => {
    const { ann } = await only();
    let isOut = false;
    world.office.fault = (route) => {
      if (isOut) return 'lost';
      isOut = route === ENTRIES;
      return isOut ? 'unanswered' : null;
    };
    await leave(ann);
    expect(await stay(ann)).toBe(true);
    expect(await isLeaving(ann)).toBe(true);
    world.office.fault = () => null;
    await world.pass(600);
    expect(hasLeft(ann)).toBe(true);
  });

  it('is asked again like the first time', async () => {
    const { ann } = await only();
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    await leave(ann);
    await stay(ann);
    world.office.fault = () => null;
    expect(await leave(ann)).toBe('left');
    expect(hasLeft(ann)).toBe(true);
  });

  it('is nothing where nobody wanted to leave', async () => {
    const { ann, ben, chat } = await only();
    expect(await stay(ann)).toBe(false);
    await goesOn(ann, ben, chat);
  });

  it('never ends between the two, wherever it is pressed', async () => {
    const ends = { stays: 0, leaves: 0 };
    for (let at = 0; at < 30; at += 1) {
      world = new World();
      const { ann } = await only();
      const pressed = leave(ann);
      for (let step = 0; step < at * 4; step += 1) await Promise.resolve();
      const goes = await stay(ann);
      await pressed;
      await world.pass(900);
      expect([at, hasLeft(ann)]).toEqual([at, goes]);
      ends[goes ? 'leaves' : 'stays'] += 1;
    }
    expect(ends.stays).toBeGreaterThan(0);
  });
});
