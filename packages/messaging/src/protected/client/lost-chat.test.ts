import { afterEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// The server loses a chat between two people and says nothing of it. What the other one reads afterwards
// stands in the order it was written in, and nothing its author has taken back stays with them.

const HOUR = 3_600;
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await world.pass(60);
  // Nothing comes by itself from here on, but with a round.
  world.office.hasFrames = false;
  return { ann, ben, chat };
}
const rounds = async (...all: Device[]): Promise<void> => {
  for (const one of all) {
    await one.engine.sync();
    await world.settled();
  }
};
const hours = async (count: number, ...all: Device[]): Promise<void> => {
  for (let hour = 0; hour < count; hour += 1) {
    for (const one of all) await one.engine.look();
    await world.pass(HOUR);
  }
};
const lose = (): void => {
  for (const [id, { kind }] of [...world.office.chats]) {
    if (kind === 'dm') world.office.chats.delete(id);
  }
};
/** One request in three takes longer than those after it, and each another time. */
const unevenly = (seed: number): (() => Promise<void>) => {
  let state = seed;
  const next = (below: number): number => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 16) % below;
  };
  return async () => {
    for (let turns = next(3) === 0 ? next(400) : 0; turns > 0; turns -= 1) await Promise.resolve();
  };
};
const chatWith = async (who: Device, other: Device): Promise<Uuid> =>
  who.engine.begin(other.account);
/** What the author wrote and what the other one reads, each in its order. */
const bothRead = async (author: Device, reader: Device): Promise<string[][]> => {
  const wrote = (await read(author, reader)).filter((line) => line.startsWith('me: '));
  const got = (await read(reader, author)).filter((line) => line.startsWith('other: '));
  return [wrote.map((line) => line.slice(4)), got.map((line) => line.slice(7))];
};
/** Whatever warns is left out. */
const read = async (who: Device, other: Device): Promise<string[]> =>
  (await who.reads(await chatWith(who, other))).filter((line) => !line.startsWith('('));

describe('a chat the server names no more', () => {
  it.each(['lost', 'unanswered'] as const)(
    'is asked for with growing pauses while the server fails on it: %s',
    async (fault) => {
      const { ann, ben, chat } = await pair();
      await ann.write(chat, 'three');
      lose();
      world.office.fault = (route) => (route === 'POST /chat-queues/envelopes' ? fault : null);
      await rounds(ann, ben);
      world.office.asked();
      await world.pass(HOUR);
      expect(world.office.asked(ann.account).length).toBeLessThan(60);
      expect(world.office.asked(ben.account).length).toBeLessThan(60);
      // Once the server is well, both go on.
      world.office.fault = () => null;
      await hours(30, ann, ben);
      expect((await read(ben, ann)).filter((line) => line === 'other: three')).toHaveLength(1);
    },
  );
});

describe('texts that go once more after a chat was lost', () => {
  it('come in the order they were written in', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'Pay him 500.');
    lose();
    await ann.write(chat, 'No, stop.');
    await ann.write(chat, 'Do not pay.');
    await hours(2, ann, ben);
    const said = ['one', 'Pay him 500.', 'No, stop.', 'Do not pay.'];
    expect(await bothRead(ann, ben)).toEqual([said, said]);
  });
  it('say that they went again, for an answer may stand above them now', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'Shall I sign?');
    await rounds(ben);
    await ann.write(chat, 'Or wait until Monday?');
    await rounds(ben);
    lose();
    await ben.write(chat, 'Yes!');
    await hours(3, ann, ben);
    expect((await read(ben, ann)).slice(2)).toEqual([
      'other: Shall I sign?',
      'other: Or wait until Monday?',
      'me: Yes!',
    ]);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(await chatWith(ann, ben)),
      before: null,
      limit: 50,
    });
    const lines = (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.content?.t === 'text'
        ? [{ body: line.content.body, wentAgain: line.wentAgain }]
        : [],
    );
    const answer = lines.findIndex(({ body }) => body === 'Yes!');
    const below = lines.slice(answer + 1);
    expect(below.map(({ body }) => body)).toContain('Or wait until Monday?');
    expect(below.every(({ wentAgain }) => wentAgain)).toBe(true);
    expect(lines.slice(0, 2).some(({ wentAgain }) => wentAgain)).toBe(false);
  });
  it('come in that order although the page was opened anew in between', async () => {
    const { ann, ben, chat } = await pair();
    for (const body of ['first', 'second']) await ann.write(chat, body);
    lose();
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats'
        ? new ServerRefusal(500, 'internal', null)
        : null;
    await ann.write(chat, 'third');
    await ann.restart();
    world.office.fault = () => null;
    await hours(3, ann, ben);
    const said = ['one', 'first', 'second', 'third'];
    expect(await bothRead(ann, ben)).toEqual([said, said]);
  });
  it('stand where they stood when the server had the chat after all', async () => {
    const { ann, ben, chat } = await pair();
    const kept = world.office.chats.get(chat);
    await ann.write(chat, 'before');
    await rounds(ben);
    lose();
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'unanswered' : null;
    await ann.write(chat, 'after');
    lose();
    if (kept !== undefined) world.office.chats.set(chat, kept);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    expect((await read(ben, ann)).slice(2)).toEqual(['other: before', 'other: after']);
    expect((await read(ann, ben)).slice(2)).toEqual(['me: before', 'me: after']);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 30,
    });
    const unsure = thread?.lines.filter((line) => line.type === 'text' && line.mayBeUnread);
    expect(unsure).toEqual([]);
  });
  it('are not called read by a screen that shows the lines of before', async () => {
    const { ann, ben, chat } = await pair();
    for (let at = 0; at < 6; at += 1) await ben.write(chat, String(at));
    await rounds(ann, ben);
    const chats = chatsOf(ann.engine);
    const page = { before: null, limit: 50 };
    const drawn = await chats.thread({ chat: ann.shown(chat), ...page });
    const [first, last] = [drawn?.lines[0], drawn?.lines.at(-1)];
    if (drawn === null || first === undefined || last === undefined) throw new Error('no lines');
    lose();
    await ben.write(chat, 'not seen yet');
    await hours(3, ben, ann);
    const view = async () => (await chats.list(null))[0];
    expect(await view()).toMatchObject({ last: { content: { body: 'not seen yet' } } });
    const unread = (await view())?.unread ?? 0;
    expect(unread).toBeGreaterThan(0);
    // The number it was drawn with is above every line of the chat that has followed.
    await chats.markRead({ chat: drawn.chat.onScreen, upTo: last.stands });
    await hours(1, ann, ben);
    expect(await view()).toMatchObject({ unread: 1 });
    const now = await chats.thread({ chat: ann.shown(chat), ...page });
    const told = now?.lines.findLast(
      (line) => line.type === 'text' && line.content !== null && 'body' in line.content,
    );
    if (told?.type !== 'text') throw new Error('no text');
    const his = await chatsOf(ben.engine).thread({ chat: ben.shown(chat), ...page });
    const mine = his?.lines.find((line) => line.type === 'text' && line.message === told.message);
    expect(mine).toMatchObject({ content: { body: 'not seen yet' }, isSeen: false });
    // The page before the first line that is drawn is none, and not one from the middle.
    const before = await chats.thread({ ...page, chat: ann.shown(chat), before: first.stands });
    expect(before).toMatchObject({ lines: [], hasBefore: false });
    // Of another chat, or of one that waits, a number says nothing.
    await chats.markRead({ chat: ann.shown(chat), upTo: { chat: world.newId(), order: 99 } });
    expect(await view()).toMatchObject({ unread: 1 });
    await chats.markRead({ chat: ann.shown(chat), upTo: told.stands });
    await hours(1, ann, ben);
    expect(await view()).toMatchObject({ unread: 0 });
    const seen = await chatsOf(ben.engine).thread({ chat: ben.shown(chat), ...page });
    expect(seen?.lines.find(({ key }) => key === mine?.key)).toMatchObject({ isSeen: true });
  });
  it('do not go to somebody this person has blocked', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'I will testify');
    await ann.engine.block(ben.account, true);
    await world.settled();
    lose();
    world.office.blocks.clear();
    await ben.write(chat, 'hello');
    await hours(3, ann, ben);
    expect(await read(ben, ann)).not.toContain('other: I will testify');
  });
  it('are the ones of before when the other one has blocked this person', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'before');
    await rounds(ben);
    await ben.engine.block(ann.account, true);
    await world.settled();
    await ann.write(chat, 'after');
    await hours(2, ann, ben);
    expect((await read(ann, ben)).slice(2)).toEqual(['me: before', 'me: after ...']);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 30,
    });
    const before = thread?.lines.find(
      (line) =>
        line.type === 'text' && line.content?.t === 'text' && line.content.body === 'before',
    );
    expect(before).toMatchObject({ state: 'sent', mayBeUnread: false });
  });
});

