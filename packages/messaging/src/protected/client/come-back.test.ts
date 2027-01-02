import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { CLIENT_PACE } from './pace.ts';

// Every device is gone, and a passkey brings this person back in a new browser: on the same list, with the
// people they knew and all that was written.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function talk(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(60);
  return { ann, ben, chat };
}
const isIn = async (device: Device): Promise<boolean> =>
  (await chatsOf(device.engine).device(null)).state === 'active';
const back = async (gone: Uuid | null = null): Promise<Device> => {
  const fresh = await world.device('ann', 'New browser');
  await fresh.engine.places.comeBack(fresh.touch(1), gone);
  return fresh;
};

describe('somebody who comes back with a passkey', () => {
  it('has the people and all the texts, and goes on in the same chat', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    const fresh = await back();
    expect(await isIn(fresh)).toBe(true);
    await world.pass(5);
    expect(await fresh.reads(chat)).toEqual(['me: one', 'other: two']);
    await ben.write(chat, 'three');
    await world.pass(60);
    await fresh.write(chat, 'four');
    await world.pass(60);
    expect(await fresh.reads(chat)).toEqual(['me: one', 'other: two', 'other: three', 'me: four']);
    expect((await ben.reads(chat)).filter((line) => !line.startsWith('('))).toEqual([
      'other: one',
      'me: two',
      'me: three',
      'other: four',
    ]);
    // Nobody is somebody else to anybody: it is the same list.
    expect((await ben.lines(chat)).map(({ type }) => type)).not.toContain('new_keys');
    expect((await fresh.lines(chat)).map(({ type }) => type)).not.toContain('new_keys');
  });

  it('is told when the other one is somebody else meanwhile, although this browser never met them', async () => {
    const { ann, ben, chat } = await talk();
    const { id: phone } = ann;
    ann.kill();
    ben.kill();
    const other = await world.device('ben', 'New phone');
    await other.engine.startFresh();
    // In the place of her phone: while that one is on the list and in the chat, nothing begins without it.
    const fresh = await back(phone);
    await fresh.write(chat, 'three');
    await world.pass(600);
    expect((await fresh.lines(chat)).map(({ type }) => type)).toContain('new_keys');
  });

  it('is asked once more by a stranger they had not answered, and has not said yes', async () => {
    const { ann } = await talk();
    const eve = await world.device('eve');
    const asks = await eve.engine.begin(ann.account);
    await eve.write(asks, 'buy this');
    await world.pass(120);
    ann.kill();
    const fresh = await back();
    await world.pass(120);
    const chats = await chatsOf(fresh.engine).list(null);
    expect(chats.map(({ isRequest }) => isRequest).toSorted()).toEqual([false, true]);
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])(
    'may delete a conversation before its texts are there, and it stays deleted (the chat was lost: %s, his application is open: %s)',
    async (isLost, isOpen) => {
      const { ann, ben, chat } = await talk();
      // What is of today goes again under its own id when a chat is lost.
      await world.pass(2 * 86_400);
      ann.kill();
      if (!isOpen) ben.kill();
      world.office.fault = (route) => (route === 'GET /chat-copy/pieces' ? 'lost' : null);
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
      let answered = 0;
      // The people and the chats come, and the texts do not.
      world.office.fault = (route) =>
        route === 'GET /chat-copy/pieces' && answered++ > 0 ? 'lost' : null;
      await fresh.engine.sync();
      await world.settled();
      // His device hears at once that she is back, and sends once more what she has not answered. The copy brings
      // neither that text nor the first one.
      expect(await fresh.reads(chat)).toEqual(isOpen ? ['other: two'] : []);
      await fresh.engine.deleteChat(fresh.shown(chat));
      expect(await fresh.reads(chat)).toEqual([]);
      if (!isOpen) await ben.restart();
      if (isLost) {
        // The chat that follows it knows as well that it was deleted.
        world.office.chats.delete(chat);
        await fresh.write(chat, 'from now on');
        await world.pass(60);
      }
      world.office.fault = () => null;
      await world.pass(3_600);
      // No text comes back. When his application was closed, what he sent once more came after she had deleted the
      // conversation: it is not shown, but he had written in the chat that was lost, and a line says that it began anew.
      const mine = isLost ? [...(isOpen ? [] : ['(restarted)']), 'me: from now on'] : [];
      expect(await fresh.reads(chat)).toEqual(mine);
      await ben.write(chat, 'three');
      await world.pass(600);
      expect(await fresh.reads(chat)).toEqual([...mine, 'other: three']);
    },
  );

  it.each([true, false])(
    'may delete it before the server has named it (was read: %s)',
    async (isRead) => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ben.engine.begin(ann.account);
      await ben.write(chat, 'one');
      await world.pass(60);
      await chatsOf(ann.engine).accept({ chat: ann.shown(chat) });
      if (isRead) await ann.write(chat, 'two');
      await world.pass(60);
      await ann.engine.places.addPasskey(ann.touch(1));
      await world.pass(60);
      ann.kill();
      let answered = 0;
      world.office.fault = (route) =>
        route === 'GET /chat-queues' || (route === 'GET /chat-copy/pieces' && answered++ > 0)
          ? 'lost'
          : null;
      const fresh = await world.device('ann', 'New browser');
      await fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
      await world.settled();
      expect(await chatsOf(fresh.engine).list(null)).toHaveLength(1);
      await fresh.engine.deleteChat(fresh.shown(chat));
      world.office.fault = () => null;
      await world.pass(3_600);
      expect(await fresh.reads(chat)).toEqual([]);
      await ben.write(chat, 'three');
      await world.pass(600);
      expect(await fresh.reads(chat)).toEqual(['other: three']);
    },
  );

  it('takes the place of the device that was away the longest when the list is full', async () => {
    const { ann, ben, chat } = await talk();
    const others: Device[] = [];
    for (const name of ['2', '3', '4', '5']) {
      const next = await world.device('ann', name);
      const { text } = await chatsOf(next.engine).showCode(null);
      const { request } = await chatsOf(ann.engine).readCode({ text });
      await chatsOf(ann.engine).connect({ request });
      await world.pass(600);
      others.push(next);
    }
    const before = (await chatsOf(ann.engine).devices(null)).length;
    for (const one of [...others, ann]) one.kill();
    const fresh = await back();
    expect(await isIn(fresh)).toBe(true);
    expect(await chatsOf(fresh.engine).devices(null)).toHaveLength(before);
    await world.pass(60);
    await ben.write(chat, 'three');
    await world.pass(60);
    expect(await fresh.reads(chat)).toEqual(['me: one', 'other: two', 'other: three']);
  });
});

