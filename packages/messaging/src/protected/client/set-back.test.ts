import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fromBase64Url } from './bytes.ts';
import { ProtectedError } from '../types.ts';
import type { Uuid } from '../types.ts';
import { lyingServer, World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// The server loses a chat of two people, they go on in another one, and then the server has the first one
// again. Who was taken out of it meanwhile, or never came along, reads nothing of what is written then.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const DAY = 86_400;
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
async function hours(count: number, ...all: Device[]): Promise<void> {
  for (let hour = 0; hour < count; hour += 1) {
    for (const who of all) await who.engine.look();
    await world.pass(3_600);
  }
}
/** The server has lost the chat. Gives what it goes on with later. */
async function lose(chat: Uuid): Promise<() => void> {
  const before = world.office.chats.get(chat);
  if (before === undefined) throw new Error('The server has no such chat.');
  world.office.chats.delete(chat);
  await world.settled();
  return () => {
    for (const [id, { kind }] of world.office.chats) {
      if (kind === 'dm') world.office.chats.delete(id);
    }
    world.office.chats.set(chat, before);
  };
}
/** The texts on a screen that say of themselves that they may not have been read. */
async function unread(who: Device, chat: Uuid): Promise<unknown[]> {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  return (thread?.lines ?? []).flatMap((line) =>
    line.type === 'text' && line.mayBeUnread && line.content?.t === 'text'
      ? [line.content.body]
      : [],
  );
}
/** What a device makes of everything the server has in a chat, one after the other as in a queue. */
async function canRead(who: Device, chat: Uuid): Promise<string[]> {
  const read: string[] = [];
  await who.engine.kept.open(chat);
  for (const one of world.office.chats.get(chat)?.envelopes ?? []) {
    const { place, kind, message, period, epoch } = one;
    const bytes = fromBase64Url(one.bytes ?? '');
    if (kind === 'start' || bytes === null) continue;
    const envelope = { chat, place, kind, message, period, epoch, bytes };
    const { chats, lists } = who.engine.core;
    const open = () => chats.open(envelope, world.office.now);
    const opened = await open()
      .catch(async (error: unknown) => {
        // It asks for the lists as a device does, and has every one the server has.
        if (!(error instanceof ProtectedError) || error.code !== 'list_older') throw error;
        for (const [account, { entries }] of world.office.people) {
          const bytes = entries.map((entry) => fromBase64Url(entry) ?? new Uint8Array());
          const learnt = { account, entries: bytes, handle: null, proof: null };
          await lists.learn({ ...learnt, now: world.office.now }).catch(() => null);
        }
        return open();
      })
      .catch(() => null);
    const item = opened?.item;
    if (item?.type === 'out') read.push('(out)');
    if (item?.type === 'text' && item.content.t === 'text') read.push(item.content.body ?? '');
  }
  return read;
}

describe('a chat the server goes on with again', () => {
  it.each([
    ['lost', false],
    ['lost', true],
    ['unanswered', false],
    ['unanswered', true],
  ] as const)(
    'takes texts when a change was under way as it was lost: %s, opened again: %s',
    async (fault, isRestarted) => {
      const { ann, ben, chat } = await pair();
      const web = await world.device('ann', 'Browser');
      const { text } = await chatsOf(web.engine).showCode(null);
      const { request } = await chatsOf(ann.engine).readCode({ text });
      // Whatever Ben writes next needs a change first, and no answer to it comes. Ann's never arrive.
      let isBenWell = false;
      let hasAsked = false;
      world.office.fault = (route, device) => {
        if (route === 'POST /chat-queues/{id}/changes' && device !== ben.id) return 'lost';
        if (isBenWell || device !== ben.id) return null;
        hasAsked ||= route === 'POST /chat-queues/{id}/changes';
        if (route === 'POST /chat-queues/envelopes' && hasAsked) return 'lost';
        return route === 'POST /chat-queues/{id}/changes' ? fault : null;
      };
      await chatsOf(ann.engine).connect({ request });
      await world.pass(60);
      await ben.write(chat, 'three');
      await world.settled();
      expect(ben.chat(chat).pending?.way).toBe('change');
      const comesBack = await lose(chat);
      isBenWell = true;
      await ann.write(chat, 'in between');
      await hours(3, ann, ben);
      expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: in between');
      if (isRestarted) await ben.restart();
      comesBack();
      await hours(3, ann, ben);
      await ben.write(await ben.engine.begin(ann.account), 'an answer');
      await hours(3, ann, ben);
      const theirs = await ann.reads(await ann.engine.begin(ben.account));
      expect(theirs.filter((line) => line === 'other: an answer')).toHaveLength(1);
      expect(theirs.filter((line) => line === 'other: three')).toHaveLength(1);
    },
  );

  it.each([
    ['lost', false],
    ['lost', true],
    ['unanswered', false],
    ['unanswered', true],
  ] as const)(
    'takes texts when a new period was under way as it was lost: %s, opened again: %s',
    async (fault, isRestarted) => {
      const { ann, ben, chat } = await pair();
      let isBenWell = false;
      let hasAsked = false;
      world.office.fault = (route, device) => {
        if (isBenWell || device !== ben.id) return null;
        if (route.endsWith('/periods')) {
          hasAsked = true;
          return fault;
        }
        return hasAsked ? 'lost' : null;
      };
      // Ben has lost a change of the chat, and begins its second period with his next text.
      await ben.engine.kept.move(async (move) => {
        await ben.engine.kept.open(chat);
        const { place = 0 } = ben.chat(chat).status ?? {};
        const { status } = move.took(
          await ben.engine.core.chats.skip(chat, place, true, world.office.now),
        );
        move.changeChat(chat, { status });
      });
      await ben.write(chat, 'three');
      await world.settled();
      expect(ben.chat(chat).pending?.way).toBe('period');
      const comesBack = await lose(chat);
      isBenWell = true;
      await ann.write(chat, 'in between');
      await hours(3, ann, ben);
      expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: in between');
      if (isRestarted) await ben.restart();
      comesBack();
      await hours(3, ann, ben);
      await ben.write(await ben.engine.begin(ann.account), 'an answer');
      await hours(3, ann, ben);
      await ann.write(await ann.engine.begin(ben.account), 'and back');
      await hours(3, ann, ben);
      const theirs = await ann.reads(await ann.engine.begin(ben.account));
      expect(theirs.filter((line) => line === 'other: an answer')).toHaveLength(1);
      expect(theirs.filter((line) => line === 'other: three')).toHaveLength(1);
      expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: and back');
      expect(ben.chat(await ben.engine.begin(ann.account)).pending).toBe(null);
    },
  );

  it('is closed to a device that was removed meanwhile', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(60);
    await ann.write(chat, 'three');
    await world.pass(60);
    expect(await web.reads(chat)).toContain('other: three');

    const comesBack = await lose(chat);
    await chatsOf(ben.engine).removeDevice({ device: web.id });
    web.kill();
    await ann.write(chat, 'in between');
    await hours(3, ann, ben);
    comesBack();
    expect(world.office.chats.get(chat)?.members.map(({ device }) => device)).toHaveLength(3);
    const listOf = async () =>
      (await ann.engine.core.lists.contact(ben.account, world.office.now)).list?.number ?? 0;
    const number = await listOf();
    await ann.write(chat, 'after');
    await hours(3, ann, ben);
    await ben.write(chat, 'an answer');
    await hours(3, ann, ben);
    expect(await ben.reads(chat)).toContain('other: after');
    expect(await ann.reads(chat)).toContain('other: an answer');
    expect(await listOf()).toBe(number);
    const devices = world.office.chats.get(chat)?.members.map(({ device }) => device);
    expect(devices?.sort()).toEqual([ann.id, ben.id].sort());
    await web.open();
    const read = await canRead(web, chat);
    expect(read).toContain('(out)');
    expect(read).not.toContain('after');
    expect(read).not.toContain('an answer');
  });

  // Its invitation does not open for her, and she had heard of its longer form.
  it('takes the text of somebody who never got in', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const { id: annId } = ann;
    ann.kill();
    await lose(chat);
    await ben.write(chat, 'one more');
    await hours(1, ben);
    const [next] = [...chats.values()].filter(({ kind }) => kind === 'dm');
    const invitation = next?.invitations.get(annId);
    if (next === undefined || invitation === undefined) throw new Error('She was not invited.');
    next.invitations.set(annId, { ...invitation, welcome: invitation.roster });
    const length = next.envelopes.length;
    for (const one of ['1', '2', '3', '4']) await ben.write(next.chat, `then ${one}`);
    await world.pass(60);
    ben.kill();
    await ann.restart();
    await hours(2, ann);
    chats.set(next.chat, { ...next, envelopes: next.envelopes.slice(0, length) });
    await hours(1, ann);
    await ann.write(chat, 'from her');
    await hours(3, ann);
    // It has left her device, and he need not be there for it.
    expect(await ann.reads(next.chat)).toContain('me: from her');
    await ben.restart();
    await hours(3, ann, ben);
    expect(await ben.reads(next.chat)).toContain('other: from her');
  });
  it('is closed to the keys from before a reset', async () => {
    const { ann, ben: old, chat } = await pair();
    const comesBack = await lose(chat);
    const fresh = await world.device('ben', 'New phone');
    await fresh.engine.startFresh();
    await ann.write(chat, 'in between');
    await hours(3, ann, fresh);
    for (const { chat: one, isRequest } of await chatsOf(fresh.engine).list(null)) {
      if (isRequest) await fresh.engine.accept(one);
    }
    comesBack();
    await ann.write(chat, 'after');
    await hours(3, ann, fresh);
    for (const { chat: one, isRequest } of await chatsOf(fresh.engine).list(null)) {
      if (isRequest) await fresh.engine.accept(one);
    }
    await fresh.write(await fresh.engine.begin(ann.account), 'an answer');
    await hours(3, ann, fresh);
    expect(await fresh.reads(await fresh.engine.begin(ann.account))).toContain('other: after');
    expect(await ann.reads(chat)).toContain('other: an answer');
    for (const { chat: one, kind } of world.office.chats.values()) {
      if (kind !== 'dm') continue;
      const read = await canRead(old, one);
      expect(read).not.toContain('after');
      expect(read).not.toContain('an answer');
    }
  });
});

