import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { chatsOf } from '../../protected/client/chats.ts';
import { kit } from '../../protected/testing/kit.ts';
import { WorldAt, say } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type { Uuid } from '../../protected/types.ts';
import { checksOfTests } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { protectedDatabase } from './testing/world.ts';

// The client's engine against the rules of the server, on a database: two people and their devices, text
// only.

const db = protectedDatabase();
let worlds = 0;
const open: WorldAt<Desk>[] = [];
function newWorld(): WorldAt<Desk> {
  worlds += 1;
  const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), worlds);
  world.office.slowest = () => Math.min(...open.map(({ office }) => office.now));
  open.push(world);
  return world;
}
afterEach(() => {
  for (const world of open.splice(0)) {
    expect(world.unforeseen).toEqual([]);
    expect(world.office.broken).toEqual([]);
  }
});

async function two(world = newWorld()) {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  return { world, ann, ben, chat: await ann.engine.begin(ben.account) };
}
/** Two people who write to each other already. */
async function pair(world?: WorldAt<Desk>) {
  const all = await two(world);
  const { ann, ben, chat } = all;
  await ann.write(chat, 'first');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await all.world.pass(60);
  return all;
}
/** Runs that wait for the database most of the time, several at once, each in a world of its own. */
async function sideBySide(count: number, run: (at: number) => Promise<unknown>): Promise<void> {
  let next = 1;
  const one = async (): Promise<void> => {
    while (next <= count) await run(next++);
  };
  await Promise.all(Array.from({ length: 8 }, one));
}
const wordsOf = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).map((line) => line.replace(/^\w+: /, ''));