describe('somebody who comes back beside a device that is still there', () => {
  const words = async (who: Device, chat: Uuid): Promise<string[]> =>
    (await who.reads(chat)).filter((line) => !line.startsWith('('));

  it('is let in by it, and both write, read and delete together', async () => {
    const { ann, ben, chat } = await talk();
    const fresh = await back();
    await world.pass(120);
    await fresh.write(chat, 'three');
    await world.pass(120);
    expect(await words(ben, chat)).toEqual(['other: one', 'me: two', 'other: three']);
    expect(await words(ann, chat)).toEqual(['me: one', 'other: two', 'me: three']);
    await ann.write(chat, 'four');
    await world.pass(120);
    const all = ['me: one', 'other: two', 'me: three', 'me: four'];
    expect(await words(fresh, chat)).toEqual(all);
    const names = (await chatsOf(ann.engine).devices(null)).map(({ name }) => name);
    expect(names).toEqual(['iPhone', 'New browser']);
    expect((await chatsOf(fresh.engine).devices(null)).map(({ name }) => name)).toEqual(names);
    await fresh.engine.deleteChat(fresh.shown(chat));
    await world.pass(120);
    expect(await words(ann, chat)).toEqual([]);
  });

  it('is let in once the other one is opened again', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    // His application would let her in, if it were open.
    ben.kill();
    const fresh = await back();
    await fresh.write(chat, 'three');
    // After a minute it would wait no longer: alone.test.ts.
    await world.pass(CLIENT_PACE.leftAloneSeconds - 20);
    expect(await words(fresh, chat)).toEqual(['me: one', 'other: two', 'me: three ...']);
    await ann.restart();
    await world.pass(600);
    await ben.restart();
    await world.pass(60);
    expect(await words(ben, chat)).toEqual(['other: one', 'me: two', 'other: three']);
    expect(await words(ann, chat)).toEqual(['me: one', 'other: two', 'me: three']);
  });

  it.each([false, true])('takes the lost one off, and writes (opened anew: %s)', async (isAnew) => {
    const { ann, ben, chat } = await talk();
    const { id: lost } = ann;
    ann.kill();
    const fresh = await back();
    await world.pass(60);
    if (isAnew) await fresh.restart();
    await fresh.engine.places.checkPasskey(fresh.touch(1));
    await chatsOf(fresh.engine).removeDevice({ device: lost });
    await world.pass(60);
    expect((await chatsOf(fresh.engine).devices(null)).map(({ device }) => device)).toEqual([
      fresh.id,
    ]);
    await fresh.write(chat, 'three');
    await world.pass(120);
    expect(await words(ben, chat)).toEqual(['other: one', 'me: two', 'other: three']);
  });
});