describe('a chat both have begun', () => {
  it.each([false, true])(
    'keeps the order of the one whose beginning was not heard, opened anew: %s',
    async (isAnew) => {
      const ann = await world.device('ann');
      const ben = await world.device('ben');
      world.office.hasFrames = false;
      const own = await chatWith(ben, ann);
      world.office.fault = (route, device) =>
        device === ben.id && route === 'POST /protected-chats' ? 'lost' : null;
      await ben.write(own, 'first');
      await ann.write(await chatWith(ann, ben), 'hello');
      await rounds(ben);
      const asked = await chatWith(ben, ann);
      await ben.write(asked, 'second');
      if (isAnew) await ben.restart();
      world.office.fault = () => null;
      await ben.engine.accept(asked);
      await world.settled();
      await hours(1, ann, ben);
      const said = ['first', 'second'];
      expect(await bothRead(ben, ann)).toEqual([said, said]);
    },
  );
  it('does not wait for a beginning that was refused', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    world.office.hasFrames = false;
    const own = await chatWith(ben, ann);
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /protected-chats' ? 'lost' : null;
    await ben.write(own, 'first');
    await ann.write(await chatWith(ann, ben), 'hello');
    await rounds(ben);
    const asked = await chatWith(ben, ann);
    await ben.write(asked, 'second');
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /protected-chats'
        ? new ServerRefusal(400, 'invalid_request')
        : null;
    await ben.engine.accept(asked);
    await hours(3, ann, ben);
    expect(await read(ann, ben)).toContain('other: second');
  });
});

