import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { fromBase64Url, toBase64Url } from '../../../protected/client/bytes.ts';
import { ServerRefusal } from '../../../protected/client/http-post.ts';
import type { HttpPostHost, PostRequest } from '../../../protected/client/http-post.ts';
import { kit } from '../../../protected/testing/kit.ts';
import { routeOf } from '../../../protected/testing/office.ts';
import type { Fault, OfficeOfTests, SessionOfTests } from '../../../protected/testing/office.ts';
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
import { deviceLists, readDeviceList, readDevices } from '../devices.ts';
import type { ProtectedHost, ProtectedNote, SignatureChecks } from '../host.ts';
import { claimPackages, countPackages, keyPackages } from '../packages.ts';
import { pairings, readPairing } from '../pairings.ts';
import { chatPoints } from '../people.ts';
import { isInChat, readPeople, readQueue } from '../queues.ts';
import type { Queue } from '../queues.ts';
import {
  noteFetched,
  noteInvitationTaken,
  readEnvelopes,
  readInvitation,
  readMessagePlace,
  readQueues,
  removeText,
} from '../read.ts';
import { deviceSignIns, holdDeviceOfSession, issueProofValue } from '../sessions.ts';
import type { ActiveDevice } from '../sessions.ts';
import { storePieces, treePieces } from '../trees.ts';
import { ChatRaceError, ChatRefusedError, protectedWrites } from '../write.ts';
import type { ChangeIn, ChatOf, InvitationIn, StartIn, TextIn, WriteRefusal } from '../write.ts';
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

