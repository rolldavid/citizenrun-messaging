import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServerRefusal } from './http-post.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// Somebody has another device than the one the chat was begun with. The chat goes by the old one until
// somebody changes it, and until then the old one reads and writes there. A device that knows the newer
// list makes the change itself, before its own next text, whether the server asks for it or not.

type Queues = ProtectedRoutes['GET /chat-queues']['answer'];

let world = new World();
/** What the server says of the lists of every chat; null: the truth. */
let said: number | null = null;
beforeEach(() => {
  world = new World();
  said = null;
  isKeptBack = true;
  lyingServer(world, (_account, route, answer) => {
    if (route !== 'GET /chat-queues' || said === null) return answer;
    const { queues, nextCursor } = answer as Queues;
    const lists = said;
    return { queues: queues.map((one) => ({ ...one, lists })), nextCursor };
  });
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

/** What it does with a change it does not want. */
const KEPT_BACK = {
  'does not answer': () => {
    world.office.fault = (route) => (route.endsWith('/changes') ? 'lost' : null);
  },
  'says no': () => {
    world.office.fault = (route) =>
      route.endsWith('/changes') ? new ServerRefusal(409, 'list_changed') : null;
  },
  'says yes and gives it to nobody': () => {
    const { office } = world;
    const host = office.host.bind(office);
    office.host = (session) => {
      const own = host(session);
      return {
        ...own,
        request: (request) =>
          request.path.endsWith('/changes') && isKeptBack
            ? Promise.resolve({ place: 4 })
            : own.request(request),
      };
    };
  },
};
let isKeptBack = true;

/** Ann knows that Ben has another device, and the server keeps every change of hers back. */
async function apart(
  way: keyof typeof KEPT_BACK,
): Promise<{ ann: Device; old: Device; fresh: Device; chat: Uuid }> {
  const ann = await world.device('ann');
  const old = await world.device('ben', 'Old laptop');
  const chat = await ann.engine.begin(old.account);
  await ann.write(chat, 'first');
  await old.engine.sync();
  await old.engine.accept(chat);
  await world.pass(60);
  const before = ann.chat(chat).lists;
  KEPT_BACK[way]();
  await ann.restart();
  const fresh = await world.device('ben', 'New phone');
  await fresh.engine.startFresh();
  // A device asks for lists when it has something to write.
  await ann.write(chat, 'one');
  await world.pass(60);
  const { list } = await ann.engine.core.lists.contact(old.account, world.office.now);
  expect(list?.devices.map(({ device }) => device)).toEqual([fresh.id]);
  // From here on it says that nothing has changed.
  said = before;
  await ann.restart();
  world.office.asked();
  return { ann, old, fresh, chat };
}
const texts = (who: Device): string[] =>
  world.office.asked(who.account).filter((route) => route.endsWith('/texts'));

describe('a chat with a device that is on no list any more', () => {
  it.each(Object.keys(KEPT_BACK) as (keyof typeof KEPT_BACK)[])(
    'gets no text into the old keys, although the server does not ask for new ones and %s',
    async (way) => {
      const { ann, old, chat } = await apart(way);
      const message = await ann.write(chat, 'two');
      for (let at = 0; at < 5; at += 1) {
        await ann.engine.sync();
        await world.pass(10);
      }
      expect(texts(ann)).toEqual([]);
      await old.engine.sync();
      expect(await old.reads(chat)).toEqual(['other: first']);
      // The person sees that it did not go.
      const thread = await chatsOf(ann.engine).thread({
        chat: ann.shown(chat),
        before: null,
        limit: 9,
      });
      expect(
        thread?.lines.find((line) => 'message' in line && line.message === message),
      ).toMatchObject({
        state: expect.stringMatching(/^(sending|waiting|not_sent|refused)$/) as string,
      });
    },
  );

  it.each(Object.keys(KEPT_BACK) as (keyof typeof KEPT_BACK)[])(
    'does not hurry a server that %s',
    async (way) => {
      const { ann, chat } = await apart(way);
      await ann.write(chat, 'two');
      await world.pass(600);
      const asked = world.office.asked(ann.account);
      // Each attempt takes a package of the new device, and it has ten.
      expect(asked.filter((route) => route === 'POST /chat-packages').length).toBeLessThan(20);
    },
  );

  it('moves on by itself once the change goes through, and only then the text goes', async () => {
    const { ann, old, fresh, chat } = await apart('does not answer');
    world.office.fault = () => null;
    await ann.write(chat, 'two');
    await world.pass(600);
    await fresh.engine.sync();
    await world.pass(60);
    expect(await fresh.reads(chat)).toEqual(['other: one', 'other: two']);
    await old.engine.sync();
    expect(await old.reads(chat)).not.toContain('other: one');
    expect(await old.reads(chat)).not.toContain('other: two');
  });
});
