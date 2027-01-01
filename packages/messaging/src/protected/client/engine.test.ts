import { afterEach, describe, expect, it, vi } from 'vitest';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { CLIENT_PACE } from './pace.ts';
import { ServerRefusal } from './http-post.ts';
import { World, say, settled } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ProtectedError } from '../types.ts';
import type { Uuid } from '../types.ts';

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** Two people who write to each other already. */
async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'first');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  return { ann, ben, chat };
}

describe('two people', () => {
  it('begin with a first text, which is a request until it is accepted', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    world.office.asked();
    await ann.write(chat, 'hello');
    expect(world.office.asked(ann.account)).toEqual([
      'POST /chat-identities',
      'POST /chat-packages',
      'POST /protected-chats',
    ]);
    expect(await ann.reads(chat)).toEqual(['me: hello']);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
    expect(ben.chat(chat)).toMatchObject({ unread: 1, isRequest: true });
    expect(ben.chat(chat).status?.state).toBe('request');
    // Nothing goes into the queue from here before it is accepted.
    await ben.write(chat, 'who are you');
    await world.pass(600);
    expect(world.office.chats.get(chat)?.envelopes).toHaveLength(2);
    expect(await ben.reads(chat)).toEqual(['other: hello', 'me: who are you ...']);
    await ben.engine.accept(chat);
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: hello', 'other: who are you']);
    expect(await ben.reads(chat)).toEqual(['other: hello', 'me: who are you']);
    expect(ben.chat(chat).unread).toBe(0);
  });

  it('write to and fro, in one order for both', async () => {
    const { ann, ben, chat } = await pair();
    for (let at = 0; at < 5; at += 1) {
      await ann.write(chat, `a${at}`);
      await ben.write(chat, `b${at}`);
    }
    await world.pass(30);
    const words = (who: Device) =>
      who.reads(chat).then((lines) => lines.map((line) => line.replace(/^\w+: /, '')));
    expect(await words(ann)).toEqual([
      'first',
      'a0',
      'b0',
      'a1',
      'b1',
      'a2',
      'b2',
      'a3',
      'b3',
      'a4',
      'b4',
    ]);
    expect(await words(ben)).toEqual(await words(ann));
  });

  it('need one request for a text when nothing else is new', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'one');
    await world.pass(30);
    world.office.asked();
    await ann.write(chat, 'two');
    expect(world.office.asked(ann.account)).toEqual(['POST /chat-queues/{id}/texts']);
    await ann.write(chat, 'three');
    // The frame is a hint: what is there is asked for.
    expect(world.office.asked(ben.account)).toEqual(['POST /chat-queues/envelopes']);
    await world.pass(30);
    expect(world.office.asked()).toEqual([
      'POST /chat-queues/fetched',
      'POST /chat-queues/fetched',
    ]);
    expect(await ben.reads(chat)).toEqual([
      'other: first',
      'other: one',
      'other: two',
      'other: three',
    ]);
  });

  it('have one chat when both begin at once', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const [one, two] = [await ann.engine.begin(ben.account), await ben.engine.begin(ann.account)];
    await ann.write(one, 'from ann');
    await ben.write(two, 'from ben');
    await world.pass(60);
    expect(world.office.chats.size).toBe(3);
    expect(ben.engine.kept.chats.has(two)).toBe(false);
    await ben.engine.accept(one);
    await world.pass(60);
    expect(await ann.reads(one)).toEqual(['me: from ann', 'other: from ben']);
    expect(await ben.reads(one)).toEqual(['other: from ann', 'me: from ben']);
  });
});

describe('a session', () => {
  it('is tied to the device again when the person signs in and the keys are still here', async () => {
    const { ann, ben, chat } = await pair();
    world.office.tied.delete(ann.id);
    await ann.restart();
    expect(world.office.tied.has(ann.id)).toBe(true);
    // Also while the application is open.
    world.office.tied.delete(ann.id);
    await ann.write(chat, 'still here');
    await world.pass(30);
    expect(ann.engine.state).toBe('ready');
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: still here']);
  });

  it('says that a device is no longer one of the account', async () => {
    const { ann, chat } = await pair();
    world.office.people.delete(ann.account);
    world.office.tied.delete(ann.id);
    await ann.restart();
    await ann.write(chat, 'stays here');
    await world.pass(3_600);
    expect(ann.engine.state).toBe('device');
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: stays here ...']);
  });
});

