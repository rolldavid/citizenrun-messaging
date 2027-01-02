import { afterEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes, Uuid } from '../types.ts';
import { ACCEPT } from '../testing/office.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { fromBase64Url } from './bytes.ts';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { Move } from './kept.ts';
import { UNPLACED } from './rows.ts';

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
  /** "You have one already": what it says of that one instead of beginning another. */
  known?: () => Queue | null;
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
  const { office } = made;
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    return {
      ...own,
      request: (request) => {
        const isAsked = request.method === 'POST' && request.path === '/protected-chats';
        const known = isAsked && lies?.to === session.account ? lies.tells.known?.() : null;
        return known === null || known === undefined
          ? own.request(request)
          : Promise.resolve(known);
      },
    };
  };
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
    const thread = await chatsOf(ann.engine).thread({
      chat: ann.shown(chat),
      before: null,
      limit: 9,
    });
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
      const thread = await chatsOf(ann.engine).thread({
        chat: ann.shown(chat),
        before: null,
        limit: 9,
      });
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

describe('the chat of a stranger under the name of somebody else', () => {
  it('begins no new period with the one who was named', async () => {
    const { ann, ben, eve } = await people();
    lieTo(ann, {
      queue: (queue) =>
        queue.person === eve.account ? { ...queue, person: ben.account, isRequest: false } : queue,
      invitation: (one) => ({ ...one, welcome: one.secrets }),
    });
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'it is me, Ben');
    // It takes no beginning of a chat with Ben either.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats'
        ? new ServerRefusal(422, 'request_not_accepted', null)
        : null;
    const periods: string[] = [];
    const hours = async (count: number): Promise<void> => {
      for (let hour = 0; hour < count; hour += 1) {
        for (const who of [ann, ben, eve]) {
          await who.engine.look();
          await world.settled();
        }
        await world.pass(3_600);
        periods.push(
          ...world.office.asked(ann.account).filter((route) => route.endsWith('/periods')),
        );
      }
    };
    await hours(3);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'for ben only');
    await hours(30);
    expect(periods).toEqual([]);
    expect(world.office.chats.get(hers)?.members.map(({ account }) => account)).not.toContain(
      ben.account,
    );
  });
});

