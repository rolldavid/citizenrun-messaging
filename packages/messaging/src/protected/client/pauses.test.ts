import { afterEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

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
  it.each([0.5, 3, 12])(
    'is never longer than five minutes while the server fails on it, after %s hours',
    async (hours) => {
      const { ann, ben, chat } = await waits(hours);
      await world.pass(3_600);
      expect(texts(ann)).toBeLessThan(15);
      heals();
      await world.pass(300);
      expect(await ben.reads(chat)).toContain('other: three');
    },
  );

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

/** Ann has written to people who have no device, some hours ago. */
async function writesTo(names: string[], hours: number): Promise<{ ann: Device; chats: Uuid[] }> {
  const ann = await world.device('ann');
  const chats: Uuid[] = [];
  for (const name of names) {
    const chat = await ann.engine.begin(world.account(name));
    await ann.write(chat, 'hello');
    chats.push(chat);
  }
  await world.pass(hours * 3_600);
  world.office.asked();
  return { ann, chats };
}
const waiting = async ({ engine }: Device, chats: Uuid[]): Promise<number> => {
  const all = await Promise.all(chats.map((one) => engine.kept.outgoing(engine.kept.chatOf(one))));
  return all.flat().length;
};

describe('texts to people who have no device yet', () => {
  it.each([
    ['five minutes in the first two hours', 0.5, 300],
    ['half an hour after them', 3, 1_800],
    ['two hours after a third of a day', 12, 7_200],
  ])('are tried again after %s', async (_name, hours, longest) => {
    const { ann, chats } = await writesTo(['ben'], hours);
    await world.pass(longest * 3);
    const asked = world.office.asked(ann.account);
    expect(asked.filter((route) => route === 'POST /chat-identities').length).toBeGreaterThan(1);
    expect(asked.filter((route) => route === 'POST /chat-identities').length).toBeLessThan(9);
    await world.device('ben');
    await world.pass(longest + 30);
    expect(await waiting(ann, chats)).toBe(0);
  });

  it('cost few requests a day, also after a restart', async () => {
    const { ann, chats } = await writesTo(['ben', 'cat', 'dan', 'eve'], 9);
    await ann.restart();
    await world.pass(3_600);
    expect(await waiting(ann, chats)).toBe(4);
    world.office.asked();
    await world.pass(13 * 3_600);
    const n = world.office.asked(ann.account).length;
    console.info('N', n);
    expect(n).toBeLessThan(150);
  });

  // They have a device now, and nobody told this one: it was away itself, or the server was.
  it.each([
    ['no request gets through', 'lost'],
    ['no answer comes', 'unanswered'],
    ['the server fails on everything', new ServerRefusal(500, 'internal')],
    ['the server has no time', new ServerRefusal(503, 'later')],
  ] as const)('all go soon after it is over that %s', async (_name, fault) => {
    const names = ['ben', 'cat', 'dan'];
    const { ann, chats } = await writesTo(names, 12);
    world.office.fault = (_route, device) => (device === ann.id ? fault : null);
    // Longer than a pause: it is tried in vain, and the next pause has begun.
    await world.pass(3 * 3_600);
    for (const name of names) await world.device(name);
    heals();
    await world.pass(310);
    expect(await waiting(ann, chats)).toBe(0);
  });

  it.each([0, 20])(
    'all go at once when the application says that it is in front or connected again, %s seconds after it said so before',
    async (seconds) => {
      const names = ['ben', 'cat', 'dan'];
      const { ann, chats } = await writesTo(names, 12);
      if (seconds > 0) await chatsOf(ann.engine).sync(null);
      await world.pass(seconds);
      for (const name of names) await world.device(name);
      await chatsOf(ann.engine).sync(null);
      await world.pass(seconds > 0 ? 65 : 5);
      expect(await waiting(ann, chats)).toBe(0);
    },
  );

  it('make no device ask without end by a connection that comes and goes', async () => {
    const { ann } = await writesTo(['ben', 'cat', 'dan'], 12);
    for (let minute = 0; minute < 120; minute += 1) {
      world.office.fault = (_route, device) =>
        device === ann.id && minute % 2 === 0 ? 'lost' : null;
      await world.pass(60);
    }
    const lists = world.office.asked(ann.account).filter((one) => one === 'POST /chat-identities');
    // Once in five minutes for each of the three.
    expect(lists.length).toBeLessThan(3 * 24 * 2 + 10);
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

  it('asks for the next chat of two less and less often, and keeps nothing of those that came to nothing', async () => {
    const { ann, ben, chat } = await waits(0);
    heals();
    await world.pass(600);
    // The server has lost the chat, and says of each new one that the other person has not said yes.
    for (const [id, { kind }] of [...world.office.chats]) {
      if (kind === 'dm') world.office.chats.delete(id);
    }
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /protected-chats'
        ? new ServerRefusal(409, 'request_not_accepted')
        : null;
    await ben.engine.sync();
    await ben.write(chat, 'four');
    await world.pass(9 * 3_600);
    world.office.asked();
    await world.pass(13 * 3_600);
    const starts = world.office
      .asked(ben.account)
      .filter((route) => route === 'POST /protected-chats');
    expect(starts.length).toBeLessThan(15);
    expect(ben.engine.rests.all.length).toBeLessThan(5);
    heals();
    await ben.engine.sync();
    await world.pass(120);
    expect((await ann.reads(chat)).at(-1)).toBe('other: four');
  });
});

describe('what a server says that is not right', () => {
  const pair = async (): Promise<{ ann: Device; ben: Device; chat: Uuid }> => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await world.pass(60);
    return { ann, ben, chat };
  };

  it('of a yes it does not hear, makes this device ask no more than a few times an hour', async () => {
    const { ann, ben, chat } = await pair();
    const back = await ben.write(chat, 'not this');
    await world.pass(60);
    await ben.engine.remove(chat, back);
    await world.pass(60);
    // The chat is gone, and no other one may begin: as if Ben had not said yes to Ann.
    for (const [id, { kind }] of [...world.office.chats]) {
      if (kind === 'dm') world.office.chats.delete(id);
    }
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /protected-chats'
        ? new ServerRefusal(409, 'request_not_accepted')
        : null;
    // It was refused something else there before.
    await ben.engine.kept.move((move) => {
      move.changeChat(chat, { refusals: { count: 3, notBefore: world.office.now } });
      return Promise.resolve();
    });
    world.office.asked();
    await ben.write(chat, 'three');
    await ben.write(chat, 'four');
    await world.pass(3_600);
    expect(world.office.asked(ben.account).length).toBeLessThan(150);
    world.office.fault = () => null;
    await world.pass(600);
    await ann.engine.look();
    const read = await ann.reads(await ann.engine.begin(ben.account));
    expect(read).toEqual(expect.arrayContaining(['other: three', 'other: four']));
    expect(read).not.toContain('other: not this');
  });

  it('holds a text back for an hour at most, whatever pause it names', async () => {
    const { ann, ben, chat } = await pair();
    let isOnce = false;
    world.office.fault = (route, device) => {
      if (isOnce || device !== ann.id || !route.endsWith('/texts')) return null;
      isOnce = true;
      return new ServerRefusal(429, 'rate_limited', 30 * 24 * 3_600);
    };
    await ann.write(chat, 'three');
    await world.pass(3_700);
    expect(await ben.reads(chat)).toContain('other: three');
  });

  it.each(['text', 'change'])(
    'as a number of the lists that is too high, does not hold up a %s',
    async (what) => {
      const { ann, ben, chat } = await pair();
      let reader = ben;
      if (what === 'change') {
        // Ben is on another device now, which a change takes in.
        reader = await world.device('ben', 'New phone');
        await reader.engine.startFresh();
        await world.pass(60);
      }
      await ann.engine.kept.move((move) => {
        move.changeChat(chat, { lists: 50, newestLists: 50 });
        return Promise.resolve();
      });
      world.office.asked();
      await ann.write(chat, 'three');
      await world.pass(60);
      const changes = world.office.asked(ann.account).filter((route) => route.endsWith('/changes'));
      expect(changes.length > 0).toBe(what === 'change');
      expect(await reader.reads(chat)).toContain('other: three');
      expect(ann.chat(chat).lists).toBeLessThan(50);
    },
  );
});