describe('a server that breaks every period', () => {
  it('is not asked for new ones without an end, and the texts go out in the end', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) =>
      route.endsWith('/texts') ? new ServerRefusal(409, 'epoch_over') : null;
    await ann.write(chat, 'three');
    await ben.write(chat, 'four');
    world.office.asked();
    const begun: number[] = [];
    for (let quarter = 0; quarter < 3; quarter += 1) {
      await hours(6, ann, ben);
      const asked = world.office.asked();
      begun.push(asked.filter((route) => route.endsWith('/periods')).length);
      expect(asked.length).toBeLessThan(600);
    }
    // Of both together, and fewer as time goes by.
    expect(begun[0]).toBeLessThanOrEqual(8);
    expect(begun[1]).toBeLessThanOrEqual(3);
    expect(begun[2]).toBeLessThanOrEqual(3);
    world.office.fault = () => null;
    await hours(10, ann, ben);
    expect((await ben.reads(chat)).filter((line) => line === 'other: three')).toHaveLength(1);
    expect((await ann.reads(chat)).filter((line) => line === 'other: four')).toHaveLength(1);
  });
});

describe('a text that goes once more by itself', () => {
  /** Ann's text has no answer, and the server has lost the chat it was in. */
  async function unanswered(): Promise<Awaited<ReturnType<typeof pair>>> {
    const all = await pair();
    await all.ann.write(all.chat, 'three');
    await all.ben.engine.sync();
    await lose(all.chat);
    return all;
  }
  const times = async (who: Device, chat: Uuid, line: string): Promise<number> =>
    (await who.reads(chat)).filter((one) => one === line).length;

  it('is there once for somebody who had it, whoever begins the chat that follows', async () => {
    for (const whose of ['ann', 'ben'] as const) {
      world = new World();
      const all = await unanswered();
      const { ann, ben, chat } = all;
      await all[whose].write(chat, 'on');
      await hours(4, ann, ben);
      expect(await times(ben, chat, 'other: three')).toBe(1);
      expect(await times(ann, chat, 'me: three')).toBe(1);
    }
  });

  it('is there once when the first one is read after the second', async () => {
    const all = await pair();
    const { ann, ben, chat } = all;
    ben.kill();
    await ann.write(chat, 'three');
    const comesBack = await lose(chat);
    await ben.open();
    await ann.write(chat, 'on');
    await hours(3, ann, ben);
    expect(await times(ben, chat, 'other: three')).toBe(1);
    // Now the server has the one again that Ben has never read.
    comesBack();
    await hours(3, ben, ann);
    await ben.write(chat, 'an answer');
    await hours(3, ann, ben);
    expect(await times(ben, chat, 'other: three')).toBe(1);
    expect(await times(ben, chat, 'other: on')).toBe(1);
    expect(await times(ann, chat, 'other: an answer')).toBe(1);
  });

  it('is there once on each device of the reader, whichever of them had it', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(60);
    web.kill();
    await ann.write(chat, 'three');
    await ben.engine.sync();
    expect(await times(ben, chat, 'other: three')).toBe(1);
    await lose(chat);
    await web.open();
    await ann.write(chat, 'on');
    await hours(4, ann, ben, web);
    for (const who of [ben, web]) {
      expect(await times(who, chat, 'other: three')).toBe(1);
      expect(await times(who, chat, 'other: on')).toBe(1);
    }
  });

  it('does not come back to somebody who has deleted it, on any device', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(60);
    await ann.write(chat, 'three');
    await hours(1, ben, web);
    expect(await times(web, chat, 'other: three')).toBe(1);
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) });
    await hours(1, ben, web);
    for (const who of [ben, web]) expect(await who.reads(chat)).toEqual([]);
    await lose(chat);
    await ann.write(chat, 'on');
    await hours(4, ann, ben, web);
    for (const who of [ben, web]) {
      expect(await times(who, chat, 'other: three')).toBe(0);
      expect(await times(who, chat, 'other: on')).toBe(1);
    }
  });

  it('does not go with another id when its day is over, and says that it may not have been read', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'three');
    await ann.write(chat, 'four');
    await ben.engine.sync();
    await lose(chat);
    // The chat that follows is begun with the oldest of them, and no text comes through after it.
    let isShut = false;
    const { id } = ann;
    world.office.fault = (route, device) => {
      if (device !== id) return null;
      if (route === 'POST /protected-chats') isShut = true;
      return isShut && route.endsWith('/texts') ? 'lost' : null;
    };
    await ann.write(chat, 'on');
    await hours(26, ann, ben);
    world.office.fault = () => null;
    await hours(4, ann, ben);
    expect(await times(ben, chat, 'other: three')).toBe(1);
    expect(await times(ben, chat, 'other: four')).toBe(1);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 100,
    });
    const four = (thread?.lines ?? []).filter(
      (line) => line.type === 'text' && line.content?.t === 'text' && line.content.body === 'four',
    );
    expect(four).toHaveLength(1);
    expect(four[0]).toMatchObject({ state: 'sent', mayBeUnread: true });
  });
});