describe('requests of strangers under the name of somebody whose chat is lost', () => {
  it('hear no yes when this person writes to the one who was named', async () => {
    const { ann, ben, eve } = await people();
    const chat = await pair(ann, ben);
    world.office.chats.delete(chat);
    lieTo(ann, {
      queue: (queue) => (queue.person === eve.account ? { ...queue, person: ben.account } : queue),
      invitation: (one) => ({ ...one, welcome: one.secrets }),
    });
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'it is me, Ben');
    for (let hour = 0; hour < 30; hour += 1) {
      for (const who of [ann, ben, eve]) await who.engine.look();
      if (hour === 3) await ann.write(await ann.engine.begin(ben.account), 'for ben only');
      await world.pass(3_600);
    }
    // She still waits for a yes at the server.
    expect(world.office.chats.get(hers)?.asked).toBe(ann.account);
    const theirs = await ben.reads(await ben.engine.begin(ann.account));
    expect(theirs).toContain('other: for ben only');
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
      await ann.engine.markRead(hers, { chat: hers, order: 10_000 });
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

  it('is seen once the server says whose it is, although it named nobody first', async () => {
    const ann = await world.device('ann');
    const eve = await world.device('eve');
    world.office.hasFrames = false;
    // Nothing of it opens here, so only the server can say who asks.
    world.office.fault = (route, device) =>
      device === ann.id && /(invitation|people)$/u.test(route)
        ? new ServerRefusal(404, 'not_found')
        : null;
    lies = { to: ann.account, tells: { queue: (queue) => ({ ...queue, person: null }) } };
    await eve.write(await eve.engine.begin(ann.account), 'one');
    await ann.engine.sync();
    await world.settled();
    lies = null;
    for (let hour = 0; hour < 3; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
    }
    const all = await chatsOf(ann.engine).list(null);
    expect(all.map(({ other, isRequest }) => ({ other, isRequest }))).toEqual([
      { other: eve.account, isRequest: true },
    ]);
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
          chat: { kind: 'dm', chat: held, person: ben.account },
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
          chat: ann.shown(his?.chat ?? ''),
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

  it.each([false, true])(
    'gets no yes that was said under another name while the server took its time, known: %s',
    async (isKnown) => {
      const { ann, ben, eve } = await people();
      if (isKnown) await pair(ann, ben);
      lieTo(ann, {
        queue: (queue) =>
          queue.person === eve.account ? { ...queue, person: ben.account } : queue,
        invitation: (one) => ({ ...one, welcome: one.secrets }),
      });
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'let me in');
      await ann.engine.sync();
      let answers = (): void => undefined;
      const answer = new Promise<void>((done) => (answers = done));
      world.office.onItsWay = (route, _device, isAnswer) =>
        route === ACCEPT && isAnswer ? answer : Promise.resolve();
      const drawn = ann.shown(hers);
      expect(drawn).toEqual({ kind: 'dm', chat: hers, person: ben.account });
      const yes = chatsOf(ann.engine).accept({ chat: drawn });
      await world.settled();
      // Before the answer is there the server says whose the chat is.
      lies = null;
      await ann.engine.look();
      await world.settled();
      answers();
      await expect(yes).rejects.toMatchObject({ code: 'wrong_person' });
      await world.settled();
      for (let hour = 0; hour < 6; hour += 1) {
        await ann.engine.look();
        await world.pass(3_600);
      }
      const row = { isAccepted: false, waitsForYes: true };
      expect(ann.engine.kept.chats.get(hers)).toMatchObject(row);
      const there = (await listOf(ann)).filter(({ other }) => other === eve.account);
      expect(there).toMatchObject([{ chat: hers, isRequest: true }]);
      // Pressed under a name that is not the one of the chat any more, it is none either.
      await expect(chatsOf(ann.engine).accept({ chat: drawn })).rejects.toMatchObject({
        code: 'wrong_person',
      });
      expect(ann.engine.kept.chats.get(hers)).toMatchObject(row);
      // Nor is it declined by a "no" to somebody else.
      await expect(chatsOf(ann.engine).deleteChat({ chat: drawn })).rejects.toMatchObject({
        code: 'wrong_person',
      });
      expect(await ann.reads(hers)).toEqual(['other: let me in']);
      await chatsOf(ann.engine).accept({ chat: ann.shown(hers) });
      await world.settled();
      expect(ann.engine.kept.chats.get(hers)).toMatchObject({ isAccepted: true });
    },
  );

  it.each([true, false])(
    'puts no lines under another name by the id of a chat that led to it, the text discarded: %s',
    async (isDiscarded) => {
      const { ann, ben, eve } = await people();
      let known: Queue | null = null;
      lieTo(ann, {
        queue: (queue) => {
          if (queue.person !== eve.account) return queue;
          known = { ...queue, person: ben.account, isRequest: false };
          return known;
        },
        known: () => known,
        invitation: (one) => ({ ...one, welcome: one.secrets }),
      });
      const his = await ann.engine.begin(ben.account);
      const drawn = ann.shown(his);
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'from eve');
      await ann.engine.sync();
      const text = await ann.write(his, 'for ben only');
      const hours = async (count: number): Promise<void> => {
        for (let hour = 0; hour < count; hour += 1) {
          for (const who of [ann, ben, eve]) {
            await who.engine.look();
            await world.settled();
          }
          await world.pass(3_600);
        }
      };
      await hours(2);
      expect(ann.engine.kept.chatOf(his)).toBe(hers);
      if (isDiscarded) await ann.engine.discard(text);
      lies = null;
      await hours(6);
      // The screen for Ben still has the id of before. It shows a chat with him, and none of her words.
      const thread = await chatsOf(ann.engine).thread({ chat: drawn, before: null, limit: 9 });
      expect(thread?.chat.other).toBe(ben.account);
      expect(JSON.stringify(thread)).not.toContain('from eve');
      await ann.write(his, 'here I am');
      // Asking for his keys was in vain so often that the server gives them on the next day only.
      await hours(30);
      const [to] = await listOf(ben);
      expect(await ben.reads(to?.chat ?? '')).toContain('other: here I am');
      expect(await eve.reads(hers)).toEqual(['me: from eve']);
      expect((await listOf(ann)).find(({ chat }) => chat === hers)).toMatchObject({
        other: eve.account,
        isRequest: true,
      });
    },
  );

  it('is still asked by the one whose chat was to take a text for somebody else', async () => {
    const { ann, ben, eve } = await people();
    const his = await pair(ann, ben);
    lieTo(ann, {
      queue: (queue) => (queue.person === eve.account ? { ...queue, person: ben.account } : queue),
      invitation: (one) => ({ ...one, welcome: one.secrets }),
    });
    const hers = await eve.engine.begin(ann.account);
    await eve.write(hers, 'let me in');
    world.office.chats.delete(his);
    for (let hour = 0; hour < 3; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
    }
    // The text for Ben is to begin in the chat he seems to have asked in. The yes for it takes its time.
    let answers = (): void => undefined;
    const answer = new Promise<void>((done) => (answers = done));
    let isAsked = false;
    world.office.onItsWay = (route, _device, isAnswer) => {
      if (route !== ACCEPT || !isAnswer) return Promise.resolve();
      isAsked = true;
      return answer;
    };
    await ann.write(his, 'for ben only');
    await world.settled();
    expect(isAsked).toBe(true);
    lies = null;
    for (let at = 0; at < 4; at += 1) {
      void ann.engine.look();
      await world.settled();
      await world.pass(5);
    }
    expect(ann.engine.kept.chats.get(hers)?.people).toContain(eve.account);
    answers();
    await world.settled();
    for (let hour = 0; hour < 30; hour += 1) {
      for (const who of [ann, ben, eve]) await who.engine.look();
      await world.pass(3_600);
    }
    const list = await listOf(ann);
    expect(list.find(({ other }) => other === eve.account)).toMatchObject({
      isRequest: true,
      hasEnded: false,
      last: { content: { body: 'let me in' } },
    });
    const read = await Promise.all((await listOf(ben)).map(({ chat }) => ben.reads(chat)));
    expect(read.flat()).toContain('other: for ben only');
    expect(await eve.reads(hers)).toEqual(['me: let me in']);
  });

  it.each([false, true])(
    'declines nobody by a "no" to somebody else that reaches the server late, opened again: %s',
    async (isRestarted) => {
      const { ann, ben, eve } = await people();
      lieTo(ann, {
        queue: (queue) =>
          queue.person === eve.account ? { ...queue, person: ben.account } : queue,
        invitation: (one) => ({ ...one, welcome: one.secrets }),
      });
      const hers = await eve.engine.begin(ann.account);
      await eve.write(hers, 'let me in');
      await ann.engine.sync();
      const drawn = ann.shown(hers);
      expect(drawn).toEqual({ kind: 'dm', chat: hers, person: ben.account });
      world.office.fault = (route, device) =>
        device === ann.id && route.endsWith('/cleared') ? 'lost' : null;
      await chatsOf(ann.engine).deleteChat({ chat: drawn });
      await world.settled();
      if (isRestarted) await ann.restart();
      lies = null;
      const hours = async (count: number): Promise<void> => {
        for (let hour = 0; hour < count; hour += 1) {
          await ann.engine.look();
          await world.pass(3_600);
        }
      };
      await hours(3);
      world.office.fault = () => null;
      world.office.asked();
      // The pause after so many tries in vain is one of hours.
      await hours(48);
      expect(world.office.asked(ann.account).filter((one) => one.endsWith('/cleared'))).toEqual([]);
      expect(await listOf(ann)).toMatchObject([
        { chat: hers, other: eve.account, isRequest: true },
      ]);
      await chatsOf(ann.engine).accept({ chat: ann.shown(hers) });
      await ann.write(hers, 'hello');
      await world.pass(60);
      await eve.engine.sync();
      expect(await eve.reads(hers)).toEqual(['me: let me in', 'other: hello']);
    },
  );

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
      (await chats().thread({ chat: ann.shown(chat), before: null, limit: 9 }))?.people.find(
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

  it('stays on her phone when a browser deletes it as the chat of somebody else', async () => {
    const { ann, ben, eve } = await people();
    const chat = await ann.engine.begin(eve.account);
    await ann.write(chat, 'for eve');
    await eve.engine.sync();
    await eve.engine.accept(chat);
    await eve.write(chat, 'from eve');
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(600);
    ann.kill();
    eve.kill();
    // The browser hears of the chat from the server alone, and only then from the copy.
    lieTo(ann, { queue: (queue) => ({ ...queue, person: ben.account, isRequest: false }) });
    world.office.fault = (route) => (route === 'GET /chat-copy/pieces' ? 'lost' : null);
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), null);
    await world.pass(60);
    world.office.fault = () => null;
    await world.pass(3_700);
    const [named] = await listOf(fresh);
    expect(named?.other).toBe(ben.account);
    await chatsOf(fresh.engine).deleteChat({ chat: fresh.shown(chat) });
    await world.pass(600);
    lies = null;
    await ann.restart();
    await world.pass(600);
    expect(await ann.reads(chat)).toEqual(['me: for eve', 'other: from eve']);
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
    const thread = await chats.thread({ chat: ann.shown(chat), before: null, limit: 9 });
    const types = thread?.lines.map((line) => line.type) ?? [];
    expect(types.indexOf('new_keys')).toBeGreaterThan(0);
    expect(types.indexOf('new_keys')).toBeLessThan(types.lastIndexOf('text'));
  });
});

