import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { fromBase64Url, toBase64Url } from '../../../protected/client/bytes.ts';
import { ServerRefusal } from '../../../protected/client/http-post.ts';
import type { HttpPostHost, PostRequest } from '../../../protected/client/http-post.ts';
import { Gate } from '../../../protected/testing/gate.ts';
import { answerOf, kit } from '../../../protected/testing/kit.ts';
import { routeOf } from '../../../protected/testing/office.ts';
import type {
  Fault,
  OfficeOfTests,
  OnItsWay,
  SessionOfTests,
} from '../../../protected/testing/office.ts';
import type {
  ChangeBody,
  DeviceListAnswer,
  InvitationBody,
  ProtectedRoute,
  ProtectedRoutes,
  QueueAnswer,
  StartBody,
  TextBody,
  UnixSeconds,
  Uuid,
} from '../../../protected/types.ts';
import type { Db, Tx } from '../../store/database.ts';
import { directWrites } from '../../store/direct-writes.ts';
import {
  DeviceIdTakenError,
  deviceLists,
  hasRecoveryKey,
  readDeviceList,
  readDevices,
} from '../devices.ts';
import { dropExpired } from '../ending.ts';
import type { ProtectedHost, ProtectedNote, SignatureChecks } from '../host.ts';
import { claimPackages, countPackages, keyPackages } from '../packages.ts';
import { pairings, readPairing } from '../pairings.ts';
import { chatPoints } from '../people.ts';
import { readPeople, readQueue } from '../queues.ts';
import type { Queue } from '../queues.ts';
import {
  noteFetched,
  noteInvitationTaken,
  readEnvelopes,
  readInvitation,
  readMessagePlace,
  readQueueOfDevice,
  readQueues,
  removeText,
} from '../read.ts';
import type { QueueOfDevice } from '../read.ts';
import { deviceSignIns, holdDeviceOfSession, issueProofValue } from '../sessions.ts';
import type { ActiveDevice } from '../sessions.ts';
import { storePieces, treePieces } from '../trees.ts';
import { peopleAmong, peopleShared } from '../waking.ts';
import { ChatRaceError, ChatRefusedError, protectedWrites } from '../write.ts';
import type { ChangeIn, ChatOf, InvitationIn, StartIn, TextIn } from '../write.ts';
import { host as testHost } from './world.ts';

// The routes between the client's engine and the rules of the server, on a database of tests: what an
// application does with a request, and no more. It loses requests and answers as a test wants it.

const { acceptConversation } = directWrites(testHost.store);
const rulesOf = (host: ProtectedHost) => ({
  ...deviceLists(host),
  ...keyPackages(host),
  ...deviceSignIns(host),
  ...treePieces(host),
  ...chatPoints(host),
  ...pairings(host),
  writes: protectedWrites(host),
});

const SILENCE = Symbol('silence');
const refuse = (status: number, code: string): never => {
  throw new ServerRefusal(status, code);
};
/** The rules' own words in the words of a server, and the status of each. 409 where nothing is said. */
const SAID: Readonly<Record<string, readonly [number, string]>> = {
  not_found: [404, 'not_found'],
  pairing_over: [404, 'not_found'],
  pairing_invalid: [400, 'invalid_request'],
  list_invalid: [400, 'signature_invalid'],
  package_invalid: [400, 'signature_invalid'],
  too_large: [413, 'payload_too_large'],
  sign_in_again: [403, 'recent_sign_in_required'],
  proof_invalid: [403, 'proof_invalid'],
  device_not_active: [403, 'device_not_active'],
  messages_not_allowed: [403, 'messages_not_allowed'],
  cannot_write: [403, 'room_restricted'],
  awaiting_reply: [422, 'awaiting_reply'],
  id_out_of_window: [422, 'id_out_of_window'],
  file_missing: [422, 'upload_invalid'],
  later: [429, 'later'],
  too_many_changes: [429, 'too_many_changes'],
  protected_paused: [503, 'protected_paused'],
};
const no = (code: string): never => refuse(...(SAID[code] ?? ([409, code] as const)));
const took = <T extends { ok: boolean }>(answer: T): Extract<T, { ok: true }> =>
  answer.ok ? (answer as Extract<T, { ok: true }>) : no((answer as T & { code: string }).code);
