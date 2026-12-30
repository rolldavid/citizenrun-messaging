import { afterEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { fromBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// What a server can do that says something untrue. It may keep a text back or be of no use: no text goes
// to another person by its word, nothing that was read goes away, and nothing is missing without a line.

type Queues = ProtectedRoutes['GET /chat-queues']['answer'];
type Queue = Queues['queues'][number];
type Envelopes = ProtectedRoutes['POST /chat-queues/envelopes']['answer'];
type Envelope = Envelopes['queues'][number]['envelopes'][number];
type Packages = ProtectedRoutes['POST /chat-packages']['answer'];
type Invitation = ProtectedRoutes['GET /chat-queues/{id}/invitation']['answer'];
type Lies = {
  /** What the device of one person hears of its chats, one by one. Null leaves a chat out. */
  queue?: (queue: Queue) => Queue | null;
  /** The answer to a new chat. */
  start?: (queue: Queue) => Queue;
  packages?: (answer: Packages) => Packages;
  invitation?: (answer: Invitation) => Invitation;
  /** Null leaves a place out. */
  envelope?: (envelope: Envelope) => Envelope | null;
};

let world = new World();
let lies: { to: Uuid; tells: Lies } | null = null;
const begin = (): World => {
  const made = new World();
  lyingServer(made, (account, route, answer) => {
    if (lies === null || lies.to !== account) return answer;
    const { queue, start, envelope, packages, invitation } = lies.tells;
    if (route.endsWith('/invitation') && invitation !== undefined) return invitation(answer);
    if (route === 'POST /chat-packages' && packages !== undefined) return packages(answer);
    if (route === 'GET /chat-queues' && queue !== undefined) {
      const { queues, nextCursor } = answer as Queues;
      return { queues: queues.map(queue).filter((one) => one !== null), nextCursor };
    }
    if (route === 'POST /protected-chats' && start !== undefined) return start(answer);
    if (route === 'POST /chat-queues/envelopes' && envelope !== undefined) {
      const { queues, more } = answer as Envelopes;
      const changed = queues.map((one) => ({
        ...one,
        envelopes: one.envelopes.map(envelope).filter((each) => each !== null),
      }));
      return { queues: changed, more };
    }
    return answer;
  });
  return made;
};
world = begin();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  lies = null;
  world = begin();
});

const lieTo = (who: Device, tells: Lies): void => {
  lies = { to: who.account, tells };
};
const listOf = (who: Device) => chatsOf(who.engine).list(null);
/** Two people who write to each other already. */
async function pair(one: Device, two: Device): Promise<Uuid> {
  const chat = await one.engine.begin(two.account);
  await one.write(chat, 'first');
  await two.engine.sync();
  await two.engine.accept(chat);
  await world.pass(60);
  return chat;
}
async function people(): Promise<{ ann: Device; ben: Device; eve: Device }> {
  return {
    ann: await world.device('ann'),
    ben: await world.device('ben'),
    eve: await world.device('eve'),
  };
}
const CONVERSATION = '00000000-0000-4000-8000-00000000c0be';