// What stands between a text and the wrong person whatever went wrong before it. These go around all of
// it and put the wrong thing at the door itself.
describe('at the door', () => {
  const two = async () => {
    const all = await people();
    const [his, hers] = [await pair(all.ann, all.ben), await pair(all.eve, all.ann)];
    await all.ann.engine.accept(hers);
    await world.pass(60);
    return { ...all, his, hers };
  };
  const forBen = (ben: Device) => ({ kind: 'dm', person: ben.account }) as const;

  it.each([
    ['a chat that is known', false],
    ['a chat that begins', true],
  ])('no text is encrypted for anybody it was not written for, in %s', async (_name, isNew) => {
    const { ann, ben, eve, ...chats } = await two();
    const dora = await world.device('dora');
    const other = isNew ? dora : eve;
    const wrong = isNew ? await ann.engine.begin(dora.account) : chats.hers;
    const before = isNew ? [] : await eve.reads(chats.hers);
    // She has heard of a newer list of his, and has to ask for it before anything is encrypted.
    await ann.engine.kept.move((move) => {
      move.changeChat(chats.his, { newestLists: ann.chat(chats.his).lists + 1 });
      return Promise.resolve();
    });
    world.office.fault = (_route, device) => (device === ann.id ? 'lost' : null);
    const message = await ann.write(chats.his, 'for ben only');
    await ann.engine.kept.move(async (move) => {
      const waiting = (await move.outgoing(message)) ?? expect.fail();
      const line = (await move.ownText(message)) ?? expect.fail();
      expect(waiting).toMatchObject({ sealed: null, writtenFor: forBen(ben) });
      expect(line.writtenFor).toEqual(forBen(ben));
      move.putOutgoing({ ...waiting, chat: wrong });
      move.put('texts', message, wrong, UNPLACED + waiting.number, { ...line, chat: wrong });
      move.changeChat(wrong, { hasOutgoing: true });
    });
    world.office.fault = () => null;
    const hours = async (count: number): Promise<void> => {
      for (let hour = 0; hour < count; hour += 1) {
        for (const who of [ann, ben, other]) await who.engine.look();
        await world.pass(3_600);
      }
    };
    const isHeld = async (): Promise<void> => {
      const asked = { chat: ann.shown(wrong), before: null, limit: 9 };
      const thread = await chatsOf(ann.engine).thread(asked);
      expect(thread?.lines.at(-1)).toMatchObject({
        message,
        content: { body: 'for ben only' },
        state: 'refused',
        refusal: 'wrong_person',
      });
      for (const { chat } of await listOf(other)) {
        expect(await other.reads(chat)).not.toContain('other: for ben only');
      }
    };
    await hours(6);
    await isHeld();
    await ann.restart();
    // "Send again" is no way around it, and what was written is still there.
    await ann.engine.sendAgain(message);
    await hours(6);
    await isHeld();
    if (!isNew) expect(await eve.reads(chats.hers)).toEqual(before);
    // It holds up nothing else.
    await ann.write(wrong, 'for you');
    await hours(3);
    const [to] = (await listOf(other)).filter(({ other: by }) => by === ann.account);
    expect(await other.reads(to?.chat ?? '')).toContain('other: for you');
  });

  it('a chat takes nothing over from one with somebody else, whatever its row says it follows', async () => {
    const { ann, ben, his } = await two();
    await ben.write(his, 'from ben');
    await ann.engine.look();
    await ann.write(his, 'to ben');
    const before = await ann.reads(his);
    expect(before).toEqual(expect.arrayContaining(['other: from ben', 'me: to ben']));
    const dora = await world.device('dora');
    // The answer to her beginning is on its way when the row comes to say that it follows his.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /protected-chats' ? 'unanswered' : null;
    const doras = await ann.engine.begin(dora.account);
    await ann.write(doras, 'to dora');
    expect(ann.chat(doras).pending).not.toBeNull();
    await ann.engine.kept.move((move) => {
      move.changeChat(his, { isOver: true });
      move.changeChat(doras, { previous: his });
      return Promise.resolve();
    });
    world.office.fault = () => null;
    for (let hour = 0; hour < 3; hour += 1) {
      await ann.engine.look();
      await world.pass(3_600);
    }
    expect(ann.chat(doras).previous).toBeNull();
    expect(ann.chat(doras).pending === null).toBe(true);
    expect(await ann.reads(doras)).toEqual(['me: to dora']);
    expect(await ann.reads(his)).toEqual(before);
    expect(ann.engine.kept.chatOf(his)).toBe(his);
  });

  it('an id is a chat or leads to one, and never both', async () => {
    const { ann, ben, eve, his, hers } = await two();
    const { kept } = ann.engine;
    const led = world.newId();
    const lead = { up: 0, status: null, waitsForYes: true, isUnproven: true };
    await kept.move((move) => {
      move.lead(led, { ...lead, to: his });
      return Promise.resolve();
    });
    const row = ann.chat(hers);
    const wrong: ((move: Move) => void)[] = [
      (move) => {
        move.putChat({ ...row, chat: led });
      },
      (move) => {
        move.lead(hers, { ...lead, to: his });
      },
      (move) => {
        move.dropChat(his);
        move.lead(his, { ...lead, to: led });
      },
    ];
    for (const step of wrong) {
      const tried = kept.move((move) => {
        step(move);
        return Promise.resolve();
      });
      await expect(tried).rejects.toThrow('This id');
    }
    const holds = (): void => {
      const { chats } = ann.engine.kept;
      expect(chats.has(led)).toBe(false);
      expect(chats.get(hers)?.people).toContain(eve.account);
      expect(ann.engine.kept.chatOf(led)).toBe(his);
      expect(chats.get(his)?.people).toContain(ben.account);
    };
    holds();
    await ann.restart();
    holds();
  });

  it.each([false, true])(
    'one bad id among the chats sets that one aside, and the others go on, opened again: %s',
    async (isRestarted) => {
      const { ann, ben, eve, his, hers } = await two();
      const dora = await world.device('dora');
      const doras = await pair(dora, ann);
      await ann.engine.accept(doras);
      // An id that leads to the chat with Ben. The server names it in every list as one with somebody else.
      const led = world.newId();
      const lead = { up: 0, status: null, waitsForYes: true, isUnproven: false };
      await ann.engine.kept.move((move) => {
        move.lead(led, { ...lead, to: his });
        return Promise.resolve();
      });
      lieTo(ann, { queue: (queue) => (queue.chat === hers ? { ...queue, chat: led } : queue) });
      if (isRestarted) await ann.restart();
      for (let round = 0; round < 6; round += 1) {
        const [from, to] = [`from ${String(round)}`, `to ${String(round)}`];
        for (const [who, chat] of [
          [ben, his],
          [dora, doras],
        ] as const) {
          await who.write(chat, from);
          await ann.engine.look();
          await world.settled();
          expect(await ann.reads(chat)).toContain(`other: ${from}`);
          await ann.write(chat, to);
          await who.engine.look();
          await world.settled();
          expect(await who.reads(chat)).toContain(`other: ${to}`);
        }
        expect(ann.engine.setAside.get(led)).toBe('id_used_before');
        await world.pass(3_600);
      }
      // Named by its own id again it goes on as well.
      lies = null;
      await eve.write(hers, 'still here');
      await ann.engine.look();
      await world.settled();
      expect(await ann.reads(hers)).toContain('other: still here');
      expect(await ann.reads(his)).not.toContain('other: still here');
    },
  );

  it('no line comes into a chat its author is not in, nor an own one written for somebody else', async () => {
    const { ann, ben, his, hers } = await two();
    const mine = await ann.write(his, 'for ben only');
    const { kept } = ann.engine;
    const theirs = (await ann.lines(hers)).find((line) => line.type === 'text');
    if (theirs?.type !== 'text') throw new Error('She has written one.');
    const [first, second] = [await ann.reads(his), await ann.reads(hers)];
    const isMismatch = { code: 'binding_mismatch' };
    await expect(
      kept.move((move) => {
        move.changeChat(his, { unread: 7 });
        move.putText({ ...theirs, chat: his }, 99);
        return Promise.resolve();
      }),
    ).rejects.toMatchObject(isMismatch);
    await expect(
      kept.move(async (move) => {
        const line = (await move.ownText(mine)) ?? expect.fail();
        expect(line.writtenFor).toEqual(forBen(ben));
        move.putText({ ...line, chat: hers }, 99);
      }),
    ).rejects.toMatchObject(isMismatch);
    // Nothing of such a step stays, also not what came before it.
    expect([await ann.reads(his), await ann.reads(hers)]).toEqual([first, second]);
    expect(ann.chat(his).unread).not.toBe(7);
    await ann.restart();
    expect([await ann.reads(his), await ann.reads(hers)]).toEqual([first, second]);
  });
});

