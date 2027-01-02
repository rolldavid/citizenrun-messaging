import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { HistoryLine, Uuid } from '../types.ts';
import { isInCopy, lineOf, orderOfCopied, renewed } from './archive-lines.ts';
import { chatsOf } from './chats.ts';

// Somebody comes back with a passkey while something is still on its way into the copy: what another device put in a
// little later arrives as well, whatever clock this one goes by.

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
/** What the page draws, and no line that is only kept. */
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (
    (await chatsOf(who.engine).thread({ chat: who.shown(chat), before: null, limit: 50 }))?.lines ??
    []
  ).flatMap((line) => {
    if (line.type !== 'text') return [];
    const body = line.content?.t === 'text' ? line.content.body : '(removed)';
    const isMine = line.from === who.account;
    return [`${isMine ? 'me' : 'other'}: ${body ?? ''}${line.state === 'sending' ? ' ...' : ''}`];
  });
const bodies = (lines: readonly string[]): string[] =>
  lines.map((line) => line.replace(/^\w+: /, ''));
const copyOf = (who: Device) => chatsOf(who.engine).copy(null);

describe('a browser that comes back beside an open phone', () => {
  const all = (['phone', 'ben'] as const).flatMap((who) =>
    [-1, 0, 3, 10].map((at) => ({ who, at })),
  );
  it.each(all)('gets what $who wrote at that moment ($at)', async ({ who, at }) => {
    const { ann, ben, chat } = await talk();
    const by = who === 'ben' ? ben : ann;
    if (at < 0) await by.write(chat, 'gap');
    const fresh = await world.device('ann', 'New browser');
    const coming = fresh.engine.places.comeBack(fresh.touch(1), null);
    for (let n = 0; n < at * 20; n += 1) await Promise.resolve();
    if (at >= 0) await by.write(chat, 'gap');
    await coming;
    await world.pass(3_600);
    expect((await words(fresh, chat)).sort()).toEqual(
      ['me: one', 'other: two', who === 'ben' ? 'other: gap' : 'me: gap'].sort(),
    );
    expect(await copyOf(fresh)).toMatchObject({ state: 'ready', isComing: false });
  });

  it('gets what the phone had read and put into the copy only later', async () => {
    const { ann, ben, chat } = await talk();
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /chat-copy/pieces' ? 'lost' : null;
    await ann.write(chat, 'late one');
    await ben.write(chat, 'late two');
    await world.pass(5);
    ann.kill();
    world.office.fault = () => null;
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    expect(await copyOf(fresh)).toMatchObject({ isComing: true });
    await world.pass(600);
    expect(await copyOf(fresh)).toMatchObject({ isComing: false });
    await ann.restart();
    await world.pass(6 * 3_600);
    const lines = ['me: one', 'other: two', 'me: late one', 'other: late two'];
    expect(await words(fresh, chat)).toEqual(lines);
    // Nor does it look for ever.
    await world.pass(8 * 86_400);
    world.office.asked();
    await world.pass(86_400);
    const looks = world.office.asked(ann.account).filter((route) => route === 'GET /chat-copy');
    expect(looks.length).toBeLessThanOrEqual(4);
  });

  it.each([0, -60, -600, -3_000, 3_000])(
    'gets all of it with a clock that is off by %i seconds',
    async (off) => {
      const { ann, ben, chat } = await talk();
      await ben.write(chat, 'three');
      await ann.write(chat, 'four');
      await world.pass(30);
      const { id } = ann;
      // The last two were written in the same second: the server gave them their places, and the copy keeps them.
      const before = ['me: one', 'other: two', 'other: three', 'me: four'];
      expect(await words(ann, chat)).toEqual(before);
      ann.kill();
      const fresh = await world.device('ann', 'New browser', (one) => {
        one.clockOff = off;
      });
      await fresh.engine.places.comeBack(fresh.touch(1), id);
      await world.pass(3_600);
      expect(await words(fresh, chat)).toEqual(before);
    },
  );
});