describe('opening the application', () => {
  it('needs four requests, however many chats have something new', async () => {
    const ann = await world.device('ann');
    const chats: Uuid[] = [];
    for (let at = 0; at < 30; at += 1) {
      const friend = await world.device(`f${at}`);
      const chat = await friend.engine.begin(ann.account);
      await friend.write(chat, 'hello');
      await ann.engine.sync();
      await ann.engine.accept(chat);
      chats.push(chat);
      await world.pass(60);
    }
    // New keys on entering each chat take their turns, and new packages follow the ones that were used.
    for (let at = 0; at < 12; at += 1) await ann.engine.sync();
    await ann.restart();
    await world.pass(60);
    ann.kill();
    for (const [at, friend] of world.devices.slice(1).entries()) {
      await friend.write(chats[at] ?? '', 'news');
      await friend.write(chats[at] ?? '', 'more news');
    }
    await settled();
    world.office.asked();
    await ann.restart();
    await world.pass(30);
    expect(world.office.asked(ann.account)).toEqual([
      'GET /chat-devices',
      'GET /chat-queues',
      'POST /chat-queues/envelopes',
      'POST /chat-queues/fetched',
    ]);
    for (const chat of chats) {
      expect(await ann.reads(chat)).toEqual(['other: hello', 'other: news', 'other: more news']);
    }
  });
});

/** Every text of the queue under its id, and what its device used to seal it. */
function queueOf(chat: Uuid) {
  const envelopes = world.office.chats.get(chat)?.envelopes ?? [];
  const texts = envelopes.filter(({ kind }) => kind === 'text');
  return texts.map(({ message }) => message);
}

describe('no text twice and none lost', () => {
  const words = ['one', 'two', 'three'];

  it('when the application ends at any moment while it sends', async () => {
    // How many moments there are, seen in a run that ends well.
    const count = async (diesAt: number): Promise<number> => {
      world = new World();
      const { ann, ben, chat } = await pair();
      const before = ann.moments;
      ann.diesAt = before + diesAt;
      const ids = [];
      for (const word of words) {
        const message = world.newMessage();
        ids.push(message);
        const content = { t: 'text', body: word, files: [] } as const;
        if (!ann.isOver) void ann.engine.send({ chat, message, content });
        await settled();
      }
      const moments = ann.moments - before;
      if (ann.isOver) await ann.restart();
      await world.pass(120);
      const mine = (await ann.reads(chat)).slice(1);
      // What was stored before the end is sent, in its order, once; what was not, the person sees is not there.
      expect(mine).toEqual(words.slice(0, mine.length).map((word) => `me: ${word}`));
      expect((await ben.reads(chat)).slice(1)).toEqual(
        mine.map((line) => line.replace('me', 'other')),
      );
      expect(new Set(queueOf(chat)).size).toBe(queueOf(chat).length);
      if (diesAt > 2) expect(mine.length).toBeGreaterThan(0);
      expect(world.unforeseen).toEqual([]);
      return moments;
    };
    const moments = await count(Infinity);
    expect(moments).toBeGreaterThan(12);
    for (let at = 1; at <= moments; at += 1) await count(at);
  });

  it('when the application ends at any moment of a first text', async () => {
    const run = async (diesAt: number): Promise<number> => {
      world = new World();
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ann.engine.begin(ben.account);
      const before = ann.moments;
      ann.diesAt = before + diesAt;
      const message = world.newMessage();
      const content = { t: 'text', body: 'hello', files: [] } as const;
      void ann.engine.send({ chat, message, content });
      await settled();
      const moments = ann.moments - before;
      const wasStored = diesAt > 1;
      if (ann.isOver) await ann.restart();
      await world.pass(120);
      await ben.engine.sync();
      expect(await ann.reads(chat)).toEqual(wasStored ? ['me: hello'] : []);
      if (wasStored) expect(await ben.reads(chat)).toEqual(['other: hello']);
      else expect(ben.engine.kept.chats.has(chat)).toBe(false);
      expect(world.unforeseen).toEqual([]);
      return moments;
    };
    const moments = await run(Infinity);
    expect(moments).toBeGreaterThan(8);
    for (let at = 1; at <= moments; at += 1) await run(at);
  });

  it('when the application ends at any moment while it reads', async () => {
    const run = async (diesAt: number): Promise<number> => {
      world = new World();
      const { ann, ben, chat } = await pair();
      ben.kill();
      for (const word of words) await ann.write(chat, word);
      ben.diesAt = Infinity;
      await ben.open();
      const before = ben.moments;
      ben.diesAt = before + diesAt;
      void ben.engine.sync();
      await world.pass(30);
      const moments = ben.moments - before;
      if (ben.isOver) await ben.restart();
      await world.pass(30);
      expect(await ben.reads(chat)).toEqual(['first', ...words].map((word) => `other: ${word}`));
      expect(ben.chat(chat).unread).toBe(4);
      expect(world.office.chats.get(chat)?.fetched.get(ben.id)).toBe(ben.chat(chat).status?.place);
      return moments;
    };
    const moments = await run(Infinity);
    expect(moments).toBeGreaterThan(6);
    for (let at = 1; at <= moments; at += 1) await run(at);
  });

  it('when any one request is lost, or its answer is', async () => {
    for (const fault of ['lost', 'unanswered'] as const) {
      const run = async (failsAt: number): Promise<number> => {
        world = new World();
        const [ann, ben] = [await world.device('ann'), await world.device('ben')];
        const chat = await ann.engine.begin(ben.account);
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
        for (const word of words) {
          await ann.write(chat, word);
          await ben.write(chat, `re ${word}`);
        }
        const count = requests;
        await world.pass(600);
        const all = [...words.flatMap((word) => [word, `re ${word}`])];
        const read = await ann.reads(chat);
        expect([...read].sort()).toEqual(
          [
            'me: hello',
            ...all.map((word) => `${word.startsWith('re') ? 'other' : 'me'}: ${word}`),
          ].sort(),
        );
        expect((await ben.reads(chat)).map((line) => line.replace(/^\w+/, ''))).toEqual(
          read.map((line) => line.replace(/^\w+/, '')),
        );
        expect(world.unforeseen).toEqual([]);
        return count;
      };
      const requests = await run(Infinity);
      expect(requests).toBeGreaterThan(12);
      for (let at = 1; at <= requests; at += 1) await run(at);
    }
  }, 60_000);
});

