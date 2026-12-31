import { afterEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// The pauses of a chat on which the server fails grow, and end early when something says that it is worth
// another try. Nobody waits long for a text because of a fault that is over.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** The server fails on Ann's texts for some hours. One waits. */
async function waits(hours = 3): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await world.pass(60);
  world.office.fault = (route, device) =>
    device === ann.id && route.endsWith('/texts') ? 'lost' : null;
  await ann.write(chat, 'three');
  await world.pass(hours * 3_600);
  // Until its next pause has just begun.
  world.office.asked();
  while (texts(ann) === 0) await world.pass(10);
  return { ann, ben, chat };
}
const texts = (who: Device): number =>
  world.office.asked(who.account).filter((route) => route.endsWith('/texts')).length;
const heals = (): void => {
  world.office.fault = () => null;
};

describe('a pause of a chat with a text that waits', () => {
  it.each([
    ['five minutes in the first two hours', 0.5, 300],
    ['half an hour after them', 3, 1_800],
    ['two hours after a third of a day', 12, 7_200],
  ])('is never longer than %s', async (_name, hours, longest) => {
    const { ann, ben, chat } = await waits(hours);
    await world.pass(longest * 3);
    expect(texts(ann)).toBeGreaterThan(1);
    expect(texts(ann)).toBeLessThan(5);
    heals();
    await world.pass(longest);
    expect(await ben.reads(chat)).toContain('other: three');
  });

  it('costs few requests a day, also with several chats and after a restart', async () => {
    const { ann } = await waits(0.5);
    const routes = ['/texts', '/protected-chats'];
    world.office.fault = (route, device) =>
      device === ann.id && routes.some((one) => route.endsWith(one)) ? 'lost' : null;
    for (const name of ['cat', 'dan', 'eve']) {
      await ann.write(await ann.engine.begin((await world.device(name)).account), 'hello');
    }
    await world.pass(8 * 3_600);
    const waiting = [...ann.engine.kept.chats.values()].filter((one) => one.hasOutgoing);
    expect(waiting).toHaveLength(4);
    await ann.restart();
    await world.pass(3_600);
    world.office.asked();
    await world.pass(24 * 3_600);
    expect(world.office.asked(ann.account).length).toBeLessThan(150);
  });

  it.each([
    [
      'opens the chat',
      ({ ann, chat }) =>
        chatsOf(ann.engine).thread({ chat: ann.shown(chat), before: null, limit: 20 }),
    ],
    ['comes back to the application', ({ ann }) => chatsOf(ann.engine).sync(null)],
    ['writes there', ({ ann, chat }) => ann.write(chat, 'four')],
    ['hears from the other one', ({ ben, chat }) => ben.write(chat, 'are you there?')],
  ] satisfies [string, (all: { ann: Device; ben: Device; chat: Uuid }) => Promise<unknown>][])(
    'ends when the person %s',
    async (_name, happens) => {
      const all = await waits();
      heals();
      await world.pass(5);
      expect(await all.ben.reads(all.chat)).not.toContain('other: three');
      await happens(all);
      await world.pass(5);
      expect(await all.ben.reads(all.chat)).toContain('other: three');
    },
  );

  it('ends when the devices of the other one change', async () => {
    const { ann, ben, chat } = await waits();
    heals();
    const web = await world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await ann.engine.sync();
    await world.pass(5);
    expect(await ben.reads(chat)).toContain('other: three');
  });

  it('does not end more than once a minute, whoever writes and however often it is opened', async () => {
    const { ann, ben, chat } = await waits();
    texts(ann);
    for (let second = 0; second < 180; second += 1) {
      if (second % 5 === 0) await ben.write(chat, 'again');
      await chatsOf(ann.engine).thread({ chat: ann.shown(chat), before: null, limit: 20 });
      await chatsOf(ann.engine).sync(null);
      await world.pass(1);
    }
    expect(texts(ann)).toBeLessThan(6);
  });
});

describe('while the server takes no new chat', () => {
  it('a new device asks for its own one less and less often', async () => {
    const isStart = (route: string): boolean => route === 'POST /protected-chats';
    const ann = await world.device('ann', undefined, () => {
      world.office.fault = (route) => (isStart(route) ? 'unanswered' : null);
    });
    await world.pass(600);
    world.office.asked();
    await world.pass(24 * 3_600);
    expect(world.office.asked(ann.account).length).toBeLessThan(24 * 20);
    heals();
    await world.pass(2 * 3_600);
    const own = [...ann.engine.kept.chats.values()].find(({ kind }) => kind === 'own');
    expect(own).toMatchObject({ isNew: false, pending: null, status: { state: 'active' } });
  });
});