describe('the copy and the chat bring the same text', () => {
  it('is said to be on its way until somebody has looked once more', async () => {
    const { ann } = await talk();
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(10);
    expect(await copyOf(fresh)).toMatchObject({ state: 'ready', isComing: true });
    await world.pass(120);
    expect(await copyOf(fresh)).toMatchObject({ state: 'ready', isComing: false });
    // Nobody has to wait for that who was here all the time.
    expect(await copyOf(ann)).toMatchObject({ isComing: false });
  });

  it('stands where the chat has it, and can be answered, when the copy was faster', async () => {
    const { ann, ben, chat } = await talk();
    const fresh = await world.device('ann', 'New browser');
    let isHeld = false;
    world.office.fault = (route, device) =>
      isHeld && device === fresh.id && route.includes(' /chat-queues') ? 'lost' : null;
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(600);
    const placeOf = async (who: Device) =>
      (await who.engine.kept.lines(who.engine.kept.chatOf(chat))).flatMap(({ line }) =>
        line.type === 'text' && line.content?.t === 'text' && line.content.body === 'in both'
          ? [line.place]
          : [],
      );
    isHeld = true;
    await ben.write(chat, 'in both');
    await ann.write(chat, 'after it');
    await world.pass(7 * 3_600);
    // Only the copy could bring them so far.
    expect(await words(fresh, chat)).toEqual([
      'me: one',
      'other: two',
      'other: in both',
      'me: after it',
    ]);
    expect((await placeOf(fresh)).every((place) => place !== null && place < 0)).toBe(true);
    isHeld = false;
    await world.pass(3_600);
    await ben.write(chat, 'last');
    await world.pass(60);
    expect(await fresh.reads(chat)).toEqual(
      expect.not.arrayContaining([expect.stringContaining('unreadable')]),
    );
    expect(await words(fresh, chat)).toEqual([
      'me: one',
      'other: two',
      'other: in both',
      'me: after it',
      'other: last',
    ]);
    expect(await placeOf(fresh)).toEqual(await placeOf(ann));
  });
});

