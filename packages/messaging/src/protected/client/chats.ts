import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ContactView,
  LinkRequestView,
  PasskeySecret,
  ProtectedContent,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import type { Engine } from './engine.ts';
import type { GroupAct, GroupPeople, GroupView } from './group-views.ts';
import { isAlsoNamed, namesOf, noteNames } from './names.ts';
import type { NamesView } from './names.ts';
import { AskedError } from './one-of-many.ts';
import type { Engine as AskedEngine, OneOfMany } from './one-of-many.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError } from './post.ts';
import { StoreError } from './store.ts';
import type { ChatOnScreen, LineStand } from './rows.ts';
import { forgetSecret } from './touch.ts';
import type { PasskeyCheck } from './touch.ts';
import { listView, peopleOf, threadView } from './views.ts';
import type {
  ChatView,
  CopyView,
  DeviceView,
  NumbersView,
  PersonView,
  ThisDevice,
  ThreadView,
} from './views.ts';

/**
 * What an application asks of the protected chats. The same in the page that runs the engine and in the
 * others: every question and every answer is plain data. One that fails throws an `AskedError` with a
 * code: `offline`, `later`, `refused` with the server's code beside it, `full`, or one of the core's.
 */
export interface ProtectedChats {
  device: (ask: null) => Promise<ThisDevice>;
  /** Without chats of blocked people, newest first. */
  list: (ask: null) => Promise<ChatView[]>;
  // Whatever is said about a chat names it as the screen did (`ChatView.onScreen`). When the id leads to a
  // chat with somebody else by then, each of these fails with `wrong_person`: nothing was done, and no
  // line of it is given. The screen reads the list again.

  /** The newest page, or the one before a line. Null: this device has no such chat to show. */
  thread: (ask: {
    chat: ChatOnScreen;
    /** `stands` of the first line there is. */
    before: LineStand | null;
    limit: number;
  }) => Promise<ThreadView | null>;
  /** The chat with somebody, a new one if there is none. The server hears of it with the first text. */
  chatWith: (ask: { person: Uuid }) => Promise<ChatOnScreen>;

  /** Answered when it is on this device. The same id again changes nothing. */
  send: (ask: {
    chat: ChatOnScreen;
    message: Uuid;
    content: ProtectedContent;
    replyTo: Uuid | null;
  }) => Promise<null>;
  /** "Try again". */
  sendAgain: (ask: { message: Uuid }) => Promise<null>;
  /** "Discard". False: it may have been sent, and stays. */
  discard: (ask: { message: Uuid }) => Promise<boolean>;
  remove: (ask: { chat: ChatOnScreen; message: Uuid }) => Promise<null>;
  /** Seen up to a line. In a chat of two the other one learns of it, but not while it is a request. */
  markRead: (ask: { chat: ChatOnScreen; upTo: LineStand }) => Promise<null>;
  /**
   * "Delete conversation", of a chat of two: its texts and what was not sent yet go from every device of
   * this person. The other one keeps theirs and is not told. A new text brings the chat back, alone. A
   * request is declined by it. `upTo`: the newest line with a place that was on the screen (`stands`): what
   * came in behind it was seen by nobody, and stays.
   */
  deleteChat: (ask: { chat: ChatOnScreen; upTo?: LineStand | null }) => Promise<null>;

  /** Who is in the chat is looked at again once the server has answered: nobody else is accepted. */
  accept: (ask: { chat: ChatOnScreen }) => Promise<null>;
  block: (ask: { person: Uuid; isBlocked: boolean }) => Promise<null>;
  /**
   * This person was blocked or unblocked in another place of the application, and the server has taken it.
   * It is the newest word about them: an older one that still waits to be told is told no more. `pressed`:
   * what `beforeBlock` gave when the person pressed. What was said about them here since is newer.
   */
  heardBlock: (ask: { person: Uuid; isBlocked: boolean; pressed?: Uuid }) => Promise<null>;
  /** Asked at the press, before another place of the application tells the server of a block or its end. */
  beforeBlock: (ask: null) => Promise<Uuid>;
  /** Blocks as well. The id is made by the application: the same report twice is one. */
  report: (ask: { id: Uuid; person: Uuid }) => Promise<null>;
  /** Asked first of all, whenever the application is about to ask the server whom this person has blocked. */
  beforeBlocked: (ask: null) => Promise<Uuid>;
  /**
   * What the server has answered, with what `beforeBlocked` gave. Whoever was blocked or unblocked here
   * since then stays so. False: a later answer is there already, and nothing was taken.
   */
  setBlocked: (ask: { asked: Uuid; people: readonly Uuid[] }) => Promise<boolean>;