describe('a text its author took back', () => {
  it('does not go once more when its chat was lost meanwhile', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    await rounds(ben);
    const four = await ann.write(chat, 'four');
    lose();
    await ann.engine.remove(chat, four);
    await world.settled();
    await ben.write(chat, 'hello');
    await hours(3, ann, ben);
    expect(await read(ann, ben)).toContain('me: (removed)');
    const seen = await read(ben, ann);
    expect(seen).not.toContain('other: four');
    expect(seen.filter((line) => line === 'other: three')).toHaveLength(1);
  });
  it.each([
    [true, 0],
    [false, 0],
    [true, 50],
    [false, 50],
  ])(
    'is gone for the other one, though the word was lost with the chat: they write first %s, after %s hours',
    async (isBen, after) => {
      const { ann, ben, chat } = await pair();
      const three = await ann.write(chat, 'three');
      await rounds(ben);
      await ann.engine.remove(chat, three);
      await world.settled();
      lose();
      await world.pass(after * HOUR);
      await (isBen ? ben : ann).write(chat, 'hello');
      await hours(3, ann, ben);
      expect(await read(ben, ann)).not.toContain('other: three');
      expect(await read(ben, ann)).toContain('other: (removed)');
    },
  );
  it.each([true, false])(
    'is gone for the other one, though the word was refused before the chat was lost: they write first %s',
    async (isBen) => {
      const { ann, ben, chat } = await pair();
      const three = await ann.write(chat, 'three');
      await rounds(ben);
      world.office.fault = (route, device) =>
        device === ann.id && route.endsWith('/texts') ? new ServerRefusal(404, 'not_found') : null;
      await ann.engine.remove(chat, three);
      await hours(12, ann);
      const waiting = await ann.engine.kept.outgoing(chat);
      expect(waiting.map(({ content, state }) => [content.t, state])).toEqual([
        ['remove', 'refused'],
      ]);
      world.office.fault = () => null;
      lose();
      await (isBen ? ben : ann).write(chat, 'hello');
      await hours(3, ann, ben);
      expect(await read(ben, ann)).not.toContain('other: three');
      expect(await ann.engine.kept.outgoing(await chatWith(ann, ben))).toEqual([]);
    },
  );
  it.each([true, false])(
    'stays when its author let the word go that was refused, also after the chat was lost: they write first %s',
    async (isBen) => {
      const { ann, ben, chat } = await pair();
      const three = await ann.write(chat, 'three');
      await rounds(ben);
      world.office.fault = (route, device) =>
        device === ann.id && route.endsWith('/texts') ? new ServerRefusal(404, 'not_found') : null;
      await ann.engine.remove(chat, three);
      await hours(12, ann);
      const [word] = await ann.engine.kept.outgoing(chat);
      expect(word?.content.t).toBe('remove');
      expect(await chatsOf(ann.engine).discard({ message: word?.message ?? '' })).toBe(true);
      world.office.fault = () => null;
      lose();
      await (isBen ? ben : ann).write(chat, 'hello');
      await hours(3, ann, ben);
      expect(await read(ann, ben)).toContain('me: three');
      expect(await read(ben, ann)).toContain('other: three');
      // Pressed once more, it is gone for both.
      await ann.engine.remove(await chatWith(ann, ben), three);
      await hours(2, ann, ben);
      expect(await read(ben, ann)).not.toContain('other: three');
    },
  );
  it('is gone under every id it was sent with', async () => {
    const { ann, ben, chat } = await pair();
    const pin = await ann.write(chat, 'my PIN is 1234');
    await rounds(ben);
    await world.pass(21 * HOUR);
    lose();
    // Ben says nothing, so nobody knows that he has it.
    await ann.write(chat, 'hello');
    await hours(3, ann, ben);
    await ann.engine.sendAgain(pin);
    await hours(1, ann, ben);
    const now = await chatWith(ann, ben);
    // Kept twice, and shown once.
    const kept = async (): Promise<number> =>
      (await ben.lines(await chatWith(ben, ann))).filter(
        (line) => line.type === 'text' && JSON.stringify(line.content).includes('PIN'),
      ).length;
    expect(await kept()).toBe(2);
    expect((await read(ben, ann)).filter((line) => line.includes('PIN'))).toHaveLength(1);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(now),
      before: null,
      limit: 30,
    });
    const again = thread?.lines.findLast(
      (line) =>
        line.type === 'text' && line.content?.t === 'text' && line.content.body?.includes('PIN'),
    );
    if (again?.type !== 'text') throw new Error('It was sent again.');
    await ann.engine.remove(now, again.message);
    await hours(2, ann, ben);
    expect(await kept()).toBe(0);
    expect((await read(ben, ann)).filter((line) => line.includes('PIN'))).toEqual([]);
    expect((await read(ann, ben)).filter((line) => line.includes('PIN'))).toEqual([]);
  });
  it('is not shown when it comes after the word that took it back', async () => {
    const { ann, ben, chat } = await pair();
    const late = world.newMessage();
    await ann.engine.send({
      chat,
      message: world.newMessage(),
      content: { t: 'remove', message: late },
    });
    await world.settled();
    await ann.engine.send({
      chat,
      message: late,
      content: { t: 'text', body: 'too late', files: [] },
    });
    await hours(1, ann, ben);
    expect(await read(ben, ann)).not.toContain('other: too late');
  });
  // The word of it is read in the chat both have begun, before what stood in the lost one has gone there.
  it.each([
    ['and a new one is written', 'three', 1],
    ['and nothing more', null, 1],
    ['once it was on its way again', 'three', 90],
  ])(
    'is gone for the other one however the requests pass each other, %s',
    async (_name, next, first) => {
      const isLater = first > 1;
      const left: string[] = [];
      for (let seed = first; seed < first + 35; seed += 1) {
        const { ann, ben, chat } = await pair();
        world.office.hasFrames = true;
        const secret = await ann.write(chat, 'my secret plan');
        await world.pass(60);
        await rounds(ben);
        lose();
        const wait = unevenly(seed);
        world.office.onItsWay = wait;
        const remove = (): Promise<unknown> => ann.engine.remove(chat, secret);
        const all = isLater ? [] : [remove()];
        all.push(ben.write(chat, 'hello'));
        if (next !== null) all.push(ann.write(chat, next));
        if (isLater) {
          await new Promise<void>((done) => {
            world.office.onItsWay = async (route, device, isAnswer) => {
              const [there] = [...world.office.chats.values()].filter(({ kind }) => kind === 'dm');
              const isRead = route === 'POST /chat-queues/envelopes' && device === ben.id;
              if (isRead && isAnswer && (there?.envelopes.length ?? 0) > 2) done();
              await wait();
            };
            setTimeout(done, 5);
          });
          all.push(remove());
        }
        await world.settled();
        await Promise.allSettled(all);
        await hours(30, ann, ben);
        const seen = await read(ben, ann);
        const list = await chatsOf(ben.engine).list(null);
        if (`${seen.join(', ')}${JSON.stringify(list)}`.includes('secret')) {
          left.push(`${String(seed)}: ${seen.join(', ')}`);
        }
        const own = await read(ann, ben);
        if (own.some((line) => line.includes('secret'))) left.push(`${String(seed)}: hers`);
        expect(world.unforeseen).toEqual([]);
        for (const one of [ann, ben]) one.kill();
        world = new World();
      }
      expect(left).toEqual([]);
    },
  );
  it('can be taken back while it waits to go once more', async () => {
    const { ann, ben, chat } = await pair();
    const three = await ann.write(chat, 'three');
    await rounds(ben);
    lose();
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats'
        ? new ServerRefusal(500, 'internal', null)
        : null;
    await ann.write(chat, 'four');
    await ann.engine.remove(await chatWith(ann, ben), three);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    const seen = await read(ben, ann);
    expect(seen).not.toContain('other: three');
    expect(seen).toContain('other: four');
    expect(await read(ann, ben)).not.toContain('me: three');
  });
  it('is not discarded while it waits: the other one has read it already', async () => {
    const { ann, ben, chat } = await pair();
    const three = await ann.write(chat, 'three');
    await rounds(ben);
    lose();
    await ben.write(chat, 'four');
    await rounds(ben, ben);
    world.office.fault = (route, device) =>
      device === ann.id && /^POST .*\/(texts|changes)$/.test(route)
        ? new ServerRefusal(500, 'internal', null)
        : null;
    await rounds(ann, ann);
    const waiting = await ann.engine.kept.outgoing(await chatWith(ann, ben));
    const again = waiting.filter(({ goesAgain }) => goesAgain !== undefined);
    expect(again.map(({ message }) => message)).toEqual([three]);
    expect(await ann.engine.discard(three)).toBe(false);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    expect(await read(ann, ben)).toContain('me: three');
    expect(await read(ben, ann)).toContain('other: three');
  });
});