describe('a text to a phone that is lost', () => {
  const ways = ['in its place', 'beside it', 'beside it, then off'] as const;
  type Way = (typeof ways)[number];
  async function back(id: Uuid, how: Way): Promise<Device> {
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), how === 'in its place' ? id : null);
    await world.pass(600);
    if (how === 'beside it, then off') {
      await fresh.engine.places.checkPasskey(fresh.touch(1));
      await chatsOf(fresh.engine).removeDevice({ device: id });
    }
    await world.pass(3_600);
    return fresh;
  }
  const linesOf = async (who: Device, chat: Uuid) =>
    (
      (await chatsOf(who.engine).thread({ chat: who.shown(chat), before: null, limit: 50 }))
        ?.lines ?? []
    ).flatMap((line) => (line.type === 'text' ? [line] : []));
  const find = async (who: Device, chat: Uuid, body: string) =>
    (await linesOf(who, chat)).find(
      ({ content }) => content?.t === 'text' && content.body === body,
    );
  const markAll = async (who: Device, chat: Uuid): Promise<void> => {
    const lines = (
      await chatsOf(who.engine).thread({ chat: who.shown(chat), before: null, limit: 50 })
    )?.lines;
    const end = lines?.at(-1);
    if (end === undefined) throw new Error('Nothing is there.');
    await chatsOf(who.engine).markRead({ chat: who.shown(chat), upTo: end.stands });
    await world.pass(600);
  };

  it.each(ways)('comes once more, and is seen only when it was read there (%s)', async (how) => {
    const { ann, ben, chat } = await talk();
    const { id } = ann;
    await world.pass(600);
    ann.kill();
    await ben.write(chat, 'to the lost phone');
    await world.pass(3_600);
    const fresh = await back(id, how);
    await ben.write(chat, 'later');
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual([
      'me: one',
      'other: two',
      'other: to the lost phone',
      'other: later',
    ]);
    for (const isSeen of [false, true]) {
      if (isSeen) await markAll(fresh, chat);
      for (const body of ['to the lost phone', 'later']) {
        expect(await find(ben, chat, body)).toMatchObject({ mayBeUnread: false, isSeen });
      }
    }
  });

  it.each(ways)(
    'leaves no line behind that nobody can read when it was taken back (%s)',
    async (how) => {
      const { ann, ben, chat } = await talk();
      const { id } = ann;
      await world.pass(600);
      ann.kill();
      const two = await find(ben, chat, 'two');
      await ben.engine.remove(ben.shown(chat), two?.message ?? '');
      await world.pass(3_600);
      const fresh = await back(id, how);
      await ben.write(chat, 'later');
      await world.pass(3_600);
      const all = await fresh.reads(chat);
      expect(all.filter((line) => line.includes('two'))).toEqual([]);
      expect(all.filter((line) => line.includes('unreadable'))).toEqual([]);
      expect(await words(fresh, chat)).toContain('other: later');
    },
  );

  it('is not called seen on a device that hears of the reading before it hears of the return', async () => {
    const { ann, ben, chat } = await talk();
    const { id } = ann;
    const laptop = await world.device('ben', 'Laptop');
    const { text } = await chatsOf(laptop.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(600);
    ann.kill();
    await ben.write(chat, 'to the lost phone');
    await world.pass(60);
    ben.kill();
    const fresh = await back(id, 'in its place');
    await laptop.write(chat, 'later');
    await world.pass(600);
    await markAll(fresh, chat);
    const [line, later] = ['to the lost phone', 'later'];
    // Only the device that wrote it sends it once more. Until that one is open it may not have been read.
    expect(await words(fresh, chat)).not.toContain(`other: ${line}`);
    expect(await find(laptop, chat, line)).toMatchObject({ mayBeUnread: true, isSeen: false });
    expect(await find(laptop, chat, later)).toMatchObject({ mayBeUnread: false, isSeen: true });
    await ben.restart();
    await world.pass(600);
    expect((await words(fresh, chat)).filter((one) => one === `other: ${line}`)).toHaveLength(1);
    for (const isSeen of [false, true]) {
      if (isSeen) await markAll(fresh, chat);
      for (const who of [laptop, ben])
        expect(await find(who, chat, line)).toMatchObject({ mayBeUnread: false, isSeen });
    }
  });

  it('is there once when it is sent again before the copy brings the first one', async () => {
    const { ann, ben, chat } = await talk();
    const { id } = ann;
    ann.kill();
    let answered = 0;
    world.office.fault = (route) =>
      route === 'GET /chat-copy/pieces' && answered++ > 0 ? 'lost' : null;
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), id).catch(() => undefined);
    await world.pass(600);
    const two = await find(ben, chat, 'two');
    await ben.write(chat, 'later');
    await world.pass(60);
    await chatsOf(ben.engine).sendAgain({ message: two?.message ?? '' });
    await world.pass(600);
    world.office.fault = () => null;
    await world.pass(7_200);
    const all = await words(fresh, chat);
    expect(all.filter((line) => line === 'other: two')).toHaveLength(1);
    expect([...all].sort()).toEqual(['me: one', 'other: later', 'other: two'].sort());
  });
});