describe('two people and the rules of the server', () => {
  it('begin with a request, and write once it is accepted', async () => {
    const { world, ann, ben, chat } = await two();
    world.office.asked();
    await ann.write(chat, 'hello');
    expect(world.office.asked(ann.account)).toEqual([
      'POST /chat-identities',
      'POST /chat-packages',
      'POST /protected-chats',
    ]);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
    expect(ben.chat(chat)).toMatchObject({ unread: 1, isRequest: true });
    await ben.write(chat, 'who are you');
    await world.pass(600);
    expect(await ann.reads(chat)).toEqual(['me: hello']);
    await ben.engine.accept(chat);
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: hello', 'other: who are you']);
    expect(await ben.reads(chat)).toEqual(['other: hello', 'me: who are you']);
    expect(world.office.refused).toEqual([]);
  });

  it('write to and fro with one request for a text', async () => {
    const { world, ann, ben, chat } = await pair();
    for (const at of [1, 2, 3]) {
      await ann.write(chat, `a${at}`);
      await ben.write(chat, `b${at}`);
    }
    await world.pass(30);
    expect(await wordsOf(ann, chat)).toEqual(['first', 'a1', 'b1', 'a2', 'b2', 'a3', 'b3']);
    expect(await wordsOf(ben, chat)).toEqual(await wordsOf(ann, chat));
    // What an answer says about reading was said when the screen showed the text.
    await ann.engine.markRead(chat, { chat: chat, order: ann.chat(chat).last?.place ?? 0 });
    await world.settled();
    world.office.asked();
    await ann.write(chat, 'one more');
    expect(world.office.asked(ann.account)).toEqual(['POST /chat-queues/{id}/texts']);
    expect(world.office.asked()).toEqual([]);
    expect(world.office.refused).toEqual([]);
  });

  it('have one chat when both begin at once', async () => {
    const { world, ann, ben, chat } = await two();
    const other = await ben.engine.begin(ann.account);
    await Promise.all([
      ann.engine.send({ chat, message: world.newMessage(), content: say('from ann') }),
      ben.engine.send({ chat: other, message: world.newMessage(), content: say('from ben') }),
    ]);
    await world.pass(60);
    const chats = [...ann.engine.kept.chats.values()].filter(({ kind }) => kind === 'dm');
    expect(chats).toHaveLength(1);
    const [one] = chats;
    if (one === undefined) throw new Error('no chat');
    // Whoever came second was asked, and accepts.
    for (const who of [ann, ben])
      if (who.chat(one.chat).isRequest) await who.engine.accept(one.chat);
    await world.pass(60);
    expect([...(await wordsOf(ann, one.chat))].sort()).toEqual(['from ann', 'from ben']);
    expect(await wordsOf(ben, one.chat)).toEqual(await wordsOf(ann, one.chat));
  });

  it('are told how many texts a request may have', async () => {
    const { world, ann, ben, chat } = await two();
    for (const at of [1, 2, 3, 4]) await ann.write(chat, `text ${at}`);
    await world.pass(60);
    expect(await ann.engine.kept.outgoing(chat)).toMatchObject([
      { state: 'refused', refusal: 'awaiting_reply' },
    ]);
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await world.pass(30);
    // The number of the refused one is never used again, and nobody misses it.
    await ann.write(chat, 'text 5');
    await world.pass(30);
    expect(await ben.reads(chat)).toEqual([
      'other: text 1',
      'other: text 2',
      'other: text 3',
      'other: text 5',
    ]);
  });

  it('get no text of somebody who is blocked', async () => {
    const { world, ann, ben, chat } = await pair();
    await ben.engine.block(ann.account, true);
    await world.settled();
    await ann.write(chat, 'are you there');
    await world.pass(60);
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({ state: 'refused' });
    await ben.engine.block(ann.account, false);
    await world.settled();
    const [row] = await ann.engine.kept.outgoing(chat);
    await ann.engine.sendAgain(row?.message ?? '');
    await world.pass(30);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: are you there']);
  });

  it('wait while protected chats are stopped, and go on by themselves', async () => {
    const { world, ann, ben, chat } = await pair();
    await world.office.setOpen('protected_send_open', false);
    await ann.write(chat, 'one');
    const [row] = await ann.engine.kept.outgoing(chat);
    // The switch is for the whole server: it is on again before anything can fail here.
    await world.office.setOpen('protected_send_open', true);
    expect(row).toMatchObject({ waitsFor: { reason: 'paused' } });
    await world.pass(600);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one']);
  });

  it('take a text away, from the server as well', async () => {
    const { world, ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'wrong');
    await world.pass(10);
    await ann.engine.remove(chat, message);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: (removed)']);
    const stored = await world.office.envelopes(chat);
    expect(stored.find((one) => one.message === message)?.size).toBeNull();
  });

  it('send on another day what waited, after a question', async () => {
    const { world, ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    const message = await ann.write(chat, 'late');
    world.office.now += 25 * 3_600;
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ann.engine.kept.outgoing(chat)).toMatchObject([{ state: 'ask_again' }]);
    await ann.engine.sendAgain(message);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: late']);
    expect(world.office.refused).toEqual([]);
  });

  it('change their keys, and one of two changes at once is taken', async () => {
    const { world, ann, ben, chat } = await pair();
    const { epoch } = await world.office.queue(chat);
    world.office.now += 15 * 86_400;
    world.office.fault = (route) => (route.endsWith('/changes') ? 'lost' : null);
    await Promise.all([ann.restart(), ben.restart()]);
    world.office.fault = () => null;
    await Promise.all([ann.write(chat, 'from ann'), ben.write(chat, 'from ben')]);
    await world.pass(600);
    expect([...(await wordsOf(ann, chat))].sort()).toEqual(['first', 'from ann', 'from ben']);
    expect(await wordsOf(ben, chat)).toEqual(await wordsOf(ann, chat));
    expect((await world.office.queue(chat)).epoch).toBeGreaterThan(epoch);
    expect([ann, ben].map((one) => one.chat(chat).pending)).toEqual([null, null]);
  });

  it('begin a new period after a change is gone', async () => {
    const { world, ann, ben, chat } = await pair();
    ben.kill();
    world.office.now += 15 * 86_400;
    await ann.restart();
    await ann.write(chat, 'two');
    await world.pass(60);
    const queue = await world.office.queue(chat);
    await db().execute(sql`delete from chat_envelopes where queue_id = ${chat}::uuid`);
    await db().execute(
      sql`update chat_queues set ended_place = head_place, ended_change = head_place
          where id = ${chat}::uuid`,
    );
    await ben.restart();
    await world.pass(60);
    expect((await world.office.queue(chat)).period).toBe(queue.period + 1);
    await ben.write(chat, 'three');
    await ann.write(chat, 'four');
    await world.pass(60);
    expect((await ann.reads(chat)).slice(-3)).toEqual(['(restarted)', 'other: three', 'me: four']);
    expect((await ben.reads(chat)).slice(-3)).toEqual(['(restarted)', 'me: three', 'other: four']);
  });
});