describe('a conversation that was deleted', () => {
  it('stays away when an own text had no place yet', async () => {
    const { ann, ben, chat } = await pair();
    await ben.write(chat, 'crossing');
    world.office.fault = (route, device) =>
      device === ann.id && route.includes('envelopes') ? 'lost' : null;
    await ann.write(chat, 'my secret plan');
    await world.pass(30);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.pass(60);
    world.office.fault = () => null;
    await hours(2, ann, ben);
    expect(await read(ann, ben)).not.toContain('me: my secret plan');
  });
  it('stays away when a text the server took was to go once more in another chat', async () => {
    const { ann, ben, chat } = await pair();
    // The word that takes this one back goes once more as well, and before the text.
    await ann.engine.remove(chat, await ann.write(chat, 'a mistake'));
    await world.pass(60);
    let before: ReturnType<typeof world.office.chats.get>;
    world.office.fault = (route, device) => {
      if (device !== ann.id) return null;
      // Nor does she read there that the text has come.
      if (['POST /protected-chats', 'POST /chat-queues/envelopes'].includes(route)) return 'lost';
      if (!route.endsWith('/texts')) return null;
      before = structuredClone(world.office.chats.get(chat)) ?? before;
      if (before?.envelopes.length !== 6) return 'unanswered';
      // It has the text. Just before it is asked about it once more, the chat is lost.
      lose();
      return null;
    };
    await ann.write(chat, 'my address is ...');
    await hours(1, ann);
    if (before === undefined) throw new Error('The server had no such chat.');
    expect(await ann.reads(chat)).toContain('me: my address is ... ...');
    world.office.chats.set(chat, before);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    world.office.fault = () => null;
    await hours(2, ann);
    expect(await read(ann, ben)).toEqual([]);
  });
  it('takes the text along with which another chat was to begin', async () => {
    const { ann, ben, chat } = await pair();
    const kept = world.office.chats.get(chat);
    lose();
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'unanswered' : null;
    await ann.write(chat, 'my secret plan');
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.settled();
    lose();
    if (kept !== undefined) world.office.chats.set(chat, kept);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    expect(await read(ann, ben)).toEqual([]);
    expect(await read(ben, ann)).not.toContain('other: my secret plan');
  });
  it('keeps the order when the chat is there again and a text has another day', async () => {
    const { ann, ben, chat } = await pair();
    const kept = world.office.chats.get(chat);
    const sendAgain = async (body: string): Promise<void> => {
      const asked = { chat: ann.shown(await chatWith(ann, ben)), before: null, limit: 50 };
      const lines = (await chatsOf(ann.engine).thread(asked))?.lines ?? [];
      for (const line of lines) {
        if (line.type !== 'text' || line.content?.t !== 'text') continue;
        if (line.content.body !== body || line.state === 'sent') continue;
        await chatsOf(ann.engine).sendAgain({ message: line.message });
      }
    };
    // Ann has no network for a day. Then she sends the older one again, which gives it an id of that day.
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    await ann.write(chat, 'first');
    await hours(25, ann);
    await ann.write(chat, 'second');
    await world.pass(60);
    lose();
    // By then the chat is lost, and no other one comes to be.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'lost' : null;
    await sendAgain('first');
    await world.pass(60);
    if (kept !== undefined) world.office.chats.set(chat, kept);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    const [, got] = await bothRead(ann, ben);
    expect(got).toEqual(['one', 'first', 'second']);
  });
  it('is no request because of one answer of the server', async () => {
    const { ann, ben, chat } = await pair();
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.settled();
    world.office.fault = (route, device) =>
      device === ann.id && route.endsWith('/texts')
        ? new ServerRefusal(409, 'request_not_accepted', null)
        : null;
    await ann.write(chat, 'three');
    world.office.fault = () => null;
    const [now] = await chatsOf(ann.engine).list(null);
    expect(now?.isRequest).toBe(false);
    await hours(3, ann, ben);
    expect(await read(ben, ann)).toContain('other: three');
  });
});

