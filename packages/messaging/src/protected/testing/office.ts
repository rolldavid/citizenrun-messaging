import {
  MESSAGE_ID_MAX_AGE_HOURS,
  MESSAGE_ID_MAX_FUTURE_MINUTES,
  REQUEST_MESSAGES_BEFORE_ANSWER,
} from '../../messages/constants.ts';
import { fromBase64Url, toBase64Url } from '../client/bytes.ts';
import { ServerRefusal } from '../client/http-post.ts';
import type { HttpPostHost, PostRequest } from '../client/http-post.ts';
import type {
  ChangeBody,
  ChatKind,
  DeviceClass,
  DeviceListAnswer,
  DeviceRef,
  EnvelopeAnswer,
  Hash,
  InvitationBody,
  LogProofAnswer,
  ProtectedFrame,
  ProtectedRoute,
  ProtectedRoutes,
  QueueAnswer,
  StartBody,
  TextBody,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { PROTECTED_LIMITS } from '../types.ts';
import { Gate } from './gate.ts';
import { OfficeCopies } from './office-copy.ts';
import type { CopyReader } from './office-copy.ts';
import type { LogOfTests } from './log-of-tests.ts';
import { answerOf, kit } from './kit.ts';
import type { EntryView, Prove } from './kit.ts';

// The server of the client's tests, in memory, with the routes of `ProtectedRoutes`. It keeps the order
// of a chat, refuses what the real one refuses, and loses any request or any answer a test wants lost.
// It reads the lists and changes of the core of these tests, which protects nothing, and never a text.

type Envelope = {
  place: number;
  period: number;
  epoch: number;
  kind: 'text' | 'change' | 'start';
  message: Uuid | null;
  bytes: string | null;
  removeHash: Hash | null;
  at: UnixSeconds;
};
type Waiting = {
  place: number;
  welcome: string;
  secrets: string;
  roster: string;
  tree: readonly Hash[];
};
type Chat = {
  chat: Uuid;
  kind: ChatKind;
  room: Uuid | null;
  period: number;
  /** After a restore of the database: the lowest number the next period may have. */
  nextPeriod: number | null;
  epoch: number;
  envelopes: Envelope[];
  ended: number;
  lostChanges: number[];
  /** Since which version somebody is in it. */
  people: Map<Uuid, number>;
  /** The server's own book of the devices in the group. */
  members: DeviceRef[];
  sendNumbers: Map<Uuid, number>;
  invitations: Map<Uuid, Waiting>;
  /** How far each device that is or was in the group has read. Who is not in here is given nothing. */
  fetched: Map<Uuid, number>;
  since: UnixSeconds;
  /** Of a request: who has not accepted yet, and when that person declined. */
  asked: Uuid | null;
  declinedAt: UnixSeconds | null;
  /** How far each person has read, and has deleted. */
  read: Map<Uuid, Uuid>;
  cleared: Map<Uuid, number>;
};
/** How far over the lowest one the number of a period may be. */
const PERIODS_AHEAD = 1_000;
const PERIODS_SINCE = Date.UTC(2026, 0, 1) / 1_000;
/** Where the application keeps what it knows of two people beside their chat. Each chat has its own. */
const conversationOf = ({ kind, chat }: Chat): Uuid | null =>
  kind === 'dm' ? chat.replace(/^./, 'c') : null;
type Person = {
  entries: string[];
  version: number;
  /** The device that came back with a passkey last. */
  returned?: Returned;
  /** The device that began the list of now afresh. */
  startedBy?: Uuid;
};
type Returned = { device: Uuid; at: UnixSeconds } | null;
/** So long nobody but the device that came back changes a list, unless a passkey stands beside it. */
const RETURN_SECONDS = 3_600;
type Pairing = {
  account: Uuid;
  device: Uuid;
  offer: string;
  answer: string | null;
  place: number | null;
  expiresAt: UnixSeconds;
};
/** One device's way to a server, as the server sees it. */
export type SessionOfTests = {
  account: Uuid;
  session: Uuid;
  device: () => Uuid;
  /** The passkey that this session has proved, by its credential, and which touch of it that was. */
  passkey?: () => { credential: string; touch: number } | null;
  onFrame: (frame: ProtectedFrame) => void;
};
type Session = SessionOfTests;

/**
 * What a test does to a request: it never arrives, its answer never does, nobody ever says anything, or
 * the server says no.
 */
export type Fault = 'lost' | 'unanswered' | 'silent' | ServerRefusal | null;

/** A server the client's tests run against: the one below in memory, or the real rules on a database. */
/** So long a request travels, and after it the answer that is ready. */
export type OnItsWay = (route: string, device: Uuid, isAnswer: boolean) => Promise<void>;
export interface OfficeOfTests {
  now: UnixSeconds;
  fault: (route: string, device: Uuid) => Fault;
  onItsWay: OnItsWay;
  /** Whether frames reach anybody. They are hints and may all be lost. */
  hasFrames: boolean;
  /** False while it works on a request. */
  readonly isAtRest: boolean;
  host: (me: SessionOfTests) => Omit<HttpPostHost, 'later'>;
  /** What was asked since the last time, of one account or of all. */
  asked: (of?: Uuid | null) => string[];
}

/** How the application's own routes are called in `fault` and `onItsWay`. */
export const ACCEPT = 'the application: accept';
export const BLOCK = 'the application: block';
export const DOWNLOAD = 'the application: download';

const refuse = (status: number, code: string, afterSeconds: number | null = null): never => {
  throw new ServerRefusal(status, code, afterSeconds);
};
const bytesOf = (text: string): Uint8Array => fromBase64Url(text) ?? new Uint8Array();

type Handlers = {
  [R in ProtectedRoute]?: (
    me: Session,
    input: {
      id: Uuid;
      query: Readonly<Record<string, string>>;
      body: ProtectedRoutes[R] extends { body: infer B } ? B : null;
    },
  ) => ProtectedRoutes[R] extends { answer: infer A } ? A : never;
};

export class Office implements OfficeOfTests {
  readonly isAtRest = true;
  now: UnixSeconds;
  readonly people = new Map<Uuid, Person>();
  /** What it says of accounts that are closed or suspended. Nothing else follows from it here. */
  readonly stopped = new Map<Uuid, { isClosed: boolean; isSuspended?: boolean }>();
  readonly packages = new Map<Uuid, { package: string; lastResort: boolean }[]>();
  readonly reports = new Map<Uuid, Uuid>();
  /** Whether the log of keys is on, and who gets its proofs. `prove` makes them. */
  proves: 'never' | 'when_asked' | 'always' = 'never';
  prove: Prove = kit().proof;
  /** A log that keeps what it is told. Where there is one, the proofs are its own, for whoever asks for them. */
  log: LogOfTests | null = null;
  /** What each account is called, for that log. */
  readonly handles = new Map<Uuid, string>();
  /** Who blocked whom. */
  readonly blocks = new Set<string>();
  /** Devices whose session is known to be theirs. */
  readonly tied = new Set<Uuid>();
  readonly chats = new Map<Uuid, Chat>();
  readonly pieces = new Map<Hash, string>();
  readonly pairings = new Map<Uuid, Pairing>();
  /** Requests for keys that took some, or found none. */
  readonly keyRequests: { by: Uuid; request: Uuid | null }[] = [];
  readonly emptyKeyRequests: Uuid[] = [];
  readonly #claims = new Map<
    string,
    { at: UnixSeconds; answer: ProtectedRoutes['POST /chat-packages']['answer'] }
  >();
  readonly #asked: { account: Uuid; route: string }[] = [];
  /**
   * A server that lies: it takes devices that stand on no list any more for active ones, and gives them the
   * queue of a chat whose groups they are not in. The real one does neither.
   */
  givesToAnyone = false;
  /** Waiting requests a list of chats names. The others come when there is room. */
  requestsNamed = 20;
  /** Envelopes in one answer. */
  answerSize = 200;
  fault: (route: string, device: Uuid) => Fault = () => null;
  /** A server that says no to a text and does something with it all the same. */
  onRefused: (text: TextBody) => void = () => undefined;
  onItsWay: OnItsWay = () => Promise.resolve();
  /** Whether frames reach anybody. They are hints and may all be lost. */
  hasFrames = true;
  /** The sealed copies, and whether the server takes any. */
  readonly copies = new OfficeCopies(
    () => this.now,
    (account) => {
      const { identity, entries } = this.#lists(account, 0, null);
      const views = this.#viewsOf(account).filter(({ view }) => view.identity === identity);
      return { entries: [...entries], views: views.map(({ view }) => view) };
    },
  );
  hasCopies = true;
  /** The touch with which each session has fetched its keys. */
  readonly #touches = new Map<Uuid, number>();
  readonly #gate = new Gate();
  readonly #sessions = new Set<Session>();
  #version = 0;

  constructor(now: UnixSeconds) {
    this.now = now;
  }

  host(me: SessionOfTests): Omit<HttpPostHost, 'later'> {
    const { account, device } = me;
    this.#sessions.add(me);
    return {
      now: () => this.now,
      request: (request) => {
        // What travels is text, both ways.
        const sent = JSON.parse(JSON.stringify(request)) as PostRequest;
        const { route, id } = routeOf(sent);
        this.#asked.push({ account, route });
        const work = (): unknown => {
          const handler = this.#handlers[route] as
            ((me: Session, input: object) => unknown) | undefined;
          this.#gate.take(account, route, sent, this.now);
          this.#endRequests();
          if (handler === undefined) return refuse(404, 'not_found');
          this.#toldLog();
          const answer: unknown = handler(me, { id, query: sent.query, body: sent.body });
          this.#toldLog();
          return this.#gate.say(route, answer);
        };
        const onNo = (): void => {
          if (route.endsWith('/texts')) this.onRefused(sent.body as TextBody);
        };
        return this.#travels(route, device(), work, onNo);
      },
      block: (person, isBlocked) =>
        this.#travels(BLOCK, device(), () => {
          if (isBlocked) this.blocks.add(`${account} ${person}`);
          else this.blocks.delete(`${account} ${person}`);
        }),
      download: () =>
        this.#travels(DOWNLOAD, device(), () => {
          throw new Error('no answer');
        }),
      // The application's own route: it knows conversations and nothing of chats.
      accept: (conversation) =>
        this.#travels(ACCEPT, device(), () => {
          if (conversation === null) throw new Error('no conversation');
          const found = [...this.chats.values()].find(
            (one) => conversationOf(one) === conversation,
          );
          if (found?.people.has(account) !== true || this.#hasDeclined(found, account)) {
            throw new ServerRefusal(404, 'not_found');
          }
          if (found.asked === account) found.asked = null;
        }),
    };
  }
  /** The one way there and back. Whatever a client asks for goes through it, and can fail or be late. */
  async #travels<T>(
    route: string,
    device: Uuid,
    work: () => T,
    onNo: () => void = () => undefined,
  ): Promise<T> {
    const fault = this.fault(route, device);
    await this.onItsWay(route, device, false);
    if (fault === 'lost') throw new Error('no answer');
    if (fault === 'silent') return new Promise<never>(() => undefined);
    if (fault instanceof ServerRefusal) {
      onNo();
      throw fault;
    }
    const answer = work();
    if (fault === 'unanswered') throw new Error('no answer');
    await this.onItsWay(route, device, true);
    return answer;
  }

  /** What was asked since the last time, of one account or of all. */
  asked(of: Uuid | null = null): string[] {
    const asked = this.#asked.splice(0);
    return asked.filter(({ account }) => of === null || account === of).map(({ route }) => route);
  }

  devicesOf(account: Uuid): Uuid[] {
    let devices: Uuid[] = [];
    for (const { view } of this.#viewsOf(account)) {
      const { action, device, by, gone, deviceClass } = view;
      if (action === 'first') devices = [];
      if (action === 'replace') devices = devices.filter((one) => one !== by);
      if (action === 'recovery_replace' || action === 'swap')
        devices = devices.filter((one) => one !== gone);
      if (action === 'remove') devices = devices.filter((one) => one !== device);
      else if (deviceClass !== 'recovery') devices.push(device);
    }
    return devices;
  }

  #classOf(account: Uuid, device: Uuid): DeviceClass {
    const entries = this.#viewsOf(account).filter(({ view }) => view.device === device);
    return (entries.at(-1)?.view.deviceClass ?? 'web') as DeviceClass;
  }
  #hasRecoveryKey(account: Uuid): boolean {
    let has = false;
    for (const { view } of this.#viewsOf(account)) {
      if (view.action === 'recovery_add') has = true;
      if (view.action === 'recovery_remove' || view.action === 'first') has = false;
    }
    return has;
  }

  /** Forgets everything up to a place, as after a long time. */
  end(chat: Uuid, place: number): void {
    const found = this.#chat(chat);
    const gone = found.envelopes.filter((one) => one.place <= place);
    found.lostChanges.push(...gone.filter(({ kind }) => kind !== 'text').map((one) => one.place));
    found.envelopes = found.envelopes.filter((one) => one.place > place);
    found.ended = place;
  }

  /**
   * A backup of a chat. The answer puts it back as the server's restore does: with a mark above every place
   * that was ever given, and a next period above every one that ever was.
   */
  backupOf(id: Uuid): () => void {
    const kept = structuredClone(this.#chat(id));
    return () => {
      const chat = structuredClone(kept);
      const { period, epoch } = chat;
      const place = Math.max(this.#headOf(chat) + 1, this.now * 10);
      const mark = { kind: 'text', message: crypto.randomUUID(), bytes: null } as const;
      chat.envelopes.push({ ...mark, place, period, epoch, removeHash: null, at: this.now });
      chat.nextPeriod = Math.max(period + 1, this.now - PERIODS_SINCE);
      this.chats.set(id, chat);
    };
  }

  #chat(chat: Uuid): Chat {
    return this.chats.get(chat) ?? refuse(404, 'not_found');
  }
  #mine(me: Session, id: Uuid): Chat {
    this.#mustBeActive(me);
    const chat = this.#chat(id);
    return chat.people.has(me.account) ? chat : refuse(404, 'not_found');
  }
  /** Those that are good for one chat each. The last resort one is not counted. */
  #singlesOf(device: Uuid) {
    return (this.packages.get(device) ?? []).filter(({ lastResort }) => !lastResort);
  }
  #versionOf(chat: Chat): number {
    const versions = [...chat.people].map(([account, since]) =>
      Math.max(since, this.people.get(account)?.version ?? 0),
    );
    return Math.max(...versions);
  }
  #headOf(chat: Chat): number {
    return chat.envelopes.at(-1)?.place ?? chat.ended;
  }
  #viewsOf(account: Uuid) {
    const entries = this.people.get(account)?.entries ?? [];
    const views = kit().read(account, entries.map(bytesOf));
    return views.map((view, at) => ({ entry: entries[at] ?? '', view }));
  }

  /** The server that is there proves the list of a contact to whoever asks for it, and to nobody else. */
  #proof(account: Uuid, isAsked: boolean): LogProofAnswer | null {
    const isGiven = this.proves === 'always' || (this.proves === 'when_asked' && isAsked);
    const prove = isGiven ? this.prove : kit().proof;
    const views = this.#viewsOf(account).map(({ view }) => view);
    if (prove === null || views.length === 0) return null;
    return answerOf(prove(account, views, this.now));
  }
  /** What stands on this server now. The log writes it in its own time. */
  #toldLog(): void {
    const isThere = (account: Uuid): boolean => this.stopped.get(account)?.isClosed !== true;
    const accounts = [...this.people.keys()].filter(isThere);
    const handles = [...this.handles].filter(([account]) => isThere(account));
    this.log?.sees(
      new Map(accounts.map((account) => [account, this.#viewsOf(account)])),
      new Map(handles.map(([account, handle]) => [account, handle.toLowerCase()])),
      this.now,
    );
  }
  #proofsOf(
    account: Uuid,
    { proofs, handles }: { proofs: boolean; handles: boolean },
  ): Pick<DeviceListAnswer, 'proof' | 'handleProof' | 'provenHandle'> {
    const { log, now } = this;
    if (log === null) return { proof: this.#proof(account, proofs), handleProof: null };
    if (!proofs) return { proof: null, handleProof: null };
    const handle = handles ? this.handles.get(account)?.toLowerCase() : undefined;
    const ofHandle = handle === undefined ? null : log.proof({ type: 'handle', handle }, now);
    return {
      proof: log.proof({ type: 'account', account }, now),
      handleProof: ofHandle,
      ...(ofHandle !== null && { provenHandle: handle }),
    };
  }
  #lists(
    account: Uuid,
    known: number,
    identity: Hash | null,
    asks = { proofs: false, handles: false },
  ): DeviceListAnswer {
    const views = this.#viewsOf(account);
    const current = views.at(-1)?.view.identity ?? '';
    return {
      account,
      identity: current,
      entries: views
        .filter(
          ({ view }) => view.identity === current && (identity !== current || view.number > known),
        )
        .map(({ entry }) => entry),
      ...this.#proofsOf(account, asks),
    };
  }

  #store(chat: Chat, one: Omit<Envelope, 'place' | 'at'>): number {
    const place = this.#headOf(chat) + 1;
    chat.envelopes.push({ ...one, place, at: this.now });
    if (!this.hasFrames) return place;
    for (const { account, device, onFrame } of this.#sessions) {
      if (this.#hasDeclined(chat, account)) continue;
      if (chat.members.some((member) => member.device === device())) {
        onFrame({ type: 'chat_queue', chat: chat.chat, head: place });
      }
    }
    return place;
  }
  #invite(chat: Chat, invitation: InvitationBody | null, place: number): void {
    if (invitation === null) return;
    const { welcome, roster, tree } = invitation;
    for (const { device, secrets } of invitation.devices) {
      chat.invitations.set(device, { place, welcome, roster, tree, secrets });
      if (!chat.fetched.has(device)) chat.fetched.set(device, place);
      // Its numbers begin again with its keys.
      chat.sendNumbers.delete(device);
    }
  }
  #keepPieces(pieces: readonly string[]): void {
    for (const piece of pieces) {
      this.pieces.set(kit().hashOf(bytesOf(piece)), piece);
    }
  }
  #hasTree(invitation: InvitationBody | null): void {
    this.#keepPieces(invitation?.pieces ?? []);
    if (invitation?.tree.some((hash) => !this.pieces.has(hash))) refuse(409, 'tree_missing');
  }
  /** In come devices of the people of a chat that are not inside, out go those that do not belong there. */
  #mustFit(
    chat: Pick<Chat, 'people' | 'members'>,
    me: Session,
    comers: readonly DeviceRef[],
    goers: readonly DeviceRef[] = [],
  ): void {
    const isWanted = ({ account, device }: DeviceRef): boolean =>
      chat.people.has(account) && this.devicesOf(account).includes(device);
    const isInside = (one: DeviceRef): boolean =>
      chat.members.some(({ device }) => device === one.device);
    const named = [...comers, ...goers].map(({ device }) => device);
    const isFit =
      new Set([...named, me.device()]).size === named.length + 1 &&
      comers.every((one) => isWanted(one) && !isInside(one)) &&
      goers.every((one) => isInside(one) && !isWanted(one));
    if (!isFit) refuse(409, 'members_changed');
  }
  /** No text before everybody is in who could be brought in, and nobody who belongs there no more. */
  #mustBeWhole({ people, members }: Pick<Chat, 'people' | 'members'>): void {
    const wanted = [...people.keys()].flatMap((account) => this.devicesOf(account));
    const inside = new Set(members.map(({ device }) => device));
    const isWhole =
      [...inside].every((one) => wanted.includes(one)) &&
      wanted.every((one) => inside.has(one) || (this.packages.get(one) ?? []).length === 0);
    if (!isWhole) refuse(409, 'members_changed');
  }
  #mustStart(chat: Pick<Chat, 'kind' | 'people'>, me: Session, start: StartBody): void {
    const { invitation, text } = start;
    const comers = invitation?.devices ?? [];
    const others = [...chat.people.keys()].filter((one) => one !== me.account);
    // A chat with somebody who could not read it is none.
    const isAlone = chat.kind === 'dm' && !comers.some(({ account }) => others.includes(account));
    if (isAlone) refuse(409, 'members_changed');
    this.#mustFit({ ...chat, members: [] }, me, comers);
    const starter = { account: me.account, device: me.device() };
    if (text !== null) this.#mustBeWhole({ ...chat, members: [starter, ...comers] });
  }
  /** A new group has the epoch 0, and 1 once it has brought others in. */
  #mustBeFirst({ epoch, invitation }: StartBody): void {
    if (epoch !== (invitation === null ? 0 : 1)) refuse(409, 'epoch_over');
  }
  #begin(chat: Chat, me: Session, body: StartBody): void {
    this.#hasTree(body.invitation);
    chat.period = body.period;
    chat.nextPeriod = null;
    chat.epoch = body.epoch;
    chat.sendNumbers.delete(me.device());
    // What waited for the old group is of no use, and who is on no list any more gets nothing.
    chat.invitations.clear();
    const all = [...chat.people.keys()].flatMap((one) => this.devicesOf(one));
    for (const device of chat.fetched.keys())
      if (!all.includes(device)) chat.fetched.delete(device);
    chat.members = [
      { account: me.account, device: me.device() },
      ...(body.invitation?.devices ?? []).map(({ account, device }) => ({ account, device })),
    ];
    const { period, epoch } = body;
    const place = this.#store(chat, {
      kind: 'start',
      period,
      epoch,
      message: null,
      bytes: null,
      removeHash: null,
    });
    // Whoever begins it has read up to here.
    const before = chat.fetched.get(me.device()) ?? place;
    chat.fetched.set(me.device(), Math.max(before, body.previousPlace ?? 0));
    this.#invite(chat, body.invitation, place);
    if (body.text !== null) this.#text(chat, me, body.text);
  }
  #text(chat: Chat, me: Session, text: TextBody): number {
    chat.sendNumbers.set(me.device(), text.sendNumber);
    const { period, epoch, message, envelope: bytes, removeHash } = text;
    return this.#store(chat, { kind: 'text', period, epoch, message, bytes, removeHash });
  }
  #change(chat: Chat, me: Session, body: ChangeBody): number {
    this.#hasTree(body.invitation);
    const gone = new Set(body.removed.map(({ device }) => device));
    for (const device of gone) {
      chat.fetched.delete(device);
      chat.invitations.delete(device);
    }
    chat.members = [
      ...chat.members.filter(({ device }) => !gone.has(device)),
      ...(body.invitation?.devices ?? []).map(({ account, device }) => ({ account, device })),
    ];
    chat.sendNumbers.set(me.device(), body.sendNumber);
    chat.epoch = body.epoch + 1;
    const { period, epoch, change: bytes } = body;
    const envelope = { kind: 'change', period, epoch, message: null, bytes } as const;
    const place = this.#store(chat, { ...envelope, removeHash: null });
    this.#invite(chat, body.invitation, place);
    return place;
  }
  /** Those that are over are as if they had never been. */
  #pairing(me: Session, id: Uuid): Pairing {
    const found = this.pairings.get(id);
    return found?.account === me.account && found.expiresAt > this.now
      ? found
      : refuse(404, 'not_found');
  }
  /** `isKey`: for that a touch counts once. */
  #readersOf(me: Session, isKey: boolean): CopyReader[] {
    if (!this.hasCopies) refuse(503, 'protected_paused');
    const proved = me.passkey?.() ?? null;
    const isUsed = proved !== null && this.#touches.get(me.session) === proved.touch;
    const credential = proved === null || (isKey && isUsed) ? null : proved.credential;
    if (isKey && proved !== null) this.#touches.set(me.session, proved.touch);
    const isActive = this.devicesOf(me.account).includes(me.device()) && this.tied.has(me.device());
    if (credential === null && !isActive) refuse(403, 'device_not_active');
    return [
      ...(credential === null ? [] : [{ credential }]),
      ...(isActive ? [{ device: me.device() }] : []),
    ];
  }
  /** The one of them that opens that copy. */
  #readOf<T>(me: Session, work: (reader: CopyReader) => T): T {
    const readers = this.#readersOf(me, false);
    for (const reader of readers.slice(0, -1)) {
      try {
        return work(reader);
      } catch (error) {
        if (!(error instanceof ServerRefusal)) throw error;
      }
    }
    return work(readers.at(-1) ?? refuse(404, 'not_found'));
  }
  #mustBeActive(me: Session): void {
    const isListed = this.devicesOf(me.account).includes(me.device()) || this.givesToAnyone;
    const isActive = isListed && this.tied.has(me.device());
    if (!isActive) refuse(403, 'device_not_active');
  }
  /** Whoever declined a request hears nothing of it any more. */
  #hasDeclined({ asked, declinedAt }: Pick<Chat, 'asked' | 'declinedAt'>, who: Uuid): boolean {
    return declinedAt !== null && asked === who;
  }
  /** A request without a yes ends, whether it was declined or not. Then its author may ask again. */
  #endRequests(): void {
    for (const { chat, kind, asked, since } of [...this.chats.values()]) {
      const isOld = this.now - since > PROTECTED_LIMITS.requestLastsSeconds;
      if (kind === 'dm' && asked !== null && isOld) this.chats.delete(chat);
    }
  }
  #isInOneChat(one: Uuid, two: Uuid): boolean {
    return [...this.chats.values()].some(({ people }) => people.has(one) && people.has(two));
  }
  /** Whether somebody may ask for what the devices of a person left. */
  #mayBeAdded(me: Session, chat: Uuid | null, person: Uuid): boolean {
    if (chat !== null) return this.#mine(me, chat).people.has(person);
    return person === me.account || !this.#isBlocked(person, me.account);
  }
  /** Whether this person may write here. It comes before anything about the chat itself. */
  #mayWrite(chat: Chat, me: Session, isText: boolean): void {
    if (this.#isHidden(chat, me)) refuse(404, 'not_found');
    if (chat.asked === me.account) refuse(409, 'request_not_accepted');
    // Who asked is answered after a decline as before it.
    const sent = chat.envelopes.filter(({ kind }) => kind === 'text').length;
    if (isText && chat.asked !== null && sent >= REQUEST_MESSAGES_BEFORE_ANSWER) {
      refuse(422, 'awaiting_reply');
    }
  }
  /** What the device has missed, in the order in which the real one looks. */
  #check(chat: Chat, me: Session, body: TextBody | ChangeBody): void {
    if (body.period !== chat.period) refuse(409, 'period_over');
    if (!this.#isInside(chat, me)) refuse(403, 'device_not_in_chat');
    if (body.epoch !== chat.epoch) refuse(409, 'epoch_over');
    if (body.sendNumber <= (chat.sendNumbers.get(me.device()) ?? 0)) refuse(409, 'state_old');
    if (body.lists !== this.#versionOf(chat)) refuse(409, 'list_changed');
  }
  #isInside({ members }: Chat, me: Session): boolean {
    return members.some(({ device }) => device === me.device());
  }
  /** One this person declined, and one with somebody blocked, which comes back afterwards. */
  #isHidden(chat: Chat, me: Session): boolean {
    return (
      this.#hasDeclined(chat, me.account) ||
      (chat.kind === 'dm' &&
        [...chat.people.keys()].some((one) => this.#isBlocked(one, me.account)))
    );
  }
  /** Whether this device may read there: one of the group of now or of an older one. */
  #mayRead(chat: Chat, me: Session): boolean {
    return (
      chat.people.has(me.account) &&
      !this.#hasDeclined(chat, me.account) &&
      (chat.fetched.has(me.device()) || this.givesToAnyone)
    );
  }
  /** An id is made at the time it is sent, so that one is never taken twice. */
  #ageOf(message: Uuid): number {
    const [, high, low] = /^(\w{8})-(\w{4})-7/.exec(message) ?? refuse(400, 'invalid_request');
    return this.now - parseInt(`${high ?? ''}${low ?? ''}`, 16) / 1_000;
  }
  #checkId(message: Uuid): void {
    const age = this.#ageOf(message);
    if (age > MESSAGE_ID_MAX_AGE_HOURS * 3_600 || age < -MESSAGE_ID_MAX_FUTURE_MINUTES * 60) {
      refuse(422, 'id_out_of_window');
    }
  }
  #tell(person: Uuid, frame: ProtectedFrame): void {
    if (!this.hasFrames) return;
    for (const { account, onFrame } of this.#sessions) if (account === person) onFrame(frame);
  }
  #isBlocked(one: Uuid, two: Uuid): boolean {
    return this.blocks.has(`${one} ${two}`) || this.blocks.has(`${two} ${one}`);
  }
  #queue(chat: Chat, me: Session): QueueAnswer {
    const person =
      chat.kind === 'dm'
        ? ([...chat.people.keys()].find((one) => one !== me.account) ?? null)
        : null;
    const isOpen = person !== null && chat.asked === null && !this.#isBlocked(person, me.account);
    const cleared = chat.cleared.get(me.account) ?? 0;
    return {
      chat: chat.chat,
      kind: chat.kind,
      conversationId: conversationOf(chat),
      roomId: chat.room,
      period: chat.period,
      nextPeriod: chat.nextPeriod,
      epoch: chat.epoch,
      head: this.#headOf(chat),
      ended: chat.ended,
      fetched: chat.fetched.get(me.device()) ?? 0,
      invitedAt: chat.invitations.get(me.device())?.place ?? null,
      isRequest: chat.asked === me.account,
      person,
      read: chat.read.get(me.account) ?? null,
      otherRead: isOpen ? (chat.read.get(person) ?? null) : null,
      cleared,
      isCleared:
        cleared > 0 &&
        !chat.envelopes.some(({ kind, place }) => kind === 'text' && place > cleared),
      lists: this.#versionOf(chat),
      rejoins: [],
    };
  }

  /** The real check says no to an entry from more than a day ahead. */
  #mustBeOfNow(account: Uuid, entry: string): EntryView {
    const before = this.people.get(account)?.entries ?? [];
    const view = kit()
      .read(account, [...before, entry].map(bytesOf))
      .at(-1);
    if (view === undefined) return refuse(409, 'list_invalid');
    if (view.time > this.now + 86_400) refuse(409, 'list_ahead');
    return view;
  }
  /** Refuses what has to wait for that hour. The answer: who came back last, with this entry. */
  #mustBeFree(account: Uuid, view: EntryView): Returned {
    const returned = this.people.get(account)?.returned ?? null;
    const isPasskey = (id: Uuid | null): boolean =>
      this.copies.passkeysOf(account).some((one) => one.id === id && one.goneAt === null);
    const { action, device, by, touchedBy } = view;
    if (isPasskey(by)) {
      const isBack = action === 'add' || action === 'recovery_replace';
      return isBack ? { device, at: this.now } : returned;
    }
    const isAlone = action === 'remove' && device === by;
    if (!isAlone && !isPasskey(touchedBy)) this.#mustWait(returned, by);
    const isSame = action === 'replace' && returned?.device === by;
    return isSame ? { ...returned, device } : returned;
  }
  #mustWait(returned: Returned, device: Uuid | null): void {
    if (returned === null || returned.device === device) return;
    const left = returned.at + RETURN_SECONDS - this.now;
    if (left > 0) refuse(429, 'wait_after_return', Math.min(left, RETURN_SECONDS));
  }

  readonly #handlers: Handlers = {
    'GET /chat-devices': (me) => ({
      ...(this.people.has(me.account) ? {} : refuse(404, 'not_found')),
      ...this.#lists(me.account, 0, null),
      hasRecoveryKey: this.#hasRecoveryKey(me.account),
      devices: this.devicesOf(me.account).map((device) => ({
        device,
        deviceClass: this.#classOf(me.account, device),
        lastSeenOn: null,
        isThis: device === me.device() && this.tied.has(device),
      })),
      packagesLeft: this.#singlesOf(me.device()).length,
    }),
    'POST /chat-devices/entries': (me, { body }) => {
      const person = this.people.get(me.account) ?? { entries: [], version: 0 };
      if (person.entries.length !== body.expected) refuse(409, 'list_changed');
      const view = this.#mustBeOfNow(me.account, body.entry);
      const returned = this.#mustBeFree(me.account, view);
      const entries = [...person.entries, body.entry];
      this.copies.take(me.account, entries, body, false);
      this.#version += 1;
      this.people.set(me.account, { entries, version: this.#version, returned });
      this.tied.add(me.device());
      this.#tell(me.account, { type: 'chat_devices' });
      return { number: entries.length };
    },
    'POST /chat-devices/reset': (me, { body }) => {
      const person = this.people.get(me.account) ?? refuse(404, 'not_found');
      const view = this.#mustBeOfNow(me.account, body.entry);
      const isOnList = this.tied.has(me.device());
      this.#mustWait(person.returned ?? null, isOnList ? me.device() : null);
      const entries = [...person.entries, body.entry];
      this.copies.take(me.account, entries, body, true);
      for (const device of this.devicesOf(me.account)) this.tied.delete(device);
      this.#version += 1;
      // The rest of that hour goes on for the new list, and for whoever began it.
      const { returned } = person;
      const isGoingOn = returned != null && returned.at + RETURN_SECONDS > this.now;
      this.people.set(me.account, {
        ...{ entries, version: this.#version, startedBy: view.device },
        returned: isGoingOn ? { ...returned, device: view.device } : null,
      });
      for (const { people } of this.chats.values()) {
        if (people.has(me.account)) people.set(me.account, this.#version);
      }
      // The device the new list names. The real core has made another one for it, and says so afterwards.
      for (const device of this.devicesOf(me.account)) this.tied.add(device);
      this.#tell(me.account, { type: 'chat_devices' });
      return null;
    },
    'POST /chat-devices/pairings': (me, { body }) => {
      const expiresAt = this.now + PROTECTED_LIMITS.linkSeconds;
      const of = { account: me.account, device: me.device(), offer: body.offer };
      this.pairings.set(body.request, { ...of, answer: null, place: null, expiresAt });
      this.#tell(me.account, { type: 'chat_devices' });
      return { expiresAt: new Date(expiresAt * 1_000).toISOString() };
    },
    'GET /chat-devices/pairings/{id}': (me, { id }) => {
      const { offer, answer, place } = this.#pairing(me, id);
      const entries = answer === null ? [] : this.#lists(me.account, 0, null).entries;
      return { offer, entries, answer, place };
    },
    'POST /chat-devices/pairings/{id}': (me, { id, body }) => {
      const pairing = this.#pairing(me, id);
      if (pairing.answer !== null) refuse(404, 'not_found');
      const person = this.people.get(me.account) ?? { entries: [], version: 0 };
      if (person.entries.length !== body.expected) refuse(409, 'list_changed');
      const own = [...this.chats.values()].find(
        ({ kind, people }) => kind === 'own' && people.has(me.account),
      );
      if (own === undefined) return refuse(404, 'not_found');
      this.#mustBeActive(me);
      const returned = this.#mustBeFree(me.account, this.#mustBeOfNow(me.account, body.entry));
      this.#check(own, me, body.ownChange);
      const entries = [...person.entries, body.entry];
      this.copies.take(me.account, entries, body, false);
      const place = this.#change(own, me, body.ownChange);
      this.#version += 1;
      this.people.set(me.account, { entries, version: this.#version, returned });
      this.tied.add(pairing.device);
      const expiresAt = this.now + PROTECTED_LIMITS.linkSeconds;
      this.pairings.set(id, { ...pairing, answer: body.answer, place, expiresAt });
      this.#tell(me.account, { type: 'chat_devices' });
      return { place };
    },
    'POST /chat-devices/proofs': (me) => {
      const value = toBase64Url(Uint8Array.from({ length: 32 }, (_, at) => at));
      return { value, session: me.account, expiresAt: new Date(this.now * 1_000).toISOString() };
    },
    'POST /chat-devices/proofs/answer': (me, { body }) => {
      if (!this.devicesOf(me.account).includes(body.device)) refuse(403, 'device_not_active');
      this.tied.add(body.device);
      return null;
    },
    'POST /chat-devices/packages': (me, { body }) => {
      this.#mustBeActive(me);
      const isFirst = (this.packages.get(me.device()) ?? []).length === 0;
      const person = this.people.get(me.account);
      // Nobody could bring it into a chat until now, and the others may have looked before this.
      if (isFirst && body.packages.length > 0 && person !== undefined) {
        this.#version += 1;
        this.people.set(me.account, { ...person, version: this.#version });
      }
      this.packages.set(me.device(), [...body.packages, ...this.#singlesOf(me.device())]);
      const singles = this.#singlesOf(me.device()).slice(0, PROTECTED_LIMITS.packagesPerDevice);
      const last = this.packages.get(me.device())?.filter(({ lastResort }) => lastResort) ?? [];
      this.packages.set(me.device(), [...singles, ...last]);
      if (isFirst && person !== undefined) {
        this.#tell(me.account, { type: 'chat_devices' });
        // Whoever came back alone: a linked device is brought in by the one that let it in, and whoever started
        // afresh begins the chats anew and waits for nobody.
        const { returned = null, startedBy } = person;
        const isReturned = returned?.device === me.device() && startedBy !== me.device();
        const isBack = isReturned && this.now - returned.at < 86_400;
        for (const chat of isBack ? this.chats.values() : []) {
          const isOpen = chat.kind === 'dm' && chat.people.has(me.account) && chat.asked === null;
          for (const other of isOpen ? chat.people.keys() : []) {
            if (other === me.account || this.#isBlocked(other, me.account)) continue;
            this.#tell(other, { type: 'chat_devices' });
          }
        }
      }
      return { left: singles.length };
    },
    'POST /chat-identities': (me, { body }) => ({
      lists: body.people
        .filter(({ account }) => this.people.has(account))
        .filter(
          ({ account }) =>
            !this.#isBlocked(account, me.account) || this.#isInOneChat(account, me.account),
        )
        .map(({ account, known, identity }) => {
          const { proofs = false, handles } = body;
          return this.#lists(account, known, identity, { proofs, handles });
        }),
    }),
    'GET /chat-log/state': (_me, { query }) => {
      const epoch = 'epoch' in query ? Number(query.epoch) : null;
      if (this.log?.isOn !== true) return refuse(503, 'unavailable');
      return this.log.state(epoch, this.now) ?? refuse(404, 'not_found');
    },
    'GET /chat-log/own': (me) => {
      if (this.log?.isOn !== true) return refuse(503, 'unavailable');
      const account = this.log.proof({ type: 'account', account: me.account }, this.now);
      if (account === null) return refuse(404, 'not_found');
      const handle = this.handles.get(me.account)?.toLowerCase();
      const ofHandle = handle === undefined ? null : { type: 'handle' as const, handle };
      return { account, handle: ofHandle === null ? null : this.log.proof(ofHandle, this.now) };
    },
    'POST /chat-packages': (me, { body }) => {
      this.#mustBeActive(me);
      if (!body.devices.every(({ account }) => this.#mayBeAdded(me, body.chat, account))) {
        return refuse(404, 'not_found');
      }
      const { chat, devices, request } = body;
      const named = [
        me.device(),
        request,
        chat,
        ...devices.map(({ device }) => device).sort(),
      ].join();
      const before = this.#claims.get(named);
      if (before !== undefined && this.now - before.at < 900) return before.answer;
      const packages = body.devices.flatMap(({ account, device }) => {
        const left = this.packages.get(device) ?? [];
        const taken = left.find(({ lastResort }) => !lastResort) ?? left[0];
        if (taken === undefined) return [];
        if (!taken.lastResort) left.splice(left.indexOf(taken), 1);
        return [{ account, device, package: taken.package }];
      });
      // Like the real one: without any keys it took nothing, counts apart, and is not kept under its id.
      if (packages.length === 0) {
        this.emptyKeyRequests.push(me.device());
        return { packages };
      }
      // For the same request it counts and takes nothing.
      this.keyRequests.push({ by: me.device(), request: request ?? null });
      if (request !== undefined) this.#claims.set(named, { at: this.now, answer: { packages } });
      return { packages };
    },
    'POST /protected-chats': (me, { body }) => {
      this.#mustBeActive(me);
      const { chat: id, kind, person, room, start } = body;
      if (person === me.account) refuse(422, 'cannot_message_self');
      if (person !== null && this.#isBlocked(person, me.account)) refuse(404, 'not_found');
      const same = this.chats.get(id);
      if (same !== undefined) {
        // The same start, whose answer was lost. A chat of somebody else is not named.
        const isOwn = same.fetched.has(me.device()) && !this.#isHidden(same, me);
        return isOwn ? this.#queue(same, me) : refuse(404, 'not_found');
      }
      if (start.text !== null) this.#checkId(start.text.message);
      if (start.period !== 1 || start.previousPlace !== null) refuse(409, 'period_over');
      this.#mustBeFirst(start);
      const known = [...this.chats.values()].find(
        ({ kind: one, people }) =>
          one === kind &&
          people.has(me.account) &&
          // There is one group of a person's own devices, as there is one chat of two people.
          (kind === 'own' || (kind === 'dm' && people.has(person ?? ''))),
      );
      if (known !== undefined && this.#hasDeclined(known, me.account)) {
        this.chats.delete(known.chat);
      } else if (known !== undefined) {
        if (known.asked === me.account) refuse(409, 'request_not_accepted');
        return this.#queue(known, me);
      }
      this.#version += 1;
      const all = person === null ? [me.account] : [me.account, person];
      const people = new Map(all.map((one) => [one, this.#version]));
      this.#mustStart({ kind, people }, me, start);
      const chat: Chat = {
        chat: id,
        kind,
        room,
        period: 0,
        nextPeriod: null,
        epoch: 0,
        envelopes: [],
        ended: 0,
        lostChanges: [],
        people,
        members: [],
        sendNumbers: new Map(),
        invitations: new Map(),
        fetched: new Map(),
        since: this.now,
        asked: person,
        declinedAt: null,
        read: new Map(),
        cleared: new Map(),
      };
      this.#hasTree(start.invitation);
      this.chats.set(id, chat);
      this.#begin(chat, me, start);
      return this.#queue(chat, me);
    },
    'GET /chat-queues': (me) => {
      this.#mustBeActive(me);
      const all = [...this.chats.values()].filter(
        (chat) => chat.people.has(me.account) && !this.#isHidden(chat, me),
      );
      const waiting = all.filter(({ asked }) => asked === me.account);
      const unnamed = waiting.slice(this.requestsNamed);
      return {
        queues: all.filter((one) => !unnamed.includes(one)).map((chat) => this.#queue(chat, me)),
        nextCursor: null,
        moreRequests: unnamed.length > 0,
      };
    },
    'GET /chat-queues/{id}/people': (me, { id, query }) => {
      const chat = this.#mine(me, id);
      if (this.#isHidden(chat, me)) return refuse(404, 'not_found');
      const lists = this.#versionOf(chat);
      if (Number(query['known'] ?? 0) === lists) return null;
      return {
        lists,
        people: [...chat.people.keys()].map((account) => ({
          account,
          role: 'member',
          identity: this.#lists(account, 0, null).identity || null,
          listNumber: this.people.get(account)?.entries.length ?? null,
          devices: chat.members.filter((one) => one.account === account).map((one) => one.device),
          absent: this.devicesOf(account).filter((device) => !this.packages.has(device)),
          ...(this.stopped.get(account) ?? { isClosed: false }),
        })),
      };
    },
    'POST /chat-queues/envelopes': (me, { body }) => {
      this.#mustBeActive(me);
      let left = this.answerSize;
      let more = false;
      const queues = body.queues.flatMap(({ chat: id, after }) => {
        const chat = this.chats.get(id);
        if (chat === undefined || !this.#mayRead(chat, me)) return [];
        const envelopes: EnvelopeAnswer[] = [];
        for (const one of chat.envelopes) {
          if (one.place <= after) continue;
          if (left === 0) {
            more = true;
            break;
          }
          left -= 1;
          const { place, period, epoch, kind, at } = one;
          const isGone = kind === 'text' && place <= (chat.cleared.get(me.account) ?? 0);
          const [message, bytes] = isGone ? [null, null] : [one.message, one.bytes];
          const createdAt = new Date(at * 1_000).toISOString();
          envelopes.push({ place, period, epoch, kind, message, bytes, createdAt });
        }
        const lostChange = chat.lostChanges.some((place) => place > after);
        return [{ chat: id, envelopes, head: this.#headOf(chat), ended: chat.ended, lostChange }];
      });
      return { queues, more };
    },
    'POST /chat-queues/{id}/texts': (me, { id, body }) => {
      this.#mustBeActive(me);
      const known = this.chats.get(id)?.envelopes.find(({ message }) => message === body.message);
      const createdAt = new Date(this.now * 1_000).toISOString();
      if (known !== undefined && this.#chat(id).fetched.has(me.device())) {
        return { place: known.place, createdAt };
      }
      this.#checkId(body.message);
      const chat = this.#mine(me, id);
      this.#mayWrite(chat, me, true);
      this.#check(chat, me, body);
      this.#mustBeWhole(chat);
      return { place: this.#text(chat, me, body), createdAt };
    },
    'POST /chat-queues/{id}/changes': (me, { id, body }) => {
      const chat = this.#mine(me, id);
      this.#mayWrite(chat, me, false);
      this.#check(chat, me, body);
      this.#mustFit(chat, me, body.invitation?.devices ?? [], body.removed);
      return { place: this.#change(chat, me, body) };
    },
    'POST /chat-queues/{id}/periods': (me, { id, body }) => {
      this.#mustBeActive(me);
      if (body.text !== null) this.#checkId(body.text.message);
      const chat = this.#mine(me, id);
      this.#mayWrite(chat, me, false);
      const lowest = chat.nextPeriod ?? chat.period + 1;
      if (body.period < lowest || body.period >= lowest + PERIODS_AHEAD) refuse(409, 'period_over');
      if (body.previousPlace !== this.#headOf(chat)) refuse(409, 'epoch_over');
      this.#mustBeFirst(body);
      this.#mustStart(chat, me, body);
      this.#begin(chat, me, body);
      return this.#queue(chat, me);
    },
    'GET /chat-queues/{id}/invitation': (me, { id, query }) => {
      const chat = this.#mine(me, id);
      const found = chat.invitations.get(me.device());
      if (found?.place !== Number(query['place']) || !this.#mayRead(chat, me)) {
        return refuse(404, 'not_found');
      }
      const { place, welcome, secrets, roster, tree } = found;
      return {
        place,
        welcome,
        secrets,
        roster,
        tree: tree.map((hash) => ({ hash, bytes: this.pieces.get(hash) ?? null, url: null })),
      };
    },
    'POST /chat-queues/{id}/invitation/taken': (me, { id, body }) => {
      this.#mustBeActive(me);
      const invitations = this.chats.get(id)?.invitations;
      if (invitations?.get(me.device())?.place === body.place) invitations.delete(me.device());
      return null;
    },
    'POST /chat-queues/fetched': (me, { body }) => {
      this.#mustBeActive(me);
      for (const { chat: id, place } of body.queues) {
        const chat = this.chats.get(id);
        const before = chat?.fetched.get(me.device());
        if (chat === undefined || before === undefined) continue;
        // Never back, and never beyond what there is.
        chat.fetched.set(me.device(), Math.max(before, Math.min(place, this.#headOf(chat))));
      }
      return null;
    },
    'POST /chat-queues/{id}/read': (me, { id, body }) => {
      this.#mustBeActive(me);
      const { message } = body;
      if (this.#ageOf(message) < -MESSAGE_ID_MAX_FUTURE_MINUTES * 60) {
        refuse(422, 'id_out_of_window');
      }
      const chat = this.#mine(me, id);
      const [other] = [...chat.people.keys()].filter((one) => one !== me.account);
      if (chat.kind !== 'dm' || other === undefined || this.#isHidden(chat, me)) {
        return refuse(404, 'not_found');
      }
      if (chat.asked !== null || message <= (chat.read.get(me.account) ?? '')) return null;
      chat.read.set(me.account, message);
      this.#tell(me.account, { type: 'chat_read', chat: id, message, isOwn: true });
      this.#tell(other, { type: 'chat_read', chat: id, message, isOwn: false });
      return null;
    },
    'POST /chat-queues/{id}/cleared': (me, { id, body }) => {
      const chat = this.#mine(me, id);
      if (chat.kind !== 'dm') return refuse(404, 'not_found');
      // A request is declined with it, also when nothing else of it moves.
      if (chat.asked === me.account) chat.declinedAt ??= this.now;
      const place = Math.min(body.place, this.#headOf(chat));
      if (place <= (chat.cleared.get(me.account) ?? 0)) return null;
      chat.cleared.set(me.account, place);
      this.#tell(me.account, { type: 'chat_cleared', chat: id, place });
      return null;
    },
    // The answer is the same whether there was anything.
    'POST /chat-queues/{id}/removals': (me, { id, body }) => {
      this.#mustBeActive(me);
      const chat = this.chats.get(id);
      const found = chat?.envelopes.find(({ message }) => message === body.message);
      const hash = kit().hashOf(bytesOf(body.token));
      if (found?.removeHash === hash && chat !== undefined && this.#mayRead(chat, me)) {
        found.bytes = null;
      }
      return null;
    },
    'GET /chat-copy': (me) => this.copies.routes.read(me.account, this.#readersOf(me, true)),
    'GET /chat-copy/keys': (me, { query }) =>
      this.#readOf(me, (reader) =>
        this.copies.routes.keys(me.account, reader, query['copy'] ?? '', Number(query['before'])),
      ),
    'GET /chat-copy/fronts': (me, { query }) =>
      this.#readOf(me, (reader) =>
        this.copies.routes.fronts(me.account, reader, query['copy'] ?? '', Number(query['before'])),
      ),
    'GET /chat-copy/pieces': (me, { query: { copy = '', before, limit } }) =>
      this.#readOf(me, (reader) =>
        this.copies.routes.pieces(me.account, reader, copy, Number(before), Number(limit ?? 100)),
      ),
    'POST /chat-copy': (me, { body }) => {
      this.#mustBeActive(me);
      if (!this.hasCopies) refuse(503, 'protected_paused');
      this.#mustWait(this.people.get(me.account)?.returned ?? null, me.device());
      this.copies.turn(me.account, me.device(), body);
      return null;
    },
    'POST /chat-copy/pieces': (me, { body }) => {
      this.#mustBeActive(me);
      if (!this.hasCopies) refuse(503, 'protected_paused');
      this.copies.routes.write(me.account, me.device(), body.pieces);
      return null;
    },
    'POST /protected-reports': (me, { body }) => {
      if (body.person === me.account) refuse(422, 'cannot_report_self');
      if (!this.#isInOneChat(me.account, body.person)) refuse(404, 'not_found');
      this.reports.set(body.id, body.person);
      return { received: true };
    },
    'GET /messages/{id}/state': (me, { id }) => {
      for (const { people, envelopes } of this.chats.values()) {
        const found = envelopes.find(({ message }) => message === id);
        if (people.has(me.account) && found !== undefined)
          return { stored: true, place: found.place };
      }
      return { stored: false, place: null };
    },
  };
}

export function routeOf({ method, path }: PostRequest): { route: ProtectedRoute; id: Uuid } {
  const id = /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(path)?.[0] ?? '';
  const route = `${method} ${id === '' ? path : path.replace(id, '{id}')}`;
  return { route: route as ProtectedRoute, id };
}

/**
 * The id of a message made at that moment, out of a random id: a version 7 one. A server takes none
 * whose time is far from its own, so that an id it has forgotten is never used a second time.
 */
export function messageIdAt(now: number, random: string): string {
  const time = Math.floor(now * 1_000)
    .toString(16)
    .padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`;
}
