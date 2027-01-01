import { afterEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// A chat is read, the server is asked, and something is written because of both. Whatever happened while
// the answer was on its way is newer than what was read. Each test lets one thing happen just then.

type Queue = ProtectedRoutes['GET /chat-queues']['answer']['queues'][number];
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
  return { ann, ben, chat };
}
/**
 * The next answer of the server to one kind of question is late: it was made, and is on its way until
 * `comes` is called. `isUnderWay`: one is.
 */
function late(who: Device, isIt: (route: string) => boolean) {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  let isUnderWay = false;
  const before = world.office.onItsWay;
  world.office.onItsWay = async (route, device, isAnswer) => {
    if (isUnderWay || !isAnswer || device !== who.id || !isIt(route)) {
      return before(route, device, isAnswer);
    }
    isUnderWay = true;
    await promise;
  };
  return {
    isUnderWay: () => isUnderWay,
    comes: async (): Promise<void> => {
      resolve();
      await world.settled();
    },
  };
}
const viewOf = async (who: Device) => (await chatsOf(who.engine).list(null))[0];
const lose = (): [Uuid, unknown][] => {
  const lost = [...world.office.chats].filter(([, { kind }]) => kind === 'dm');
  for (const [id] of lost) world.office.chats.delete(id);
  return lost;
};

describe('whom somebody has blocked', () => {
  it('is not undone by an answer from before', async () => {
    const { ann, ben } = await pair();
    const chats = chatsOf(ann.engine);
    const asked = await chats.beforeBlocked(null);
    // The answer is made here, and is late. The server hears of the block at once.
    await chats.block({ person: ben.account, isBlocked: true });
    await world.pass(60);
    expect(world.office.blocks.size).toBe(1);
    expect(await chats.setBlocked({ asked, people: [] })).toBe(true);
    expect(await chats.list(null)).toEqual([]);
    // Asked again, the server says what is true now.
    const again = await chats.beforeBlocked(null);
    expect(await chats.setBlocked({ asked: again, people: [] })).toBe(true);
    expect(await chats.list(null)).toHaveLength(1);
  });
  it('is not undone by one that was made before the server had heard of it', async () => {
    const { ann, ben } = await pair();
    const chats = chatsOf(ann.engine);
    world.office.fault = () => 'lost';
    await chats.block({ person: ben.account, isBlocked: true });
    await world.settled();
    const asked = await chats.beforeBlocked(null);
    world.office.fault = () => null;
    await world.pass(HOUR);
    expect(world.office.blocks.size).toBe(1);
    await chats.setBlocked({ asked, people: [] });
    expect(await chats.list(null)).toEqual([]);
  });
  it('is what the later one of two answers says, whichever comes first', async () => {
    const { ann, ben } = await pair();
    const chats = chatsOf(ann.engine);
    const first = await chats.beforeBlocked(null);
    const second = await chats.beforeBlocked(null);
    expect(await chats.setBlocked({ asked: second, people: [ben.account] })).toBe(true);
    expect(await chats.setBlocked({ asked: first, people: [] })).toBe(false);
    expect(await chats.list(null)).toEqual([]);
  });
});

describe('how much is unread', () => {
  it.each([false, true])(
    'is the same after a chat was lost, and there is one more text; it is there again: %s',
    async (isBack) => {
      const { ann, ben, chat } = await pair();
      world.office.hasFrames = false;
      for (let at = 0; at < 5; at += 1) await ann.write(chat, String(at));
      await ben.engine.look();
      await world.settled();
      expect(await viewOf(ben)).toMatchObject({ unread: 5 });
      const lost = lose();
      await ann.write(chat, 'after');
      for (let hour = 0; hour < 3; hour += 1) {
        for (const who of [ann, ben]) await who.engine.look();
        await world.pass(HOUR);
      }
      expect(await viewOf(ben)).toMatchObject({ unread: 6 });
      if (isBack) {
        lose();
        for (const [id, one] of lost) world.office.chats.set(id, one as never);
        for (let hour = 0; hour < 3; hour += 1) {
          for (const who of [ann, ben]) await who.engine.look();
          await world.pass(HOUR);
        }
        expect(ben.engine.kept.chats.has(chat)).toBe(true);
        expect(await viewOf(ben)).toMatchObject({ unread: 6 });
      }
      // Seen up to the third of them, and then all.
      const thread = await chatsOf(ben.engine).thread({
        chat: ben.shown(chat),
        before: null,
        limit: 50,
      });
      const [, , third] = (thread?.lines ?? []).filter(
        (line) =>
          line.type === 'text' &&
          !line.isOwn &&
          line.content?.t === 'text' &&
          line.content.body !== 'one',
      );
      if (third === undefined) throw new Error('He has read them.');
      await chatsOf(ben.engine).markRead({ chat: ben.shown(chat), upTo: third.stands });
      expect(await viewOf(ben)).toMatchObject({ unread: 3 });
      const last = thread?.lines.at(-1);
      if (last === undefined) throw new Error('no line');
      await chatsOf(ben.engine).markRead({ chat: ben.shown(chat), upTo: last.stands });
      expect(await viewOf(ben)).toMatchObject({ unread: 0 });
    },
  );
});

