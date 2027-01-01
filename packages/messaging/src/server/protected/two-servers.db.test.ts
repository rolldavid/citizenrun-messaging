import { afterEach, describe, expect, it } from 'vitest';
import { toBase64Url } from '../../protected/client/bytes.ts';
import { chatsOf } from '../../protected/client/chats.ts';
import { ServerRefusal } from '../../protected/client/http-post.ts';
import { kit } from '../../protected/testing/kit.ts';
import { messageIdAt } from '../../protected/testing/office.ts';
import type { Office, OfficeOfTests } from '../../protected/testing/office.ts';
import { World, WorldAt } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type {
  ChangeBody,
  InvitationBody,
  QueueAnswer,
  StartBody,
  TextBody,
  Uuid,
} from '../../protected/types.ts';
import { checksOfTests } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { protectedDatabase } from './testing/world.ts';

// Most tests of the client run against a server in memory. What it answers has to be what the rules on a
// database answer, or those tests are about a server there is not: the same requests go to both here, out of
// the same state between two people, and the answers and what everybody sees afterwards are compared.

const db = protectedDatabase();
/** So many states the database makes at a time. */
const BESIDE = 6;
let worlds = 0;
const open: WorldAt<OfficeOfTests>[] = [];
afterEach(() => {
  for (const world of open.splice(0)) expect(world.unforeseen).toEqual([]);
});

/** What is so of a chat, whatever anybody is shown of it. */
type Facts = { period: number; epoch: number; head: number };
type Side = { world: WorldAt<OfficeOfTests>; factsOf: (chat: Uuid) => Promise<Facts | null> };
function pretended(): Side {
  const world = new World();
  const factsOf = (chat: Uuid): Promise<Facts | null> => {
    const { chats }: Office = world.office;
    const found = chats.get(chat);
    if (found === undefined) return Promise.resolve(null);
    const { period, epoch, envelopes, ended } = found;
    return Promise.resolve({ period, epoch, head: envelopes.at(-1)?.place ?? ended });
  };
  return { world, factsOf };
}
function real(): Side {
  worlds += 1;
  const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), worlds);
  const desks = open.flatMap(({ office }) => (office instanceof Desk ? [office] : []));
  world.office.slowest = () => Math.min(world.office.now, ...desks.map(({ now }) => now));
  const factsOf = (chat: Uuid): Promise<Facts | null> =>
    world.office.queue(chat).then(
      ({ period, epoch, head }) => ({ period, epoch, head }),
      () => null,
    );
  return { world, factsOf };
}

type Who = 'ann' | 'ben' | 'eve';
/** Ann has begun the chat with Ben. Eve is nobody in it. */
type Scene = Side & { chat: Uuid; devices: Record<Who, Device>; lists: number };
type State = (scene: Omit<Scene, 'lists'>) => Promise<unknown>;
const accepts: State = async ({ devices: { ben }, chat, world }) => {
  await ben.engine.accept(chat);
  await ben.write(chat, 'yes');
  await world.pass(60);
};
const second: State = async (scene) => {
  const { devices, chat, factsOf, world } = scene;
  const facts = await factsOf(chat);
  if (facts === null) throw new Error('There is no chat.');
  const body = start(scene, 'ann', facts, {});
  await asks(world, devices.ann, 'POST', `/chat-queues/${chat}/periods`, body);
};
const blocks =
  (by: 'ann' | 'ben', whom: 'ann' | 'ben'): State =>
  async (scene) => {
    await accepts(scene);
    const { devices } = scene;
    await chatsOf(devices[by].engine).block({ person: devices[whom].account, isBlocked: true });
  };