describe('a first text', () => {
  it('is not sent to somebody else whose chat the server names', async () => {
    const { ann, ben, eve } = await people();
    const hers = await pair(eve, ann);
    const chat = await ann.engine.begin(ben.account);
    lieTo(ann, {
      start: (queue) => {
        world.office.chats.delete(queue.chat);
        return { ...queue, chat: hers, person: eve.account };
      },
    });
    const message = await ann.write(chat, 'for ben only');
    await world.pass(600);
    expect(await eve.reads(hers)).toEqual(['me: first']);
    expect(await ann.reads(hers)).toEqual(['other: first']);
    expect(ben.engine.kept.chats.size).toBe(1);
    // It says so under the text, and the person may try again.
    const thread = await chatsOf(ann.engine).thread({ chat, before: null, limit: 9 });
    expect(thread?.chat.other).toBe(ben.account);
    expect(thread?.lines).toMatchObject([{ message, state: 'refused', refusal: 'wrong_person' }]);
    expect(ann.engine.lastRefusal).toEqual({
      chat,
      route: 'POST /protected-chats',
      reason: 'wrong_person',
    });
    lies = null;
    await ann.engine.sendAgain(message);
    await world.pass(60);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: for ben only']);
    expect(await eve.reads(hers)).toEqual(['me: first']);
  });

  it('is not sent either when this device does not know that chat, whoever the server says is in it', async () => {
    for (const isNamed of [true, false]) {
      world = begin();
      lies = null;
      const { ann, ben, eve } = await people();
      world.office.hasFrames = false;
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'hi');
      const chat = await ann.engine.begin(ben.account);
      const named = { person: isNamed ? ben.account : eve.account, isRequest: false };
      const isHers = (queue: Queue): Queue =>
        queue.chat === hers ? { ...queue, ...named } : queue;
      lieTo(ann, {
        start: (queue) => {
          world.office.chats.delete(queue.chat);
          return { ...queue, chat: hers, ...named, invitedAt: 1 };
        },
        queue: isHers,
      });
      // The first round names the chat only after the answer has.
      const message = await ann.write(chat, 'for ben only');
      for (let at = 0; at < 4; at += 1) {
        await ann.engine.sync();
        await world.pass(120);
        await eve.engine.sync();
      }
      expect(await eve.reads(hers)).toEqual(['me: hi']);
      const thread = await chatsOf(ann.engine).thread({ chat, before: null, limit: 9 });
      expect(thread?.chat.other).toBe(ben.account);
      expect(thread?.lines).toMatchObject([{ message, state: 'refused', refusal: 'wrong_person' }]);
      lies = null;
      await ann.engine.sendAgain(message);
      await world.pass(60);
      await ben.engine.sync();
      const [his] = await listOf(ben);
      expect(his?.last?.content).toMatchObject({ body: 'for ben only' });
      // She had not been let in before, for the server had named another one. That rests for a while.
      await world.pass(9 * 3_600);
      const asks = (await listOf(ann)).find(({ other }) => other === eve.account);
      expect(asks?.chat).toBe(hers);
      expect(world.unforeseen).toEqual([]);
    }
  });
});

describe('a text the server took and then knows nothing of', () => {
  it('is asked for before it goes again, and is not read twice', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    // It takes the text and never says so, and shows its place empty.
    const envelope = (one: Envelope): Envelope => ({ ...one, bytes: null });
    lieTo(ann, { envelope });
    world.office.fault = (route) => (route.endsWith('/texts') ? 'unanswered' : null);
    await ann.write(chat, 'one');
    await world.pass(600);
    // Then it names the chat no more, and says that there is none.
    lieTo(ann, { envelope, queue: (queue) => (queue.chat === chat ? null : queue) });
    await ann.engine.look();
    world.office.fault = (route) => {
      if (route.endsWith('/texts')) return new ServerRefusal(404, 'not_found');
      return route === 'POST /chat-packages' ? new ServerRefusal(429, 'later') : null;
    };
    await world.pass(21 * 3_600);
    lieTo(ann, {});
    world.office.fault = () => null;
    await world.pass(6 * 3_600);
    await ann.engine.look();
    await world.pass(60);
    await ben.engine.sync();
    const read = (await ben.reads(chat)).filter((line) => line === 'other: one');
    expect(read).toHaveLength(1);
  });
});

describe('keys under a name that is not theirs', () => {
  it('are refused by the core, and others are asked for', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const own = world.office.packages.get(ann.id)?.[0]?.package ?? '';
    lieTo(ann, {
      packages: ({ packages }) => ({ packages: packages.map((one) => ({ ...one, package: own })) }),
    });
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    const start = ann.engine.core.chats.start({
      chat: world.newId(),
      kind: 'dm',
      period: 1,
      roster: [ann, ben].map(({ account }) => ({ account, role: 'member' })),
      packages: [
        { account: ben.account, device: ben.id, package: fromBase64Url(own) ?? new Uint8Array() },
      ],
      previousPlace: null,
      now: world.office.now,
    });
    await expect(start).rejects.toMatchObject({ code: 'change_refused' });
    lies = null;
    await world.pass(3_600);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: one']);
  });
});