describe('a list of chats that is not whole', () => {
  it('ends no chat that is missing in it', async () => {
    const [ann, ben, eve] = [
      await world.device('ann'),
      await world.device('ben'),
      await world.device('eve'),
    ];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    // Eve asks, and nobody has answered her.
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'hello');
    await ann.engine.look();
    await world.settled();
    let isCut = true;
    lyingServer(world, (account, route, answer: object) => {
      if (!isCut || account !== ann.account || route !== 'GET /chat-queues') return answer;
      // A row nobody can read stands for the ones that are missing.
      return { ...answer, queues: [{ of: 'no use' }] };
    });
    await ann.restart();
    for (let hour = 0; hour < 3; hour += 1) {
      await ann.engine.look();
      await world.pass(HOUR);
    }
    expect(ann.chat(chat).isOver).toBe(false);
    expect(ann.chat(hers).isOver).toBe(false);
    isCut = false;
    await ann.engine.look();
    await world.settled();
    expect(ann.chat(hers).isOver).toBe(false);
  });
});

describe('while an answer is on its way', () => {
  it('a text that leaves once more cannot be discarded: it may have arrived', async () => {
    const { ann, ben, chat } = await pair();
    let isRefused = false;
    world.office.fault = (route, device) => {
      if (isRefused || device !== ann.id || !route.endsWith('/texts')) return null;
      isRefused = true;
      return new ServerRefusal(409, 'epoch_over');
    };
    // The server has said no to the first try. The second one is taken, and nobody hears of it yet.
    const held = late(ann, (route) => route.endsWith('/texts'));
    const message = await ann.write(chat, 'three');
    expect(held.isUnderWay()).toBe(true);
    expect(await ann.engine.discard(message)).toBe(false);
    await held.comes();
    await ann.write(chat, 'four');
    await world.pass(60);
    expect((await ben.reads(chat)).slice(-2)).toEqual(['other: three', 'other: four']);
  });

  it('a no is not said of the next text when the one it was for is gone', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    let isRefused = false;
    let isUnderWay = false;
    let resolve = (): void => undefined;
    const comes = new Promise<void>((done) => {
      resolve = done;
    });
    world.office.fault = (route, device) => {
      if (isRefused || device !== ann.id || route !== 'POST /chat-packages') return null;
      isRefused = true;
      return new ServerRefusal(400, 'invalid_request');
    };
    world.office.onItsWay = async (route, device) => {
      if (isUnderWay || device !== ann.id || route !== 'POST /chat-packages') return;
      isUnderWay = true;
      await comes;
    };
    const first = await ann.write(chat, 'one');
    expect(isUnderWay).toBe(true);
    await ann.write(chat, 'two');
    expect(await ann.engine.discard(first)).toBe(true);
    resolve();
    await world.pass(HOUR);
    await ben.engine.look();
    await world.settled();
    expect(await ann.reads(chat)).toEqual(['me: two']);
    const his = (await chatsOf(ben.engine).list(null))[0];
    expect(await ben.reads(his?.chat ?? '')).toEqual(['other: two']);
  });

  it('two questions for a chat with one person begin one chat', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const { engine } = ann;
    const [one, two] = await Promise.all([engine.begin(ben.account), engine.begin(ben.account)]);
    expect(one).toBe(two);
  });

  it('a newer list that is named meanwhile is still asked for', async () => {
    const { ann, ben, chat } = await pair();
    const names = (number: number): Promise<void> =>
      ann.engine.kept.move((move) => {
        move.changeChat(chat, { newestLists: number });
        return Promise.resolve();
      });
    // Its people are read once, so that the next answer is "nothing is newer".
    await names(ann.chat(chat).lists + 1);
    await ann.write(chat, 'three');
    const { lists } = ann.chat(chat);
    await names(lists + 1);
    const held = late(ann, (route) => route.endsWith('/people'));
    await ann.write(chat, 'four');
    expect(held.isUnderWay()).toBe(true);
    await names(lists + 5);
    await held.comes();
    expect(ann.chat(chat)).toMatchObject({ lists, newestLists: lists + 5 });
    world.office.asked();
    await ann.write(chat, 'five');
    const asked = world.office.asked(ann.account).filter((route) => route.endsWith('/people'));
    expect(asked.length).toBeGreaterThan(0);
    await world.pass(HOUR);
    expect(await ben.reads(chat)).toContain('other: five');
  });

  it('a code that is shown meanwhile is not ended by what was said of the one before', async () => {
    const { ann } = await pair();
    const web = await world.device('ann', 'Browser');
    const [phone, browser] = [chatsOf(ann.engine), chatsOf(web.engine)];
    const first = await browser.showCode(null);
    const { request } = await phone.readCode({ text: first.text });
    world.office.hasFrames = false;
    await phone.connect({ request });
    // The answer to the first one is on its way when the person asks for another code.
    const held = late(web, (route) => route.startsWith('GET /chat-devices/pairings'));
    void web.engine.sync();
    await world.settled();
    expect(held.isUnderWay()).toBe(true);
    void web.engine.kept.move((move) => {
      move.put('notes', 'code', '', 0, 'another one');
      return Promise.resolve();
    });
    await held.comes();
    expect(await web.engine.kept.get('notes', 'code')).toBe('another one');
    expect((await browser.device(null)).hasCodeFailed).toBe(false);
  });
});