  /** What the server calls somebody, whenever a screen shows it. `PersonView.named` tells of a change. */
  sawNames: (ask: {
    people: readonly { account: Uuid; handle: string; name: string }[];
  }) => Promise<null>;
  /**
   * What the server calls the room of a private group, whenever it names it. A group is called what is signed in it,
   * and this is kept nowhere. It says that the room has taken a new name whose answer was lost.
   */
  sawGroup: (ask: { room: Uuid; name: string }) => Promise<null>;
  numbers: (ask: { person: Uuid }) => Promise<NumbersView>;
  /** "They match", with the `code` of the digits that were shown. Fails with `numbers_changed`. */
  match: (ask: { person: Uuid; code: string }) => Promise<PersonView>;
  scan: (ask: { person: Uuid; code: string }) => Promise<{ matches: boolean; person: PersonView }>;

  /**
   * "Start fresh", when `device` says that this one is new and there are others, or that the list of the
   * devices is forged. Every other device is disconnected by it; this one keeps what it has read. The server wants a sign-in
   * of the last minutes, and refuses with `recent_sign_in_required` otherwise.
   *
   * "Start private chats", where `device` says that there is no list (`hasNoList`): with `isFirst`. That one gives
   * nothing up, and fails with `begun_elsewhere` when another device has begun the list since: show `device` again.
   */
  startFresh: (ask: { isFirst: true } | null) => Promise<null>;

  /**
   * On a new device: the code to show, as a QR code alone. It lets this device read everything, so it is
   * never written down or sent. When it has run out, another one is asked for. `device` says how it goes:
   * `linking`, then `waiting`, then `active`.
   */
  showCode: (ask: null) => Promise<{ text: string; expiresAt: UnixSeconds }>;
  /** On a device in use: what the camera read. Fails with `link_expired`, `link_mismatch` or `malformed`. */
  readCode: (ask: { text: string }) => Promise<LinkRequestView>;
  /** "Connect", for the code that was read last, once the person has unlocked the device. */
  connect: (ask: { request: Uuid }) => Promise<null>;
  /** The person's own, in the order in which they came. */
  devices: (ask: null) => Promise<DeviceView[]>;
  /**
   * Not this one: that is signing out. Fails with `passkey_needed` while this one is new and the other was there
   * first: nothing waits for it then. The person touches a passkey (`checkPasskey`) and presses again. Fails with `change_refused` while this one is new itself. */
  removeDevice: (ask: { device: Uuid }) => Promise<null>;

  /**
   * Takes this one off the list, and everything of the chats with it. The other devices keep theirs. Answered once
   * nothing is left here; the page then closes the chats (news: `left`). Without a connection it waits, and goes by
   * itself. Fails with `copy_behind` when something of here is not in the copy yet: ask the person, and then with
   * `withoutCopy`. Whether another device or a passkey is there at all is for the page to look at before.
   */
  leave: (ask: { withoutCopy: boolean }) => Promise<null>;
  /**
   * "Cancel" after `leave`, also when that has failed: without it the wish stays, and goes on by itself. `isLeaving`
   * false: the wish is gone, and a `leave` that still waits fails with `stays`. True: the change may be at the
   * server already, and nobody can take it back. This one goes then (news: `left`).
   */
  stay: (ask: null) => Promise<{ isLeaving: boolean }>;

  // The sealed copy and its passkeys. `secret` is of a touch that the page has just proved to the server. It
  // crosses between the pages of this browser and is stored nowhere. Its bytes are overwritten as soon as
  // the core has them, also those of the one who asks: whoever asks again needs another touch. Each of these
  // fails with `passkey_cancelled` when two minutes were not enough, or the page that ran the chats has gone.

  copy: (ask: null) => Promise<CopyView>;
  /**
   * On a device without chats. Answered once the people and the chats are there; the texts follow, the newest
   * first. `gone`: the device whose place it takes. Without it nobody goes, or with a full list the one that
   * was away the longest. Fails with `archive_damaged` or `passkey_needed` for a passkey that opens nothing.
   */
  comeBack: (ask: {
    secret: PasskeySecret;
    gone: Uuid | null;
  }) => Promise<{ passkey: Uuid | null }>;
  /** Puts a passkey on the list and sees it open the copy. See `needsTouch` before it is made. */
  addPasskey: (ask: { secret: PasskeySecret }) => Promise<PasskeyCheck>;
  /**
   * Whether one of the list opens the copy. For two minutes this touch also stands beside one change that needs
   * it. `passkey` is null for one that is on no list any more: it can do nothing.
   */
  checkPasskey: (ask: { secret: PasskeySecret }) => Promise<PasskeyCheck>;
  /** Fails with `passkey_needed` like `removeDevice`. With the last one the copy goes. */
  removePasskey: (ask: { passkey: Uuid }) => Promise<null>;
  /** "Done", once the person has looked at their devices after a return. */
  settleReturn: (ask: null) => Promise<null>;
  /** "Try again": looks at the copy on the server anew. What came of it is in `copy`. */
  seeCopy: (ask: null) => Promise<null>;