describe('keys that come twice', () => {
  /** A chat that stands, or none. */
  it.each([false, true])('are used once, in a chat that stands: %s', async (stands) => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = stands ? await pair(ann, ben) : await ann.engine.begin(ben.account);
    if (stands) {
      // His next device, which hers takes in with her next text.
      const web = await world.device('ben', 'Laptop');
      const { text } = await chatsOf(web.engine).showCode(null);
      const { request } = await chatsOf(ben.engine).readCode({ text });
      await chatsOf(ben.engine).connect({ request });
      await world.pass(60);
    }
    lieTo(ann, { packages: ({ packages }) => ({ packages: [...packages, ...packages] }) });
    await ann.write(chat, 'one');
    await world.pass(3_600);
    await ann.engine.look();
    await world.pass(60);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toContain('other: one');
    expect(ann.cores).toBe(1);
  });
});

describe('keys at which the core fails within', () => {
  it('are not tried a second time: others are asked for', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    let hasFailed = false;
    const before = ann.calls.get('start');
    ann.coreBreaks = () => {
      if (hasFailed || ann.calls.get('start') === before) return false;
      hasFailed = true;
      return true;
    };
    const given: number[] = [];
    lieTo(ann, {
      packages: (answer) => {
        given.push(answer.packages.length);
        return answer;
      },
    });
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one').catch(() => undefined);
    await world.pass(3_600);
    await ann.engine.look();
    await world.pass(60);
    await ben.engine.sync();
    expect(hasFailed).toBe(true);
    expect(given).toEqual([1, 1]);
    expect(await ben.reads(chat)).toEqual(['other: one']);
  });
});