/** Of a write into a chat: whoever writes has a device by then, so it is this chat it is not in. */
const noInChat = (code: string): never =>
  code === 'device_not_active' ? refuse(403, 'device_not_in_chat') : no(code);
const tookInChat = <T extends { ok: boolean }>(answer: T): Extract<T, { ok: true }> =>
  answer.ok
    ? (answer as Extract<T, { ok: true }>)
    : noInChat((answer as T & { code: string }).code);
const bytesOf = (text: string): Uint8Array => fromBase64Url(text) ?? refuse(400, 'invalid_request');
const RACE_ATTEMPTS = 3;

const textIn = (text: TextBody): TextIn => ({ ...text, envelope: bytesOf(text.envelope) });
const invitationIn = (invitation: InvitationBody | null): InvitationIn | null =>
  invitation === null
    ? null
    : {
        welcome: bytesOf(invitation.welcome),
        roster: bytesOf(invitation.roster),
        tree: invitation.tree,
        devices: invitation.devices.map((one) => ({ ...one, secrets: bytesOf(one.secrets) })),
      };
const changeIn = (body: ChangeBody): ChangeIn => ({
  ...body,
  change: bytesOf(body.change),
  invitation: invitationIn(body.invitation),
});
const startIn = (body: StartBody): StartIn => ({
  ...body,
  invitation: invitationIn(body.invitation),
  text: body.text === null ? null : textIn(body.text),
});

type Handlers = {
  [R in ProtectedRoute]?: (
    me: SessionOfTests,
    input: {
      id: Uuid;
      query: Readonly<Record<string, string>>;
      body: ProtectedRoutes[R] extends { body: infer B } ? B : null;
    },
  ) => Promise<ProtectedRoutes[R] extends { answer: infer A } ? A : never>;
};

export class Desk implements OfficeOfTests {
  readonly db: Db;
  now: UnixSeconds;
  fault: (route: string, device: Uuid) => Fault = () => null;
  onItsWay: OnItsWay = () => Promise.resolve();
  hasFrames = true;
  /** When these people signed in last; null: just now. */
  signedInAt: UnixSeconds | null = null;
  /** What a person lets somebody begin who is a stranger. */
  firstIs: 'active' | 'request' = 'request';
  readonly reports = new Map<Uuid, Uuid>();
  /** What the rules answered with a no, in the order of the answers. */
  readonly refused: string[] = [];
  /** The same for each device, by the time of the answer. */
  readonly refusedOf = new Map<Uuid, { at: UnixSeconds; what: string }[]>();
  /** What failed without a no of the rules. A device takes it for no answer; nothing here may do that. */
  readonly broken: string[] = [];
  readonly #gate = new Gate();
  readonly #sessions = new Map<Uuid, SessionOfTests>();
  readonly #asked: { account: Uuid; route: string }[] = [];
  #underWay = 0;
  readonly #name = randomUUID();

  readonly #rules: ReturnType<typeof rulesOf>;