describe('a session', () => {
  it('is tied to its device again after another sign-in', async () => {
    const { world, ann, ben, chat } = await pair();
    ann.session = world.newId();
    await ann.restart();
    await ann.write(chat, 'signed in again');
    await world.pass(30);
    expect(ann.engine.state).toBe('ready');
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: signed in again']);
  });

  it('of a device that was taken off the list writes nothing, and says so', async () => {
    const { world, ann, chat } = await pair();
    await db().execute(
      sql`update chat_devices set status = 'removed', session_id = null, removed_at = now()
          where id = ${ann.id}::uuid`,
    );
    await ann.restart();
    await ann.write(chat, 'stays here');
    await world.pass(600);
    expect(ann.engine.state).toBe('device');
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({ state: 'removed' });
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: stays here ...']);
  });
});

describe('no text twice and none lost', () => {
  it('when any one request is lost, or its answer is', async () => {
    for (const fault of ['lost', 'unanswered'] as const) {
      const run = async (failsAt: number): Promise<number> => {
        const { world, ann, ben, chat } = await two();
        let requests = 0;
        world.office.fault = () => {
          requests += 1;
          return requests === failsAt ? fault : null;
        };
        await ann.write(chat, 'hello');
        await ben.engine.sync();
        await world.pass(10);
        await ben.engine.sync();
        await ben.engine.accept(chat).catch(() => ben.engine.accept(chat));
        for (const word of ['one', 'two']) {
          await ann.write(chat, word);
          await ben.write(chat, `re ${word}`);
        }
        const count = requests;
        await world.pass(600);
        const read = await wordsOf(ann, chat);
        expect([...read].sort()).toEqual(['hello', 'one', 're one', 're two', 'two']);
        expect(await wordsOf(ben, chat)).toEqual(read);
        return count;
      };
      const requests = await run(Infinity);
      expect(requests).toBeGreaterThan(10);
      await sideBySide(requests, run);
    }
  }, 120_000);

  it('when the application ends at any moment while it sends', async () => {
    const words = ['one', 'two'];
    const run = async (diesAt: number): Promise<number> => {
      const { world, ann, ben, chat } = await pair();
      const before = ann.moments;
      ann.diesAt = before + diesAt;
      for (const word of words) {
        if (!ann.isOver) {
          void ann.engine.send({ chat, message: world.newMessage(), content: say(word) });
        }
        await world.settled();
      }
      const moments = ann.moments - before;
      if (ann.isOver) await ann.restart();
      await world.pass(120);
      const mine = (await wordsOf(ann, chat)).slice(1);
      expect(mine).toEqual(words.slice(0, mine.length));
      expect((await wordsOf(ben, chat)).slice(1)).toEqual(mine);
      return moments;
    };
    const moments = await run(Infinity);
    expect(moments).toBeGreaterThan(8);
    await sideBySide(moments, run);
  }, 120_000);
});