describe('a text the server has, and says it did not take', () => {
  it('does not come back into a conversation that was deleted', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await world.pass(60);
    let isTaken = false;
    world.office.fault = (route, device) => {
      if (device !== ann.id) return null;
      // What stands in the chat is not to be had either, so nothing tells her that it came.
      if (isTaken && route === 'POST /chat-queues/envelopes') return 'lost';
      if (!route.endsWith('/texts')) return null;
      if (isTaken) return new ServerRefusal(422, 'invalid_request', null);
      isTaken = true;
      return 'unanswered';
    };
    await ann.write(chat, 'two');
    await world.pass(3_600);
    await ann.engine.look();
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({ state: 'refused' });
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    world.office.fault = () => null;
    for (let i = 0; i < 3; i += 1) {
      await ann.engine.look();
      await world.pass(600);
    }
    expect(await ben.reads(chat)).toEqual(['other: one', 'other: two']);
    expect(await ann.reads(chat)).toEqual([]);
  });
});

describe('a yes that the server denies after it has lost the chat', () => {
  it('costs a text that says so all the time, and goes when the person sends it again', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await ben.write(chat, 'two');
    await world.pass(60);
    for (const [id, { kind }] of [...world.office.chats]) {
      if (kind === 'dm') world.office.chats.delete(id);
    }
    world.office.fault = (route, device) =>
      device === ann.id && (route === 'POST /protected-chats' || route.endsWith('/texts'))
        ? new ServerRefusal(409, 'request_not_accepted', null)
        : null;
    const message = await ann.write(chat, 'three');
    const stands = async (): Promise<unknown> => {
      const there = ann.shown(await ann.engine.begin(ben.account));
      const thread = await chatsOf(ann.engine).thread({ chat: there, before: null, limit: 50 });
      return thread?.lines.find((line) => line.type === 'text' && line.message === message);
    };
    for (let hour = 0; hour < 30; hour += 1) {
      await world.pass(3_600);
      await ann.engine.look();
      expect(await stands()).toMatchObject({ isOwn: true, state: 'refused' });
    }
    world.office.fault = () => null;
    // It does not go by itself, and does not stop saying so.
    await world.pass(3_600);
    expect(await stands()).toMatchObject({ state: 'refused' });
    await chatsOf(ann.engine).sendAgain({ message });
    for (let i = 0; i < 3; i += 1) {
      await world.pass(600);
      await ann.engine.look();
      await ben.engine.look();
    }
    expect(await ben.reads(await ben.engine.begin(ann.account))).toContain('other: three');
  });
});