  /** `checks`: of the core whose signatures come here. */
  constructor(db: Db, now: UnixSeconds, checks: SignatureChecks = testHost.checks) {
    this.db = db;
    // Several desks may stand on one database: each hears what was said through it.
    const emit: ProtectedHost['emit'] = async (tx, note) => {
      const told = JSON.stringify({ ...note, desk: this.#name });
      await tx.execute(sql`insert into test_told (note) values (${told}::jsonb)`);
    };
    this.#rules = rulesOf({ ...testHost, checks, emit });
    this.now = now;
    this.#swept = now;
  }

  get isAtRest(): boolean {
    return this.#underWay === 0;
  }
  asked(of: Uuid | null = null): string[] {
    const asked = this.#asked.splice(0);
    return asked.filter(({ account }) => of === null || account === of).map(({ route }) => route);
  }
  #date(): Date {
    return new Date(this.now * 1_000);
  }
  /**
   * The daily work goes over the whole database. Where several worlds share one it goes by the clock that
   * is furthest behind, or it takes away what is of today in another world.
   */
  slowest: () => UnixSeconds = () => this.now;
  #swept: UnixSeconds;
  /** What the application's daily work takes away: old requests, proofs, codes and packages. */
  async #dayIsOver(): Promise<void> {
    const seconds = this.slowest();
    if (seconds - this.#swept < 86_400) return;
    this.#swept = seconds;
    const now = new Date(seconds * 1_000);
    await this.db.transaction((tx) => dropExpired(tx, { now, limit: 1_000 }));
  }

  host(me: SessionOfTests): Omit<HttpPostHost, 'later'> {
    this.#sessions.set(me.session, me);
    return {
      now: () => this.now,
      request: async (request) => {
        const answer = await this.#during(async () => {
          const sent = JSON.parse(JSON.stringify(request)) as PostRequest;
          const { route, id } = routeOf(sent);
          this.#asked.push({ account: me.account, route });
          const fault = this.fault(route, me.device());
          if (fault === 'silent') return SILENCE;
          if (fault === 'lost') throw new Error('no answer');
          if (fault instanceof ServerRefusal) throw fault;
          await this.onItsWay(route, me.device(), false);
          const handler = this.#handlers[route] as
            ((me: SessionOfTests, input: object) => Promise<unknown>) | undefined;
          await this.#addPerson(me.account);
          let answer: unknown;
          try {
            this.#gate.take(me.account, route, sent, this.now);
            if (handler === undefined) return refuse(404, 'not_found');
            await this.#mustBeOpen();
            await this.#dayIsOver();
            answer = await handler(me, { id, query: sent.query, body: sent.body });
          } catch (error) {
            // Before somebody's first device there is no list, and that is no fault.
            if (error instanceof ServerRefusal && route !== 'GET /chat-devices') {
              const what = `${route} ${error.code}`;
              this.refused.push(what);
              const before = this.refusedOf.get(me.device()) ?? [];
              this.refusedOf.set(me.device(), [...before, { at: this.now, what }]);
            }
            if (!(error instanceof ServerRefusal)) {
              this.broken.push(`${route} ${String(error)} ${String((error as Error).cause)}`);
            }
            throw error;
          }
          await this.#sendFrames();
          if (fault === 'unanswered') throw new Error('no answer');
          const said = this.#gate.say(route, answer);
          await this.onItsWay(route, me.device(), true);
          return said;
        });
        return answer === SILENCE ? new Promise<never>(() => undefined) : answer;
      },
      download: () => Promise.reject(new Error('no answer')),
      accept: (conversation) =>
        this.#during(async () => {
          if (this.fault('accept', me.device()) !== null) throw new Error('no answer');
          // The application's route has the conversation in its path. Without one it cannot be asked.
          if (conversation === null) {
            this.broken.push('accept without a conversation');
            throw new Error('no answer');
          }
          const input = { viewerId: me.account, conversationId: conversation };
          const done = await this.db.transaction((tx) => acceptConversation(tx, input));
          if (!done.ok) no(done.code);
          await this.#sendFrames();
        }),
      block: (person, isBlocked) =>
        this.#during(async () => {
          if (this.fault('block', me.device()) !== null) throw new Error('no answer');
          await this.db.execute(
            isBlocked
              ? sql`insert into blocks values (${me.account}::uuid, ${person}::uuid)
                    on conflict do nothing`
              : sql`delete from blocks where blocker_id = ${me.account}::uuid
                    and blocked_id = ${person}::uuid`,
          );
        }),
    };
  }

  async #during<T>(work: () => Promise<T>): Promise<T> {
    this.#underWay += 1;
    try {
      return await work();
    } finally {
      this.#underWay -= 1;
    }
  }
  async #addPerson(account: Uuid): Promise<void> {
    await this.db.execute(
      sql`insert into users (id) values (${account}::uuid) on conflict do nothing`,
    );
  }

  /** What was said in transactions that were committed goes to whoever is connected. */
  async #sendFrames(): Promise<void> {
    const told = await this.db.execute<{ note: ProtectedNote }>(
      sql`delete from test_told where note ->> 'desk' = ${this.#name} returning note`,
      'objects',
    );
    if (!this.hasFrames) return;
    for (const { note } of told) {
      if (note.t === 'chat_read' || note.t === 'chat_cleared') {
        for (const { account, onFrame } of this.#sessions.values()) {
          if (note.u !== account) continue;
          onFrame(
            note.t === 'chat_read'
              ? { type: 'chat_read', chat: note.q, message: note.m, isOwn: note.o }
              : { type: 'chat_cleared', chat: note.q, place: note.h },
          );
        }
      }
      if (note.t === 'chat_devices') {
        for (const { account, onFrame } of this.#sessions.values()) {
          if (note.u === account) onFrame({ type: 'chat_devices' });
        }
      }
      if (note.t !== 'chat_queue') continue;
      for (const { account, onFrame } of this.#sessions.values()) {
        if (note.u === null || note.u.includes(account)) {
          onFrame({ type: 'chat_queue', chat: note.q, head: note.h });
        }
      }
    }
  }

  /**
   * One transaction, which a refusal undoes as a whole. Two who begin at once: the second finds what the
   * first has made.
   */
  async #write<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.db.transaction(work);
      } catch (error) {
        if (error instanceof ChatRefusedError) noInChat(error.refusal.code);
        if (error instanceof DeviceIdTakenError) refuse(409, 'id_conflict');
        if (!(error instanceof ChatRaceError)) throw error;
        if (attempt === RACE_ATTEMPTS) refuse(500, 'internal');
      }
    }
  }
  /** Everything a device does begins with its session. */
  #as<T>(me: SessionOfTests, work: (tx: Tx, device: ActiveDevice) => Promise<T>): Promise<T> {
    return this.#write(async (tx) => {
      const device = await holdDeviceOfSession(tx, {
        accountId: me.account,
        sessionId: me.session,
      });
      return work(tx, device ?? no('device_not_active'));
    });
  }
  async #at(me: SessionOfTests): Promise<{ accountId: Uuid; deviceId: Uuid }> {
    const { id: deviceId } = await this.#as(me, (_tx, one) => Promise.resolve(one));
    return { accountId: me.account, deviceId };
  }
  async #mustBeOpen(): Promise<void> {
    const [row] = await this.db.execute<{ open: boolean }>(
      sql`select ${testHost.isOpen('protected_only')} as open`,
      'objects',
    );
    if (row?.open !== true) no('protected_paused');
  }
  async #keepPieces(tx: Tx, pieces: readonly string[]): Promise<void> {
    const named = this.#rules.namePieces(pieces.map(bytesOf)) ?? no('too_large');
    await storePieces(tx, {
      pieces: named.map((piece) => ({ ...piece, objectKey: null })),
      now: this.#date(),
    });
  }

  /** Of these people those the asking one may see. */
  async #visibleAmong(
    db: Db | Tx,
    account: Uuid,
    people: readonly Uuid[],
  ): Promise<ReadonlySet<Uuid>> {
    const ids = sql.param([...people]);
    const rows = await db.execute<{ id: Uuid }>(
      sql`select u.id from users u where u.id = any(${ids}::uuid[])
          and ${testHost.store.visibleTo(account, sql`u.id`)}`,
      'objects',
    );
    return new Set(rows.map(({ id }) => id));
  }
  /** Whose devices somebody may bring into a chat, or into a new one. */
  async #mayBeAdded(
    tx: Tx,
    account: Uuid,
    chat: Uuid | null,
    people: readonly Uuid[],
  ): Promise<ReadonlySet<Uuid>> {
    if (chat !== null) {
      const inside = await peopleAmong(tx, { queueId: chat, people: [account, ...people] });
      return new Set(inside.includes(account) ? inside : []);
    }
    const seen = await this.#visibleAmong(tx, account, people);
    return new Set([account, ...seen]);
  }

  async #list(
    account: Uuid,
    known: { number: number; identity: string } | null,
  ): Promise<DeviceListAnswer | null> {
    const all = await readDeviceList(this.db, { accountId: account });
    const news = await readDeviceList(this.db, { accountId: account, known });
    if (all === null || news === null) return null;
    // While there is no log a server has no proof. The core of tests wants one.
    const prove = kit().proof;
    const proof =
      prove === null ? null : prove(account, kit().read(account, all.entries), this.now);
    return {
      account,
      identity: all.identity,
      entries: news.entries.map(toBase64Url),
      proof: proof === null ? null : answerOf(proof),
      handleProof: null,
    };
  }

  #answer(queue: QueueOfDevice): QueueAnswer {
    return {
      ...queue,
      chat: queue.id,
      rejoins: queue.rejoins.map((one) => ({ ...one, package: toBase64Url(one.package) })),
    };
  }
  async #queue(tx: Tx, device: ActiveDevice, queueId: Uuid): Promise<QueueAnswer> {
    const at = { accountId: device.accountId, deviceId: device.id };
    const { visibleTo: sees } = testHost.store;
    const queue = await readQueueOfDevice(tx, { ...at, queueId, sees });
    return this.#answer(queue ?? no('not_found'));
  }

  async #chatOf(
    tx: Tx,
    account: Uuid,
    { kind, person }: Pick<ProtectedRoutes['POST /protected-chats']['body'], 'kind' | 'person'>,
  ): Promise<ChatOf> {
    if (kind === 'own') return { kind: 'own' };
    if (kind === 'group' || person === null) return no('protected_paused');
    if (person === account) refuse(422, 'cannot_message_self');
    if (!(await this.#visibleAmong(tx, account, [person])).has(person)) no('not_found');
    return {
      kind: 'dm',
      person,
      mode: this.firstIs,
      inTurn: () => Promise.resolve(),
      mayStart: () => Promise.resolve(this.firstIs),
    };
  }

  #shared(accountId: Uuid, people: readonly Uuid[]): Promise<Set<string>> {
    return peopleShared(this.db, { accountId, people, sees: testHost.store.visibleTo });
  }

  readonly #handlers: Handlers = {
    'GET /chat-devices': async (me) => {
      const list = (await this.#list(me.account, null)) ?? no('not_found');
      const who = { accountId: me.account, sessionId: me.session };
      const devices = await readDevices(this.db, who);
      const own = devices.find(({ isThis }) => isThis);
      return {
        ...list,
        devices,
        hasRecoveryKey: await hasRecoveryKey(this.db, me.account),
        packagesLeft:
          own === undefined ? 0 : await countPackages(this.db, own.device, this.#date()),
      };
    },
    'POST /chat-devices/entries': async (me, { body }) => {
      const added = await this.#write((tx) =>
        this.#rules.addEntry(tx, {
          accountId: me.account,
          sessionId: me.session,
          entry: bytesOf(body.entry),
          expected: body.expected,
          now: this.#date(),
        }),
      );
      return { number: took(added).number };
    },
    'POST /chat-devices/reset': async (me, { body }) => {
      const input = {
        accountId: me.account,
        sessionId: me.session,
        entry: bytesOf(body.entry),
        signedInAt: new Date((this.signedInAt ?? this.now) * 1_000),
        now: this.#date(),
      };
      const done = await this.#write((tx) => this.#rules.resetIdentity(tx, input));
      took(done);
      return null;
    },
    'POST /chat-devices/proofs': async (me) => {
      const input = { accountId: me.account, sessionId: me.session, now: this.#date() };
      const { value, expiresAt } = await this.db.transaction((tx) => issueProofValue(tx, input));
      return {
        value: toBase64Url(value),
        session: me.session,
        expiresAt: expiresAt.toISOString(),
      };
    },
    'POST /chat-devices/proofs/answer': async (me, { body }) => {
      const signed = await this.#write((tx) =>
        this.#rules.signInDevice(tx, {
          accountId: me.account,
          sessionId: me.session,
          device: body.device,
          signature: bytesOf(body.signature),
          now: this.#date(),
        }),
      );
      if (!signed.ok) return no(signed.code);
      return null;
    },
    'POST /chat-devices/pairings': async (me, { body }) => {
      const { request, offer } = body;
      const at = { accountId: me.account, sessionId: me.session, now: this.#date() };
      const opened = await this.#write((tx) =>
        this.#rules.openPairing(tx, { ...at, request, offer: bytesOf(offer) }),
      );
      return { expiresAt: took(opened).expiresAt.toISOString() };
    },
    'GET /chat-devices/pairings/{id}': async (me, { id }) => {
      const at = { accountId: me.account, sessionId: me.session, now: this.#date() };
      const found =
        (await readPairing(this.db, { ...at, request: id })) ?? refuse(404, 'not_found');
      return {
        offer: toBase64Url(found.offer),
        entries: found.entries.map(toBase64Url),
        answer: found.answer === null ? null : toBase64Url(found.answer),
        place: found.place,
      };
    },
    'POST /chat-devices/pairings/{id}': async (me, { id, body }) => {
      const done = await this.#as(me, async (tx, device) => {
        await this.#keepPieces(tx, body.ownChange.invitation?.pieces ?? []);
        const approved = await this.#rules.approvePairing(tx, {
          accountId: me.account,
          sessionId: me.session,
          request: id,
          entry: bytesOf(body.entry),
          expected: body.expected,
          answer: bytesOf(body.answer),
          lists: body.ownChange.lists,
          alongside: async (own) => {
            if (own === null) return no('not_found');
            const change = { ...changeIn(body.ownChange), lists: own.lists };
            const now = this.#date();
            return took(
              await this.#rules.writes.storeChange(tx, { queueId: own.id, device, change, now }),
            ).place;
          },
          now: this.#date(),
        });
        return took(approved);
      });
      return { place: done.place };
    },
    'POST /chat-devices/packages': async (me, { body }) => {
      const packages = body.packages.map((one) => ({
        package: bytesOf(one.package),
        lastResort: one.lastResort,
        expiresAt: new Date(one.expiresAt * 1_000),
      }));
      const stored = await this.#as(me, (tx, device) =>
        this.#rules.storePackages(tx, { device, packages, now: this.#date() }).then(took),
      );
      return { left: stored.left };
    },
    'POST /chat-identities': async (me, { body }) => {
      const people = body.people.map(({ account }) => account);
      const allowed = new Set([
        me.account,
        ...(await this.#visibleAmong(this.db, me.account, people)),
        ...(await this.#shared(me.account, people)),
      ]);
      const lists: DeviceListAnswer[] = [];
      for (const { account, known, identity } of body.people) {
        if (!allowed.has(account)) continue;
        const list = await this.#list(
          account,
          identity === null ? null : { number: known, identity },
        );
        if (list !== null) lists.push(list);
      }
      return { lists };
    },
    'POST /chat-packages': async (me, { body: { chat, devices } }) => {
      const people = [...new Set(devices.map(({ account }) => account))];
      const claimed = await this.#as(me, async (tx) => {
        const allowed = await this.#mayBeAdded(tx, me.account, chat, people);
        if (!people.every((person) => allowed.has(person))) no('not_found');
        return claimPackages(tx, { devices, now: this.#date() });
      });
      return {
        packages: claimed.map((one) => ({ ...one, package: toBase64Url(one.package) })),
      };
    },
    'POST /protected-chats': (me, { body }) =>
      this.#as(me, async (tx, device) => {
        const of = await this.#chatOf(tx, me.account, body);
        await this.#keepPieces(tx, body.start.invitation?.pieces ?? []);
        const start = startIn(body.start);
        const input = { chat: body.chat, of, device, start, now: this.#date() };
        const begun = await this.#rules.writes.startChat(tx, input);
        const isThere = !begun.ok && begun.code === 'exists';
        return this.#queue(tx, device, (isThere ? begun : tookInChat(begun)).queue.id);
      }),
    'GET /chat-queues': async (me, { query }) => {
      const at = await this.#at(me);
      const after = query['cursor'] ?? null;
      const { visibleTo: sees } = testHost.store;
      const { queues, next, moreRequests } = await readQueues(this.db, { ...at, after, sees });
      return { queues: queues.map((one) => this.#answer(one)), nextCursor: next, moreRequests };
    },
    'GET /chat-queues/{id}/people': async (me, { id, query }) => {
      const at = await this.#at(me);
      const { visibleTo: sees } = testHost.store;
      const queue = await readQueueOfDevice(this.db, { ...at, queueId: id, sees });
      if (queue === null) no('not_found');
      const known = query['known'];
      return readPeople(this.db, id, known === undefined ? null : Number(known));
    },
    'POST /chat-queues/envelopes': async (me, { body }) => {
      const at = await this.#at(me);
      const { queues, more } = await readEnvelopes(this.db, { ...at, queues: body.queues });
      return {
        queues: queues.map((queue) => ({
          ...queue,
          envelopes: queue.envelopes.map((one) => ({
            ...one,
            bytes: one.bytes === null ? null : toBase64Url(one.bytes),
            createdAt: one.createdAt.toISOString(),
          })),
        })),
        more,
      };
    },
    'POST /chat-queues/{id}/texts': async (me, { id, body }) => {
      const text = textIn(body);
      const stored = await this.#as(me, (tx, device) =>
        this.#rules.writes
          .storeText(tx, { queueId: id, device, text, now: this.#date() })
          .then(tookInChat),
      );
      return { place: stored.place, createdAt: stored.createdAt.toISOString() };
    },
    'POST /chat-queues/{id}/changes': async (me, { id, body }) => {
      const stored = await this.#as(me, async (tx, device) => {
        await this.#keepPieces(tx, body.invitation?.pieces ?? []);
        const change = changeIn(body);
        const input = { queueId: id, device, change, now: this.#date() };
        return tookInChat(await this.#rules.writes.storeChange(tx, input));
      });
      return { place: stored.place };
    },
    'POST /chat-queues/{id}/periods': (me, { id, body }) =>
      this.#as(me, async (tx, device) => {
        await this.#keepPieces(tx, body.invitation?.pieces ?? []);
        const start = startIn(body);
        const input = { queueId: id, device, start, now: this.#date() };
        tookInChat(await this.#rules.writes.startPeriod(tx, input));
        return this.#queue(tx, device, id);
      }),
    'GET /chat-queues/{id}/invitation': async (me, { id, query }) => {
      const at = await this.#at(me);
      const place = Number(query['place']);
      const found =
        (await readInvitation(this.db, { ...at, queueId: id, place })) ?? no('not_found');
      return {
        place,
        welcome: toBase64Url(found.welcome),
        secrets: toBase64Url(found.secrets),
        roster: toBase64Url(found.roster),
        tree: found.tree.map(({ hash, body }) => ({
          hash,
          bytes: body === null ? null : toBase64Url(body),
          url: null,
        })),
      };
    },
    'POST /chat-queues/{id}/invitation/taken': async (me, { id, body }) => {
      await this.#as(me, (tx, { id: deviceId }) =>
        noteInvitationTaken(tx, { deviceId, queueId: id, place: body.place }),
      );
      return null;
    },
    'POST /chat-queues/fetched': async (me, { body }) => {
      await this.#as(me, (tx, { id }) => noteFetched(tx, { deviceId: id, queues: body.queues }));
      return null;
    },
    'POST /chat-queues/{id}/read': async (me, { id, body }) => {
      const input = { queueId: id, accountId: me.account, message: body.message };
      await this.#as(me, async (tx) =>
        took(await this.#rules.noteRead(tx, { ...input, now: this.#date() })),
      );
      return null;
    },
    'POST /chat-queues/{id}/cleared': async (me, { id, body }) => {
      const input = { queueId: id, accountId: me.account, place: body.place };
      await this.#as(me, async (tx) => took(await this.#rules.clearChat(tx, input)));
      return null;
    },
    'POST /chat-queues/{id}/removals': async (me, { id, body }) => {
      const tokenHash = kit().hashOf(bytesOf(body.token));
      await this.#as(me, (tx, device) =>
        removeText(tx, {
          accountId: me.account,
          deviceId: device.id,
          queueId: id,
          message: body.message,
          tokenHash,
        }),
      );
      return null;
    },
    'POST /protected-reports': async (me, { body: { id, person } }) => {
      if (person === me.account) refuse(422, 'cannot_report_self');
      const shared = await this.#shared(me.account, [person]);
      if (!shared.has(person)) no('not_found');
      this.reports.set(id, person);
      return { received: true };
    },
    'GET /messages/{id}/state': async (me, { id }) => {
      const place = await readMessagePlace(this.db, { accountId: me.account, message: id });
      return { stored: place !== null, place };
    },
  };

  // What a test looks at, or does to the server.

  async queue(chat: Uuid): Promise<Queue> {
    return (await readQueue(this.db, chat)) ?? refuse(404, 'not_found');
  }
  async envelopes(
    chat: Uuid,
  ): Promise<{ kind: string; message: Uuid | null; size: number | null }[]> {
    const rows = await this.db.execute<{ kind: string; message: Uuid | null; size: number | null }>(
      sql`select kind, message_id as message, octet_length(bytes) as size from chat_envelopes
          where queue_id = ${chat}::uuid order by place`,
      'objects',
    );
    return [...rows];
  }
  async setOpen(part: string, isOpen: boolean): Promise<void> {
    await this.db.execute(
      sql`insert into test_switches values (${part}, ${isOpen})
          on conflict (key) do update set enabled = excluded.enabled`,
    );
  }
}