describe('the order after a return', () => {
  /** By turns, some seconds apart; what they both see is the order of the server. */
  async function byTurns(
    { ann, ben, chat }: { ann: Device; ben: Device; chat: Uuid },
    gap: number,
  ) {
    for (let n = 0; n < 6; n += 1) {
      await (n % 3 === 0 ? ann : ben).write(chat, `quick ${n}`);
      if (gap > 0) await world.pass(gap);
    }
    await world.pass(600);
    const all = await words(ann, chat);
    expect(all.slice(-6)).toEqual(
      [0, 1, 2, 3, 4, 5].map((n) => `${n % 3 === 0 ? 'me' : 'other'}: quick ${n}`),
    );
    return all;
  }
  const comesBack = async (id: Uuid | null, name = 'New browser'): Promise<Device> => {
    const fresh = await world.device('ann', name);
    await fresh.engine.places.comeBack(fresh.touch(1), id);
    await world.pass(3_600);
    return fresh;
  };

  it('is that of the server for texts of the same second', async () => {
    const all = await talk();
    const before = await byTurns(all, 0);
    const { id } = all.ann;
    all.ann.kill();
    expect(await words(await comesBack(id), all.chat)).toEqual(before);
  });
  it.each([-30, 30])(
    'is that of the server when the other clock is off by %i seconds',
    async (off) => {
      const all = await talk();
      all.ben.clockOff = off;
      const before = await byTurns(all, 5);
      const { id } = all.ann;
      all.ann.kill();
      expect(await words(await comesBack(id), all.chat)).toEqual(before);
    },
  );
  const delays = [
    { how: 'taken at once', fault: null, seconds: 0 },
    { how: 'lost for a moment', fault: 'lost', seconds: 20 },
    { how: 'lost for a while', fault: 'lost', seconds: 400 },
    { how: 'taken, and nobody says so', fault: 'unanswered', seconds: 20 },
    { how: 'taken, and nobody says so for a while', fault: 'unanswered', seconds: 400 },
  ] as const;
  it.each(delays)(
    'is the same on all three screens when a text was $how',
    async ({ fault, seconds }) => {
      const { ann, ben, chat } = await talk();
      ann.kill();
      const first = await world.device('ann', 'New browser');
      await first.engine.places.comeBack(first.touch(1), null);
      await world.pass(4_000);
      const { id } = first;
      // His next text brings the browser into the chat. Before that its own would wait, whatever becomes of it.
      await ben.write(chat, 'after the return');
      await world.pass(60);
      const until = world.office.now + seconds;
      world.office.fault = (route, device) =>
        device === id && route.endsWith('/texts') && world.office.now < until ? fault : null;
      await first.write(chat, 'three');
      // By the time it was written the next one is the later of the two, whatever the server says.
      await world.pass(5);
      await ben.write(chat, 'four');
      await world.pass(900);
      const shown = await words(first, chat);
      expect(bodies(shown).slice(0, 3)).toEqual(['one', 'two', 'after the return']);
      expect(shown).toHaveLength(5);
      // Only a text that the server took late stands below the one that was written after it.
      expect(shown.at(-1)).toBe(fault === 'lost' ? 'me: three' : 'other: four');
      expect(bodies(await words(ben, chat))).toEqual(bodies(shown));
      first.kill();
      const second = await world.device('ann', 'Another browser');
      await second.engine.places.comeBack(second.touch(1), null);
      await world.pass(3_600);
      expect(await words(second, chat)).toEqual(shown);
    },
  );

  it('is the same in a copy that the device which came back makes itself', async () => {
    const all = await talk();
    all.ben.clockOff = -30;
    const before = await byTurns(all, 5);
    const { id } = all.ann;
    all.ann.kill();
    const fresh = await comesBack(id);
    // The old passkey goes and the copy with it. Another one gets a copy of what is here.
    const [old] = (await fresh.engine.places.copy()).recovery.passkeys;
    await fresh.engine.places.checkPasskey(fresh.touch(1));
    await fresh.engine.places.addPasskey(fresh.touch(2));
    await world.pass(60);
    await fresh.engine.places.checkPasskey(fresh.touch(2));
    await fresh.engine.places.removePasskey(old?.device ?? '');
    await world.pass(3_600);
    const second = fresh.id;
    fresh.kill();
    const third = await world.device('ann', 'Third');
    await third.engine.places.comeBack(third.touch(2), second);
    await world.pass(3_600);
    expect(await words(third, all.chat)).toEqual(before);
  });
  it('is that of the times across a chat that another one has followed', async () => {
    const { ann, ben, chat } = await talk();
    await ben.write(chat, 'before the loss');
    await world.pass(60);
    await ann.write(chat, 'seen');
    await world.pass(600);
    world.office.chats.delete(chat);
    await world.pass(60);
    await ben.write(chat, 'after the loss');
    await world.pass(600);
    await ann.write(chat, 'and an answer');
    await world.pass(600);
    const before = await words(ann, chat);
    // Her own text went again into the chat that came after, and stands there.
    expect(before.slice(-3)).toEqual(['other: after the loss', 'me: seen', 'me: and an answer']);
    const { id } = ann;
    ann.kill();
    expect(await words(await comesBack(id), chat)).toEqual(before);
  });
  it('is never told by places of a chat that is over, when that one was lost after a return', async () => {
    const all = await talk();
    const { ben, chat } = all;
    await byTurns(all, 5);
    const { id } = all.ann;
    all.ann.kill();
    const fresh = await comesBack(id);
    world.office.chats.delete(chat);
    await world.pass(60);
    await ben.write(chat, 'after the loss');
    await world.pass(600);
    expect((await words(fresh, chat)).at(-1)).toBe('other: after the loss');
    const all2 = await fresh.engine.kept.lines(fresh.engine.kept.chatOf(chat));
    const places = all2.flatMap(({ line: row }) =>
      row.type === 'text' && isInCopy(row) ? [[row.place, lineOf(row).place]] : [],
    );
    expect(places.length).toBeGreaterThan(6);
    // Only what was read in the chat that came after has a place in it.
    const isRight = ([at = null, told]: (number | null | undefined)[]): boolean =>
      told === (at !== null && at > 0 ? at : undefined);
    expect(places.filter((one) => !isRight(one))).toEqual([]);
  });
});