describe('a chat that is lost while nobody writes', () => {
  const doubtsOf = async (who: Device, chat: Uuid): Promise<boolean[]> => {
    const page = { chat: who.shown(chat), before: null, limit: 30 };
    const thread = await chatsOf(who.engine).thread(page);
    return (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.isOwn ? [line.mayBeUnread] : [],
    );
  };
  it('brings the text once more by itself', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    lose();
    await hours(3, ann, ben);
    expect((await read(ben, ann)).filter((line) => line === 'other: three')).toHaveLength(1);
    expect(await read(ann, ben)).toContain('me: three');
    expect((await doubtsOf(ann, chat)).at(-1)).toBe(false);
  });
  it('says so of a text of another day, which does not go by itself', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    await world.pass(21 * HOUR);
    lose();
    await hours(3, ann, ben);
    expect((await read(ann, ben)).at(-1)).toBe('me: three');
    expect((await doubtsOf(ann, chat)).at(-1)).toBe(true);
  });
  it('says so of a request without an answer, and sends nothing', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    world.office.hasFrames = false;
    lose();
    await hours(3, ann, ben);
    expect(await doubtsOf(ann, chat)).toEqual([true]);
    expect(world.office.chats.size).toBe(2);
  });
  it('is said of a text of another day also when the other one has blocked this person since', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    lose();
    await ben.engine.block(ann.account, true);
    await world.settled();
    await hours(24, ann, ben);
    expect((await read(ann, ben)).at(-1)).toBe('me: three');
    expect((await doubtsOf(ann, chat)).at(-1)).toBe(true);
  });
  it('asks a few times a day when the chat is only hidden, and leaves the text as it is', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    await rounds(ben);
    await ben.engine.block(ann.account, true);
    await world.settled();
    let asked = 0;
    const before = world.office.onItsWay;
    world.office.onItsWay = (route, device, isAnswer) => {
      if (!isAnswer && device === ann.id && route === 'POST /chat-queues/envelopes') asked += 1;
      return before(route, device, isAnswer);
    };
    await hours(24, ann, ben);
    expect(asked).toBeGreaterThan(0);
    expect(asked).toBeLessThanOrEqual(4);
    expect((await read(ann, ben)).at(-1)).toBe('me: three');
    expect((await doubtsOf(ann, chat)).at(-1)).toBe(false);
  });
  it.each([0, 22])(
    'takes a text back for the other one all the same, %s hours after the word was lost',
    async (after) => {
      const { ann, ben, chat } = await pair();
      const three = await ann.write(chat, 'three');
      await rounds(ann, ben);
      await ann.engine.remove(chat, three);
      // Nobody has fetched the word, its author neither.
      await world.settled();
      lose();
      await world.pass(after * HOUR);
      await hours(3, ann, ben);
      expect(await read(ben, ann)).toContain('other: (removed)');
      expect(await read(ben, ann)).not.toContain('other: three');
      expect(await read(ann, ben)).not.toContain('me: three');
    },
  );
});

describe('a text that was taken back in a conversation that was deleted then', () => {
  it.each([true, false])(
    'is gone for the other one, though the word was lost with the chat; somebody writes: %s',
    async (isWritten) => {
      const { ann, ben, chat } = await pair();
      const three = await ann.write(chat, 'three');
      await rounds(ann, ben);
      await ann.engine.remove(chat, three);
      await rounds(ann);
      await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
      await world.settled();
      lose();
      await world.pass(22 * HOUR);
      if (isWritten) await ben.write(chat, 'hello');
      await hours(3, ann, ben);
      expect(await read(ben, ann)).toContain('other: (removed)');
      expect(await read(ben, ann)).not.toContain('other: three');
      // Nothing of what was deleted is there again.
      expect(await read(ann, ben)).toEqual(isWritten ? ['other: hello'] : []);
    },
  );
});

describe('a conversation that is deleted after its chat was lost', () => {
  it('takes along what was to begin another chat, when theirs has come first', async () => {
    const { ann, ben, chat } = await pair();
    lose();
    // Hers does not get through, and his does.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'lost' : null;
    await ann.write(chat, 'from ann');
    await hours(1, ann);
    await ben.write(chat, 'from ben');
    await hours(1, ben, ann);
    expect(await read(ann, ben)).toEqual(
      expect.arrayContaining(['me: from ann ...', 'other: from ben']),
    );
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(await chatWith(ann, ben)) });
    await world.settled();
    expect(await read(ann, ben)).toEqual([]);
    // It may have been on its way, so the server is asked with it once more. To her it does not come back.
    lose();
    world.office.fault = () => null;
    await hours(30, ann, ben);
    expect(await read(ann, ben)).not.toContain('me: from ann');
  });
});