describe('what stands in a chat', () => {
  it('stays in sight when the server goes on with the one before the last', async () => {
    const { ann, ben, chat } = await pair();
    const comesBack = await lose(chat);
    await ann.write(chat, 'three');
    await hours(2, ann, ben);
    const before = await ann.reads(chat);
    expect(before).toContain('(restarted)');
    // Ann's request for a third chat is answered with the first one, and no list of the chats comes through.
    comesBack();
    const { id } = ann;
    world.office.fault = (route, device) =>
      device === id && route === 'GET /chat-queues' ? 'lost' : null;
    await ann.write(chat, 'four');
    await world.settled();
    const read = await ann.reads(chat);
    // What had no answer is on its way once more.
    const isThere = (line: string): boolean => read.some((one) => one.startsWith(line));
    expect(before.filter((line) => !isThere(line))).toEqual([]);
    expect(await chatsOf(ann.engine).list(null)).toHaveLength(1);
    world.office.fault = () => null;
    await hours(3, ann, ben);
    for (const line of before) expect(await ann.reads(chat)).toContain(line);
    expect(await ben.reads(chat)).toContain('other: four');
  });
});

describe('a server that has only the older part of a chat', () => {
  it.each([
    [0, 1, 0],
    [0, 3, 1],
    [1, 0, 0],
    [2, 2, 0],
    [2, 2, 1],
    [3, 1, 3],
  ])(
    'has %d and %d texts less, and %d are written there before they come',
    async (hers, his, early) => {
      const { ann, ben, chat } = await pair();
      const before = structuredClone(world.office.chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      for (let text = 0; text < hers; text += 1) await ann.write(chat, `hers ${String(text)}`);
      await world.pass(30);
      for (let text = 0; text < his; text += 1) await ben.write(chat, `his ${String(text)}`);
      await world.pass(30);
      ben.kill();
      world.office.chats.set(chat, before);
      for (let text = 0; text < early; text += 1) await ann.write(chat, `early ${String(text)}`);
      await world.pass(30);
      await ben.restart();
      await hours(8, ann, ben);
      await ann.write(chat, 'last of hers');
      await ben.write(chat, 'last of his');
      await hours(8, ann, ben);
      // Each reads what the other one wrote, or it is said there that it may not have been read.
      const sureOf = async (who: Device): Promise<string[]> => {
        const thread = await chatsOf(who.engine).thread({
          chat: who.shown(chat),
          before: null,
          limit: 50,
        });
        return (thread?.lines ?? []).flatMap((line) => {
          if (line.type !== 'text' || !line.isOwn || line.mayBeUnread) return [];
          const body = line.content?.t === 'text' ? line.content.body : null;
          return [`other: ${body ?? ''} ${line.state}`];
        });
      };
      const as = (lines: string[]): string[] => lines.map((line) => `${line} sent`);
      const [ofAnn, ofBen] = [await ann.reads(chat), await ben.reads(chat)];
      expect(as(ofBen)).toEqual(expect.arrayContaining(await sureOf(ann)));
      expect(as(ofAnn)).toEqual(expect.arrayContaining(await sureOf(ben)));
    },
  );

  // She has heard the number of his period, and for a while no answer brings her what stands in it.
  it.each([
    [3, 5],
    [15, 5],
    [30, 30],
  ])(
    'lets her into the period he began where hers was to begin: after %d s, no answers for %d s',
    async (after, mute) => {
      const { ann, ben, chat } = await pair();
      const before = structuredClone(world.office.chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      for (const text of ['less', 'and less']) await ann.write(chat, text);
      await world.pass(60);
      world.office.chats.set(chat, before);
      world.office.fault = (route, device) => {
        if (device !== ann.id) return 'lost';
        // Somebody was faster, as far as she hears.
        return route.endsWith('/periods') ? new ServerRefusal(409, 'period_over') : null;
      };
      await ann.write(chat, 'three');
      await ann.engine.look();
      await world.pass(after);
      expect(ann.chat(chat).status?.state).toBe('broken');
      expect(ann.chat(chat).refusals?.count).toBeGreaterThan(0);
      world.office.fault = (route, device) =>
        device === ann.id && route === 'POST /chat-queues/envelopes' ? 'unanswered' : null;
      await ben.engine.look();
      await ben.write(chat, 'four');
      await world.pass(mute);
      world.office.fault = () => null;
      await world.pass(600);
      await hours(30, ann, ben);
      await ann.write(chat, 'last of hers');
      await ben.write(chat, 'last of his');
      await hours(3, ann, ben);
      expect(ann.chat(chat).status?.period).toBe(world.office.chats.get(chat)?.period);
      const his = await ben.reads(chat);
      expect(his).toContain('other: last of hers');
      // It stands where he had read another one.
      expect(his.includes('other: three') || (await unread(ann, chat)).includes('three')).toBe(
        true,
      );
      expect(await ann.reads(chat)).toEqual(
        expect.arrayContaining(['other: four', 'other: last of his']),
      );
    },
  );

  // His word is said a few times more, and with those the end stands where it stood before. A look at the end alone
  // finds nothing then.
  it.each([1, 2, 3, 4, 5, 6])(
    'has %d texts less, and what he takes back then is gone for her as well',
    async (less) => {
      const { ann, ben, chat } = await pair();
      const message = await ben.write(chat, 'a mistake');
      await world.pass(60);
      const before = structuredClone(world.office.chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      for (let text = 0; text < less; text += 1) {
        await (text % 2 === 0 ? ann : ben).write(chat, `less ${String(text)}`);
      }
      await world.pass(60);
      expect(await ann.reads(chat)).toContain('other: a mistake');
      world.office.chats.set(chat, before);
      // Nobody hears where the chat ends until the words are there.
      world.office.hasFrames = false;
      world.office.fault = (route) => (route === 'GET /chat-queues' ? 'lost' : null);
      await ben.engine.remove(chat, message);
      await world.pass(5);
      world.office.fault = () => null;
      world.office.hasFrames = true;
      await hours(12, ann, ben);
      await ann.write(chat, 'last of hers');
      await ben.write(chat, 'last of his');
      await hours(3, ann, ben);
      expect(await ann.reads(chat)).not.toContain('other: a mistake');
      expect(await ann.reads(chat)).toContain('other: last of his');
      expect(await ben.reads(chat)).toContain('other: last of hers');
    },
  );

  // What Ben had answered before stood far down in the chat. It says nothing of what is written there now.
  it.each([
    ['has less again', 'ann'],
    ['has less again', 'ben'],
    ['loses it', 'ann'],
    ['loses it', 'ben'],
    ['stays so, and the other one has a new phone', 'ann'],
    ['stays so, and the other one has a new phone', 'ben'],
  ] as const)(
    'has less of it, and then %s: no text of %s is called sent that nobody has',
    async (then, name) => {
      const { ann, ben, chat } = await pair();
      const writer = name === 'ann' ? ann : ben;
      let reader = name === 'ann' ? ben : ann;
      const { chats } = world.office;
      const before = structuredClone(chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      const again = structuredClone(before);
      for (const word of ['a', 'b', 'c']) await writer.write(chat, word);
      await world.pass(30);
      await reader.write(chat, 'an answer');
      await world.pass(30);
      reader.kill();
      chats.set(chat, before);
      await hours(3, writer);
      await writer.write(chat, 'after it');
      await hours(2, writer);
      expect(await writer.reads(chat)).toContain('me: after it');
      if (then === 'has less again') chats.set(chat, again);
      if (then === 'loses it') chats.delete(chat);
      if (then === 'stays so, and the other one has a new phone') {
        reader = await world.device(name === 'ann' ? 'ben' : 'ann', 'New phone');
        await chatsOf(reader.engine).startFresh(null);
      } else await reader.restart();
      await hours(30, writer, reader);
      // Whether somebody has another phone is asked when there is something to send.
      await writer.write(writer.engine.kept.chatOf(chat), 'and another');
      await hours(3, writer, reader);
      const at = writer.engine.kept.chatOf(chat);
      const thread = await chatsOf(writer.engine).thread({
        chat: writer.shown(at),
        before: null,
        limit: 50,
      });
      const word = (thread?.lines ?? []).find(
        (line) =>
          line.type === 'text' && line.content?.t === 'text' && line.content.body === 'after it',
      );
      const all = await Promise.all(
        (await chatsOf(reader.engine).list(null)).map((one) => reader.reads(one.chat)),
      );
      const isThere = all.flat().includes('other: after it');
      const isSaid = word?.type === 'text' && (word.mayBeUnread || word.state !== 'sent');
      expect(isThere || isSaid).toBe(true);
    },
  );

  // Ben's device has read its own word in its place, and Ann was away until another text stood there.
  const gone = 'has less of it, and a text deleted before is gone for the other one as well';
  it.each([false, true])(`${gone} (then he deleted the conversation: %s)`, async (isCleared) => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const message = await ben.write(chat, 'a mistake');
    await world.settled();
    expect(await ann.reads(chat)).toContain('other: a mistake');
    const before = structuredClone(chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    ann.kill();
    await ben.engine.remove(chat, message);
    await world.settled();
    world.office.hasFrames = false;
    chats.set(chat, before);
    await ben.write(chat, 'instead');
    await ben.write(chat, 'and this');
    world.office.hasFrames = true;
    if (isCleared) await ben.engine.deleteChat(chat);
    await ann.restart();
    await hours(2, ann, ben);
    await ann.write(chat, 'an answer');
    await hours(2, ann, ben);
    const isShown = (line: string): boolean => line.includes('a mistake');
    expect((await ben.reads(chat)).filter(isShown)).toEqual([]);
    expect((await ann.reads(chat)).filter(isShown)).toEqual([]);
    // Said once more, and not each time that somebody writes.
    const place = chats.get(chat)?.envelopes.length ?? 0;
    await ann.write(chat, 'one');
    await hours(2, ann, ben);
    await ann.write(chat, 'two');
    await hours(2, ann, ben);
    expect(chats.get(chat)?.envelopes).toHaveLength(place + 2);
  });
  // Ann has begun the next period at a place that Ben had passed, and his questions for it get no answer.
  it('has less of it and faults for an hour: what is written then goes out all the same', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const before = structuredClone(chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    for (const one of ['1', '2', '3', '4', '5']) await ann.write(chat, `before ${one}`);
    await hours(1, ann, ben);
    ben.kill();
    const { period } = before;
    chats.set(chat, before);
    await hours(1, ann);
    expect(chats.get(chat)?.period).toBeGreaterThan(period);
    world.office.fault = (route) => (route.endsWith('/invitation') ? 'unanswered' : null);
    await ben.restart();
    await ben.write(chat, 'meanwhile');
    for (let quarter = 0; quarter < 4; quarter += 1) {
      await ben.engine.look();
      await world.pass(900);
    }
    world.office.fault = () => null;
    await ben.write(chat, 'after');
    await hours(3, ann, ben);
    const his = (await ann.reads(chat)).filter((line) => /: (meanwhile|after)$/u.test(line));
    expect(his).toEqual(['other: meanwhile', 'other: after']);
    expect(await ben.reads(chat)).toContain('me: after');
  });
  it.each(['unanswered', 'lost'] as const)(
    'has less of it and does not say what it has for an hour (%s): what is written after that hour goes out',
    async (fault) => {
      const { ann, ben, chat } = await pair();
      const { chats } = world.office;
      const before = structuredClone(chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      for (const one of ['1', '2', '3']) await ann.write(chat, `before ${one}`);
      await hours(1, ann, ben);
      chats.set(chat, before);
      world.office.fault = (route) => (route === 'POST /chat-queues/envelopes' ? fault : null);
      for (let quarter = 0; quarter < 4; quarter += 1) {
        for (const who of [ann, ben]) await who.engine.look();
        await world.pass(900);
      }
      world.office.fault = () => null;
      await ann.write(chat, 'after');
      await hours(2, ann, ben);
      expect(await ann.reads(chat)).toContain('me: after');
      expect(await ben.reads(chat)).toContain('other: after');
    },
  );
  it('has less of it, and she first names a text whose place its author does not know', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    await ann.write(chat, 'three');
    await hours(1, ann, ben);
    const before = structuredClone(chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    ann.kill();
    await ben.write(chat, 'lost');
    chats.set(chat, before);
    await ann.restart();
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /chat-queues/{id}/texts' ? 'unanswered' : null;
    await ben.write(chat, 'seen');
    await ann.engine.look();
    await ann.write(chat, 'an answer');
    await ben.engine.look();
    world.office.fault = () => null;
    await hours(1, ann, ben);
    await ben.write(chat, 'later');
    await ann.engine.look();
    await ann.write(chat, 'another');
    await hours(1, ann, ben);
    expect(await ann.reads(chat)).not.toContain('other: lost');
    expect(await unread(ben, chat)).toContain('lost');
  });
  it('has less of it, and a text she never had is not read because she read her own after it', async () => {
    const { ann, ben, chat } = await pair();
    // Ben hears nothing for a while. What Ann writes then takes the place his next text gets later.
    const { office } = world;
    const before = structuredClone(office.chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    office.hasFrames = false;
    await ann.write(chat, 'hers');
    await world.settled();
    office.chats.set(chat, before);
    await ben.write(chat, 'his');
    await world.settled();
    const placeOf = async (who: Device, body: string): Promise<number | null> => {
      const lines = await who.engine.kept.lines(chat);
      const found = lines
        .map(({ line }) => line)
        .find(
          (line) =>
            line.type === 'text' && line.content?.t === 'text' && line.content.body === body,
        );
      return found?.place ?? null;
    };
    expect(await placeOf(ben, 'his')).toBe(await placeOf(ann, 'hers'));
    // The second one says that she has read up to the first one, which stands above his.
    office.hasFrames = true;
    await ann.write(chat, 'next');
    await ann.engine.sync();
    await ann.write(chat, 'after');
    await hours(1, ben, ann);
    expect(await ben.reads(chat)).toContain('other: after');
    await lose(chat);
    await ann.write(chat, 'in another chat');
    await hours(3, ann, ben);
    const hers = await ann.reads(await ann.engine.begin(ben.account));
    expect(hers.filter((line) => line === 'other: his')).toHaveLength(1);
  });

  // The text that came to the same place has none on his own screen, and it is the one she names.
  it('has less of it, and a text that another one stands for says that it may not have been read', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const before = structuredClone(chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    ann.kill();
    await ben.write(chat, 'lost');
    world.office.hasFrames = false;
    chats.set(chat, before);
    await ben.write(chat, 'in its place');
    world.office.hasFrames = true;
    await ann.restart();
    await hours(1, ann, ben);
    for (const body of ['an answer', 'another']) {
      await ann.write(chat, body);
      await hours(1, ann, ben);
    }
    expect(await ann.reads(chat)).not.toContain('other: lost');
    expect(await unread(ben, chat)).toContain('lost');
  });
  // The places these get were passed. Two wait together, and the third is written when they have gone.
  it('has less of it, and what is written then stands and goes on in the order it was written in', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const length = chats.get(chat)?.envelopes.length;
    for (let one = 0; one < 9; one += 1) await ben.write(chat, `before ${String(one)}`);
    // None of these goes again: they are of another day.
    await hours(24, ann, ben);
    ben.kill();
    world.office.hasFrames = false;
    const now = chats.get(chat);
    if (now === undefined) throw new Error('The server has no such chat.');
    chats.set(chat, { ...now, envelopes: now.envelopes.slice(0, length) });
    await Promise.all([ann.write(chat, 'first'), ann.write(chat, 'second')]);
    await ann.write(chat, 'third');
    const written = ['first', 'second', 'third'];
    const those = (lines: string[]): string[] =>
      lines.map((line) => line.replace(/^\w+: /, '')).filter((line) => written.includes(line));
    expect(those(await ann.reads(chat))).toEqual(written);
    world.office.hasFrames = true;
    await ben.restart();
    await hours(12, ann, ben);
    expect(those(await ann.reads(chat))).toEqual(written);
    // Each of them has come to him, or says that it may not have been read.
    await ann.write(chat, 'an hour later');
    await hours(12, ann, ben);
    const his = those(await ben.reads(chat));
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 50,
    });
    const silent = (thread?.lines ?? []).flatMap((line) => {
      const body = line.type === 'text' && line.content?.t === 'text' ? line.content.body : null;
      const isSilent = line.type === 'text' && !line.mayBeUnread && !his.includes(body ?? '');
      return isSilent && written.includes(body ?? '') ? [body] : [];
    });
    expect(silent).toEqual([]);
  });
  // As many places as before, and Ben is a change of keys ahead of the server and of Ann.
  const both = 'has less of it, and the other one wrote since: both read each other again';
  it.each([false, true])(`${both} (his devices are others now: %s)`, async (isAnother) => {
    const { ann, ben, chat } = await pair();
    const { chats } = world.office;
    const epochOf = (): number => chats.get(chat)?.epoch ?? 0;
    const at = epochOf();
    const before = structuredClone(chats.get(chat));
    if (before === undefined) throw new Error('The server has no such chat.');
    ann.kill();
    for (let day = 0; day < 40 && epochOf() === at; day += 1) {
      await world.pass(DAY);
      await ben.engine.look();
      await world.settled();
    }
    expect(epochOf()).toBeGreaterThan(at);
    const lost = (chats.get(chat)?.envelopes.length ?? 0) - before.envelopes.length;
    chats.set(chat, before);
    await ann.restart();
    world.office.hasFrames = false;
    for (let one = 0; one <= lost; one += 1) await ann.write(chat, `from her ${String(one)}`);
    await world.settled();
    world.office.hasFrames = true;
    if (isAnother) {
      const web = await world.device('ben', 'Browser');
      const { text } = await chatsOf(web.engine).showCode(null);
      const { request } = await chatsOf(ben.engine).readCode({ text });
      await chatsOf(ben.engine).connect({ request });
    }
    await ben.write(chat, 'from him');
    await hours(12, ann, ben);
    await ann.write(chat, 'and on');
    await hours(12, ann, ben);
    expect(await ann.reads(chat)).toContain('other: from him');
    expect(await ben.reads(chat)).toContain('other: and on');
  });
  // The word that takes it back comes to a place that this device had passed: nobody reads it there again.
  it.each([true, false])(
    'has less of it, and a text deleted then is gone for both (the other one had read it: %s)',
    async (isRead) => {
      const { ann, ben, chat } = await pair();
      const { chats } = world.office;
      const before = structuredClone(chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      if (!isRead) ben.kill();
      const message = await ann.write(chat, 'a mistake');
      await world.pass(60);
      expect(await ann.reads(chat)).toContain('me: a mistake');
      world.office.hasFrames = false;
      chats.set(chat, before);
      await ann.engine.remove(chat, message);
      await world.pass(60);
      world.office.hasFrames = true;
      if (!isRead) await ben.restart();
      await hours(12, ann, ben);
      await ann.write(chat, 'afterwards');
      await hours(12, ann, ben);
      const isShown = (line: string): boolean => line.includes('a mistake');
      expect((await ann.reads(chat)).filter(isShown)).toEqual([]);
      expect((await ben.reads(chat)).filter(isShown)).toEqual([]);
      expect(await ben.reads(chat)).toContain('other: afterwards');
    },
  );
  it('is not asked without end when it says so and gives no other answer', async () => {
    let isLying = false;
    lyingServer(world, (_account, route, answer: { queues?: { head: number }[] }) =>
      isLying && route.startsWith('GET /chat-queues')
        ? { ...answer, queues: answer.queues?.map((one) => ({ ...one, head: one.head - 1 })) }
        : answer,
    );
    const { ann, chat } = await pair();
    isLying = true;
    world.office.fault = (route, device) => {
      if (device !== ann.id) return null;
      if (route.endsWith('/texts')) return new ServerRefusal(500, 'internal');
      return route === 'POST /chat-queues/envelopes' ? 'unanswered' : null;
    };
    await ann.write(chat, 'three');
    await world.pass(3_600);
    world.office.asked();
    await world.pass(24 * 3_600);
    const asked = world.office.asked(ann.account);
    expect(asked.length).toBeLessThan(24 * 30);
  });

  it.each([true, false])(
    'takes the texts of somebody who said yes after an invitation that did not open, all read: %s',
    async (isAllRead) => {
      let isLying = false;
      lyingServer(world, (_account, route, answer: { welcome?: string; secrets?: string }) =>
        isLying && route.includes('/invitation') && answer.welcome !== undefined
          ? { ...answer, welcome: answer.secrets }
          : answer,
      );
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ann.engine.begin(ben.account);
      await ann.write(chat, 'one');
      await ben.engine.sync();
      const before = structuredClone(world.office.chats.get(chat));
      if (before === undefined) throw new Error('The server has no such chat.');
      if (!isAllRead) ben.kill();
      await ann.write(chat, 'two');
      await world.pass(30);
      world.office.chats.set(chat, before);
      isLying = true;
      await hours(1, ann);
      expect(world.office.chats.get(chat)?.period).toBe(2);
      if (!isAllRead) await ben.restart();
      await hours(30, ben);
      isLying = false;
      await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
      await ben.write(chat, 'yes');
      await hours(3, ann, ben);
      expect(await ann.reads(chat)).toContain('other: yes');
    },
  );
});