describe('a line of the copy', () => {
  const line = (time: number, place?: number): HistoryLine => ({
    ...{ chat: 'here', message: `m${time}`, from: 'ben', time, replyTo: null, files: [] },
    content: { t: 'text', body: 'x', files: [] },
    ...(place === undefined ? {} : { place }),
  });
  it('without a place is still read, and stands by its time above those with one', () => {
    const lines = [line(900, 7), line(300), line(800, 8), line(100)];
    const order = (one: HistoryLine): number => orderOfCopied(one, 'here', lines.indexOf(one));
    const sorted = [...lines].sort((one, two) => order(one) - order(two));
    expect(sorted.map(({ time }) => time)).toEqual([100, 300, 900, 800]);
    // In the chat that came after, a place of the one before says nothing.
    expect(orderOfCopied(line(900, 7), 'the next', 0)).toBeLessThan(
      orderOfCopied(line(1, 1), 'here', 0),
    );
  });
  it.each([0, -4, 30_000_000_000, 5e15])('takes no place that no server gives: %d', (place) => {
    // Else an old text would stand below those of now.
    const order = orderOfCopied(line(900, place), 'here', 0);
    expect(order).toBe(orderOfCopied(line(900), 'here', 0));
    expect(order).toBeLessThan(orderOfCopied(line(1, 1), 'here', 0));
  });
  it('never carries a place into another chat', () => {
    const there = { a: 'text', line: line(100, 4) } as const;
    const moved = { a: 'text', line: { ...line(100), chat: 'the next' } } as const;
    expect(renewed(there, moved)).toEqual(moved);
    expect(renewed(there, { a: 'text', line: line(100) })).toEqual(there);
  });
  it('keeps what another version of the library has written in it', () => {
    const there = { a: 'text', line: { ...line(100, 4), later: 'x' } } as const;
    const now = renewed(there, { a: 'text', line: { ...line(100), mark: 'new' } });
    expect(now).toEqual({ a: 'text', line: { ...there.line, mark: 'new' } });
  });
});
