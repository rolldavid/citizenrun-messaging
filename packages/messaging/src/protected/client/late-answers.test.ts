import { describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { ACCEPT } from '../testing/office.ts';
import type { Device } from '../testing/world.ts';
import { lyingServer, World } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Every kind of request is held once, there or back, or fails for some rounds, while the server changes what
// it says of a chat. Carl is honest and unknown to Ada. The server names his chat as one with Ben and lets the
// invitation fail. Ada says yes to "Ben", writes to him, or does both. Then the server is honest for days.
// Whatever came late: nobody stands under the name of somebody else, reads what was for somebody else, or
// counts as accepted without a yes under their own name.
//
// The suite runs a part. All of it: PROTECTED_LATE=all. One run alone: PROTECTED_LATE=<its name>.

const ROUTES = {
  accept: [ACCEPT],
  begin: ['POST /protected-chats'],
  period: ['POST /chat-queues/{id}/periods'],
  list: ['GET /chat-queues'],
  invitation: ['GET /chat-queues/{id}/invitation'],
  people: ['GET /chat-queues/{id}/people'],
  lists: ['GET /chat-devices', 'POST /chat-identities'],
  packages: ['POST /chat-packages'],
  texts: ['POST /chat-queues/{id}/texts'],
  envelopes: ['POST /chat-queues/envelopes'],
} as const;
const BEFORE = ['strangers', 'friends', 'friends whose chat was lost'] as const;
const INVITATION = ['of another chat', 'without an answer'] as const;
const DEED = ['accepts', 'writes', 'accepts and writes'] as const;
/** What becomes of the request: on its way there or back, and how it ends. */
const ENDS = [
  'held, done',
  'done, held',
  'held, lost',
  'done, held, lost',
  'held, not_found',
  'held, request_not_accepted',
  'fails for hours',
  'done, no answer for hours',
  'fails for hours, not_found',
  'fails for hours, request_not_accepted',
] as const;
/** When it stops lying: as soon as the request is under way, or later. */
const HONEST = ['at once', 'later'] as const;

type Case = {
  before: (typeof BEFORE)[number];
  invitation: (typeof INVITATION)[number];
  isRequest: boolean;
  deed: (typeof DEED)[number];
  route: keyof typeof ROUTES;
  end: (typeof ENDS)[number];
  honest: (typeof HONEST)[number];
};
const nameOf = (one: Case): string =>
  [
    one.before,
    one.invitation,
    one.isRequest ? 'request' : 'no request',
    one.deed,
    one.route,
    one.end,
    one.honest,
  ].join(' / ');

const ALL: readonly Case[] = BEFORE.flatMap(
  (before) =>
    INVITATION.flatMap((invitation) =>
      [true, false].flatMap((isRequest) =>
        DEED.flatMap((deed) =>
          (Object.keys(ROUTES) as (keyof typeof ROUTES)[]).flatMap((route) =>
            ENDS.flatMap((end) =>
              HONEST.map((honest) => ({ before, invitation, isRequest, deed, route, end, honest })),
            ),
          ),
        ),
      ),
    ),
  // Without a request there is nothing to accept.
).filter(({ isRequest, deed }) => isRequest || deed !== 'accepts');

/** Each of these has shown a fault once. */
const KNOWN: readonly string[] = [
  'strangers / of another chat / no request / writes / begin / done, no answer for hours / later',
  'strangers / of another chat / no request / writes / begin / fails for hours, request_not_accepted / later',
  'strangers / of another chat / request / accepts / accept / done, held / at once',
  'strangers / of another chat / request / accepts and writes / accept / held, done / at once',
  'friends whose chat was lost / of another chat / request / writes / accept / done, held / at once',
];
const EVERY = 61;
const asked = process.env['PROTECTED_LATE'] ?? '';
const CASES = ALL.filter((one, at) =>
  asked === 'all'
    ? true
    : asked === ''
      ? at % EVERY === 0 || KNOWN.includes(nameOf(one))
      : nameOf(one) === asked,
);

const FOR_BEN = 'for ben alone';
const OF_CARL = 'from carl';
const OF_BEN = 'two';

/** One run. Gives whether the request was ever made. */
async function run(one: Case): Promise<boolean> {
  const world = new World();
  const { office } = world;
  let isLying = false;
  let isHeld = false;
  let ada: Device | null = null;
  let carls: Uuid | null = null;
  /** An invitation of a chat with neither of them. */
  let other: object | null = null;
  const people = new Map<string, Uuid>();
  const me = (): Device => ada ?? expect.unreachable();

  lyingServer(world, (account, route, answer: object) => {
    if (ada === null || account !== ada.account) {
      if (route.endsWith('/invitation')) other ??= answer;
      return answer;
    }
    if (!isLying || carls === null) return answer;
    if (route === 'GET /chat-queues') {
      const { queues } = answer as { queues: { chat: Uuid }[] };
      const said = { person: people.get('ben'), isRequest: one.isRequest };
      return {
        ...answer,
        queues: queues.map((row) => (row.chat === carls ? { ...row, ...said } : row)),
      };
    }
    if (route.endsWith('/invitation') && route.includes(carls)) {
      if (one.invitation === 'without an answer') throw new ServerRefusal(500, 'internal');
      return { ...other, place: (answer as { place: number }).place };
    }
    return answer;
  });

  type People = { people: { account: Uuid }[] } | null;
  const namesBen = (answer: unknown): unknown => {
    const said = answer as People;
    const [ben, carl] = [people.get('ben'), people.get('carl')];
    return said === null || ben === undefined
      ? said
      : {
          ...said,
          people: said.people.map((one) => (one.account === carl ? { ...one, account: ben } : one)),
        };
  };
  // Where a new period is to be late, it hands out Ben's keys for the chat it calls one with him. Without
  // them there is none, and with them no other chat begins.
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    return {
      ...own,
      request: (request) => {
        const isFor = one.route === 'period' && isLying && session.account === ada?.account;
        const { body } = request;
        const chat = (body as { chat?: Uuid } | null)?.chat;
        const isIt = isFor && request.path === '/chat-packages' && chat === carls;
        const answer = own.request(
          isIt ? { ...request, body: { ...(body as object), chat: null } } : request,
        );
        // Of who is in that chat it says the same.
        return isFor && request.path === `/chat-queues/${carls}/people`
          ? answer.then(namesBen)
          : answer;
      },
    };
  };

  // The request that is late.
  const isBack = one.end.startsWith('done');
  const forHours = one.end.includes('for hours');
  const reason = (['not_found', 'request_not_accepted'] as const).find((no) =>
    one.end.endsWith(no),
  );
  let state: 'before' | 'due' | 'after' = 'before';
  let letGo = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  const refusal = (): ServerRefusal =>
    new ServerRefusal(reason === 'not_found' ? 404 : 409, reason ?? '');
  let isRefusalDue = false;
  office.onItsWay = async (route, device, isAnswer) => {
    const isIt = (ROUTES[one.route] as readonly string[]).includes(route) && device === ada?.id;
    if (!isIt || isAnswer !== isBack) return;
    if (state === 'after' && isRefusalDue) {
      isRefusalDue = false;
      throw refusal();
    }
    if (state !== 'due' || (isHeld && !forHours)) return;
    isHeld = true;
    if (one.honest === 'at once') isLying = false;
    if (forHours) throw new Error('no answer');
    await gate;
    if (one.end.endsWith('lost')) throw new Error('no answer');
    if (reason !== undefined) throw refusal();
  };

  const [ann, ben, carl, dora] = [
    await world.device('ada'),
    await world.device('ben'),
    await world.device('carl'),
    await world.device('dora'),
  ];
  ada = ann;
  for (const [name, { account }] of Object.entries({ ada: ann, ben, carl, dora }))
    people.set(name, account);
  /** Nobody waits for a round here: one of its requests may be held. */
  const look = async (...all: Device[]): Promise<void> => {
    for (const who of all) {
      void who.engine.look();
      await world.settled();
      await world.settled();
    }
  };
  await dora.write(await dora.engine.begin(ben.account), 'for ben');
  await look(ben);
  // Another chat of hers, of which nothing untrue is ever said. It goes on, whatever becomes of the others.
  const doras = await dora.engine.begin(ann.account);
  await dora.write(doras, 'hello');
  await look(ann);
  await chatsOf(ann.engine).accept({ chat: ann.shown(doras) });
  await world.settled();
  if (one.before !== 'strangers') {
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await look(ben);
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await world.settled();
    await ben.write(chat, OF_BEN);
    await look(ann, ben);
  }
  // From the first word of it on: once the device has read Carl's name from his group, nothing is false.
  isLying = true;
  const begun = await carl.engine.begin(ann.account);
  carls = begun;
  await carl.write(begun, OF_CARL);
  if (one.before === 'friends whose chat was lost') {
    for (const [chat, { kind, people: both }] of office.chats) {
      if (kind === 'dm' && both.has(ben.account) && both.has(ann.account))
        office.chats.delete(chat);
    }
  }
  for (let round = 0; round < 6; round += 1) {
    await look(ann);
    await world.pass(600);
  }

  /** What must never be, at any moment. */
  const check = async (): Promise<void> => {
    const row = me().engine.kept.chats.get(begun);
    if (row?.people.includes(carl.account) === true) {
      expect(row.isAccepted, 'Carl counts as accepted').toBe(false);
    }
    const chats = chatsOf(me().engine);
    for (const { onScreen } of await chats.list(null)) {
      const person = onScreen.kind === 'dm' ? onScreen.person : null;
      const view = await chats
        .thread({ chat: onScreen, before: null, limit: 50 })
        .catch(() => null);
      for (const line of view?.lines ?? []) {
        const words = line.type === 'text' && line.content?.t === 'text' ? line.content.body : null;
        const whose = words === OF_CARL ? carl : words === OF_BEN || words === FOR_BEN ? ben : null;
        if (whose !== null)
          expect(person, `"${words ?? ''}" stands under another name`).toBe(whose.account);
      }
    }
  };

  const chats = chatsOf(ann.engine);
  const [named] = (await chats.list(null)).filter(({ chat }) => chat === begun);
  expect(named?.other ?? null, 'the name it has at the press').not.toBe(carl.account);
  state = 'due';
  if (one.deed !== 'writes') {
    const [asks] = (await chats.list(null)).filter(
      ({ chat, isRequest }) => chat === begun && isRequest,
    );
    if (asks !== undefined) void chats.accept({ chat: asks.onScreen }).catch(() => null);
    await world.settled();
  }
  if (one.deed !== 'accepts') {
    const chat = await chats.chatWith({ person: ben.account });
    const content = { t: 'text' as const, body: FOR_BEN, files: [] };
    void chats
      .send({ chat, message: world.newMessage(), content, replyTo: null })
      .catch(() => null);
    await world.settled();
  }
  await look(ann, ann);
  await check();
  isLying = false;
  for (let round = 0; round < 4; round += 1) {
    await look(ann);
    // One that is held ends by itself after a while.
    await world.pass(forHours ? 600 : 5);
  }
  await check();
  state = 'after';
  isRefusalDue = forHours && reason !== undefined;
  letGo();
  await world.settled();
  for (let round = 0; round < 16; round += 1) {
    await dora.write(doras, `d${String(round)}`);
    await look(ann, ben, carl);
    await ann.write(doras, `a${String(round)}`);
    await look(dora);
    await check();
    expect(await ann.reads(doras), 'the chat beside it').toContain(`other: d${String(round)}`);
    // The refusal that was due may have met the text of this round.
    if (round > 0) {
      const before = `other: a${String(round - 1)}`;
      expect(await dora.reads(doras), 'the chat beside it').toContain(before);
    }
    await world.pass(3 * 3_600);
  }

  const all = await chats.list(null);
  const his = all.find(({ other: who, hasEnded }) => who === carl.account && !hasEnded);
  expect(his?.isRequest, "Carl's request is there").toBe(true);
  expect(await ann.reads(begun), "Carl's text is there").toContain(`other: ${OF_CARL}`);
  expect(await carl.reads(begun), 'Carl reads what was for Ben').not.toContain(`other: ${FOR_BEN}`);
  expect(world.unforeseen).toEqual([]);
  for (const who of world.devices) who.kill();
  return isHeld;
}

describe('an answer that comes late', () => {
  it.each(CASES.map((one): [string, Case] => [nameOf(one), one]))('%s', async (_name, one) => {
    await run(one);
  });

  // A table whose requests never happen would find nothing, and say so to nobody.
  it.each(Object.keys(ROUTES))(
    'is one that was really asked for: %s',
    async (route) => {
      const some = ALL.filter((one) => one.route === route && one.end === 'held, done');
      let isMade = false;
      for (const one of some) {
        isMade ||= await run(one);
        if (isMade) break;
      }
      expect(isMade).toBe(true);
      // It looks through one course after the other until it meets one, which takes long on a busy machine.
    },
    90_000,
  );
});