  /**
   * When the application has opened or comes to the front again, when the network is back, and with each
   * new connection. What waits is tried then, whatever its pause was.
   */
  sync: (ask: null) => Promise<null>;
  /**
   * This chat is on the screen and the application in front. It is said when that begins, and every 30
   * seconds for as long as it is so. Frames may be lost: within that time a text that waits for
   * `no_protected_device` goes once the other person has a device, what came is shown, somebody who came back
   * with a passkey is let in, and so is whoever has said yes to a group. For a group its page counts as well as its
   * texts. It costs one request each time.
   */
  inFront: (ask: { chat: ChatOnScreen }) => Promise<null>;
  /** A frame of the server: a chat has something new. */
  heard: (ask: { chat: Uuid; head: number }) => Promise<null>;
  /** The frame `chat_read`. `isOwn`: another device of this person has shown it. */
  heardRead: (ask: { chat: Uuid; message: Uuid; isOwn: boolean }) => Promise<null>;
  /** The frame `chat_devices`. */
  heardDevices: (ask: null) => Promise<null>;

  // Private groups. The application talks to the room: make, invite, join, leave. The client talks to the
  // encrypted group, and brings in and takes out devices as the room says, within what was chosen here.

  /**
   * After the room was made, and whenever its owner opens a group whose `stand` is `notBegun`. `chosen`: whom
   * the person has picked with this very press. `people`: whom the room names as in it. The same room again
   * gives the same chat, as long as it waits to begin under the same name. Fails with `group_exists` when this device
   * has another group for that room, or one that is begun already: nothing was begun then, and nobody invited.
   */
  beginGroup: (ask: {
    room: Uuid;
    /** As the person has typed it, and the room took it. */
    name: string;
    chosen: readonly Uuid[];
    people: readonly Uuid[];
  }) => Promise<ChatOnScreen>;
  /**
   * Before the request to the room. It is on this device when this is answered, also without a connection. Fails
   * with `not_allowed` for what this person's role in the keys does not allow.
   */
  act: (ask: GroupAct) => Promise<{ act: Uuid }>;
  /**
   * After it. `isTaken` false: the server refused, and the choice counts no more. Where nobody knows, nothing is
   * said: the choice counts for a day.
   */
  acted: (ask: { act: Uuid; isTaken: boolean }) => Promise<null>;
  /**
   * Before the request to leave the room. Fails with `offline` when nobody was told, and with
   * `owner_must_transfer` for whoever leads.
   */
  leaveGroup: (ask: { chat: ChatOnScreen }) => Promise<null>;
  /**
   * `key` of the question that was on the screen. Fails with `question_changed` when another one is open by now:
   * nothing was answered. A yes can follow a no.
   */
  answerGroup: (ask: { chat: ChatOnScreen; key: string; isYes: boolean }) => Promise<null>;
  // These two ask the server nothing: a page may ask them as often as it is drawn.
  /** Whoever is in the group, for its page. Null: this device has no such chat. */
  peopleOfGroup: (ask: { chat: ChatOnScreen }) => Promise<GroupPeople | null>;
  /** The group of a room, for its page before the list has it. */
  groupOf: (ask: { room: Uuid; isOwner: boolean }) => Promise<GroupView>;
}
type Question = keyof ProtectedChats;

const personView = (
  { account, identityChangedAt, compared }: ContactView,
  named: NamesView | null,
  alsoNamed: boolean,
): PersonView => ({
  named,
  alsoNamed,
  account,
  changedAt: identityChangedAt,
  compared: compared === null ? null : { at: compared.at, stillTrue: compared.stillTrue },
});