describe('a chat that the server gives back', () => {
  /** Holds back the answers to one device for one kind of request until they are let go. */
  const hold = (who: Device, routes: Record<string, Promise<void>>): void => {
    world.office.onItsWay = async (route, device, isAnswer) => {
      if (isAnswer && device === who.id) await routes[route];
    };
  };
  const later = () => {
    let go = (): void => undefined;
    const held = new Promise<void>((done) => {
      go = done;
    });
    return {
      held,
      go: () => {
        go();
      },
    };
  };
  /** The answer to the list is worked on while the one to the beginning still is, or just before or after. */
  const between = [0, 15, 40];
  it.each(between)(
    'is not emptied when a beginning and the list both say so, %s turns apart',
    async (turns) => {
      const { ann, ben, chat } = await pair();
      const first = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
      lose();
      await ann.write(chat, 'three');
      await hours(2, ann, ben);
      await ben.write(chat, 'four');
      await hours(1, ann, ben);
      expect(await read(ann, ben)).toContain('other: four');
      // The later chat is gone, and the one before is there again.
      lose();
      await rounds(ann);
      for (const [id, one] of first) world.office.chats.set(id, one);
      const [list, begins] = [later(), later()];
      hold(ann, { 'GET /chat-queues': list.held, 'POST /protected-chats': begins.held });
      void ann.write(chat, 'five');
      await world.settled();
      void ann.engine.look();
      await world.settled();
      begins.go();
      for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
      list.go();
      await world.settled();
      await hours(12, ann, ben);
      await ann.write(chat, 'six');
      await hours(6, ann, ben);
      const got = await read(ben, ann);
      for (const words of ['five', 'six']) {
        expect(got.filter((line) => line === `other: ${words}`)).toHaveLength(1);
      }
    },
  );
  // The order is that in which they came, and nothing of it is missing. Below the last "(restarted)" it is
  // the one they were written in.
  it('after the other one was away: "restarted" stands between a later text and an older one', async () => {
    const { ann, ben, chat } = await pair();
    const first = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
    ben.kill();
    await ann.write(chat, 'three');
    lose();
    await world.pass(25 * HOUR);
    // A text of yesterday does not go once more by itself.
    await ann.write(chat, 'four');
    await hours(1, ann);
    await ben.restart();
    await hours(1, ben, ann);
    lose();
    for (const [id, one] of first) world.office.chats.set(id, one);
    await hours(2, ann, ben);
    await ann.write(chat, 'five');
    await hours(12, ann, ben);
    expect(await ben.reads(await chatWith(ben, ann))).toEqual([
      'other: one',
      'me: two',
      '(restarted)',
      'other: four',
      '(restarted)',
      'other: three',
      'other: five',
    ]);
    const shown = (await read(ann, ben)).filter((line) => line.startsWith('me: '));
    expect(shown.map((line) => line.slice(4, 9).trim())).toEqual(['one', 'three', 'four', 'five']);
  });
  it('instead of one that holds the word of a text taken back: the word goes once more', async () => {
    const { ann, ben, chat } = await pair();
    // Nothing on her device says any more that he has answered.
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    const message = await ann.write(chat, 'three');
    await hours(1, ben, ann);
    expect(await read(ben, ann)).toContain('other: three');
    const first = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
    lose();
    // Her word goes into a chat that Ben never sees: the server gives the one before back instead of it.
    await ann.engine.remove(chat, message);
    await hours(2, ann);
    lose();
    for (const [id, one] of first) world.office.chats.set(id, one);
    await hours(12, ann, ben);
    expect(await read(ben, ann)).not.toContain('other: three');
  });
  it('and loses again: a text that was read is not called refused', async () => {
    const { ann, ben, chat } = await pair();
    const first = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
    lose();
    world.office.onItsWay = (route, device, isAnswer) => {
      // It is there again just when another chat is begun.
      if (!isAnswer && device === ann.id && route === 'POST /protected-chats') {
        for (const [id, one] of first) world.office.chats.set(id, one);
      }
      return Promise.resolve();
    };
    // The server has the text, and its answer gets lost.
    world.office.fault = (route, device) =>
      device === ann.id && route.endsWith('/texts') && world.office.chats.has(chat)
        ? 'unanswered'
        : null;
    void ann.write(chat, 'three');
    await world.settled();
    await rounds(ben);
    expect(await read(ben, ann)).toContain('other: three');
    lose();
    world.office.fault = () => null;
    world.office.onItsWay = () => Promise.resolve();
    const states: string[] = [];
    for (let at = 0; at < 6; at += 1) {
      await hours(1, ann, ben);
      states.push(...(await read(ann, ben)).filter((line) => line.startsWith('me: three')));
    }
    expect(new Set(states)).toEqual(new Set(['me: three']));
    expect((await read(ben, ann)).filter((line) => line === 'other: three')).toHaveLength(1);
  });
});

describe('a request that was deleted while the server failed', () => {
  it('is no refusal of what came in since', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ben.engine.begin(ann.account);
    await ben.write(chat, 'one');
    await ann.engine.sync();
    world.office.fault = (route, device) =>
      device === ann.id && route.endsWith('/cleared') ? 'lost' : null;
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.settled();
    await ben.write(chat, 'two');
    await ann.engine.sync();
    expect(await ann.reads(chat)).toEqual(['other: two']);
    world.office.fault = () => null;
    await hours(4, ann);
    // Whoever deletes it now declines it. Until then it waits as it stands on the screen.
    await ann.engine.accept(chat);
    await ben.write(chat, 'three');
    await hours(2, ann, ben);
    expect(await ann.reads(chat)).toEqual(['other: two', 'other: three']);
    await ann.write(chat, 'yes');
    await hours(1, ann, ben);
    expect((await read(ben, ann)).at(-1)).toBe('other: yes');
  });
});

describe('a text that another one crossed', () => {
  /** Ben writes without having read Ann's last text. */
  const crossed = async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'Do NOT send the money.');
    await ben.write(chat, 'Off to the bank.');
    await ann.engine.sync();
    await world.settled();
    expect((await read(ann, ben)).at(-1)).toBe('other: Off to the bank.');
    expect((await read(ben, ann)).some((line) => line.includes('NOT'))).toBe(false);
    return { ann, ben, chat };
  };
  it.each(['ann', 'ben', null])(
    'comes all the same when the chat is lost, and %s writes',
    async (who) => {
      const { ann, ben, chat } = await crossed();
      lose();
      if (who !== null) await (who === 'ann' ? ann : ben).write(chat, 'hello');
      await hours(3, ann, ben);
      const got = (await read(ben, ann)).filter((line) => line === 'other: Do NOT send the money.');
      expect(got).toHaveLength(1);
    },
  );
  it('says that it may not have been read when it is of another day', async () => {
    const unread = async (hasRead: boolean) => {
      const { ann, ben, chat } = await crossed();
      if (!hasRead) ben.kill();
      await world.pass(21 * HOUR);
      lose();
      if (!hasRead) await ben.restart();
      const has = (await read(ben, ann)).some((line) => line.includes('NOT'));
      await ben.write(chat, 'hello');
      await hours(3, ann, ben);
      const page = { chat: ann.shown(chat), before: null, limit: 30 };
      const lines = (await chatsOf(ann.engine).thread(page))?.lines ?? [];
      const own = lines.filter((line) => line.type === 'text' && line.isOwn);
      return { has, doubts: own.map((line) => line.type === 'text' && line.mayBeUnread) };
    };
    expect(await unread(false)).toEqual({ has: false, doubts: [false, true] });
    world = new World();
    // What he had read he says, also in the chat that follows.
    expect(await unread(true)).toEqual({ has: true, doubts: [false, false] });
  });
  it('counts as read when the next text of the other one says so', async () => {
    const { ann, ben, chat } = await crossed();
    await rounds(ben);
    await ben.write(chat, 'I read it now.');
    await rounds(ann);
    let sent = 0;
    const before = world.office.onItsWay;
    world.office.onItsWay = (route, device, isAnswer) => {
      if (!isAnswer && device === ann.id && route === 'POST /protected-chats') sent += 1;
      return before(route, device, isAnswer);
    };
    lose();
    await hours(3, ann);
    expect(sent).toBe(0);
  });
});