describe('a text that cannot go', () => {
  it('is shown once when a server says no and delivers it all the same', async () => {
    const { ann, ben, chat } = await pair();
    const queue = world.office.chats.get(chat);
    const message = world.newMessage();
    let kept: Uint8Array | null = null;
    world.office.fault = (route) =>
      route.endsWith('/texts') && kept === null ? new ServerRefusal(409, 'epoch_over') : null;
    world.office.onRefused = ({ envelope, period, epoch }) => {
      kept = new Uint8Array();
      queue?.envelopes.push({
        place: queue.envelopes.length + 1,
        kind: 'text',
        period,
        epoch,
        message,
        bytes: envelope,
        removeHash: null,
        at: world.office.now,
      });
    };
    await ann.engine.send({ chat, message, content: { t: 'text', body: 'one', files: [] } });
    await settled();
    await ann.write(chat, 'two');
    await world.pass(60);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one', 'other: two']);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: one', 'me: two']);
  }, 60_000);

  it('waits without a connection, says so, and goes by itself', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    const message = await ann.write(chat, 'one');
    await ann.write(chat, 'two');
    const row = (await ann.engine.kept.outgoing(chat))[0];
    expect(row).toMatchObject({ message, waitsFor: { reason: 'offline' } });
    expect(ann.engine.state).toBe('offline');
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: one ...', 'me: two ...']);
    world.office.fault = () => null;
    await world.pass(600);
    expect(ann.engine.state).toBe('ready');
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one', 'other: two']);
  });

  it('is refused with the word of the server, and what follows goes on', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) =>
      route.endsWith('/texts') ? new ServerRefusal(403, 'blocked') : null;
    const message = await ann.write(chat, 'one');
    world.office.fault = () => null;
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({
      message,
      state: 'refused',
      refusal: 'blocked',
    });
    await ann.write(chat, 'two');
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: two']);
    await ann.engine.sendAgain(message);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: two', 'other: one']);
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
  });

  it('is not sent when the server says no to what it needs first, and may be tried again', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const chat = await ann.engine.begin(ben.account);
    for (const [route, status, reason] of [
      ['POST /chat-identities', 400, 'invalid_request'],
      ['POST /chat-packages', 404, 'not_found'],
      ['POST /protected-chats', 400, 'invalid_request'],
    ] as const) {
      world.office.fault = (asked) => (asked === route ? new ServerRefusal(status, reason) : null);
      const message = await ann.write(chat, `after ${route}`);
      const refused = { message, state: 'refused', refusal: reason };
      expect(await ann.engine.kept.outgoing(chat)).toMatchObject([refused]);
      expect(ann.engine.lastRefusal).toEqual({ chat, route, reason });
      expect(ann.engine.state).toBe('ready');
      // Nobody asks the same again until the person does.
      world.office.asked();
      await world.pass(3_600);
      expect(world.office.asked(ann.account)).not.toContain(route);
      expect(await ann.engine.kept.outgoing(chat)).toMatchObject([refused]);
      expect(await ann.engine.discard(message)).toBe(true);
    }
    world.office.fault = () => new ServerRefusal(404, 'not_found');
    const message = await ann.write(chat, 'hello');
    world.office.fault = () => null;
    await ann.engine.sendAgain(message);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });

  it('goes although the server says no to another chat', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) =>
      route === 'GET /chat-queues' ? new ServerRefusal(400, 'invalid_request') : null;
    await ann.engine.sync();
    expect(ann.engine.state).toBe('failed');
    expect(ann.engine.lastRefusal).toMatchObject({ route: 'GET /chat-queues' });
    await ann.write(chat, 'one');
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: one']);
    world.office.fault = () => null;
    await world.pass(600);
    expect(ann.engine.state).toBe('ready');
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one']);
  });

  it('is not sent on another day without a question, but for one the server has', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) => (route.endsWith('/texts') ? 'unanswered' : null);
    const first = await ann.write(chat, 'arrived');
    world.office.fault = () => 'lost';
    const second = await ann.write(chat, 'did not');
    ann.kill();
    world.office.now += 25 * 3_600;
    world.office.fault = () => null;
    await ann.restart();
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: arrived', 'me: did not ...']);
    expect(await ann.engine.kept.outgoing(chat)).toMatchObject([
      { message: second, state: 'ask_again' },
    ]);
    expect(queueOf(chat)).toContain(first);
    await ann.engine.sendAgain(second);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: arrived', 'other: did not']);
  });

  it('goes with an id of today when the person sends it on another day', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    const first = await ann.write(chat, 'one');
    const second = world.newMessage();
    const content = { t: 'text', body: 'two', files: [] } as const;
    await ann.engine.send({ chat, message: second, content, replyTo: first });
    ann.kill();
    world.office.now += 25 * 3_600;
    world.office.fault = () => null;
    await ann.restart();
    // Nothing of the second had left, so nobody is asked whether it arrived.
    expect((await ann.engine.kept.outgoing(chat)).map(({ state }) => state)).toEqual([
      'ask_again',
      'ask_again',
    ]);
    await ann.engine.sendAgain(first);
    await ann.engine.sendAgain(second);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one', 'other: two']);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: one', 'me: two']);
    const [, one, two] = await ben.lines(chat);
    if (one?.type !== 'text' || two?.type !== 'text') throw new Error('no such line');
    expect([first, second]).not.toContain(one.message);
    expect(two.replyTo).toBe(one.message);
  });

  it('asks before a first text goes on another day', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    world.office.fault = () => 'lost';
    const message = await ann.write(chat, 'hello');
    world.office.now += 25 * 3_600;
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ann.engine.kept.outgoing(chat)).toMatchObject([{ message, state: 'ask_again' }]);
    await ann.engine.sendAgain(message);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });

  it('that takes another away goes by itself, however long there was no connection', async () => {
    const { ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'one');
    await world.pass(10);
    world.office.fault = () => 'lost';
    await ann.engine.remove(chat, message);
    await world.settled();
    world.office.now += 30 * 3_600;
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: (removed)']);
  });

  it('can be thrown away as long as nothing of it has left the device', async () => {
    const { ann, chat } = await pair();
    world.office.fault = (route) =>
      route.endsWith('/texts') ? new ServerRefusal(403, 'blocked') : null;
    const refused = await ann.write(chat, 'one');
    expect(await ann.engine.discard(refused)).toBe(true);
    world.office.fault = () => 'unanswered';
    const open = await ann.write(chat, 'two');
    expect(await ann.engine.discard(open)).toBe(false);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: two ...']);
  });

  it('waits for somebody without a protected device, and goes when there is one', async () => {
    const ann = await world.device('ann');
    const person = world.account('ben');
    const chat = await ann.engine.begin(person);
    await ann.write(chat, 'hello');
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({
      state: 'waiting',
      waitsFor: { reason: 'no_protected_device', account: person },
    });
    const ben = await world.device('ben');
    await world.pass(60);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });

  it('is looked at again when somebody opens the application', async () => {
    const ann = await world.device('ann');
    const chat = await ann.engine.begin(world.account('ben'));
    await ann.write(chat, 'hello');
    await world.pass(3_600);
    const ben = await world.device('ben');
    await chatsOf(ann.engine).sync(null);
    await world.settled();
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
  });
});