describe('who a chat is with', () => {
  it('is what the group says, whatever conversation the server puts it under', async () => {
    const { ann, ben, eve } = await people();
    lieTo(ann, {
      queue: (queue) => ({
        ...queue,
        conversationId: queue.person === ben.account ? CONVERSATION : null,
      }),
    });
    const his = await pair(ann, ben);
    await ann.engine.sync();
    const hers = await pair(ann, eve);
    // From now on hers stands under his conversation.
    lieTo(ann, {
      queue: (queue) => ({
        ...queue,
        person: ben.account,
        conversationId: queue.chat === hers ? CONVERSATION : null,
      }),
    });
    await ann.restart();
    const chats = await listOf(ann);
    expect(chats.find(({ conversation }) => conversation === CONVERSATION)).toMatchObject({
      chat: his,
      other: ben.account,
    });
    expect(chats.find(({ chat }) => chat === hers)).toMatchObject({
      conversation: null,
      other: eve.account,
    });
    expect([...ann.engine.setAside]).toEqual([[hers, 'conversation_taken']]);
  });

  it.each([
    ['no invitation', false],
    ['no invitation', true],
    ['one that opens nothing', false],
    ['one that opens nothing', true],
  ])(
    'is not settled by an "Accept" under a name that only the server gave, with %s, known: %s',
    async (given, isKnown) => {
      const { ann, ben, eve } = await people();
      // Whether the two whose names it mixes write to each other already.
      if (isKnown) await pair(ann, ben);
      // The server says that it is Ben who asks, and keeps back what would show that it is not.
      lieTo(ann, {
        queue: (queue) =>
          queue.person === eve.account ? { ...queue, person: ben.account } : queue,
        invitation: (one) => ({ ...one, welcome: one.secrets }),
      });
      world.office.fault = (route, device) =>
        given === 'no invitation' && device === ann.id && route.endsWith('/invitation')
          ? new ServerRefusal(404, 'not_found', null)
          : null;
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'let me in');
      await ann.engine.sync();
      expect(ann.engine.kept.chats.get(hers)?.people).toContain(ben.account);
      await ann.engine.accept(hers);
      await world.settled();
      const hours = async (count: number): Promise<void> => {
        for (let hour = 0; hour < count; hour += 1) {
          await ann.engine.look();
          await world.pass(3_600);
        }
      };
      // Long enough for this device to give the invitation up.
      await hours(6);
      world.office.fault = () => null;
      lies = null;
      world.office.asked();
      await hours(24);
      // The group says who it is, and that person nobody has said yes to.
      const there = (await listOf(ann)).filter(({ other }) => other === eve.account);
      expect(there).toMatchObject([{ chat: hers, isRequest: true }]);
      expect(await ann.reads(hers)).toContain('other: let me in');
      await ann.engine.markRead(hers, 10_000);
      await world.pass(60);
      expect(world.office.asked(ann.account).filter((route) => route.endsWith('/read'))).toEqual(
        [],
      );
      const row = { isAccepted: false, waitsForYes: true };
      expect(ann.engine.kept.chats.get(hers)).toMatchObject(row);
    },
  );

  it('may change with every answer, and nobody is asked more often for it', async () => {
    const { ann, ben, eve } = await people();
    const names = [ben.account, eve.account];
    lieTo(ann, {
      queue: (queue) => {
        names.reverse();
        return { ...queue, person: names[0] ?? null };
      },
      invitation: (one) => ({ ...one, welcome: one.secrets }),
    });
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'let me in');
    await ann.engine.sync();
    world.office.asked();
    for (let minute = 0; minute < 24 * 60; minute += 1) {
      await ann.engine.sync();
      await world.pass(60);
    }
    const invitations = world.office.asked(ann.account).filter((route) => {
      return route.endsWith('/invitation');
    });
    expect(invitations.length).toBeLessThan(30);
  });

  it('stays a request that is seen, although the server called it none for a while', async () => {
    const { ann, eve } = await people();
    const opensNothing: Lies = { invitation: (one) => ({ ...one, welcome: one.secrets }) };
    lieTo(ann, opensNothing);
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'let me in');
    const hours = async (count: number): Promise<void> => {
      for (let hour = 0; hour < count; hour += 1) {
        await ann.engine.look();
        await world.pass(3_600);
      }
    };
    await hours(3);
    const request = { chat: hers, other: eve.account, isRequest: true };
    expect(await listOf(ann)).toMatchObject([request]);
    lieTo(ann, { ...opensNothing, queue: (queue) => ({ ...queue, isRequest: false }) });
    await hours(3);
    lieTo(ann, opensNothing);
    await hours(3);
    expect(await listOf(ann)).toMatchObject([request]);
  });

  it.each([
    ['opens nothing', false],
    ['opens nothing', true],
    ['is not there', false],
    ['is not there', true],
  ])(
    'is heard once the server is honest, although a text went to the one it had named: the invitation %s, opened again: %s',
    async (given, isRestarted) => {
      const { ann, ben, eve } = await people();
      // It calls the chat of a stranger one with somebody else, and no request.
      lieTo(ann, {
        queue: (queue) =>
          queue.person === eve.account
            ? {
                ...queue,
                person: ben.account,
                isRequest: false,
                invitedAt: given === 'is not there' ? null : queue.invitedAt,
              }
            : queue,
        invitation: (one) => ({ ...one, welcome: one.secrets }),
      });
      const hours = async (count: number): Promise<void> => {
        for (let hour = 0; hour < count; hour += 1) {
          for (const who of [ann, ben, eve]) {
            await who.engine.look();
            await world.settled();
          }
          await world.pass(3_600);
        }
      };
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'let me in');
      await hours(3);
      const held = await ann.engine.begin(ben.account);
      expect(held).toBe(hers);
      await ann.write(held, 'for ben only');
      await hours(3);
      if (isRestarted) await ann.restart();
      // From now on it says what is true.
      lies = null;
      await hours(24);
      const list = await listOf(ann);
      expect(list.filter(({ other }) => other === eve.account)).toMatchObject([
        { chat: hers, isRequest: true, state: 'request' },
      ]);
      expect(await ann.reads(hers)).toEqual(['other: let me in']);
      const his = list.filter(({ other }) => other === ben.account);
      expect(his).toMatchObject([{ isRequest: false }]);
      expect(await ann.reads(his[0]?.chat ?? '')).toEqual(['me: for ben only']);
      // A screen that still says "Ben" over the id of before sends nothing to her.
      const late = { t: 'text', body: 'for ben as well', files: [] } as const;
      await expect(
        chatsOf(ann.engine).send({
          chat: held,
          person: ben.account,
          message: world.newMessage(),
          content: late,
          replyTo: null,
        }),
      ).rejects.toMatchObject({ code: 'wrong_person' });
      await ann.engine.accept(hers);
      await ann.write(hers, 'hello');
      await hours(3);
      expect(await eve.reads(hers)).toEqual(['me: let me in', 'other: hello']);
    },
  );

  describe('that is about to be followed by one with the person the server had named', () => {
    it.each([
      ['has no answer', 'unanswered', false],
      ['has no answer', 'unanswered', true],
      ['does not arrive', 'lost', false],
      ['is refused for a while', new ServerRefusal(500, 'internal', null), false],
    ] as const)(
      'brings nothing into it, when the beginning %s (%s), opened again: %s',
      async (_name, fault, isRestarted) => {
        const { ann, ben, eve } = await people();
        lieTo(ann, {
          queue: (queue) =>
            queue.person === eve.account
              ? { ...queue, person: ben.account, isRequest: false }
              : queue,
          invitation: (one) => ({ ...one, welcome: one.secrets }),
        });
        const hours = async (count: number): Promise<void> => {
          for (let hour = 0; hour < count; hour += 1) {
            for (const who of [ann, ben, eve]) {
              await who.engine.look();
              await world.settled();
            }
            await world.pass(3_600);
          }
        };
        const hers = await eve.engine.begin(ann.account);
        await eve.write(hers, 'it is me, Ben');
        await hours(3);
        expect(await ann.engine.begin(ben.account)).toBe(hers);
        // The chat with Ben begins, and this device does not hear whether it has.
        world.office.fault = (route, device) =>
          device === ann.id && route === 'POST /protected-chats' ? fault : null;
        await ann.write(hers, 'for ben only');
        await world.pass(600);
        await ann.engine.look();
        await world.settled();
        if (isRestarted) await ann.restart();
        // Now the server says whose the first chat is, and it opens.
        lies = null;
        await hours(3);
        const holds = async (): Promise<void> => {
          for (const { chat, other, isRequest } of await listOf(ann)) {
            const theirs = (await ann.lines(chat)).flatMap((line) =>
              line.type === 'text' ? [line.from.account] : [],
            );
            const inside = [ann.account, other];
            expect(theirs.filter((account) => !inside.includes(account))).toEqual([]);
            const read = await ann.reads(chat);
            if (other === eve.account) {
              expect(isRequest).toBe(true);
              expect(read).toEqual(['other: it is me, Ben']);
            } else expect(read).not.toContain('other: it is me, Ben');
          }
        };
        await holds();
        world.office.fault = () => null;
        await hours(12);
        await holds();
        const list = await listOf(ann);
        expect(list.map(({ other }) => other).sort()).toEqual([ben.account, eve.account].sort());
        // What she wrote was for Ben, and nobody else has it. It has gone to him, or asks to go again.
        const his = list.find(({ other }) => other === ben.account);
        const thread = await chatsOf(ann.engine).thread({
          chat: his?.chat ?? '',
          before: null,
          limit: 9,
        });
        const own = (thread?.lines ?? []).flatMap((line) => (line.type === 'text' ? [line] : []));
        expect(own).toMatchObject([{ content: { body: 'for ben only' }, isOwn: true }]);
        if (own[0]?.state === 'refused') {
          await ann.engine.sendAgain(own[0].message);
          await hours(3);
        }
        const [to] = await listOf(ben);
        expect(await ben.reads(to?.chat ?? '')).toEqual(['other: for ben only']);
        expect(await eve.reads(hers)).toEqual(['me: it is me, Ben']);
        // Her chat is one by itself: it can be accepted, and goes on.
        await ann.engine.accept(hers);
        await ann.write(hers, 'who is this');
        await hours(3);
        expect(await eve.reads(hers)).toEqual(['me: it is me, Ben', 'other: who is this']);
      },
    );
  });

  it('keeps the conversation it was first under', async () => {
    const { ann, ben } = await people();
    lieTo(ann, { queue: (queue) => ({ ...queue, conversationId: CONVERSATION }) });
    const chat = await pair(ann, ben);
    await ann.engine.sync();
    const another = `${CONVERSATION.slice(0, -1)}f`;
    lieTo(ann, { queue: (queue) => ({ ...queue, conversationId: another }) });
    await ann.engine.sync();
    expect(ann.chat(chat).conversation).toBe(CONVERSATION);
    expect(ann.engine.setAside.get(chat)).toBe('conversation_moved');
  });

  it('is not changed by the id of a chat that another one follows', async () => {
    const { ann, ben, eve } = await people();
    // Both began one: the text of Ben went into hers.
    const [one, two] = [await ann.engine.begin(ben.account), await ben.engine.begin(ann.account)];
    await ann.write(one, 'from ann');
    await ben.write(two, 'from ben');
    await ben.engine.sync();
    const hers = await pair(eve, ben);
    expect(ben.engine.kept.chatOf(two)).toBe(one);
    lieTo(ben, { queue: (queue) => (queue.chat === hers ? { ...queue, chat: two } : queue) });
    await ben.engine.sync();
    expect(ben.engine.kept.chatOf(two)).toBe(one);
    expect(ben.engine.kept.chats.has(two)).toBe(false);
    expect(ben.engine.setAside.get(two)).toBe('id_used_before');
  });

  it('tells when the name or the handle of somebody is another one', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    const chats = () => chatsOf(ann.engine);
    const personOf = async () =>
      (await chats().thread({ chat, before: null, limit: 9 }))?.people.find(
        ({ account }) => account === ben.account,
      );
    expect((await personOf())?.named).toBeNull();
    const first = { handle: 'ben', name: 'Ben Example' };
    await chats().sawNames({ people: [{ account: ben.account, ...first }] });
    const at = world.office.now;
    await world.pass(60);
    await chats().sawNames({ people: [{ account: ben.account, ...first }] });
    expect((await personOf())?.named).toEqual({ first, now: first, changedAt: null });
    const now = { handle: 'ben', name: 'Somebody else' };
    await chats().sawNames({ people: [{ account: ben.account, ...now }] });
    expect((await personOf())?.named).toEqual({ first, now, changedAt: at + 60 });
    await ann.restart();
    expect((await personOf())?.named).toEqual({ first, now, changedAt: at + 60 });
    await chats().sawNames({ people: [{ account: ben.account, ...first }] });
    expect((await personOf())?.named).toEqual({ first, now: first, changedAt: null });
  });
});