describe('texts written while the server has a lost chat again', () => {
  it.each(['it stays', 'it is lost once more'])(
    'come behind the one whose answer is still awaited in the other chat: %s',
    async (then) => {
      const { ann, ben, chat } = await pair();
      const before = world.office.chats.get(chat);
      if (before === undefined) throw new Error('The server has no such chat.');
      lose();
      await ann.write(chat, 'three');
      await hours(2, ann, ben);
      const later = await chatWith(ann, ben);
      expect(later).not.toBe(chat);
      world.office.fault = (route) => (route === 'POST /chat-queues/{id}/texts' ? 'silent' : null);
      void ann.write(later, 'four');
      await world.settled();
      world.office.fault = () => null;
      lose();
      world.office.chats.set(chat, before);
      void ann.engine.sync();
      await world.settled();
      const { chats } = ann.engine.kept;
      expect([chats.has(chat), chats.has(later)]).toEqual([true, true]);
      if (then !== 'it stays') lose();
      void ann.write(chat, 'five');
      await world.pass(300);
      await hours(4, ann, ben);
      const [wrote, got] = await bothRead(ann, ben);
      expect(got?.slice(-2)).toEqual(['four', 'five']);
      expect(wrote?.slice(-2)).toEqual(['four', 'five']);
    },
  );
});

describe('"Delete message" pressed while the text is on its way to another chat', () => {
  const shownTo = async (who: Device, other: Device): Promise<string[]> => {
    const thread = await chatsOf(who.engine).thread({
      chat: who.shown(await chatWith(who, other)),
      before: null,
      limit: 50,
    });
    return (thread?.lines ?? []).flatMap((line) =>
      line.type === 'text' && line.content?.t === 'text' ? [line.content.body ?? ''] : [],
    );
  };
  it.each(Array.from({ length: 24 }, (_, at) => at * 6))(
    'takes it back all the same: %i steps into the round',
    async (steps) => {
      const { ann, ben, chat } = await pair();
      const secret = await ann.write(chat, 'a secret');
      await rounds(ben);
      lose();
      const shown = ann.shown(chat);
      const round = ann.write(chat, 'next');
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      await ann.engine.remove(shown, secret);
      await round;
      await hours(4, ann, ben);
      expect(await shownTo(ann, ben)).not.toContain('a secret');
      expect(await shownTo(ben, ann)).not.toContain('a secret');
      expect(await shownTo(ben, ann)).toContain('next');
    },
  );
  it('takes it back when the server has the lost chat again', async () => {
    let between = 0;
    for (let steps = 0; steps < 400; steps += 10) {
      world = new World();
      const { ann, ben, chat } = await pair();
      const secret = await ann.write(chat, 'a secret');
      await rounds(ben, ann);
      const before = world.office.chats.get(chat);
      if (before === undefined) throw new Error('The server has no such chat.');
      lose();
      await ann.write(chat, 'next');
      await hours(3, ann, ben);
      lose();
      world.office.chats.set(chat, before);
      const round = ann.engine.sync();
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      const { chats, moved } = ann.engine.kept;
      const isBetween = chats.has(chat) && !moved.has(chat) && ann.chat(chat).last === null;
      if (isBetween) between += 1;
      await ann.engine.remove(ann.shown(chat), secret);
      await round;
      await hours(4, ann, ben);
      expect(await shownTo(ann, ben)).not.toContain('a secret');
      expect(await shownTo(ben, ann)).not.toContain('a secret');
    }
    expect(between).toBeGreaterThan(0);
  });
  it.each([1, 30])(
    'takes back a first text also when the other one begins the next chat, accepted after %s hours',
    async (later) => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ann.engine.begin(ben.account);
      const secret = await ann.write(chat, 'a secret');
      await rounds(ben);
      expect(await shownTo(ben, ann)).toContain('a secret');
      await ben.engine.accept(chat);
      // The server has the word of it, and Ben has not fetched it when the chat is lost.
      world.office.fault = (_route, device) => (device === ben.id ? 'lost' : null);
      await ann.engine.remove(ann.shown(chat), secret);
      await world.settled();
      expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
      world.office.fault = () => null;
      lose();
      await ben.write(await chatWith(ben, ann), 'who is this?');
      await hours(later, ann, ben);
      await ann.engine.accept(await chatWith(ann, ben));
      await hours(4, ann, ben);
      expect(await shownTo(ann, ben)).toContain('who is this?');
      expect(await shownTo(ann, ben)).not.toContain('a secret');
      expect(await shownTo(ben, ann)).not.toContain('a secret');
    },
  );
  it('takes back one the first try of which has no answer', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) =>
      route === 'POST /chat-queues/{id}/texts' ? 'unanswered' : null;
    const secret = await ann.write(chat, 'a secret');
    await ann.engine.remove(ann.shown(chat), secret);
    world.office.fault = () => null;
    await hours(4, ann, ben);
    expect(await shownTo(ann, ben)).not.toContain('a secret');
    expect(await shownTo(ben, ann)).not.toContain('a secret');
  });
});