describe('reading', () => {
  it('goes on through many answers', async () => {
    const { ann, ben, chat } = await pair();
    ben.kill();
    for (let at = 0; at < 130; at += 1) await ann.write(chat, `text ${at}`);
    // The server takes sixty a minute: the rest goes by itself.
    await world.pass(300);
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    world.office.answerSize = 40;
    await ben.restart();
    expect(await ben.reads(chat)).toHaveLength(131);
    expect(ben.chat(chat).unread).toBe(131);
  });

  it('sends many texts as fast as the server takes them, whatever the minute began with', async () => {
    for (let second = 0; second < 60; second += 7) {
      world = new World();
      const { ann, chat } = await pair();
      await world.pass(second);
      for (let at = 0; at < 130; at += 1) await ann.write(chat, `text ${String(at)}`);
      await world.pass(150);
      expect([second, (await ann.engine.kept.outgoing(chat)).length]).toEqual([second, 0]);
    }
    // About 30 seconds of work, and several times that on a slow or busy machine.
  }, 300_000);

  it('hears of a text that comes while the answer to a question is on its way', async () => {
    const { ann, ben, chat } = await pair();
    let isFirst = true;
    world.office.onItsWay = async (route, device, isAnswer) => {
      if (!isAnswer || route !== 'POST /chat-queues/envelopes') return;
      if (device !== ben.id || !isFirst) return;
      isFirst = false;
      await ann.write(chat, 'two');
    };
    await ann.write(chat, 'one');
    await settled();
    expect(isFirst).toBe(false);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one', 'other: two']);
  });

  it('passes what has ended, and says what is missing there', async () => {
    const { ann, ben, chat } = await pair();
    ben.kill();
    for (const word of ['one', 'two', 'three']) await ann.write(chat, word);
    world.office.end(chat, (world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0) - 1);
    await ben.restart();
    expect(await ben.reads(chat)).toEqual(['other: first', '(missing)', 'other: three']);
    // The next text counts nothing twice.
    await ann.write(chat, 'four');
    await world.pass(30);
    expect((await ben.reads(chat)).at(-1)).toBe('other: four');
    expect(await ben.reads(chat)).toHaveLength(4);
  });

  it('finds out by itself what no frame told', async () => {
    const { ann, ben, chat } = await pair();
    world.office.hasFrames = false;
    await ann.write(chat, 'one');
    expect(await ben.reads(chat)).toEqual(['other: first']);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one']);
  });

  it('takes one of two changes that were made at once, and the texts of both', async () => {
    const { ann, ben, chat } = await pair();
    // Both want new keys, and each holds a change of its own that has not arrived.
    world.office.now += 15 * 86_400;
    world.office.fault = (route) => (route.endsWith('/changes') ? 'lost' : null);
    await Promise.all([ann.restart(), ben.restart()]);
    expect([ann, ben].map((one) => one.chat(chat).pending?.way)).toEqual(['change', 'change']);
    world.office.fault = () => null;
    await Promise.all([ann.write(chat, 'from ann'), ben.write(chat, 'from ben')]);
    await world.pass(600);
    const words = (await ann.reads(chat)).map((line) => line.replace(/^\w+: /, ''));
    expect([...words].sort()).toEqual(['first', 'from ann', 'from ben']);
    expect((await ben.reads(chat)).map((line) => line.replace(/^\w+: /, ''))).toEqual(words);
    expect(ann.chat(chat).status?.epoch).toBe(ben.chat(chat).status?.epoch);
    expect([ann, ben].map((one) => one.chat(chat).pending)).toEqual([null, null]);
  });

  /** Puts a text of a device into the queue without asking its engine, as a changed application could. */
  async function smuggle(by: Device, chat: Uuid, message: Uuid, body: string): Promise<void> {
    const { period, epoch, envelope } = await by.engine.core.chats.seal({
      chat,
      message,
      time: world.office.now,
      replyTo: null,
      content: { t: 'text', body, files: [] },
      files: [],
    });
    const queue = world.office.chats.get(chat);
    queue?.envelopes.push({
      place: queue.envelopes.length + 1,
      kind: 'text',
      period,
      epoch,
      message,
      bytes: toBase64Url(envelope),
      removeHash: null,
      at: world.office.now,
    });
  }

  it('shows two texts under one id when two people wrote them', async () => {
    const { ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'mine');
    await smuggle(ben, chat, message, 'forged');
    await Promise.all([ann.engine.sync(), ben.engine.sync()]);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: mine', 'other: forged']);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: mine', 'me: forged']);
    // Each takes away his own.
    await ben.engine.send({ chat, message: world.newMessage(), content: { t: 'remove', message } });
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: mine', 'other: (removed)']);
  });

  it('drops the same text of the same person under the same id', async () => {
    const { ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'once');
    await smuggle(ann, chat, message, 'once');
    await Promise.all([ann.engine.sync(), ben.engine.sync()]);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: once']);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: once']);
    expect(ben.chat(chat).unread).toBe(2);
  });

  it('keeps the first of two texts of one person under one id, and says that there is another', async () => {
    const { ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'one thing');
    await smuggle(ann, chat, message, 'another thing');
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one thing', '(unreadable)']);
  });

  it('begins anew after a change was lost, and both sides read on', async () => {
    const { ann, ben, chat } = await pair();
    ben.kill();
    await ann.write(chat, 'one');
    // New keys: the change is what gets lost.
    world.office.now += 15 * 86_400;
    await ann.restart();
    await ann.write(chat, 'two');
    const found = world.office.chats.get(chat);
    const place = found?.envelopes.findLast(({ kind }) => kind === 'change')?.place ?? 0;
    expect(place).toBeGreaterThan(3);
    world.office.end(chat, place);
    await ben.restart();
    await world.pass(60);
    expect(ben.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
    expect(ann.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
    await ben.write(chat, 'three');
    await ann.write(chat, 'four');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual([
      'me: first',
      'me: one',
      'me: two',
      '(restarted)',
      'other: three',
      'me: four',
    ]);
    const read = await ben.reads(chat);
    expect(read.slice(0, 2)).toEqual(['other: first', '(missing)']);
    expect(read.slice(-3)).toEqual(['(restarted)', 'me: three', 'other: four']);
  });
});