const refuse = (status: number, code: string): never => {
  throw new ServerRefusal(status, code);
};
const statusOf = (code: string): number => (code === 'not_found' ? 404 : 409);
function took<T extends { ok: true }>(answer: T | WriteRefusal): T {
  if (answer.ok) return answer;
  const { code } = answer;
  return refuse(statusOf(code), code === 'cannot_write' ? answer.refusal.reason : code);
}
const bytesOf = (text: string): Uint8Array =>
  fromBase64Url(text) ?? refuse(400, 'validation_failed');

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
  hasFrames = true;
  /** When these people signed in last; null: just now. */
  signedInAt: UnixSeconds | null = null;
  /** What a person lets somebody begin who is a stranger. */
  firstIs: 'active' | 'request' = 'request';
  readonly reports = new Map<Uuid, Uuid>();
  /** What the rules answered with a no, in the order of the answers. */
  readonly refused: string[] = [];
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

  host(me: SessionOfTests): HttpPostHost {
    this.#sessions.set(me.session, me);
    return {
      now: () => this.now,
      request: (request) =>
        this.#during(async () => {
          const sent = JSON.parse(JSON.stringify(request)) as PostRequest;
          const { route, id } = routeOf(sent);
          this.#asked.push({ account: me.account, route });
          const fault = this.fault(route, me.device());
          if (fault === 'lost') throw new Error('no answer');
          if (fault instanceof ServerRefusal) throw fault;
          const handler = this.#handlers[route] as
            ((me: SessionOfTests, input: object) => Promise<unknown>) | undefined;
          if (handler === undefined) return refuse(404, 'no_route');
          await this.#addPerson(me.account);
          let answer: unknown;
          try {
            answer = await handler(me, { id, query: sent.query, body: sent.body });
          } catch (error) {
            if (error instanceof ServerRefusal) this.refused.push(`${route} ${error.code}`);
            throw error;
          }
          await this.#sendFrames();
          if (fault === 'unanswered') throw new Error('no answer');
          return JSON.parse(JSON.stringify(answer)) as unknown;
        }),
      download: () => Promise.reject(new Error('no answer')),
      accept: (conversation) =>
        this.#during(async () => {
          if (this.fault('accept', me.device()) !== null) throw new Error('no answer');
          const input = { viewerId: me.account, conversationId: conversation ?? '' };
          const done = await this.db.transaction((tx) => acceptConversation(tx, input));
          if (!done.ok) refuse(statusOf(done.code), done.code);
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

  /** Everything a device does begins with its session. */
  #as<T>(me: SessionOfTests, work: (tx: Tx, device: ActiveDevice) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      const device = await holdDeviceOfSession(tx, {
        accountId: me.account,
        sessionId: me.session,
      });
      return work(tx, device ?? refuse(403, 'device_not_active'));
    });
  }
  async #isMine(me: SessionOfTests, chat: Uuid): Promise<void> {
    if (!(await isInChat(this.db, chat, me.account))) refuse(404, 'not_found');
  }
  async #keepPieces(pieces: readonly string[]): Promise<void> {
    const named = this.#rules.namePieces(pieces.map(bytesOf)) ?? refuse(409, 'too_large');
    const input = {
      pieces: named.map((piece) => ({ ...piece, objectKey: null })),
      now: this.#date(),
    };
    await this.db.transaction((tx) => storePieces(tx, input));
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
      proof: proof === null ? null : { ...proof, bytes: toBase64Url(proof.bytes) },
      handleProof: null,
    };
  }

  async #queue(me: SessionOfTests, queue: Pick<Queue, 'id'>): Promise<QueueAnswer> {
    const answer = await this.#queues(me);
    return answer.find(({ chat }) => chat === queue.id) ?? refuse(404, 'not_found');
  }
  async #queues(me: SessionOfTests): Promise<QueueAnswer[]> {
    const device = await this.#as(me, (_tx, one) => Promise.resolve(one));
    const at = { accountId: me.account, deviceId: device.id };
    const { queues } = await readQueues(this.db, {
      ...at,
      after: null,
      sees: testHost.store.visibleTo,
    });
    return queues.map((queue) => ({
      ...queue,
      chat: queue.id,
      rejoins: queue.rejoins.map((one) => ({ ...one, package: toBase64Url(one.package) })),
    }));
  }

  async #chatOf(me: SessionOfTests, person: Uuid | null): Promise<ChatOf> {
    if (person === null) return { kind: 'own' };
    const [found] = await this.db.execute<{ isSeen: boolean }>(
      sql`select ${testHost.store.visibleTo(me.account, sql`u.id`)} as "isSeen"
          from users u where u.id = ${person}::uuid`,
      'objects',
    );
    if (found?.isSeen !== true) refuse(404, 'not_found');
    return {
      kind: 'dm',
      person,
      mode: this.firstIs,
      inTurn: () => Promise.resolve(),
      mayStart: () => Promise.resolve(this.firstIs),
    };
  }
  /** A start that is refused, or whose race is lost, leaves nothing behind. */
  async #begun<T>(work: () => Promise<T>): Promise<T> {
    for (;;) {
      try {
        return await work();
      } catch (error) {
        if (error instanceof ChatRefusedError) took(error.refusal);
        if (!(error instanceof ChatRaceError)) throw error;
      }
    }
  }

  readonly #handlers: Handlers = {
    'GET /chat-devices': async (me) => {
      const who = { accountId: me.account, sessionId: me.session };
      const devices = await readDevices(this.db, who);
      const own = devices.find(({ isThis }) => isThis);
      const list = await this.#list(me.account, null);
      return {
        ...(list ?? {
          account: me.account,
          identity: '',
          entries: [],
          proof: null,
          handleProof: null,
        }),
        devices,
        packagesLeft:
          own === undefined ? 0 : await countPackages(this.db, own.device, this.#date()),
      };
    },
    'POST /chat-devices/entries': async (me, { body }) => {
      const added = await this.db.transaction((tx) =>
        this.#rules.addEntry(tx, {
          accountId: me.account,
          sessionId: me.session,
          entry: bytesOf(body.entry),
          expected: body.expected,
          now: this.#date(),
        }),
      );
      return added.ok ? { number: added.number } : refuse(409, added.code);
    },
    'POST /chat-devices/reset': async (me, { body }) => {
      const input = {
        accountId: me.account,
        sessionId: me.session,
        entry: bytesOf(body.entry),
        signedInAt: new Date((this.signedInAt ?? this.now) * 1_000),
        now: this.#date(),
      };
      const done = await this.db.transaction((tx) => this.#rules.resetIdentity(tx, input));
      return done.ok ? null : refuse(409, done.code);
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
      const signed = await this.db.transaction((tx) =>
        this.#rules.signInDevice(tx, {
          accountId: me.account,
          sessionId: me.session,
          device: body.device,
          signature: bytesOf(body.signature),
          now: this.#date(),
        }),
      );
      return signed.ok ? null : refuse(403, signed.code);
    },
    'POST /chat-devices/pairings': async (me, { body }) => {
      const { request, offer } = body;
      const at = { accountId: me.account, sessionId: me.session, now: this.#date() };
      const opened = await this.db.transaction((tx) =>
        this.#rules.openPairing(tx, { ...at, request, offer: bytesOf(offer) }),
      );
      return opened.ok
        ? { expiresAt: opened.expiresAt.toISOString() }
        : refuse(409, opened.code === 'list_changed' ? opened.code : 'validation_failed');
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
      await this.#keepPieces(body.ownChange.invitation?.pieces ?? []);
      const done = await this.#as(me, (tx, device) =>
        this.#rules.approvePairing(tx, {
          accountId: me.account,
          sessionId: me.session,
          request: id,
          entry: bytesOf(body.entry),
          expected: body.expected,
          answer: bytesOf(body.answer),
          lists: body.ownChange.lists,
          alongside: async (own) => {
            if (own === null) return refuse(404, 'not_found');
            const change = { ...changeIn(body.ownChange), lists: own.lists };
            const now = this.#date();
            return took(
              await this.#rules.writes.storeChange(tx, { queueId: own.id, device, change, now }),
            ).place;
          },
          now: this.#date(),
        }),
      );
      if (done.ok) return { place: done.place };
      return refuse(
        done.code === 'pairing_over' ? 404 : 409,
        done.code === 'pairing_over' ? 'not_found' : done.code,
      );
    },
    'POST /chat-devices/packages': async (me, { body }) => {
      const packages = body.packages.map((one) => ({
        package: bytesOf(one.package),
        lastResort: one.lastResort,
        expiresAt: new Date(one.expiresAt * 1_000),
      }));
      const stored = await this.#as(me, (tx, device) =>
        this.#rules.storePackages(tx, { device, packages, now: this.#date() }),
      );
      return stored.ok ? { left: stored.left } : refuse(400, stored.code);
    },
    'POST /chat-identities': async (_me, { body }) => {
      const lists: DeviceListAnswer[] = [];
      for (const { account, known, identity } of body.people) {
        const list = await this.#list(
          account,
          identity === null ? null : { number: known, identity },
        );
        if (list !== null) lists.push(list);
      }
      return { lists };
    },
    'POST /chat-packages': async (_me, { body }) => {
      const input = { devices: body.devices, now: this.#date() };
      const claimed = await this.db.transaction((tx) => claimPackages(tx, input));
      return {
        packages: claimed.map((one) => ({ ...one, package: toBase64Url(one.package) })),
      };
    },
    'POST /chat-trees': async (_me, { body }) => {
      await this.#keepPieces(body.pieces);
      return null;
    },
    'POST /protected-chats': async (me, { body }) => {
      const of = await this.#chatOf(me, body.person);
      await this.#keepPieces(body.start.invitation?.pieces ?? []);
      const start = startIn(body.start);
      const begun = await this.#begun(() =>
        this.#as(me, (tx, device) =>
          this.#rules.writes.startChat(tx, {
            chat: body.chat,
            of,
            device,
            start,
            now: this.#date(),
          }),
        ),
      );
      if (!begun.ok && begun.code === 'exists') return this.#queue(me, begun.queue);
      return this.#queue(me, took(begun).queue);
    },
    'GET /chat-queues': async (me) => ({ queues: await this.#queues(me), nextCursor: null }),
    'GET /chat-queues/{id}/people': async (me, { id, query }) => {
      await this.#isMine(me, id);
      const known = query['known'];
      return readPeople(this.db, id, known === undefined ? null : Number(known));
    },
    'POST /chat-queues/envelopes': async (me, { body }) => {
      const device = await this.#as(me, (_tx, one) => Promise.resolve(one));
      const at = { accountId: me.account, deviceId: device.id };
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
      const stored = took(
        await this.#as(me, (tx, device) =>
          this.#rules.writes.storeText(tx, { queueId: id, device, text, now: this.#date() }),
        ),
      );
      return { place: stored.place, createdAt: stored.createdAt.toISOString() };
    },
    'POST /chat-queues/{id}/changes': async (me, { id, body }) => {
      await this.#keepPieces(body.invitation?.pieces ?? []);
      const change = changeIn(body);
      const stored = await this.#as(me, (tx, device) =>
        this.#rules.writes.storeChange(tx, { queueId: id, device, change, now: this.#date() }),
      );
      return { place: took(stored).place };
    },
    'POST /chat-queues/{id}/periods': async (me, { id, body }) => {
      await this.#keepPieces(body.invitation?.pieces ?? []);
      const start = startIn(body);
      const begun = await this.#begun(() =>
        this.#as(me, (tx, device) =>
          this.#rules.writes.startPeriod(tx, { queueId: id, device, start, now: this.#date() }),
        ),
      );
      return this.#queue(me, took(begun).queue);
    },
    'GET /chat-queues/{id}/invitation': async (me, { id, query }) => {
      const device = await this.#as(me, (_tx, one) => Promise.resolve(one));
      const at = { accountId: me.account, deviceId: device.id };
      const place = Number(query['place']);
      const found =
        (await readInvitation(this.db, { ...at, queueId: id, place })) ?? refuse(404, 'not_found');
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
      const read = await this.#as(me, (tx) =>
        this.#rules.noteRead(tx, { ...input, now: this.#date() }),
      );
      return read.ok ? null : refuse(statusOf(read.code), read.code);
    },
    'POST /chat-queues/{id}/cleared': async (me, { id, body }) => {
      const input = { queueId: id, accountId: me.account, place: body.place };
      const cleared = await this.#as(me, (tx) => this.#rules.clearChat(tx, input));
      return cleared.ok ? null : refuse(404, cleared.code);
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
    'POST /protected-reports': (_me, { body }) => {
      this.reports.set(body.id, body.person);
      return Promise.resolve({ received: true });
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