describe('"Start fresh", after every device of somebody is lost', () => {
  /** Ben lost his phone, and signs in on another one. */
  async function lost(world?: WorldAt<Desk>) {
    const all = await pair(world);
    all.ben.kill();
    const again = await all.world.device('ben');
    return { ...all, again, chats: chatsOf(again.engine) };
  }

  it('says that there are others, writes nothing by itself, and starts when it is asked to', async () => {
    const { world, again, chats, chat } = await lost();
    expect(await chats.device(null)).toMatchObject({ state: 'new', hasOthers: true });
    expect(await chats.list(null)).toEqual([]);
    await chats.startFresh(null);
    await world.pass(60);
    expect(await chats.device(null)).toMatchObject({ state: 'active', hasOthers: false });
    expect(await chats.list(null)).toMatchObject([
      { chat, other: world.account('ann'), state: 'active', isRequest: false, last: null },
    ]);
    const own = [...again.engine.kept.chats.values()].filter(({ kind }) => kind === 'own');
    expect(own).toMatchObject([{ status: { state: 'active' } }]);
    expect(world.office.refused).toEqual([]);
  }, 60_000);

  it('goes on with the next text of the other person, who sees the new identity', async () => {
    const { world, ann, again, chats, chat } = await lost();
    await chats.startFresh(null);
    await ann.write(chat, 'are you back');
    await world.pass(60);
    // This device knows nobody yet, and the server's word that it was a chat before is not enough.
    expect(await chats.list(null)).toMatchObject([{ chat, isRequest: true }]);
    await chats.accept({ chat: again.shown(chat) });
    await again.write(chat, 'I am');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual([
      'me: first',
      '(new_keys)',
      'me: are you back',
      'other: I am',
    ]);
    expect((await again.reads(chat)).slice(-2)).toEqual(['other: are you back', 'me: I am']);
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 50,
    });
    expect(thread?.people[0]?.changedAt).not.toBeNull();
    // The lost phone is out of the group.
    expect((await world.office.queue(chat)).period).toBe(1);
  });

  it('goes on with an own text while the other person is away', async () => {
    const { world, ann, again, chats, chat } = await lost();
    await ann.write(chat, 'did you get this');
    await world.pass(30);
    ann.kill();
    await chats.startFresh(null);
    await again.write(chat, 'new phone');
    await world.pass(60);
    expect((await world.office.queue(chat)).period).toBe(2);
    await ann.restart();
    await ann.write(chat, 'good');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual([
      'me: first',
      'me: did you get this',
      '(new_keys)',
      '(restarted)',
      'other: new phone',
      'me: good',
    ]);
    expect(await again.reads(chat)).toEqual(['(restarted)', 'me: new phone', 'other: good']);
  });

  it('goes on when both write at once', async () => {
    const { world, ann, again, chats, chat } = await lost();
    await chats.startFresh(null);
    await Promise.all([
      ann.engine.send({ chat, message: world.newMessage(), content: say('from ann') }),
      again.engine.send({ chat, message: world.newMessage(), content: say('from ben') }),
    ]);
    await world.pass(600);
    const read = (await wordsOf(ann, chat)).filter((line) => line.startsWith('from'));
    expect([...read].sort()).toEqual(['from ann', 'from ben']);
    expect((await wordsOf(again, chat)).filter((line) => line.startsWith('from'))).toEqual(read);
  });

  it('signs its first entry again when the clock had stood days ahead', async () => {
    const world = newWorld();
    const ann = await world.device('ann', 'iPhone', (device) => {
      device.clockOff = 5 * 86_400;
    });
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({ isClockWrong: true });
    expect(world.office.refused).toContain('POST /chat-devices/entries list_ahead');
    ann.clockOff = 0;
    await world.pass(600);
    expect(await chatsOf(ann.engine).device(null)).toMatchObject({
      state: 'active',
      isClockWrong: false,
    });
  });

  it('keeps a request that was not answered', async () => {
    const { world, ann, ben, chat } = await two();
    await ann.write(chat, 'hello');
    await ben.engine.sync();
    ben.kill();
    const again = await world.device('ben');
    const chats = chatsOf(again.engine);
    await chats.startFresh(null);
    expect(await chats.list(null)).toMatchObject([{ chat, state: 'request', isRequest: true }]);
    await chats.accept({ chat: again.shown(chat) });
    await again.write(chat, 'I could not read that');
    await world.pass(60);
    expect((await ann.reads(chat)).slice(-1)).toEqual(['other: I could not read that']);
  });

  it('wants a sign-in of the last minutes', async () => {
    const { world, chats } = await lost();
    world.office.signedInAt = world.office.now - 3_600;
    await expect(chats.startFresh(null)).rejects.toMatchObject({
      reason: 'recent_sign_in_required',
    });
    expect(await chats.device(null)).toMatchObject({ state: 'new', hasOthers: true });
    world.office.signedInAt = null;
    await chats.startFresh(null);
    expect(await chats.device(null)).toMatchObject({ state: 'active' });
  });

  it('is done once, whenever the application ends or an answer is lost', async () => {
    const run = async (diesAt: number): Promise<number> => {
      const { world, ann, again, chat } = await lost();
      const before = again.moments;
      again.diesAt = before + diesAt;
      void again.engine.startFresh();
      await world.settled();
      const moments = again.moments - before;
      if (again.isOver) await again.restart();
      // Only a person starts fresh: what had not left before the end is asked for again.
      if (again.engine.device.hasOthers) await again.engine.startFresh();
      await ann.write(chat, 'hello again');
      await world.pass(60);
      expect((await again.reads(chat)).slice(-1)).toEqual(['other: hello again']);
      return moments;
    };
    const moments = await run(Infinity);
    expect(moments).toBeGreaterThan(8);
    await sideBySide(moments, run);
  }, 120_000);

  it('leaves the old phone out, and gives it another start', async () => {
    const { world, ben, chats } = await lost();
    await chats.startFresh(null);
    await ben.restart();
    expect(await chatsOf(ben.engine).device(null)).toMatchObject({ state: 'replaced' });
    await expect(chatsOf(ben.engine).startFresh(null)).rejects.toMatchObject({
      code: 'device_not_active',
    });
    await ben.engine.erase();
    await ben.open();
    await ben.engine.sync();
    await world.settled();
    expect(await chatsOf(ben.engine).device(null)).toMatchObject({ state: 'new', hasOthers: true });
  });
});

