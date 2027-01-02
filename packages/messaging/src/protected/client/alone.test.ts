import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// Ann comes back with her passkey in a browser, and her phone is not lost: it stands on her list and sleeps. Nobody
// lets the browser into the chat. What she writes there arrives all the same, and the phone goes on when it wakes.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

type Three = { ann: Device; ben: Device; chat: Uuid };
async function talk(): Promise<Three> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(600);
  return { ann, ben, chat };
}
async function comesBack(name = 'New browser'): Promise<Device> {
  const fresh = await world.device('ann', name);
  await fresh.engine.places.comeBack(fresh.touch(1), null);
  await world.pass(60);
  return fresh;
}
/** Everything on a screen but the texts of before, and the line that the chat was begun anew. */
const since = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat))
    .filter(
      (line) => !['me: one', 'other: one', 'me: two', 'other: two', '(restarted)'].includes(line),
    )
    .map((line) => line.replace(/^(me|other): /u, ''));
const restarts = async (who: Device, chat: Uuid): Promise<number> =>
  (await who.reads(chat)).filter((line) => line === '(restarted)').length;

describe('a browser that came back beside a phone that sleeps', () => {
  it('sends with his application closed, is closed itself, and he reads it', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    ben.kill();
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(50);
    expect((await fresh.engine.kept.outgoing(chat)).length).toBe(1);
    await world.pass(60);
    expect((await fresh.engine.kept.outgoing(chat)).length).toBe(0);
    fresh.kill();
    await world.pass(600);
    await ben.restart();
    await world.pass(5);
    expect(await since(ben, chat)).toEqual(['from the browser']);
    await ben.write(chat, 'he answers');
    await world.pass(60);
    await ann.restart();
    await world.pass(60);
    await ann.write(chat, 'the phone is awake');
    await world.pass(60);
    await fresh.restart();
    await world.pass(60);
    for (const who of [ann, ben, fresh]) {
      expect(await since(who, chat)).toEqual([
        'from the browser',
        'he answers',
        'the phone is awake',
      ]);
    }
  });

  it('begins nothing anew when the phone is awake', async () => {
    const { ann, ben, chat } = await talk();
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(600);
    for (const who of [ann, ben, fresh]) {
      expect(await since(who, chat)).toEqual(['from the browser']);
      expect(await restarts(who, chat)).toBe(0);
    }
  });

  it('begins nothing anew while she has nothing to send', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    ben.kill();
    const fresh = await comesBack();
    world.office.asked(fresh.account);
    await world.pass(3_600);
    expect(world.office.asked(fresh.account)).not.toContain('POST /protected-chats');
    expect(await restarts(fresh, chat)).toBe(0);
  });

  it('waits as long when she opens it again before the minute is over', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    ben.kill();
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(40);
    fresh.kill();
    await world.pass(3_600);
    await fresh.restart();
    await world.pass(10);
    expect((await fresh.engine.kept.outgoing(chat)).length).toBe(0);
  });

  it('is two browsers, and both begin at once', async () => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    ben.kill();
    const [one, two] = [await comesBack(), await comesBack('Other browser')];
    await Promise.all([one.write(chat, 'of one'), two.write(chat, 'of two')]);
    await world.pass(900);
    await ben.restart();
    await ann.restart();
    await world.pass(3_600);
    for (const who of [ann, ben, one, two])
      expect((await since(who, chat)).sort()).toEqual(['of one', 'of two']);
  });

  it('finds texts on the phone that waited as well', async () => {
    const { ann, ben, chat } = await talk();
    const { id } = ann;
    world.office.fault = (_route, device) => (device === id ? 'lost' : null);
    await ann.write(chat, 'waited on the phone');
    await world.pass(30);
    ann.kill();
    ben.kill();
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(900);
    world.office.fault = () => null;
    await ann.restart();
    await ben.restart();
    await world.pass(3_600);
    for (const who of [ann, ben, fresh])
      expect(await since(who, chat)).toEqual(['from the browser', 'waited on the phone']);
  });

  it.each([30, 58, 59, 60, 61, 65])(
    'meets a text of his that is on its way, %i seconds after hers',
    async (after) => {
      const { ann, ben, chat } = await talk();
      ann.kill();
      const { id } = ben;
      let isApart = true;
      world.office.fault = (route, device) =>
        isApart && device === id && route !== 'POST /chat-queues/{id}/texts' ? 'lost' : null;
      const fresh = await comesBack();
      await fresh.write(chat, 'of hers');
      await world.pass(after);
      await ben.write(chat, 'of his').catch(() => undefined);
      await world.pass(900);
      isApart = false;
      await world.pass(3_600);
      await ben.engine.look();
      await world.pass(600);
      await ann.restart();
      await world.pass(600);
      for (const who of [ann, ben, fresh])
        expect((await since(who, chat)).sort()).toEqual(['of hers', 'of his']);
    },
  );

  it('begins anew once in half a day, when a server hides what the phone did', async () => {
    const { ann, ben, chat } = await talk();
    const { id } = ann;
    world.office.fault = (route, device) =>
      device === id && route === 'POST /chat-queues/{id}/changes' ? 'lost' : null;
    ben.kill();
    const fresh = await comesBack();
    const sent = Array.from({ length: 12 }, (_, at) => `text ${String(at)}`);
    for (const body of sent) {
      await fresh.write(chat, body);
      await world.pass(3_600);
    }
    world.office.fault = () => null;
    await ben.restart();
    await world.pass(3_600);
    for (const who of [ann, ben, fresh]) expect(await since(who, chat)).toEqual(sent);
    expect(await restarts(fresh, chat)).toBe(1);
  });

  it.each([7, 29, 100])('finds a phone that has slept for %i days', async (days) => {
    const { ann, ben, chat } = await talk();
    ann.kill();
    ben.kill();
    await world.pass(days * 86_400);
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(900);
    await ben.restart();
    await world.pass(600);
    await ann.restart();
    await world.pass(3_600);
    for (const who of [ben, ann]) expect(await since(who, chat)).toEqual(['from the browser']);
  });

  it('had asked him, and he has not answered yet', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'may I');
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(600);
    ann.kill();
    ben.kill();
    const fresh = await comesBack();
    await fresh.write(chat, 'from the browser');
    await world.pass(900);
    await ben.restart();
    await world.pass(60);
    const asks = (await chatsOf(ben.engine).list(null)).filter(
      ({ other }) => other === ann.account,
    );
    expect(asks.map(({ isRequest }) => isRequest)).toEqual([true]);
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await ben.write(chat, 'you may');
    await world.pass(3_600);
    await ann.restart();
    await world.pass(600);
    for (const who of [ann, ben, fresh]) expect((await since(who, chat)).at(-1)).toBe('you may');
    expect(await since(ben, chat)).toContain('from the browser');
  });
});
