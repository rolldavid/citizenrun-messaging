import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { lyingServer, World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// A chat that lost a change goes on in a new period. Whatever becomes of the request for it, this device
// is never left between the two.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

/** Ben has lost a change of the chat, and is about to begin its second period. */
async function lost(): Promise<{ ann: Device; ben: Device; chat: Uuid; one: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  const one = await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await ann.engine.sync();
  ben.kill();
  world.office.now += 15 * 86_400;
  await ann.restart();
  await ann.write(chat, 'three');
  const envelopes = world.office.chats.get(chat)?.envelopes ?? [];
  world.office.end(chat, envelopes.findLast(({ kind }) => kind === 'change')?.place ?? 0);
  return { ann, ben, chat, one };
}
async function bothWrite({
  ann,
  ben,
  chat,
}: Omit<Awaited<ReturnType<typeof lost>>, 'one'>): Promise<void> {
  expect(ben.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
  await ben.write(chat, 'from ben');
  await ann.engine.sync();
  await ann.write(chat, 'from ann');
  await world.pass(600);
  await ben.engine.sync();
  expect(await ann.reads(chat)).toContain('other: from ben');
  expect(await ben.reads(chat)).toContain('other: from ann');
}

describe('a new period', () => {
  it('is begun again after the server has refused it', async () => {
    const all = await lost();
    let refusals = 0;
    world.office.fault = (route) => {
      if (!route.endsWith('/periods') || refusals > 0) return null;
      refusals += 1;
      return new ServerRefusal(409, 'epoch_over');
    };
    await all.ben.restart();
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    expect(refusals).toBe(1);
    await bothWrite(all);
  });

  it('is known as its own when the answer was lost', async () => {
    const all = await lost();
    let losses = 0;
    world.office.fault = (route) => {
      if (!route.endsWith('/periods') || losses > 0) return null;
      losses += 1;
      return 'unanswered';
    };
    await all.ben.restart();
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    expect(losses).toBe(1);
    await bothWrite(all);
  });

  it('takes a text back once more whose word came into the period before', async () => {
    const { ann, ben, chat, one } = await lost();
    // She hears neither that the word has arrived nor where it stands.
    let isAway = false;
    world.office.fault = (route, device) => {
      if (device !== ann.id || (!isAway && !route.endsWith('/texts'))) return null;
      const isWord = !isAway;
      isAway = true;
      return isWord ? 'unanswered' : 'lost';
    };
    await ann.engine.remove(chat, one);
    await world.pass(60);
    expect(isAway).toBe(true);
    await ben.restart();
    for (let hour = 0; hour < 3; hour += 1) await world.pass(3_600);
    expect(ben.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
    expect(await ben.reads(chat)).toContain('other: one');
    world.office.fault = () => null;
    for (let hour = 0; hour < 12; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
      await ben.engine.look();
    }
    expect(await ben.reads(chat)).not.toContain('other: one');
  });
});

describe('a place the server tells for a text', () => {
  it('hides no other text without a line', async () => {
    let isLying = false;
    lyingServer(world, (_account, route, answer: { place?: number }) =>
      isLying && route.endsWith('/texts') ? { ...answer, place: (answer.place ?? 0) - 1 } : answer,
    );
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ann.engine.sync();
    world.office.hasFrames = false;
    await ben.write(chat, 'two');
    // It stands behind the text of Ben, and the server names the place of that one.
    isLying = true;
    await ann.write(chat, 'three');
    isLying = false;
    await ann.engine.sync();
    const read = await ann.reads(chat);
    expect(read).toContain('me: three');
    expect(read.includes('other: two') || read.includes('(missing)')).toBe(true);
  });
});

describe('a change the server keeps back', () => {
  /** Both know each other, and Ben reads nothing of the change of Ann. */
  async function kept() {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await ann.engine.sync();
    let isLying = true;
    const queue = world.office.chats.get(chat);
    lyingServer(
      world,
      (account, route, answer: { queues?: { envelopes: { kind: string }[] }[] }) =>
        isLying && account === ben.account && route === 'POST /chat-queues/envelopes'
          ? {
              ...answer,
              queues: answer.queues?.map((one) => ({
                ...one,
                envelopes: one.envelopes.filter(({ kind }) => kind !== 'change'),
              })),
            }
          : answer,
    );
    await ben.restart();
    world.office.now += 15 * 86_400;
    await ann.restart();
    await ann.write(chat, 'three');
    expect(queue?.envelopes.some(({ kind }) => kind === 'change')).toBe(true);
    await ben.engine.sync();
    await world.pass(600);
    return { ann, ben, chat, honest: () => (isLying = false) };
  }

  it('does not end what the two write to each other', async () => {
    const { ann, ben, chat, honest } = await kept();
    honest();
    await ben.write(chat, 'four');
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    await ann.engine.sync();
    await ann.write(chat, 'five');
    await world.pass(600);
    await ben.engine.sync();
    expect(await ann.reads(chat)).toContain('other: four');
    expect(await ben.reads(chat)).toContain('other: five');
    expect(await ben.reads(chat)).toContain('(missing)');
  });
});

describe('a server that was set back', () => {
  it('goes on with the chat before, and both are in it', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await ann.engine.sync();
    const before = world.office.chats.get(chat);
    if (before === undefined) throw new Error('no chat');
    world.office.chats.delete(chat);
    await ann.write(chat, 'three');
    for (let hour = 0; hour < 3; hour += 1) await world.pass(3_600);
    await ben.engine.sync();
    await world.pass(60);
    expect(await ben.reads(chat)).toContain('other: three');
    const [after] = [...world.office.chats.values()].filter(({ kind }) => kind === 'dm');
    expect(after?.chat).not.toBe(chat);
    world.office.chats.delete(after?.chat ?? chat);
    world.office.chats.set(chat, before);
    await ann.write(chat, 'four');
    for (let hour = 0; hour < 3; hour += 1) await world.pass(3_600);
    await ben.write(chat, 'five');
    for (let hour = 0; hour < 3; hour += 1) await world.pass(3_600);
    for (const who of [ann, ben]) await who.engine.sync();
    const words = async (who: Device): Promise<string[]> =>
      (await who.reads(chat)).map((line) => line.replace(/^\w+: /, ''));
    // Everything is there once, for both, and nothing is in doubt. Ben's text without an answer went once
    // more when its chat was lost: with him it stands where that was found out.
    const inOrder = [
      [ann, ['one', 'two', 'three', 'four', 'five']],
      [ben, ['one', 'three', 'four', 'two', 'five']],
    ] as const;
    for (const [who, order] of inOrder) {
      const read = await words(who);
      expect(read.filter((line) => !line.startsWith('('))).toEqual(order);
      expect(read).toContain('(restarted)');
      expect(read).not.toContain('(missing)');
      const thread = await chatsOf(who.engine).thread({
        chat: who.shown(chat),
        before: null,
        limit: 100,
      });
      const doubts = (thread?.lines ?? []).filter(
        (line) => line.type === 'text' && line.isOwn && line.mayBeUnread,
      );

      expect(doubts).toEqual([]);
    }
  });
});

describe('a period both begin', () => {
  it('is that of the one whose request came first, also when the other one had no answer', async () => {
    const { ann, ben, chat } = await lost();
    // Ann has lost the change as well, and Ben is the first to begin again.
    let isLost = true;
    const id = ann.id;
    world.office.fault = (route, device) =>
      isLost && device === id && route.endsWith('/periods') ? 'lost' : null;
    await ann.engine.kept.move(async (move) => {
      await ann.engine.kept.open(chat);
      const { place = 0 } = ann.chat(chat).status ?? {};
      const { status } = move.took(
        await ann.engine.core.chats.skip(chat, place, true, world.office.now),
      );
      move.changeChat(chat, { status });
    });
    await ann.engine.sync();
    expect(ann.chat(chat).pending).toMatchObject({ way: 'period', isUnanswered: true });
    await ben.restart();
    isLost = false;
    for (let hour = 0; hour < 3; hour += 1) await world.pass(3_600);
    expect(ann.chat(chat)).toMatchObject({ pending: null, trouble: null });
    await bothWrite({ ann, ben, chat });
  });

  it('is found out when it was somebody else who began it, and gives nobody a text until then', async () => {
    const { ann, ben, chat } = await lost();
    const [id, { account }] = [ann.id, ben];
    let [isLost, isLying] = [true, true];
    // Ben hears of nothing but the period: neither of Ann's invitation nor that there is one.
    lyingServer(world, (who, route, answer: { queues?: object[] }) =>
      isLying && who === account && route === 'GET /chat-queues'
        ? { ...answer, queues: answer.queues?.map((one) => ({ ...one, invitedAt: null })) }
        : answer,
    );
    world.office.fault = (route, device) => {
      if (device === id) return null;
      if (isLost && route.endsWith('/periods')) return 'lost';
      return isLying && route === 'GET /chat-queues/{id}/invitation'
        ? new ServerRefusal(404, 'not_found')
        : null;
    };
    const together = async (hours: number): Promise<void> => {
      for (let hour = 0; hour < hours; hour += 1) {
        for (const who of [ann, ben]) await who.engine.look();
        await world.pass(3_600);
      }
    };
    await ben.restart();
    expect(ben.chat(chat).pending).toMatchObject({ way: 'period', isUnanswered: true });
    await ann.engine.kept.move(async (move) => {
      await ann.engine.kept.open(chat);
      const { place = 0 } = ann.chat(chat).status ?? {};
      const { status } = move.took(
        await ann.engine.core.chats.skip(chat, place, true, world.office.now),
      );
      move.changeChat(chat, { status });
    });
    await ann.engine.sync();
    expect(ann.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
    isLost = false;
    await world.pass(3_600);
    await ben.write(chat, 'from ben');
    await ann.write(chat, 'from ann');
    await together(3);
    // Each has keys of its own. Nobody reads the other one, and a line says so to both.
    for (const who of [ann, ben]) {
      const read = await who.reads(chat);
      expect(read.filter((line) => /^other: from/.test(line))).toEqual([]);
      expect(read.filter((line) => line === '(unreadable)').length).toBeGreaterThan(0);
    }

    isLying = false;
    await together(3);
    await ben.write(chat, 'ben again');
    await ann.write(chat, 'ann again');
    await together(2);
    expect(await ann.reads(chat)).toContain('other: ben again');
    expect(await ben.reads(chat)).toContain('other: ann again');
    // What was written in between had no reader, and its author sees that.
    const thread = await chatsOf(ben.engine).thread({
      chat: ben.shown(chat),
      before: null,
      limit: 100,
    });
    const lines = thread?.lines ?? [];
    expect(
      lines.find(
        (line) =>
          line.type === 'text' && line.content?.t === 'text' && line.content.body === 'from ben',
      ),
    ).toMatchObject({ state: 'sent', mayBeUnread: true });
  });
});