describe('while the turn of a chat is waited for', () => {
  /** Ann, whose server tells her what `tells` makes of the list of her chats. */
  async function withLies() {
    let tells = (queues: readonly Queue[]): readonly Queue[] => queues;
    let anns: Uuid | null = null;
    lyingServer(world, (account, route, answer: object) =>
      account === anns && route === 'GET /chat-queues'
        ? { ...answer, queues: tells((answer as { queues: Queue[] }).queues) }
        : answer,
    );
    const ann = await world.device('ann');
    anns = ann.account;
    const look = async (): Promise<void> => {
      void ann.engine.look();
      await world.settled();
    };
    return { ann, look, tell: (how: typeof tells) => (tells = how) };
  }

  it('a chat that has opened meanwhile is not set aside under another name', async () => {
    const { ann, look, tell } = await withLies();
    const [ben, eve] = [await world.device('ben'), await world.device('eve')];
    const chat = await ben.engine.begin(ann.account);
    world.office.hasFrames = false;
    const held = late(ann, (route) => route.endsWith('/invitation'));
    await ben.write(chat, 'from ben');
    await look();
    expect(held.isUnderWay()).toBe(true);
    expect(ann.chat(chat).status).toBeNull();
    // The server names another person while the invitation is on its way.
    tell((queues) => queues.map((one) => ({ ...one, person: eve.account })));
    await look();
    await held.comes();
    expect(ann.chat(chat).people).toContain(ben.account);
    expect(ann.engine.setAside.get(chat)).not.toBe('wrong_person');
    expect(await ann.reads(chat)).toEqual(['other: from ben']);
  });

  it('a request that is named again meanwhile is not over', async () => {
    const { ann, look, tell } = await withLies();
    const [ben, dora, eve] = [
      await world.device('ben'),
      await world.device('dora'),
      await world.device('eve'),
    ];
    const friend = await ann.engine.begin(ben.account);
    await ann.write(friend, 'one');
    const request = await dora.engine.begin(ann.account);
    await dora.write(request, 'may I');
    await look();
    expect(ann.chat(request)).toMatchObject({ waitsForYes: true, isOver: false });
    // Two strangers are taken in one after the other, and what opens their chats is late.
    world.office.hasFrames = false;
    for (const who of [eve, await world.device('fay')]) {
      await who.write(await who.engine.begin(ann.account), 'hello');
    }
    const isInvitation = (route: string): boolean => route.endsWith('/invitation');
    const first = late(ann, isInvitation);
    await look();
    expect(first.isUnderWay()).toBe(true);
    // The next list comes without the two chats that are known.
    tell((queues) => queues.filter(({ chat }) => chat !== friend && chat !== request));
    await look();
    expect(ann.chat(request).isOver).toBe(true);
    const second = late(ann, isInvitation);
    await first.comes();
    expect(second.isUnderWay()).toBe(true);
    // A text to Ben holds the turn of his chat, and what follows the strangers waits for that.
    const text = late(ann, (route) => route.endsWith('/texts'));
    void ann.write(friend, 'two');
    await world.settled();
    expect(text.isUnderWay()).toBe(true);
    await second.comes();
    // Both are named again.
    tell((queues) => queues);
    await look();
    expect(ann.chat(request).isOver).toBe(false);
    await text.comes();
    expect(ann.chat(request).isOver).toBe(false);
  });

  it.each(['lost', 'unanswered'] as const)(
    'a chat with a change on its way is not left for the one before; the change is %s',
    async (way) => {
      const { ann, ben, chat } = await pair();
      const rounds = async (count: number): Promise<void> => {
        for (let round = 0; round < count; round += 1) {
          for (const who of [ann, ben]) {
            await who.engine.look();
            await world.settled();
          }
          await world.pass(HOUR);
        }
      };
      const lost = lose();
      await ann.write(chat, 'three');
      await rounds(3);
      const later = ann.engine.kept.chatOf(chat);
      expect(later).not.toBe(chat);
      // A second device of his has to be let in.
      const web = await world.device('ben', 'Browser');
      const { text } = await chatsOf(web.engine).showCode(null);
      const { request } = await chatsOf(ben.engine).readCode({ text });
      world.office.fault = (route, device) =>
        [ann.id, ben.id].includes(device) && route.endsWith('/changes') ? way : null;
      await chatsOf(ben.engine).connect({ request });
      await world.pass(60);
      await ann.engine.look();
      await world.settled();
      if (way === 'lost') expect(ben.chat(later).pending).not.toBeNull();
      // The server has the one before again, and later the other one: each time both go on.
      const goesOn = async (words: string): Promise<void> => {
        await rounds(1);
        world.office.fault = () => null;
        await ann.write(chat, `${words} of ann`);
        await ben.write(chat, `${words} of ben`);
        await rounds(12);
        const [hers, his] = [await ann.reads(chat), await ben.reads(chat)];
        expect(his.filter((line) => line === `other: ${words} of ann`)).toHaveLength(1);
        expect(hers.filter((line) => line === `other: ${words} of ben`)).toHaveLength(1);
        expect([...hers, ...his].filter((line) => line.endsWith('...'))).toEqual([]);
      };
      const second = lose();
      for (const [id, one] of lost) world.office.chats.set(id, one as never);
      if (way === 'lost') {
        // It was made for that chat, and may be there: it has its answer before he leaves.
        const { pending } = ben.chat(later);
        await ben.engine.look();
        await world.settled();
        expect(ben.engine.kept.chatOf(chat)).toBe(later);
        expect(ben.chat(later).pending).toEqual(pending);
      }
      await goesOn('four');
      expect(ben.engine.kept.chatOf(later)).toBe(chat);
      lose();
      for (const [id, one] of second) world.office.chats.set(id, one as never);
      await goesOn('five');
    },
  );
});