describe('a chat after a declined request', () => {
  const DAY = 86_400;
  /** Ann has asked, and Ben has declined. */
  async function declined() {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await ben.engine.sync();
    await ben.engine.deleteChat(chat);
    await world.pass(60);
    return { ann, ben, chat };
  }
  const listOf = async (who: Device) =>
    (await chatsOf(who.engine).list(null)).map(({ chat }) => chat);
  const dmsOf = (who: Device) =>
    [...who.engine.kept.chats.values()].filter(({ kind }) => kind === 'dm');

  it('begins when the one who declined writes', async () => {
    const { ann, ben, chat } = await declined();
    const again = await ben.engine.begin(ann.account);
    await ben.write(again, 'I am back');
    await ben.write(again, 'and here');
    expect(await ben.reads(again)).toEqual(['me: I am back', 'me: and here']);
    await ann.engine.sync();
    // It is the same thread for both, whatever id a screen still holds.
    expect(await ann.reads(chat)).toEqual(['me: hello', 'other: I am back', 'other: and here']);
    expect(await listOf(ann)).toHaveLength(1);
    expect(await listOf(ben)).toHaveLength(1);
    await ann.engine.accept(chat);
    await ann.write(chat, 'fine');
    await world.pass(60);
    expect(await ben.reads(again)).toEqual(['me: I am back', 'me: and here', 'other: fine']);
    expect([...dmsOf(ann), ...dmsOf(ben)]).toHaveLength(2);
  });

  it('begins for the one who asked once the wait is over, and tells nothing before', async () => {
    const { ann, ben, chat } = await declined();
    await ann.write(chat, 'are you there');
    // As with a request that has no answer yet: it goes, and the one who declined hears nothing.
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    await ben.engine.sync();
    expect(await listOf(ben)).toEqual([]);
    await world.pass(31 * DAY);
    const news = await ann.write(chat, 'once more');
    expect(await ann.reads(chat)).toEqual(['me: hello', 'me: are you there', 'me: once more']);
    expect(await listOf(ann)).toHaveLength(1);
    await ben.engine.sync();
    const [one] = await chatsOf(ben.engine).list(null);
    expect(one).toMatchObject({ isRequest: true, last: { message: news } });
    expect(await ben.reads(one?.chat ?? '')).toEqual(['other: once more']);
    await ben.engine.accept(one?.chat ?? '');
    await ben.write(one?.chat ?? '', 'yes');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual([
      'me: hello',
      'me: are you there',
      'me: once more',
      'other: yes',
    ]);
    await ann.restart();
    expect(await ann.reads(chat)).toEqual([
      'me: hello',
      'me: are you there',
      'me: once more',
      'other: yes',
    ]);
  });

  it('is one when both begin at the same moment', async () => {
    for (const isAnnFirst of [true, false]) {
      world = new World();
      const { ann, ben, chat } = await declined();
      await world.pass(31 * DAY);
      const send = (who: Device, text: string) =>
        who.engine.send({ chat, message: world.newMessage(), content: say(text) });
      const both = [() => send(ann, 'from ann'), () => send(ben, 'from ben')];
      world.office.asked();
      await Promise.all((isAnnFirst ? both : both.reverse()).map((each) => each()));
      await world.pass(60);
      // Each asks for keys and begins once, and once more at most after the other was faster.
      const begun = world.office.asked().filter((route) => route === 'POST /protected-chats');
      expect(begun.length).toBeLessThanOrEqual(4);
      for (const who of [ann, ben]) {
        expect(await listOf(who)).toHaveLength(1);
        expect(dmsOf(who)).toHaveLength(1);
        if (dmsOf(who)[0]?.isRequest === true) await who.engine.accept(chat);
      }
      await world.pass(60);
      const words = async (who: Device) =>
        (await who.reads(chat)).map((line) => line.replace(/^\w+: /, ''));
      expect((await words(ben)).sort()).toEqual(['from ann', 'from ben']);
      expect(await words(ann)).toEqual(['hello', ...(await words(ben))]);
      expect(world.unforeseen).toEqual([]);
    }
  });

  it('begins once, whatever is lost and whenever the application ends', async () => {
    const run = async (at: number, what: 'lost' | 'unanswered' | 'ends'): Promise<number> => {
      world = new World();
      const { ann, ben, chat } = await declined();
      let requests = 0;
      const start = ben.moments;
      if (what === 'ends') ben.diesAt = start + at;
      else {
        world.office.fault = (_route, device) => {
          if (device !== ben.id) return null;
          requests += 1;
          return requests === at ? what : null;
        };
      }
      // An application that ends gives no answer any more.
      void ben.engine
        .send({ chat, message: world.newMessage(), content: say('one') })
        .catch(() => undefined);
      await world.pass(60);
      const count = what === 'ends' ? ben.moments - start : requests;
      ben.diesAt = Infinity;
      if (ben.isOver) await ben.restart();
      await world.pass(600);
      const isKept = (await ben.reads(chat)).length > 0;
      await ben.write(chat, 'two');
      await world.pass(600);
      const texts = isKept ? ['one', 'two'] : ['two'];
      // Before it was stored the application had nothing to send.
      if (what !== 'ends') expect(isKept).toBe(true);
      expect(await ben.reads(chat)).toEqual(texts.map((text) => `me: ${text}`));
      expect(await ann.reads(chat)).toEqual([
        'me: hello',
        ...texts.map((text) => `other: ${text}`),
      ]);
      expect([...dmsOf(ann), ...dmsOf(ben)]).toHaveLength(2);
      expect(world.unforeseen).toEqual([]);
      return count;
    };
    for (const what of ['lost', 'unanswered', 'ends'] as const) {
      const count = await run(Infinity, what);
      expect(count).toBeGreaterThan(2);
      for (let at = 1; at <= count; at += 1) await run(at, what);
    }
  }, 60_000);
});