describe('a period that never was', () => {
  it.each([
    ['as the next one', 2],
    ['as one far ahead', 40],
  ])('keeps nobody out once the server is honest again: %s', async (_name, period) => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    await ben.write(chat, 'second');
    await world.pass(60);
    const there = world.office.chats.get(chat);
    if (there === undefined) throw new Error('The server has no such chat.');
    const before = there.envelopes.length;
    const place = (there.envelopes.at(-1)?.place ?? 0) + 1;
    const empty = { message: null, bytes: null, removeHash: null, at: world.office.now };
    there.envelopes.push({ ...empty, kind: 'start', place, period, epoch: 1 });
    await ann.engine.look();
    await world.pass(600);
    there.envelopes.splice(before, 1);
    await ann.write(chat, 'from her');
    for (let hour = 0; hour < 48; hour += 1) {
      for (const who of [ann, ben]) await who.engine.look();
      await world.pass(3_600);
    }
    await ben.write(chat, 'from him');
    await world.pass(3_600);
    expect(await ben.reads(chat)).toContain('other: from her');
    expect(await ann.reads(chat)).toContain('other: from him');
  });

  it('keeps nobody out whose invitation to one that did begin is gone', async () => {
    const { ann, ben } = await people();
    const chat = await pair(ann, ben);
    await ben.write(chat, 'second');
    await world.pass(60);
    const there = world.office.chats.get(chat);
    if (there === undefined) throw new Error('The server has no such chat.');
    const { id } = ann;
    ann.kill();
    // A change nobody can read: he begins the next period, and invites her.
    const place = (there.envelopes.at(-1)?.place ?? 0) + 1;
    const { period, epoch } = there;
    const bytes = toBase64Url(new Uint8Array(300).fill(7));
    const at = world.office.now;
    there.envelopes.push({
      ...{ kind: 'change', message: null, removeHash: null },
      ...{ place, period, epoch, bytes, at },
    });
    await ben.write(chat, 'in the next one');
    for (let hour = 0; hour < 3; hour += 1) {
      await ben.engine.look();
      await world.pass(3_600);
    }
    expect(world.office.chats.get(chat)?.period).toBe(period + 1);
    world.office.chats.get(chat)?.invitations.delete(id);
    await ann.restart();
    await ann.write(chat, 'from her');
    for (let hour = 0; hour < 48; hour += 1) {
      for (const who of [ann, ben]) await who.engine.look();
      await world.pass(3_600);
    }
    await ben.write(chat, 'from him');
    await world.pass(3_600);
    expect(await ben.reads(chat)).toContain('other: from her');
    expect(await ann.reads(chat)).toContain('other: from him');
  });
});