const STATES: Record<string, State> = {
  'a request without an answer': () => Promise.resolve(),
  'a request with as many texts as it may have': async ({ devices: { ann }, chat }) => {
    await ann.write(chat, 'two');
    await ann.write(chat, 'three');
  },
  'a yes': accepts,
  'a request that was declined': ({ devices: { ben }, chat }) =>
    chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) }),
  'a yes, and then deleted': async (scene) => {
    await accepts(scene);
    const { ben } = scene.devices;
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(scene.chat) });
  },
  'a yes, and then Ben blocked Ann': blocks('ben', 'ann'),
  'a yes, and then Ann blocked Ben': blocks('ann', 'ben'),
  'a request that Ben blocked': ({ devices: { ann, ben } }) =>
    chatsOf(ben.engine).block({ person: ann.account, isBlocked: true }),
  'a request in its second period, declined': async (scene) => {
    await second(scene);
    const { ben } = scene.devices;
    await chatsOf(ben.engine).deleteChat({ chat: ben.shown(scene.chat) });
  },
  'a yes, and a second period': async (scene) => {
    await accepts(scene);
    await second(scene);
  },
  'a yes, and Ben has other keys': async (scene) => {
    await accepts(scene);
    const { devices, world } = scene;
    // Ann's device has not yet brought him in again.
    world.office.fault = (route) => (/(changes|periods)$/.test(route) ? 'lost' : null);
    const before = devices.ben.id;
    devices.ben = await world.device('ben', 'New phone');
    await devices.ben.engine.startFresh();
    await world.settled();
    world.office.fault = () => null;
    if (devices.ben.id === before) throw new Error('Ben has the same keys.');
  },
};

async function asks(
  world: WorldAt<OfficeOfTests>,
  { account, session, lastEngine }: Device,
  method: 'GET' | 'POST',
  path: string,
  body: object | null,
  query: Record<string, string> = {},
): Promise<unknown> {
  const device = (): Uuid => lastEngine?.core.device.device ?? '';
  const host = world.office.host({ account, session, device, onFrame: () => undefined });
  return host.request({ method, path, query, body } as Parameters<typeof host.request>[0]);
}

// Bytes of these requests mean nothing to a server.
const bytes = (what: string): string => toBase64Url(new TextEncoder().encode(what.padEnd(40, '.')));
const hash = (what: string) => kit().hashOf(new TextEncoder().encode(what.padEnd(40, '.')));
const invites = ({ devices }: Pick<Scene, 'devices'>, by: Who): InvitationBody => {
  const other = by === 'ann' ? devices.ben : devices.ann;
  const device = other.lastEngine?.core.device.device ?? '';
  return {
    welcome: bytes('welcome'),
    roster: bytes('roster'),
    devices: [{ account: other.account, device, secrets: bytes('secrets') }],
    pieces: [bytes('one piece'), bytes('another one')],
    tree: [hash('one piece'), hash('another one')],
  };
};
type Off = { period?: number; epoch?: number; place?: number; lists?: number; number?: number };
const text = ({ world, lists }: Scene, { period, epoch }: Facts, off: Off): TextBody => ({
  message: world.newMessage(),
  period: period + (off.period ?? 0),
  epoch: epoch + (off.epoch ?? 0),
  envelope: bytes('text'),
  sendNumber: 900 + (off.number ?? 0),
  lists: lists + (off.lists ?? 0),
  removeHash: hash('token'),
  files: [],
});
const change = (scene: Scene, facts: Facts, off: Off): ChangeBody => {
  const { period, epoch, sendNumber, lists } = text(scene, facts, off);
  const bytesOfIt = { change: bytes('change'), invitation: null, removed: [], isRenewal: true };
  return { period, epoch, sendNumber, lists, ...bytesOfIt };
};
const start = (
  scene: Omit<Scene, 'lists'>,
  by: Who,
  { period, head }: Facts,
  off: Off,
): StartBody => ({
  period: period + 1 + (off.period ?? 0),
  epoch: 1 + (off.epoch ?? 0),
  previousPlace: Math.max(0, head + (off.place ?? 0)),
  invitation: invites(scene, by),
  text: null,
});