describe('a core that fails within', () => {
  it('is replaced by another one, wherever it happens, and no text is lost or doubled', async () => {
    const run = async (breaksAt: number): Promise<number> => {
      world = new World();
      const { ann, ben, chat } = await pair();
      let calls = 0;
      ann.coreBreaks = () => {
        calls += 1;
        return calls === breaksAt;
      };
      await ben.write(chat, 'from ben');
      // A text that could not be stored is not taken: its field keeps it.
      await ann.write(chat, 'from ann').catch(() => ann.write(chat, 'from ann'));
      await world.pass(600);
      const all = calls;
      ann.coreBreaks = () => false;
      await ann.write(chat, 'and on');
      await world.pass(60);
      expect(ann.engine.state).toBe('ready');
      expect(ann.cores).toBe(breaksAt === Infinity ? 1 : 2);
      expect(await ann.reads(chat)).toEqual([
        'me: first',
        'other: from ben',
        'me: from ann',
        'me: and on',
      ]);
      expect(await ben.reads(chat)).toEqual([
        'other: first',
        'me: from ben',
        'other: from ann',
        'other: and on',
      ]);
      expect(world.unforeseen).toEqual([]);
      return all;
    };
    const calls = await run(Infinity);
    expect(calls).toBeGreaterThan(5);
    for (let at = 1; at <= calls; at += 1) await run(at);
  });

  it('is not opened for ever, and the state says that it does not go', async () => {
    const { ann, chat } = await pair();
    world.office.fault = () => 'lost';
    await ann.write(chat, 'one');
    ann.coreBreaks = () => true;
    world.office.fault = () => null;
    await world.pass(86_400);
    expect(ann.cores).toBe(1 + CLIENT_PACE.coresInARow);
    expect(ann.engine.state).toBe('failed');
    ann.coreBreaks = () => false;
    await ann.restart();
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['me: first', 'me: one']);
  });
});