describe('how often a device asks', () => {
  it('is a few times an hour while what it began in a second chat with somebody has no answer', async () => {
    let isLying = false;
    let anns: Uuid | null = null;
    let other: object | null = null;
    lyingServer(world, (account, route, answer: object) => {
      if (!route.endsWith('/invitation')) return answer;
      if (account !== anns) other ??= answer;
      else if (isLying) return { ...other, place: (answer as { place: number }).place };
      return answer;
    });
    const [ann, ben, eve] = [
      await world.device('ann'),
      await world.device('ben'),
      await world.device('eve'),
    ];
    anns = ann.account;
    const rounds = async (count: number, seconds: number): Promise<void> => {
      for (let round = 0; round < count; round += 1) {
        for (const who of [ben, ann]) {
          void who.engine.look();
          await world.settled();
        }
        await world.pass(seconds);
      }
    };
    // An invitation that belongs to a chat of two others.
    await eve.write(await eve.engine.begin(ben.account), 'for ben');
    await rounds(1, 1);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await rounds(1, 60);
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await rounds(2, 60);
    // The server loses the chat. She does not get into the one he begins then.
    isLying = true;
    for (const [id, { kind, people }] of [...world.office.chats]) {
      if (kind === 'dm' && people.has(ann.account)) world.office.chats.delete(id);
    }
    await ben.write(chat, 'three');
    await rounds(6, 600);
    const second = [...world.office.chats.values()].find(
      ({ kind, people }) => kind === 'dm' && people.has(ann.account),
    );
    if (second === undefined) throw new Error('He has begun one.');
    world.office.fault = (route, device) =>
      device === ann.id && /periods$|protected-chats$/u.test(route) ? 'lost' : null;
    await ann.engine.accept(second.chat).catch(() => undefined);
    await ann.write(second.chat, 'there');
    expect(ann.chat(second.chat).pending).not.toBeNull();
    world.office.asked();
    await ann.write(chat, 'here');
    expect(world.office.asked(ann.account).length).toBeLessThan(20);
    for (let hour = 0; hour < 6; hour += 1) {
      await world.pass(HOUR);
      expect(world.office.asked(ann.account).length).toBeLessThan(60);
    }
    world.office.fault = () => null;
    isLying = false;
    await rounds(12, HOUR);
    const his = await chatsOf(ben.engine).list(null);
    const texts = (await Promise.all(his.map((one) => ben.reads(one.chat)))).flat();
    expect(texts).toContain('other: here');
    // The one in the second chat gets there as well, and only so it stands as sent.
    expect(texts).toContain('other: there');
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(second.chat),
      before: null,
      limit: 50,
    });
    const there = thread?.lines.find(
      (line) => line.type === 'text' && line.content?.t === 'text' && line.content.body === 'there',
    );
    expect(there).toMatchObject({ state: 'sent', mayBeUnread: false });
  });
});