/** The questions, answered by the engine itself. */
export function chatsOf(engine: Engine): ProtectedChats {
  const { core, kept } = engine;
  const personOf = async (account: Uuid): Promise<PersonView> =>
    personView(
      await core.lists.contact(account, engine.now()),
      await namesOf(kept, account),
      await isAlsoNamed(kept, account),
    );
  return {
    device: async () => ({
      account: core.device.account,
      ...engine.device,
      returned: await engine.places.returned(),
      round: engine.state,
    }),
    list: () => kept.look(() => listView(kept)),
    async thread({ chat, before, limit }) {
      if (before === null) engine.opened(engine.shownAs(chat));
      const view = await kept.look(() =>
        threadView(kept, { chat: engine.shownAs(chat), before, limit }),
      );
      if (view === null) return null;
      return { ...view, people: await Promise.all(peopleOf(view).map(personOf)) };
    },
    async chatWith({ person }) {
      return { kind: 'dm', chat: await engine.begin(person), person };
    },
    async send(ask) {
      await engine.send(ask);
      return null;
    },
    async sendAgain({ message }) {
      await engine.sendAgain(message);
      return null;
    },
    discard: ({ message }) => engine.discard(message),
    async remove({ chat, message }) {
      await engine.remove(chat, message);
      return null;
    },
    async markRead({ chat, upTo }) {
      await engine.markRead(chat, upTo);
      return null;
    },
    async deleteChat({ chat, upTo = null }) {
      await engine.deleteChat(chat, upTo);
      return null;
    },
    async accept({ chat }) {
      await engine.accept(chat);
      return null;
    },
    async block({ person, isBlocked }) {
      await engine.block(person, isBlocked);
      return null;
    },
    async report({ id, person }) {
      await engine.report(id, person);
      return null;
    },
    async heardBlock({ person, isBlocked, pressed }) {
      await engine.heardBlock(person, isBlocked, pressed);
      return null;
    },
    beforeBlock: () => Promise.resolve(engine.beforeBlock()),
    beforeBlocked: () => engine.beforeBlocked(),
    setBlocked: ({ asked, people }) => engine.setBlocked(asked, people),
    async numbers({ person }) {
      const { digits, code } = await core.numbers.make(person, engine.now());
      return { digits, code, person: await personOf(person) };
    },
    async match({ person, code }) {
      const { matches } = await engine.compare(person, code);
      if (!matches) throw new AskedError('numbers_changed');
      return personOf(person);
    },
    async scan({ person, code }) {
      const { matches } = await engine.compare(person, code);
      return { matches, person: await personOf(person) };
    },
    async startFresh(ask) {
      await engine.startFresh(ask?.isFirst === true);
      return null;
    },
    showCode: () => engine.showCode(),
    readCode: ({ text }) => engine.readCode(text),
    async connect({ request }) {
      await engine.connect(request);
      return null;
    },
    async devices() {
      const { list, lastSeen, names, leaving } = await engine.places.devices();
      return (list?.devices ?? []).map(({ device, deviceClass, since, isNew, addedBy }) => ({
        addedBy,
        device,
        deviceClass,
        name: names.get(device) ?? null,
        isThis: device === core.device.device,
        since,
        lastSeenOn: lastSeen.find((one) => one.device === device)?.on ?? null,
        isNew,
        isLeaving: leaving.includes(device),
      }));
    },
    async removeDevice({ device }) {
      await engine.places.removeDevice(device);
      return null;
    },
    async leave({ withoutCopy }) {
      await engine.places.leave(withoutCopy);
      return null;
    },
    stay: async () => ({ isLeaving: await engine.places.stay() }),
    async copy() {
      const {
        recovery,
        isFilling,
        isEmpty,
        isComing,
        isBehind,
        isDamaged,
        isFull,
        closed,
        ...rest
      } = await engine.places.copy();
      // Another word says so already, or there is none that anything could go into.
      const mayWait =
        !isFull && !['off', 'only_this_device', 'unfinished'].includes(recovery.state);
      const since = mayWait ? rest.waitsSince : null;
      const isLong = since !== null && engine.now() - since >= CLIENT_PACE.copyWaitsSeconds;
      const leaving = await engine.places.leavingPasskey();
      const own = (await core.lists.own(engine.now()))?.devices ?? [];
      const self = own.find(({ device }) => device === core.device.device);
      return {
        // "Ready" is said of all that is here, and not of a part.
        state:
          (isFilling || isLong || isEmpty) && recovery.state === 'ready' ? 'stale' : recovery.state,
        passkeys: recovery.passkeys.map((one) => ({ ...one, isLeaving: one.device === leaving })),
        needsTouch: self?.isNew === true && self.addedBy !== self.device,
        ...{ isComing, isBehind, isDamaged, isFull, closed, waitsSince: isLong ? since : null },
      };
    },
    comeBack: async ({ secret, gone }) => ({ passkey: await engine.places.comeBack(secret, gone) }),
    addPasskey: ({ secret }) => engine.places.addPasskey(secret),
    checkPasskey: ({ secret }) => engine.places.checkPasskey(secret),
    async removePasskey({ passkey }) {
      await engine.places.removePasskey(passkey);
      return null;
    },
    async settleReturn() {
      await engine.places.settleReturn();
      return null;
    },
    async seeCopy() {
      await engine.places.seeCopy();
      return null;
    },
    async sync() {
      await engine.look();
      return null;
    },
    async inFront({ chat }) {
      await engine.inFront(engine.shownAs(chat));
      return null;
    },
    heard({ chat, head }) {
      engine.heard(chat, head);
      return Promise.resolve(null);
    },
    async heardRead({ chat, message, isOwn }) {
      await engine.heardRead(chat, message, isOwn);
      return null;
    },
    async heardDevices() {
      await engine.heardDevices();
      return null;
    },
    beginGroup: (ask) => engine.groups.begin(ask),
    act: (ask) => engine.groups.act(ask),
    async acted(ask) {
      await engine.groups.acted(ask);
      return null;
    },
    async leaveGroup({ chat }) {
      await engine.groups.leave(chat);
      return null;
    },
    async answerGroup(ask) {
      await engine.groups.answer(ask);
      return null;
    },
    peopleOfGroup: ({ chat }) => engine.groups.people(chat),
    groupOf: (ask) => Promise.resolve(engine.groups.view(ask)),
    async sawGroup(ask) {
      await engine.groups.called(ask);
      return null;
    },
    async sawNames({ people }) {
      await kept.move((move) => noteNames(move, people, engine.now()));
      return null;
    },
  };
}