describe('a chat whose beginning had no answer, and that the server loses as well', () => {
  /** What the other one can read of all that stands as sent at its author. */
  const isAllRead = async (author: Device, reader: Device): Promise<void> => {
    const [here, there] = [await chatWith(author, reader), await chatWith(reader, author)];
    const read = await reader.reads(there);
    for (const line of await author.reads(here)) {
      if (!line.startsWith('me: ')) continue;
      expect(line).not.toMatch(/ \.\.\.$/u);
      expect(read).toContain(line.replace('me: ', 'other: '));
    }
  };
  /** The server takes the next beginning, and this device hears nothing more of it. */
  const deafAfterBeginning = (who: Device): void => {
    let isAway = false;
    world.office.fault = (route, device) => {
      if (device !== who.id) return null;
      if (isAway) return 'lost';
      if (route !== 'POST /protected-chats') return null;
      isAway = true;
      return 'unanswered';
    };
  };

  it.each([
    ['the one who was asked', 0],
    ['the one who was asked', 1],
    ['the one who was asked', 3],
    ['the one who asked', 0],
    ['the one who asked', 1],
    ['the one who asked', 3],
  ])('%s begins it anew, after %d texts of the other one', async (which, count) => {
    const { ann, ben, chat } = await pair();
    const [who, other] = which === 'the one who asked' ? [ann, ben] : [ben, ann];
    lose();
    deafAfterBeginning(who);
    await who.engine.sync();
    await who.write(chat, 'three');
    await world.pass(30);
    await rounds(other);
    const there = await chatWith(other, who);
    for (let text = 0; text < count; text += 1) await other.write(there, `there ${String(text)}`);
    await world.pass(30);
    lose();
    world.office.fault = () => null;
    await hours(1, who, other);
    await who.write(await chatWith(who, other), 'last of the one');
    await other.write(await chatWith(other, who), 'last of the other');
    await hours(6, who, other);
    await isAllRead(who, other);
    await isAllRead(other, who);
  });

  it.each(['the one who was asked', 'the one who asked'])(
    'is there again later, and %s goes on in it at once and without a pile of changes',
    async (which) => {
      const { ann, ben, chat } = await pair();
      const [who, other] = which === 'the one who asked' ? [ann, ben] : [ben, ann];
      const own = await chatWith(who, other);
      lose();
      deafAfterBeginning(who);
      await who.engine.sync();
      await who.write(own, 'three');
      await world.pass(30);
      await rounds(other);
      await other.write(await chatWith(other, who), 'there');
      const [again] = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
      if (again === undefined) throw new Error('nothing was begun');
      lose();
      await other.write(chat, 'four');
      world.office.fault = () => null;
      await hours(2, who, other);
      // Taken back a moment before: the word that says so goes once more after each loss.
      const back = await who.write(await chatWith(who, other), 'not this');
      await rounds(other);
      await who.engine.remove(await chatWith(who, other), back);
      lose();
      world.office.chats.set(...again);
      const before = again[1].envelopes.length;
      await who.write(await chatWith(who, other), 'after');
      await hours(1, who, other);
      expect(await other.reads(await chatWith(other, who))).toContain('other: after');
      await hours(24, who, other);
      await isAllRead(who, other);
      expect(await other.reads(await chatWith(other, who))).not.toContain('other: not this');
      expect(world.office.chats.get(again[0])?.envelopes.length).toBeLessThan(before + 10);
    },
  );

  it('is the first one of two people', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    deafAfterBeginning(ann);
    await ann.write(chat, 'one');
    await world.pass(30);
    await rounds(ben);
    await ben.engine.accept(await chatWith(ben, ann));
    for (const text of ['two', 'three', 'four']) await ben.write(await chatWith(ben, ann), text);
    await world.pass(900);
    lose();
    world.office.fault = () => null;
    await hours(1, ann, ben);
    await ann.write(chat, 'five');
    await hours(3, ann, ben);
    await isAllRead(ann, ben);
    await isAllRead(ben, ann);
  });

  it.each([
    ['at once', 0, 0],
    ['at once', 3, 0],
    ['at once', 0, 1],
    ['at once', 3, 1],
    ['while there are no keys', 0, 0],
    ['while there are no keys', 3, 0],
    ['while there are no keys', 0, 1],
    ['while there are no keys', 3, 1],
  ])(
    'is read by both in the end when it is lost %s, after %d texts and %d later ones',
    async (when, count, later) => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ann.engine.begin(ben.account);
      deafAfterBeginning(ann);
      await ann.write(chat, 'one');
      await world.pass(30);
      await rounds(ben);
      await ben.engine.accept(await chatWith(ben, ann));
      for (let text = 0; text < count; text += 1) {
        await ben.write(await chatWith(ben, ann), `there ${String(text)}`);
      }
      await world.pass(when === 'at once' ? 60 : 900);
      lose();
      const hasNoKeys = when !== 'at once';
      world.office.fault = (route, device) =>
        hasNoKeys && device === ann.id && route === 'POST /chat-packages'
          ? new ServerRefusal(429, 'daily_limit_reached', null)
          : null;
      await hours(3, ann, ben);
      if (later > 0) await ann.write(await chatWith(ann, ben), 'later');
      await hours(3, ann, ben);
      // Nobody has to do anything for it, and it may take until there are keys again.
      world.office.fault = () => null;
      await hours(30, ann, ben);
      await isAllRead(ann, ben);
      await isAllRead(ben, ann);
    },
  );

  it('takes another key only after a while when nothing was lost before', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    world.office.fault = (route) => (route === 'POST /protected-chats' ? 'lost' : null);
    await ann.write(chat, 'one');
    await world.pass(500);
    const asked = world.office.asked().filter((route) => route === 'POST /chat-packages');
    expect(asked).toHaveLength(1);
    world.office.fault = () => null;
    await hours(1, ann, ben);
    expect(world.office.chats.has(chat)).toBe(true);
    // However long it goes on, the text waits for no key.
    const cat = await world.device('cat');
    const other = await ann.engine.begin(cat.account);
    world.office.fault = (route) => (route === 'POST /protected-chats' ? 'lost' : null);
    await ann.write(other, 'hello');
    await world.pass(3 * HOUR);
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ann.reads(await chatWith(ann, cat))).toEqual(['me: hello']);
    await hours(1, cat);
    expect(await cat.reads(await chatWith(cat, ann))).toEqual(['other: hello']);
  });

  it('keeps its id, and takes no more keys, when the server has it', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    deafAfterBeginning(ann);
    await ann.write(chat, 'one');
    await world.pass(30);
    world.office.fault = () => null;
    world.office.asked();
    await hours(1, ann, ben);
    expect(world.office.asked().filter((route) => route.includes('packages'))).toEqual([]);
    expect(world.office.chats.has(chat)).toBe(true);
    expect(await ann.reads(chat)).toEqual(['me: one']);
  });
});