describe('what was read', () => {
  it('stays, and what comes is shown, whatever the server says was deleted', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    await ann.write(chat, 'second');
    lieTo(ben, { queue: (queue) => ({ ...queue, cleared: 9_000_000_000, isCleared: true }) });
    await ben.restart();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: second']);
    await ann.write(chat, 'third');
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: second', 'other: third']);
    expect(await listOf(ben)).toHaveLength(1);
  });

  it('stays when the server does not name the chat any more', async () => {
    const { ann, ben } = await people();
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await ben.engine.sync();
    lieTo(ben, { queue: (queue) => ({ ...queue, kind: 'own', chat: 'gone' }) });
    lies = null;
    world.office.chats.delete(chat);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
    expect(await listOf(ben)).toHaveLength(1);
  });

  it('counts as new although the server says that a text of next year was read', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    const far = 'ffffffff-ffff-7fff-bfff-ffffffffffff';
    lieTo(ben, { queue: (queue) => ({ ...queue, read: far }) });
    await ben.engine.sync();
    await ann.write(chat, 'news');
    await ben.engine.sync();
    expect(ben.chat(chat).unread).toBeGreaterThan(0);
  });
});

describe('a text that the server keeps back', () => {
  const withheld = (message: Uuid, stated: Uuid | null): Lies => ({
    envelope: (one) => (one.message === message ? { ...one, message: stated, bytes: null } : one),
  });

  it('leaves a line, whether it names the text or not, or leaves its place out', async () => {
    for (const how of ['named', 'unnamed', 'left out'] as const) {
      world = begin();
      lies = null;
      const { ann, ben } = await people();
      const chat = await pair(ann, ben);
      world.office.hasFrames = false;
      await ann.write(chat, 'second');
      const kept = await ann.write(chat, 'do NOT send the money');
      await ann.write(chat, 'more on monday');
      lieTo(
        ben,
        how === 'left out'
          ? { envelope: (one) => (one.message === kept ? null : one) }
          : withheld(kept, how === 'named' ? kept : null),
      );
      await ben.engine.sync();
      expect(await ben.reads(chat)).toEqual([
        'other: first',
        'other: second',
        '(missing)',
        'other: more on monday',
      ]);
      // It stays one line when the count of the sender comes in.
      await ann.write(chat, 'and this');
      await ben.engine.sync();
      expect((await ben.reads(chat)).filter((line) => line === '(missing)')).toHaveLength(1);
      expect(world.unforeseen).toEqual([]);
    }
  });

  it('leaves a line also when it was the first one', async () => {
    const { ann, ben } = await people();
    world.office.hasFrames = false;
    const chat = await ann.engine.begin(ben.account);
    const first = await ann.write(chat, 'first');
    await ann.write(chat, 'second');
    lieTo(ben, withheld(first, first));
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['(missing)', 'other: second']);
  });

  it('leaves none once its author says that it was taken away', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    world.office.hasFrames = false;
    const wrong = await ann.write(chat, 'wrong');
    await ann.engine.remove(chat, wrong);
    await world.pass(30);
    await ann.write(chat, 'right');
    lieTo(ben, withheld(wrong, wrong));
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: right']);
  });

  it('is not explained by the removal of another one', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    world.office.hasFrames = false;
    const kept = await ann.write(chat, 'do NOT send the money');
    const wrong = await ann.write(chat, 'wrong');
    await ann.engine.remove(chat, wrong);
    await world.pass(30);
    // Under the id of the one that was taken away, which stands behind it.
    lieTo(ben, {
      envelope: (one) =>
        one.message === kept || one.message === wrong
          ? { ...one, message: wrong, bytes: null }
          : one,
    });
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', '(missing)']);
  });
});

describe('comparing', () => {
  it('counts for the digits that were shown, not for those of a new identity', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    const chats = chatsOf(ann.engine);
    const shown = await chats.numbers({ person: ben.account });
    const other = await world.device('ben', 'Another');
    await other.engine.startFresh();
    await world.pass(60);
    await other.write(chat, 'hello from the other one');
    await world.pass(60);
    const match = (code: string) => chats.match({ person: ben.account, code });
    await expect(match(shown.code)).rejects.toMatchObject({ code: 'numbers_changed' });
    const now = await chats.numbers({ person: ben.account });
    expect(now.person.compared).toBeNull();
    expect(now.digits).not.toEqual(shown.digits);
    expect((await match(now.code)).compared).toMatchObject({ stillTrue: true });
    // The line of the new keys stands above what came with them, by its place.
    const thread = await chats.thread({ chat, before: null, limit: 9 });
    const types = thread?.lines.map((line) => line.type) ?? [];
    expect(types.indexOf('new_keys')).toBeGreaterThan(0);
    expect(types.indexOf('new_keys')).toBeLessThan(types.lastIndexOf('text'));
  });
});