const askedError = (error: unknown): unknown => {
  if (error instanceof ProtectedError || error instanceof StoreError) {
    return new AskedError(error.code);
  }
  if (!(error instanceof PostError)) return error;
  return new AskedError(error.code === 'no_answer' ? 'offline' : error.code, error.reason);
};

/** For `oneOfMany`: the engine of this page, asked by every page. */
export function askedEngine(engine: Engine): AskedEngine {
  const chats = chatsOf(engine);
  return {
    async answer(name, input) {
      if (!Object.hasOwn(chats, name)) throw new AskedError('unknown_question');
      const question = chats[name as Question] as (ask: unknown) => Promise<unknown>;
      try {
        return await question(input);
      } catch (error) {
        const isBroken = error instanceof ProtectedError && error.code === 'internal';
        if (isBroken) void engine.kept.mendIfBroken();
        throw askedError(error);
      }
    },
    close: () => engine.close(),
  };
}

const QUESTIONS = {
  device: true,
  list: true,
  thread: true,
  chatWith: true,
  send: true,
  sendAgain: true,
  discard: true,
  remove: true,
  markRead: true,
  deleteChat: true,
  accept: true,
  block: true,
  heardBlock: true,
  beforeBlock: true,
  report: true,
  beforeBlocked: true,
  setBlocked: true,
  numbers: true,
  match: true,
  scan: true,
  startFresh: true,
  showCode: true,
  readCode: true,
  connect: true,
  devices: true,
  removeDevice: true,
  leave: true,
  stay: true,
  copy: true,
  comeBack: true,
  addPasskey: true,
  checkPasskey: true,
  removePasskey: true,
  settleReturn: true,
  seeCopy: true,
  sync: true,
  inFront: true,
  heard: true,
  heardRead: true,
  heardDevices: true,
  beginGroup: true,
  act: true,
  acted: true,
  leaveGroup: true,
  answerGroup: true,
  peopleOfGroup: true,
  groupOf: true,
  sawGroup: true,
  sawNames: true,
} as const satisfies Record<Question, true>;

/** The questions, asked of whichever page runs the engine. */
export function chatsThrough(pages: Pick<OneOfMany, 'ask'>): ProtectedChats {
  const ask =
    (name: string) =>
    (input: unknown): Promise<unknown> => {
      const secret = (input as { secret?: PasskeySecret } | null)?.secret;
      if (secret === undefined) return pages.ask(name, input);
      return pages.ask(name, input, {
        forSeconds: PROTECTED_LIMITS.passkeyHeldSeconds,
        code: 'passkey_cancelled',
        forget: () => {
          forgetSecret(secret);
        },
      });
    };
  return Object.fromEntries(
    Object.keys(QUESTIONS).map((name) => [name, ask(name)]),
  ) as unknown as ProtectedChats;
}