describe('how far somebody has read, and "Delete conversation"', () => {
  const listOf = (who: Device) => chatsOf(who.engine).list(null);
  const readAll = async (world: WorldAt<Desk>, who: Device, chat: Uuid): Promise<void> => {
    await who.engine.markRead(chat, { chat: chat, order: who.chat(chat).last?.place ?? 0 });
    await world.pass(5);
  };
  const isRead = async (who: Device, chat: Uuid): Promise<boolean> => {
    const ask = { chat: who.shown(chat), before: null, limit: 50 };
    const thread = await chatsOf(who.engine).thread(ask);
    if (thread === null) throw new Error('no chat');
    const own = thread.lines.findLast((line) => line.type === 'text' && line.isOwn);
    return own?.type === 'text' && own.isSeen;
  };

  it('is seen by the other one once the chat is accepted', async () => {
    const { world, ann, ben, chat } = await two();
    await ann.write(chat, 'first');
    await ben.engine.sync();
    await readAll(world, ben, chat);
    expect(await isRead(ann, chat)).toBe(false);
    await ben.engine.accept(chat);
    await world.pass(5);
    expect(await isRead(ann, chat)).toBe(true);
    await ann.write(chat, 'second');
    expect(await isRead(ann, chat)).toBe(false);
    world.office.hasFrames = false;
    await ben.engine.sync();
    await readAll(world, ben, chat);
    await ann.engine.sync();
    expect(await isRead(ann, chat)).toBe(true);
    expect(world.office.refused).toEqual([]);
  });

  it('is not seen by somebody who was blocked', async () => {
    const { world, ann, ben, chat } = await pair();
    await ann.write(chat, 'second');
    await ben.engine.block(ann.account, true);
    await readAll(world, ben, chat);
    await ann.engine.sync();
    expect(ann.chat(chat).otherRead).toBeNull();
  });

  it('deletes for one person alone, until a new text comes', async () => {
    const { world, ann, ben, chat } = await pair();
    await ben.write(chat, 'an answer');
    await world.pass(30);
    await ann.engine.deleteChat(chat);
    await world.pass(60);
    await ann.restart();
    expect(await listOf(ann)).toEqual([]);
    expect(await ann.lines(chat)).toEqual([]);
    expect(await ben.reads(chat)).toEqual(['other: first', 'me: an answer']);
    await ben.write(chat, 'one more');
    await world.pass(30);
    expect(await ann.reads(chat)).toEqual(['other: one more']);
    expect(await listOf(ann)).toMatchObject([{ chat, unread: 1 }]);
    await ann.write(chat, 'yes');
    await world.pass(30);
    expect((await ben.reads(chat)).slice(-1)).toEqual(['other: yes']);
    expect(world.office.refused).toEqual([]);
  });

  it('stays deleted on a new phone', async () => {
    const { world, ann, ben, chat } = await pair();
    await ben.engine.deleteChat(chat);
    await world.pass(30);
    ben.kill();
    const again = await world.device('ben');
    await chatsOf(again.engine).startFresh(null);
    await world.pass(60);
    expect(await listOf(again)).toEqual([]);
    await ann.write(chat, 'hello again');
    await world.pass(60);
    expect((await again.reads(chat)).slice(-1)).toEqual(['other: hello again']);
    expect(await listOf(again)).toHaveLength(1);
  });

  it('stays as it is when a month goes by in another world on this database', async () => {
    const [ahead, { world, ann, ben, chat }] = [await two(), await two()];
    // The request stands, and he has not heard of it yet.
    ben.kill();
    await ann.write(chat, 'hello');
    await ahead.world.pass(31 * 86_400);
    await ahead.ann.engine.sync();
    await ben.restart();
    const message = world.newMessage();
    await ben.engine.send({ chat, message, content: say('from ben') });
    expect(await listOf(ben)).toMatchObject([{ chat, isRequest: true }]);
  });

  it('declines a request without a word to who asked', async () => {
    const { world, ann, ben, chat } = await two();
    await ann.write(chat, 'hello');
    await ben.engine.sync();
    await ben.engine.deleteChat(chat);
    await world.pass(60);
    expect(await listOf(ben)).toEqual([]);
    expect(await world.office.queue(chat).then(({ head }) => head)).toBe(2);
    await ben.restart();
    expect(await listOf(ben)).toEqual([]);
    await ann.engine.sync();
    expect(await listOf(ann)).toMatchObject([{ chat, state: 'active' }]);
  });

  /** Ann has asked, and Ben has declined. */
  async function declined() {
    const all = await two();
    await all.ann.write(all.chat, 'hello');
    await all.ben.engine.sync();
    await all.ben.engine.deleteChat(all.chat);
    await all.world.pass(60);
    return all;
  }

  it('begins another chat when the one who declined writes', async () => {
    const { world, ann, ben } = await declined();
    const chat = await ben.engine.begin(ann.account);
    await ben.write(chat, 'I am back');
    await ben.write(chat, 'and here');
    await world.pass(60);
    // Hers has another id now, and the old one still leads there.
    const [there] = await listOf(ann);
    expect(there?.chat).not.toBe(chat);
    expect(await ann.reads(chat)).toEqual(await ann.reads(there?.chat ?? ''));
    expect(await ann.reads(there?.chat ?? '')).toEqual([
      'me: hello',
      'other: I am back',
      'other: and here',
    ]);
    for (const who of [ann, ben]) expect(await listOf(who)).toHaveLength(1);
    await ann.engine.accept(there?.chat ?? '');
    await ann.write(there?.chat ?? '', 'fine');
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['me: I am back', 'me: and here', 'other: fine']);
  });

  it('tells the one who asked nothing, and lets them ask again after the wait', async () => {
    const { world, ann, ben, chat } = await declined();
    await ann.write(chat, 'are you there');
    // As with a request that has no answer yet: it goes, and the one who declined hears nothing.
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    await ben.engine.sync();
    expect(await listOf(ben)).toEqual([]);
    const [before] = await listOf(ann);
    expect(before).toMatchObject({ chat, state: 'active' });
    await world.pass(31 * 86_400);
    await ann.write(chat, 'once more');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: hello', 'me: are you there', 'me: once more']);
    expect(await listOf(ann)).toHaveLength(1);
    const [asked] = await listOf(ben);
    expect(asked).toMatchObject({ isRequest: true });
    expect(await ben.reads(asked?.chat ?? '')).toEqual(['other: once more']);
    await ben.engine.accept(asked?.chat ?? '');
    await ben.write(asked?.chat ?? '', 'yes');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual([
      'me: hello',
      'me: are you there',
      'me: once more',
      'other: yes',
    ]);
  });

  it.each([
    ['has been dropped', true],
    ['still stands', false],
  ])(
    'is one chat when both begin another at the same moment and the old one %s',
    async (_name, isDropped) => {
      const all: Awaited<ReturnType<typeof declined>>[] = [];
      await sideBySide(24, async () => all.push(await declined()));
      for (const { world } of all) await world.pass(31 * 86_400);
      // The first request of a day drops what is over, but for a world in which it is still yesterday.
      if (isDropped) await all[0]?.ann.engine.look();
      else newWorld();
      await sideBySide(all.length, async (at) => {
        const { world, ann, ben, chat } = all[at - 1] ?? (await declined());
        // Requests are under way for as long as they like, there and back.
        let seed = at;
        world.office.onItsWay = () => {
          seed = (seed * 48_271) % 2_147_483_647;
          const wait = seed % 3 === 0 ? seed % 40 : 0;
          return new Promise((resolve) => {
            setTimeout(resolve, wait);
          });
        };
        world.office.asked();
        const texts = [
          [ann, 'from ann'],
          [ben, 'from ben'],
        ] as const;
        await Promise.all(
          (at % 2 === 0 ? texts : texts.toReversed()).map(([who, text]) =>
            who.engine.send({ chat, message: world.newMessage(), content: say(text) }),
          ),
        );
        await world.pass(120);
        // Each begins once, and once more at most after the other was faster: it takes keys each time.
        const begun = world.office.asked().filter((route) => route === 'POST /protected-chats');
        expect(begun.length).toBeLessThanOrEqual(4);
        for (const who of [ann, ben]) {
          const [one, ...others] = await listOf(who);
          expect(others).toEqual([]);
          if (one?.isRequest === true) await who.engine.accept(one.chat);
        }
        await world.pass(120);
        const [anns, bens] = [await listOf(ann), await listOf(ben)];
        expect(anns[0]?.chat).toBe(bens[0]?.chat);
        // Hers may have gone into the chat that he had declined. Then it says that it may not have been read,
        // and goes again when she wants it to.
        if (!(await wordsOf(ben, chat)).includes('from ann')) {
          expect(isDropped).toBe(false);
          const thread = await chatsOf(ann.engine).thread({
            chat: ann.shown(chat),
            before: null,
            limit: 9,
          });
          const [message] = (thread?.lines ?? []).flatMap((line) =>
            line.type === 'text' && line.mayBeUnread && line.time > world.office.now - 3_600
              ? [line.message]
              : [],
          );
          await chatsOf(ann.engine).sendAgain({ message: message ?? '' });
          await world.pass(60);
        }
        expect((await wordsOf(ben, chat)).sort()).toEqual(['from ann', 'from ben']);
        const words = await wordsOf(ann, chat);
        expect([...new Set(words)].sort()).toEqual(['from ann', 'from ben', 'hello']);
      });
    },
  );
});