describe('a text that cannot be sealed', () => {
  it('is not taken when half a sign stands in it, and stays with the person', async () => {
    const { ann, ben, chat } = await pair();
    for (const body of ['half \ud83d', '\ude00 half', 'a'.repeat(2_001)]) {
      const input = { chat, message: world.newMessage(), content: say(body) };
      await expect(ann.engine.send(input)).rejects.toMatchObject({ code: 'content_invalid' });
    }
    const before = (await ann.reads(chat)).length;
    await ann.write(chat, 'whole \ud83d\ude00');
    await world.pass(60);
    expect(await ann.reads(chat)).toHaveLength(before + 1);
    expect(await ben.reads(chat)).toContain('other: whole \ud83d\ude00');
  });

  it('is refused by itself, and holds up none that comes after it', async () => {
    const { ann, ben, chat } = await pair();
    const { chats } = ann.engine.core;
    const seal = chats.seal.bind(chats);
    vi.spyOn(chats, 'seal').mockImplementation((input) => {
      const { content } = input;
      const isBad = content.t === 'text' && content.body === 'bad';
      return isBad ? Promise.reject(new ProtectedError('malformed')) : seal(input);
    });
    await ann.write(chat, 'bad');
    await ann.write(chat, 'good');
    await world.pass(60);
    expect(await ben.reads(chat)).toContain('other: good');
    const [bad, ...others] = await ann.engine.kept.outgoing(chat);
    expect(bad).toMatchObject({ state: 'refused', refusal: 'malformed' });
    expect(others).toEqual([]);
  });
});