describe('a way back that is broken off', () => {
  it.each(['lost', 'unanswered'] as const)('has one entry when a request is %s', async (what) => {
    for (let at = 0; at < 14; at += 1) {
      world = new World();
      const { ann, ben, chat } = await talk();
      ann.kill();
      const fresh = await world.device('ann', 'New browser');
      let left = at;
      world.office.fault = (_, device) => (device !== ben.id && left-- === 0 ? what : null);
      await fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
      world.office.fault = () => null;
      if (!(await isIn(fresh))) {
        await fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
      }
      await world.pass(900);
      expect([at, await isIn(fresh)]).toEqual([at, true]);
      await ben.write(chat, 'three');
      await world.pass(300);
      expect([at, await fresh.reads(chat)]).toEqual([
        at,
        ['me: one', 'other: two', 'other: three'],
      ]);
      expect(await chatsOf(fresh.engine).devices(null)).toHaveLength(2);
    }
  });
  it('goes on when the page is closed at any moment', async () => {
    for (let at = 1; at < 60; at += 3) {
      world = new World();
      const { ann, ben, chat } = await talk();
      ann.kill();
      const fresh = await world.device('ann', 'New browser');
      fresh.diesAt = fresh.moments + at;
      void fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
      await world.settled();
      fresh.diesAt = Infinity;
      if (fresh.isOver) await fresh.restart();
      await world.settled();
      if (!(await isIn(fresh))) {
        await fresh.engine.places.comeBack(fresh.touch(1), null);
      }
      await world.pass(900);
      await ben.write(chat, 'three');
      await world.pass(300);
      expect([at, await fresh.reads(chat)]).toEqual([
        at,
        ['me: one', 'other: two', 'other: three'],
      ]);
      expect(await chatsOf(fresh.engine).devices(null)).toHaveLength(2);
    }
  });
});

describe('a browser that is taken off after it wrote the copy', () => {
  it.each([0, 1, 2])('leaves a copy that goes on (looks lost before: %i)', async (lost) => {
    const { ann, ben, chat } = await talk();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(3_600);
    // The browser writes the copy, and the phone has seen that.
    ann.kill();
    await ben.write(chat, 'between');
    await world.pass(3_600);
    await ann.restart();
    await ann.engine.places.seeCopy();
    await world.pass(60);
    // Then the browser alone is open, and writes more than once.
    ann.kill();
    for (const body of ['three', 'four', 'five']) {
      await ben.write(chat, body);
      await world.pass(3_600);
    }
    const { id } = web;
    web.kill();
    let looks = 0;
    const fault = (route: string, device: string) =>
      device === ann.id && route === 'GET /chat-copy' && (looks += 1) <= lost ? 'lost' : null;
    await ann.restart();
    world.office.fault = (route, device) => fault(route, device);
    await chatsOf(ann.engine).removeDevice({ device: id });
    world.office.fault = () => null;
    expect(looks).toBeGreaterThan(lost);
    await ben.write(chat, 'six');
    await world.pass(6 * 3_600);
    const all = await ann.reads(chat);
    expect(all).toContain('other: six');
    ann.kill();
    const envelopes = world.office.chats.get(chat)?.envelopes ?? [];
    envelopes.splice(0);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(600);
    expect(await fresh.reads(chat)).toEqual(all);
  });
});