type Ask = {
  method?: 'GET';
  path: string;
  query?: Record<string, string>;
  body?: object | null;
};
type Question = (scene: Scene, by: Who, facts: Facts) => Ask;
const OFF: Record<string, Off> = {
  'as it is': {},
  'an older period': { period: -1 },
  'a later period': { period: 1 },
  'an older epoch': { epoch: -1 },
  'a later epoch': { epoch: 1 },
  'an older list': { lists: -1 },
  'a number that was used': { number: -900 },
  'an older period, and an older list': { period: -1, lists: -1 },
  'a later epoch, and a used number': { epoch: 1, number: -900 },
};
const STARTS: Record<string, Off> = {
  'as it is': {},
  'the period there is': { period: -1 },
  'the period after the next': { period: 1 },
  'a place before the end': { place: -1 },
  'a place behind the end': { place: 1 },
  'the period there is, at a place before the end': { period: -1, place: -1 },
  'another epoch': { epoch: 1 },
};
const placed = (of: Record<string, number>, name: string, path: string) =>
  Object.fromEntries(
    Object.entries(of).map(([what, off]): [string, Question] => [
      `${name}: ${what}`,
      ({ chat }, _by, { head }) => {
        const place = Math.max(0, head + off);
        return name === 'the invitation'
          ? { method: 'GET', path: `/chat-queues/${chat}/${path}`, query: { place: `${place}` } }
          : { path: `/chat-queues/${chat}/${path}`, body: { place } };
      },
    ]),
  );