describe('a second device of the same person', () => {
  const stateOf = (who: Device) => chatsOf(who.engine).device(null);
  const devicesOf = async (who: Device) =>
    (await chatsOf(who.engine).devices(null)).map(({ device }) => device);
  /** The code of one is read by the other. */
  async function scan(old: Device, fresh: Device): Promise<void> {
    const { text } = await chatsOf(fresh.engine).showCode(null);
    const { request } = await chatsOf(old.engine).readCode({ text });
    await chatsOf(old.engine).connect({ request });
  }
  async function linked() {
    const all = await pair();
    const web = await all.world.device('ann', 'Browser');
    await scan(all.ann, web);
    await all.world.pass(60);
    return { ...all, web };
  }

  it('is let in by a code, and both read and write from then on', async () => {
    const { world, ann, ben, chat, web } = await linked();
    expect(await stateOf(web)).toMatchObject({ state: 'active', hasCodeFailed: false });
    await ben.write(chat, 'to both');
    await web.write(chat, 'from the browser');
    await ann.write(chat, 'from the phone');
    await world.pass(60);
    const words = ['to both', 'from the browser', 'from the phone'];
    expect(await wordsOf(web, chat)).toEqual(words);
    expect(await wordsOf(ann, chat)).toEqual(['first', ...words]);
    expect(await wordsOf(ben, chat)).toEqual(['first', ...words]);
    // Whoever wrote before it had read the new list was told so, and nothing else was refused.
    for (const refused of world.office.refused) expect(refused).toMatch(/ list_changed$/);
  });

  it('lets in a third one, and all know each other by name', async () => {
    const { world, ann, ben, chat, web } = await linked();
    const pad = await world.device('ann', 'iPad');
    await scan(web, pad);
    // Three devices write to one group at once. A try is lost only when another one's word was taken, and
    // of those there are six at most. Nobody waits longer than a first pause.
    const started = world.office.now;
    const names = async (): Promise<string[]> =>
      Promise.all(
        [ann, web, pad].map(async ({ engine }) =>
          (await chatsOf(engine).devices(null)).map(({ name }) => name).join(),
        ),
      );
    const isDone = async () => (await names()).every((all) => all === 'iPhone,Browser,iPad');
    while (!(await isDone()) && world.office.now < started + 600) await world.pass(5);
    const tries = [ann, web, pad].map((one) => ({
      name: one.name,
      refused: (world.office.refusedOf.get(one.id) ?? []).filter(({ at }) => at >= started),
    }));
    const report = JSON.stringify({ seconds: world.office.now - started, tries }, null, 1);
    expect(world.office.now - started, report).toBeLessThanOrEqual(30);
    for (const { refused } of tries) expect(refused.length, report).toBeLessThanOrEqual(6);
    await world.pass(120);
    for (const who of [ann, web, pad]) {
      const devices = await chatsOf(who.engine).devices(null);
      expect(devices.map(({ name }) => name)).toEqual(['iPhone', 'Browser', 'iPad']);
    }
    await pad.write(chat, 'from the third');
    await world.pass(60);
    for (const who of [ann, ben, web]) expect(await wordsOf(who, chat)).toContain('from the third');
  });

  it('is told what the other one has read and deleted', async () => {
    const { world, ann, ben, chat, web } = await linked();
    await ben.write(chat, 'news');
    await world.pass(30);
    await web.engine.markRead(chat, { chat: chat, order: web.chat(chat).last?.place ?? 0 });
    await world.pass(30);
    expect(ann.chat(chat).unread).toBe(0);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.pass(30);
    expect(await web.reads(chat)).toEqual([]);
  });

  it('is taken out by the other one, and reads nothing more', async () => {
    const { world, ann, ben, chat, web } = await linked();
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    await world.pass(60);
    expect(await devicesOf(ann)).toEqual([ann.id]);
    expect(await stateOf(web)).toMatchObject({ state: 'removed' });
    await ben.write(chat, 'to one');
    await world.pass(60);
    expect(await wordsOf(ann, chat)).toEqual(['first', 'to one']);
    expect(await wordsOf(web, chat)).toEqual([]);
  });

  it('comes in later when it was away too long to fetch the answer', async () => {
    const { world, ann, ben, chat } = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    web.kill();
    await chatsOf(ann.engine).connect({ request });
    await world.pass(1_200);
    await web.open();
    await web.engine.sync();
    await world.settled();
    // No list takes a device twice: it needs new keys, and comes as another one.
    expect(await stateOf(web)).toMatchObject({ state: 'removed' });
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    await web.engine.erase();
    await web.open();
    await web.engine.sync();
    await world.pass(60);
    await scan(ann, web);
    await world.pass(60);
    expect(await stateOf(web)).toMatchObject({ state: 'active' });
    await ben.write(chat, 'to both');
    await world.pass(60);
    expect(await wordsOf(web, chat)).toEqual(['to both']);
  });

  it('is let in once, whatever is lost on the way', async () => {
    for (const fault of ['lost', 'unanswered'] as const) {
      const run = async (failsAt: number): Promise<number> => {
        const { world, ann, ben, chat } = await pair();
        const web = await world.device('ann', 'Browser');
        let requests = 0;
        world.office.fault = () => {
          requests += 1;
          return requests === failsAt ? fault : null;
        };
        for (let tries = 0; tries < 3; tries += 1) {
          await scan(ann, web).catch(() => undefined);
          await world.pass(60);
          if ((await stateOf(web)).state === 'active') break;
        }
        const count = requests;
        await world.pass(600);
        expect(await devicesOf(ann)).toEqual([ann.id, web.id]);
        await ben.write(chat, 'to both');
        await world.pass(60);
        expect(await wordsOf(web, chat)).toEqual(['to both']);
        return count;
      };
      const requests = await run(Infinity);
      expect(requests).toBeGreaterThan(8);
      await sideBySide(requests, run);
    }
  }, 240_000);
});