// The three ways to write what was decided before the server was asked, each by itself.
describe('a step for something that is another one by now', () => {
  const nobody = '00000000-0000-4000-8000-0000000000ff';
  const nothing = (): Promise<void> => Promise.reject(new Error('It was done all the same.'));

  it('is not done for a chat with somebody else, nor in another period', async () => {
    const { ann, chat } = await pair();
    const { kept } = ann.engine;
    const row = ann.chat(chat);
    expect(await kept.still(row, () => Promise.resolve())).toBe(true);
    expect(await kept.still({ ...row, people: [ann.account, nobody] }, nothing)).toBe(false);
    expect(await kept.still({ ...row, chat: world.newId() }, nothing)).toBe(false);
    if (row.status === null) throw new Error('She is in it.');
    const status = { ...row.status, period: row.status.period + 1 };
    expect(await kept.still({ ...row, status }, nothing)).toBe(false);
    // What is written goes by the row of now.
    await kept.still({ ...row, unread: 99 }, (move, now) => {
      move.changeChat(chat, { wantsChange: now.wantsChange });
      return Promise.resolve();
    });
    expect(ann.chat(chat).unread).toBe(row.unread);
  });

  it('is not done for a beginning that is on its way no more, or for another one', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const { kept } = ann.engine;
    const chat = await ann.engine.begin(ben.account);
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'lost' : null;
    await ann.write(chat, 'one');
    const { pending } = ann.chat(chat);
    if (pending?.way !== 'start') throw new Error('It is on its way.');
    expect(await kept.stillPending(chat, pending, () => Promise.resolve())).toBe(true);
    const { prepared } = pending;
    const other = { ...pending, prepared: { ...prepared, period: prepared.period + 1 } };
    expect(await kept.stillPending(chat, other, nothing)).toBe(false);
    world.office.fault = () => null;
    await world.pass(HOUR);
    expect(ann.chat(chat).pending).toBeNull();
    expect(await kept.stillPending(chat, pending, nothing)).toBe(false);
  });

  it('is not done for a text that waits no more, in another chat, or was encrypted anew', async () => {
    const { ann, chat } = await pair();
    const { kept } = ann.engine;
    world.office.fault = (route, device) =>
      device === ann.id && route.endsWith('/texts') ? 'lost' : null;
    await ann.write(chat, 'three');
    const [row] = await kept.outgoing(chat);
    if (row?.sealed == null) throw new Error('It is on its way.');
    const isStill = (was: typeof row): Promise<boolean> =>
      kept.move(async (move) => (await move.stillWaits(was)) !== null);
    const { sealed } = row;
    expect(await isStill(row)).toBe(true);
    expect(await isStill({ ...row, chat: world.newId() })).toBe(false);
    expect(await isStill({ ...row, sealed: null })).toBe(false);
    const anew = { ...sealed, sendNumber: sealed.sendNumber + 1 };
    expect(await isStill({ ...row, sealed: anew })).toBe(false);
    world.office.fault = () => null;
    await world.pass(HOUR);
    expect(await isStill(row)).toBe(false);
  });
});