const QUESTIONS: Record<string, Question> = {
  ...Object.fromEntries(
    Object.entries(OFF).flatMap(([what, off]): [string, Question][] => [
      [
        `a text: ${what}`,
        (scene, _by, facts) => ({
          path: `/chat-queues/${scene.chat}/texts`,
          body: text(scene, facts, off),
        }),
      ],
      [
        `a change: ${what}`,
        (scene, _by, facts) => ({
          path: `/chat-queues/${scene.chat}/changes`,
          body: change(scene, facts, off),
        }),
      ],
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(STARTS).map(([what, off]): [string, Question] => [
      `a period: ${what}`,
      (scene, by, facts) => ({
        path: `/chat-queues/${scene.chat}/periods`,
        body: start(scene, by, facts, off),
      }),
    ]),
  ),
  ...placed({ 'at the end': 0, 'before the end': -1, 'behind the end': 1 }, 'deleted', 'cleared'),
  ...placed({ 'at the end': 0, 'at the beginning': -900 }, 'the invitation', 'invitation'),
  'a chat of its own id with the same person': (scene, by) => ({
    path: '/protected-chats',
    body: {
      chat: scene.world.newId(),
      kind: 'dm',
      person: (by === 'ann' ? scene.devices.ben : scene.devices.ann).account,
      room: null,
      start: { ...start(scene, by, { period: 0, epoch: 0, head: 0 }, {}), previousPlace: null },
    },
  }),
  'the same chat once more': (scene, by) => ({
    path: '/protected-chats',
    body: {
      chat: scene.chat,
      kind: 'dm',
      person: (by === 'ann' ? scene.devices.ben : scene.devices.ann).account,
      room: null,
      start: { ...start(scene, by, { period: 0, epoch: 0, head: 0 }, {}), previousPlace: null },
    },
  }),
  ...Object.fromEntries(
    Object.entries({ 'at the end': 0, 'before the end': -1, 'behind the end': 1 }).map(
      ([what, off]): [string, Question] => [
        `has fetched: ${what}`,
        ({ chat }, _by, { head }) => ({
          path: '/chat-queues/fetched',
          body: { queues: [{ chat, place: Math.max(0, head + off) }] },
        }),
      ],
    ),
  ),
  'has taken the invitation at the end': ({ chat }, _by, { head }) => ({
    path: `/chat-queues/${chat}/invitation/taken`,
    body: { place: head },
  }),
  'a period with a text of last week': (scene, by, facts) => {
    const message = messageIdAt(scene.world.office.now - 7 * 86_400, scene.world.newId());
    const first = {
      ...text(scene, facts, {}),
      message,
      period: facts.period + 1,
      epoch: 1,
      lists: 0,
    };
    return {
      path: `/chat-queues/${scene.chat}/periods`,
      body: { ...start(scene, by, facts, {}), text: first },
    };
  },
  'a change that brings in who is inside': (scene, by, facts) => ({
    path: `/chat-queues/${scene.chat}/changes`,
    body: { ...change(scene, facts, {}), invitation: invites(scene, by), isRenewal: false },
  }),
  'a change that takes out who belongs there': (scene, by, facts) => {
    const [{ account, device } = { account: '', device: '' }] = invites(scene, by).devices;
    return {
      path: `/chat-queues/${scene.chat}/changes`,
      body: { ...change(scene, facts, {}), removed: [{ account, device }], isRenewal: false },
    };
  },
  'has read a text': ({ chat, world }) => ({
    path: `/chat-queues/${chat}/read`,
    body: { message: world.newMessage() },
  }),
  'takes back a text that is none': ({ chat, world }) => ({
    path: `/chat-queues/${chat}/removals`,
    body: { message: world.newMessage(), token: bytes('token') },
  }),
  'who is in it': ({ chat }) => ({ method: 'GET', path: `/chat-queues/${chat}/people` }),
  'everything in it': ({ chat }) => ({
    path: '/chat-queues/envelopes',
    body: { queues: [{ chat, after: 0 }] },
  }),
};

const wordOf = (error: unknown): string => {
  if (!(error instanceof ServerRefusal)) throw error;
  return `${String(error.status)} ${error.code}`;
};
/** Of an answer what both servers must say: no ids, times or bytes, which each makes itself. */
function saidOf(answer: unknown): unknown {
  if (answer === null || typeof answer !== 'object') return answer;
  const { queues, place, people } = answer as {
    queues?: { envelopes?: object[]; head: number; ended: number; lostChange: boolean }[];
    place?: number;
    people?: { devices: unknown[] }[];
  };
  if (people !== undefined) return people.map(({ devices }) => devices.length).toSorted();
  if (queues !== undefined) {
    return queues.map(({ envelopes = [], head, ended, lostChange }) => [
      { head, ended, lostChange },
      envelopes.map((one) => {
        const { kind, period, epoch, bytes: has } = one as Record<string, unknown>;
        return [kind, period, epoch, has === null];
      }),
    ]);
  }
  return place === undefined ? viewOf(answer as QueueAnswer) : { place };
}
function viewOf(queue: QueueAnswer) {
  const { period, epoch, head, ended, fetched, invitedAt, isRequest, cleared, isCleared } = queue;
  return { period, epoch, head, ended, fetched, invitedAt, isRequest, cleared, isCleared };
}
async function sees(scene: Scene, who: Who): Promise<unknown> {
  const answer = await asks(scene.world, scene.devices[who], 'GET', '/chat-queues', null);
  const { queues } = answer as { queues: QueueAnswer[] };
  return queues.filter(({ kind }) => kind === 'dm').map(viewOf);
}
/** The number of the lists of the chat, which each server counts in its own way. */
async function listsOf(world: WorldAt<OfficeOfTests>, device: Device, chat: Uuid) {
  const answer = await asks(world, device, 'GET', '/chat-queues', null);
  const { queues } = answer as { queues: QueueAnswer[] };
  return queues.find((one) => one.chat === chat)?.lists ?? null;
}

type Ready = { scene: Scene; facts: Facts };
/** One of the two servers, with the chat in that state. */
async function ready(side: Side, state: State): Promise<Ready> {
  const { world } = side;
  open.push(world);
  const devices = {
    ann: await world.device('ann'),
    ben: await world.device('ben'),
    eve: await world.device('eve'),
  };
  const chat = await devices.ann.engine.begin(devices.ben.account);
  await devices.ann.write(chat, 'one');
  await devices.ben.engine.sync();
  await world.pass(60);
  await state({ ...side, chat, devices });
  await world.settled();
  // From here on nobody asks anything but this test.
  for (const device of Object.values(devices)) device.kill();
  world.office.fault = () => null;
  const facts = (await side.factsOf(chat)) ?? { period: 0, epoch: 0, head: 0 };
  const scene: Scene = { ...side, chat, devices, lists: 0 };
  // Where the chat is hidden another refusal comes before the number of its lists.
  scene.lists = (await listsOf(world, devices.ann, chat)) ?? 1;
  return { scene, facts };
}
type Outcome = { isOver: boolean; said: Record<string, unknown> };
async function ask({ scene, facts }: Ready, question: Question, by: Who): Promise<Outcome> {
  const { method = 'POST', path, body = null, query } = question(scene, by, facts);
  const device = scene.devices[by];
  const before = await listsOf(scene.world, scene.devices.ann, scene.chat);
  const answer = await asks(scene.world, device, method, path, body, query).then(saidOf, wordOf);
  const after = await scene.factsOf(scene.chat);
  const [ann, ben] = [await sees(scene, 'ann'), await sees(scene, 'ben')];
  // A refusal leaves everything as it was, and that is compared as well.
  const isOver = method === 'POST' && typeof answer !== 'string';
  const haveMoved = (await listsOf(scene.world, scene.devices.ann, scene.chat)) !== before;
  return { isOver, said: { facts, answer, after, ann, ben, haveMoved } };
}

/** Each part of an answer that is not the same, as a line. */
function differences(name: string, there: Outcome, here: Outcome): string[] {
  return Object.keys(there.said).flatMap((part) => {
    const [one, other] = [there, here].map(({ said }) => JSON.stringify(said[part]));
    return one === other ? [] : [`${name}, ${part}: ${one ?? ''} there, ${other ?? ''} here`];
  });
}

describe('the server of the tests and the one there is', () => {
  const all = Object.entries(STATES).flatMap(([name, state]) =>
    (['ann', 'ben', 'eve'] as const).map((by) => ({ name, state, by })),
  );
  it.each(all)('say the same after $name, to $by', async ({ state, by }) => {
    // The server in memory goes first. What is done to one state ends it, and the next question has a new one:
    // so many states there are, and the other server makes them beside each other.
    const parts: { name: string; here: Outcome }[][] = [[]];
    let mine: Ready | null = null;
    for (const [name, question] of Object.entries(QUESTIONS)) {
      mine ??= await ready(pretended(), state);
      const here = await ask(mine, question, by);
      parts.at(-1)?.push({ name, here });
      if (!here.isOver) continue;
      mine = null;
      parts.push([]);
    }
    const asked = parts.filter((part) => part.length > 0);
    const differ: string[][] = asked.map(() => []);
    const all = asked.entries();
    const compares = async (): Promise<void> => {
      for (const [at, part] of all) {
        const theirs = await ready(real(), state);
        for (const { name, here } of part) {
          const question = QUESTIONS[name];
          if (question === undefined) throw new Error(name);
          differ[at]?.push(...differences(name, await ask(theirs, question, by), here));
        }
      }
    };
    await Promise.all(Array.from({ length: BESIDE }, compares));
    expect(differ.flat()).toEqual([]);
  });

  it('let nobody else change a list for an hour after somebody came back, but beside a touch', async () => {
    const HOUR = 3_600;
    const all: unknown[] = [];
    for (const side of [real(), pretended()]) {
      const { world } = side;
      open.push(world);
      const ann = await world.device('ann');
      const names = new Map<Uuid, string>([[ann.id, 'phone']]);
      const link = async (name: string): Promise<Device> => {
        const web = await world.device('ann', name);
        const { text } = await chatsOf(web.engine).showCode(null);
        const { request } = await chatsOf(ann.engine).readCode({ text });
        await chatsOf(ann.engine).connect({ request });
        await world.pass(60);
        names.set(web.id, name);
        return web;
      };
      const [web, tablet, laptop] = [
        await link('browser'),
        await link('tablet'),
        await link('laptop'),
      ];
      await ann.engine.places.addPasskey(ann.touch(1));
      await world.pass(14 * 24 * HOUR);
      const other = await world.device('ann', 'other');
      await other.engine.places.comeBack(other.touch(1), null);
      names.set(other.id, 'other');
      await world.pass(60);
      const said: string[] = [];
      const tell = async (what: string, asked: Promise<unknown>): Promise<void> => {
        const answer = await asked.then(
          () => 'yes',
          (error: unknown) => {
            const { code, reason } = error as { code?: string; reason?: string | null };
            return reason ?? code ?? 'failed';
          },
        );
        await world.pass(10);
        const list = (await chatsOf(ann.engine).devices(null)).map(
          ({ device }) => names.get(device) ?? 'fresh',
        );
        said.push(`${what}: ${answer}; ${list.join(' ')}`);
      };
      const touch = (who: Device) => who.engine.places.checkPasskey(who.touch(1));
      const remove = (who: Device, one: Device) =>
        chatsOf(who.engine).removeDevice({ device: one.id });
      await tell('another one', remove(ann, web));
      await tell('the same once more', remove(ann, web));
      await touch(ann);
      await tell('beside a touch', remove(ann, web));
      await tell('the one that came back', remove(ann, other));
      await tell('itself', chatsOf(tablet.engine).leave({ withoutCopy: true }));
      await tell('a passkey more', ann.engine.places.addPasskey(ann.touch(2)));
      const fresh = await world.device('ann', 'fresh');
      await tell('a new beginning', chatsOf(fresh.engine).startFresh(null));
      await touch(other);
      await tell('by the one that came back', remove(other, laptop));
      await world.pass(HOUR);
      await tell('after the hour', Promise.resolve());
      all.push(said);
    }
    expect(all[1]).toEqual(all[0]);
    expect(all[0]).toEqual([
      'another one: wait_after_return; phone browser tablet laptop other',
      'the same once more: wait_after_return; phone browser tablet laptop other',
      'beside a touch: yes; phone tablet laptop other',
      'the one that came back: wait_after_return; phone tablet laptop other',
      'itself: yes; phone laptop other',
      // Whoever goes by itself leaves no new key for the copy, and nobody makes one in that hour.
      'a passkey more: copy_key_unavailable; phone laptop other',
      'a new beginning: wait_after_return; phone laptop other',
      'by the one that came back: yes; phone other',
      // The new beginning has waited, and went by itself.
      'after the hour: yes; fresh',
    ]);
  });

  it('move the number of the lists with the first keys of a device, and with no later ones', async () => {
    const all: unknown[] = [];
    for (const side of [real(), pretended()]) {
      const { world } = side;
      open.push(world);
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const chat = await ann.engine.begin(ben.account);
      await ann.write(chat, 'one');
      await ben.engine.accept(chat);
      await world.pass(60);
      // The second device of Ben comes onto his list, and its keys do not arrive.
      world.office.fault = (route) => (route === 'POST /chat-devices/packages' ? 'lost' : null);
      const web = await world.device('ben', 'Browser');
      const { text: code } = await chatsOf(web.engine).showCode(null);
      const { request } = await chatsOf(ben.engine).readCode({ text: code });
      await chatsOf(ben.engine).connect({ request });
      await world.settled();
      for (const device of [ann, ben, web]) device.kill();
      world.office.fault = () => null;
      const core = web.lastEngine?.core;
      if (core === undefined) throw new Error('There is no second device.');
      const said: unknown[] = [];
      for (const [count, withLastResort] of [
        [0, true],
        [3, true],
        [9, false],
      ] as const) {
        const { packages } = await core.packages.make(count, withLastResort, world.office.now);
        const given = {
          packages: packages.map((one) => ({ ...one, package: toBase64Url(one.package) })),
        };
        const before = await listsOf(world, ann, chat);
        const answer = await asks(world, web, 'POST', '/chat-devices/packages', given);
        said.push([answer, (await listsOf(world, ann, chat)) !== before]);
      }
      const own = (await asks(world, web, 'GET', '/chat-devices', null)) as {
        packagesLeft: number;
      };
      all.push([...said, own.packagesLeft]);
    }
    expect(all[1]).toEqual(all[0]);
    expect(all[0]).toEqual([[{ left: 0 }, true], [{ left: 3 }, false], [{ left: 10 }, false], 10]);
  });
});
