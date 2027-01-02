import { PROTECTED_LIMITS } from '../types.ts';
import type {
  ChatKind,
  ChatState,
  DeviceClass,
  DeviceState,
  HeldReason,
  IncomingState,
  OutgoingState,
  ProtectedContent,
  UnixSeconds,
  Uuid,
  RecoveryState,
} from '../types.ts';
import { isShown } from './content.ts';
import type { Kept } from './kept.ts';
import type { NamesView } from './names.ts';
import type {
  ChatOnScreen,
  ChatRow,
  Line,
  LineStand,
  OutgoingRow,
  TextRow,
  WaitReason,
} from './rows.ts';
import type { Why } from './rests.ts';
import {
  hasMark,
  isAsked,
  isDeclined,
  isOnScreen,
  keyOfText,
  onScreen,
  restsForAnswer,
  keyOfAgain,
} from './rows.ts';

// What a screen draws of the protected chats: plain data, times in seconds, no key and no handle of the
// core. Words, names and pictures of people are the application's.

export type ThisDevice = {
  account: Uuid;
  state: DeviceState;
  /** The account has devices, and this one is none of them: it can be added. */
  hasOthers: boolean;
  /**
   * The server says that this account has no devices yet, and nobody can check that. With `startFresh` this one
   * begins the list. Whoever has used private chats before has a passkey or another device, and not that.
   */
  hasNoList: boolean;
  /**
   * One of the account's devices is a phone, which can read the code of this one. The server says so and
   * nobody has checked it: it only decides which page is shown. Nothing is sent, opened or trusted
   * because of it.
   */
  hasReader: boolean;
  /** The account has a passkey for recovery. The same holds for it. Null: the server did not say. */
  hasPasskey: boolean | null;
  /** Entries of the own list, of which there is an end: `PROTECTED_LIMITS.listEntries`. */
  listEntries: number;
  /**
   * Something comes from more than a day ahead by the clock of this device or of the server: "The time on
   * this device may be wrong." It accuses nobody, and what waits for it goes on once the time is right.
   */
  isClockWrong: boolean;
  /**
   * The list of this account's devices exists in two versions, both signed by a device of it. Whoever has
   * seen both writes to this person no more. It proves two histories and no thief, so it accuses nobody.
   * Reading and writing go on; no device is connected and no recovery is set up. `startFresh` ends it, on
   * this device as well: every other one is disconnected, and people see that the devices have changed.
   */
  isListForged: boolean;
  /**
   * When the server named other devices for this account, all under other keys, or took that back. In the
   * state `active` it says: "For a time other devices were named for your account." Other people saw a
   * change of keys as well. A fresh start of this device does not set it. Null: it never happened.
   */
  listChangedAt: UnixSeconds | null;
  /**
   * Somebody came back with a passkey: until then only that device changes the list. What this person has pressed
   * here waits, and goes by itself. Null: nothing waits for it.
   */
  changesFrom: UnixSeconds | null;
  /** The same for "Start fresh" on this device. */
  freshFrom: UnixSeconds | null;
  /** The time for that is over, and the server wants a new sign-in: then `startFresh` once more. */
  wantsSignIn: boolean;
  /** Somebody answered the code of this device, and it did not fit: nothing was connected. */
  hasCodeFailed: boolean;
  /**
   * This device came back with a passkey, and nobody has said "Done" since (`settleReturn`): "Are these still
   * yours?" Until then it alone changes the list. `passkey`: the one it came back with.
   */
  returned: { until: UnixSeconds; passkey: Uuid | null } | null;
  /**
   * What the log of keys says of this account. `not_there_yet`: for days it does not have the newest device.
   * `foreign_entry`: it has one that no device of this list made. No screen says either yet. Null: not known.
   */
  ownInLog: 'fine' | 'not_there_yet' | 'foreign_entry' | null;
  /**
   * This device began the private chats of the account because the server knew no devices of it, and the log of keys
   * knows older ones: they were there. Said like a fresh start. When that was found. Null: not so, or not known.
   */
  hadListAt: UnixSeconds | null;
  /** How the last round with the server ended. */
  round: 'ready' | 'offline' | 'full' | 'locked' | 'device' | 'failed';
};

/** One of the person's own devices. */
export type DeviceView = {
  device: Uuid;
  deviceClass: DeviceClass;
  /** Null until it has said what it is called. */
  name: string | null;
  isThis: boolean;
  since: UnixSeconds;
  /** A day, or null when it is not known. */
  lastSeenOn: string | null;
  /** In its first days it cannot remove the ones before it. */
  isNew: boolean;
  /** The person takes it off here, and the server has not taken that yet: "Being removed". */
  isLeaving: boolean;
  /** Who put it on the list: itself, another device, or the passkey it came back with. */
  addedBy: Uuid;
};

/** The sealed copy of the chats on the server, and the passkeys that open it. */
export type CopyView = {
  state: RecoveryState;
  /** Those on the list. */
  passkeys: readonly {
    device: Uuid;
    since: UnixSeconds;
    /** The device that added it. */
    addedBy: Uuid;
    /** False: nobody has seen it open the copy. `checkPasskey` says whether it does. */
    isChecked: boolean;
    /** The person takes it off here, and the server has not taken that yet. */
    isLeaving: boolean;
  }[];
  /**
   * This device is new, and another one was there first: adding a passkey wants the touch of one on the list
   * (`checkPasskey`) before. Without one on the list it can wait or be done on the older device.
   */
  needsTouch: boolean;
  /** Texts of before are still on their way from the copy to this device. */
  isComing: boolean;
  /** The newest texts may be missing in it. */
  isBehind: boolean;
  isDamaged: boolean;
  /** It has no more room: what is written now is not in it. */
  isFull: boolean;
  /** Parts that do not open here. They are tried again with every new key. */
  closed: number;
  /**
   * For more than a day something of this device has not got into it, since then. The device keeps trying by itself,
   * so nothing is said before (null), nor when `isFull` says why.
   */
  waitsSince: UnixSeconds | null;
};

export type ChatView = {
  chat: Uuid;
  /** What every call about this chat is given, as it was drawn when the person pressed. */
  onScreen: ChatOnScreen;
  kind: Exclude<ChatKind, 'own'>;
  conversation: Uuid | null;
  room: Uuid | null;
  /**
   * The other one of two people: as the encrypted group says it, and before this device is in the group
   * the one the next text would be encrypted for. A screen shows this person's name, whatever the server
   * says of `conversation`.
   */
  other: Uuid | null;
  people: readonly Uuid[];
  state: ChatState;
  /**
   * "This chat could not be opened": the server fails on it, refuses it, or says of it what makes no sense.
   * It is tried again by itself, more and more seldom, and holds up no other. What was read before stays.
   * A request can be declined or blocked. In any other chat it says "New messages can't be opened right
   * now", and "Delete" is not the advice.
   */
  isNotOpened: boolean;
  /**
   * Texts wait because the list of somebody's devices cannot be confirmed: it went back, or could not be
   * had. `clock_wrong`: this device's own clock looks wrong, and setting it right ends it. They go by
   * themselves once it is. When it stays for an hour with a connection, asking that person in person is
   * the advice. Null: nothing of that kind.
   */
  unconfirmed: {
    reason: 'lists_missing' | 'clock_wrong';
    account: Uuid | null;
    since: UnixSeconds;
  } | null;
  waitsFor: readonly { reason: HeldReason; account: Uuid | null }[];
  /** This application cannot read what others send there. */
  isTooOld: boolean;
  /**
   * Somebody unknown writes for the first time: Accept, Block or Report. Once this device is in the chat
   * only this person's yes ends it, whatever the server says. "Delete" is offered under a request alone:
   * in a chat that is known it would take the history along, and every line that warns.
   */
  isRequest: boolean;
  /** "This request has ended." It can still be accepted: the next text begins another chat. */
  hasEnded: boolean;
  name: string | null;
  /** The newest text, also one that has not left yet. */
  last: {
    message: Uuid;
    from: Uuid;
    isOwn: boolean;
    time: UnixSeconds;
    /** Null when it was removed, or is hidden. */
    content: ProtectedContent | null;
    state: OutgoingState | null;
  } | null;
  unread: number;
  readPlace: number;
  /**
   * Somebody had read these texts in another order than they stand here: the server gave two people two
   * orders. One line for the whole chat. Texts that were only on their way at the same time do not do it.
   */
  orderDiffers: boolean;
};

export type LineView = {
  key: string;
  /** Rises from line to line of one answer. */
  order: number;
  /** Where it stands: for `markRead`, and for the page before this one, with its first line. */
  stands: LineStand;
} & (
  | {
      type: 'text';
      message: Uuid;
      from: Uuid;
      isOwn: boolean;
      time: UnixSeconds;
      /** Null until the server has it. */
      place: number | null;
      /** Null when it was removed, or is hidden. */
      content: ProtectedContent | null;
      replyTo: {
        message: Uuid;
        from: Uuid | null;
        content: ProtectedContent | null;
      } | null;
      state: OutgoingState | Extract<IncomingState, 'read' | 'blocked' | 'removed'>;
      /**
       * Only with `sent`: "May not have been read", with "Send again" (`sendAgain`). It was written for keys
       * that were not that person's, or are not any more, the chat began anew before they answered, or the
       * server took it and it never came in the queue.
       */
      mayBeUnread: boolean;
      /**
       * Only with `sent`: the server had lost its chat, and it went once more by itself. The other one may
       * have read it before what stands above it here.
       */
      wentAgain: boolean;
      /**
       * Of an own text in a chat of two: the other one has read as far as this one. False while it is a
       * request, and beside `mayBeUnread`: how far somebody has read says nothing of a text they never had.
       */
      isSeen: boolean;
      waitsFor: WaitReason | null;
      /** The server's code, when it was refused. */
      refusal: string | null;
      /** Its author took it away, and that has not reached the server yet, or was refused. */
      removal: 'waiting' | 'refused' | null;
    }
  /** Stands in place of a message. */
  | { type: 'unreadable'; at: UnixSeconds }
  | { type: 'restarted'; at: UnixSeconds }
  /** Somebody has another identity from here on. The place counts, not the time. */
  | { type: 'new_keys'; at: UnixSeconds; by: Uuid }
  /**
   * Stands under the first text of somebody this person had no chat with: the device it came from is not
   * connected to their account any more. The text can be read all the same.
   */
  | { type: 'former_device'; at: UnixSeconds; by: Uuid }
  /**
   * This person has written from a device this one does not take: it stands on an older list than the one
   * known here. What was written there is not shown. Comparing the numbers, or asking them, tells more.
   */
  | { type: 'set_aside'; at: UnixSeconds; by: Uuid }
  | { type: 'missing'; from: UnixSeconds; to: UnixSeconds }
  | { type: 'people'; at: UnixSeconds; by: Uuid; came: readonly Uuid[]; left: readonly Uuid[] }
  | { type: 'named'; at: UnixSeconds; by: Uuid; name: string }
  | { type: 'left'; at: UnixSeconds; by: Uuid }
);

/** What a chat shows of somebody's devices. */
export type PersonView = {
  account: Uuid;
  /** Somebody has another identity since then: one quiet line. */
  changedAt: UnixSeconds | null;
  compared: { at: UnixSeconds; stillTrue: boolean } | null;
  /**
   * Another account is known here under the same handle: one quiet line, in the chat of either. False as
   * well while `sawNames` has not told enough.
   */
  alsoNamed: boolean;
  /** What `sawNames` was told. Null: nothing yet. */
  named: NamesView | null;
  /**
   * The log of keys was asked about this person's devices and has not confirmed them: "Not confirmed yet", in the
   * details of a chat and nowhere else. False while the application carries no keys of the log.
   */
  isUnproved: boolean;
};

export type ThreadView = {
  chat: ChatView;
  /** Oldest first. */
  lines: readonly LineView[];
  hasBefore: boolean;
  people: readonly PersonView[];
};

export type NumbersView = {
  /** The half of the smaller account id first. */
  digits: readonly string[];
  /** For a QR code. */
  code: string;
  person: PersonView;
};

function unconfirmedOf(why: Why | null): ChatView['unconfirmed'] {
  if (why === null) return null;
  const { reason, account, since } = why;
  return reason === 'lists_missing' || reason === 'clock_wrong' ? { reason, account, since } : null;
}
/** What stands still for a reason of its own, in the words of the core. */
function standingOf(
  { status, trouble, isNew, outside, isOver, isGone = false }: ChatRow,
  asks: boolean,
  { other, why, isWaiting }: { other: Uuid | null; why: Why | null; isWaiting: boolean },
): Pick<ChatView, 'state' | 'waitsFor'> {
  // It can be written to: the next text begins another one.
  if (isOver && asks) return { state: 'request', waitsFor: [] };
  if (isOver) return { state: 'active', waitsFor: [] };
  if (trouble === 'not_in') return { state: 'out', waitsFor: [] };
  if (trouble === 'stopped') {
    return { state: 'held', waitsFor: [{ reason: 'fraud', account: null }] };
  }
  const differs = { state: 'held', waitsFor: [{ reason: 'log_differs', account: other }] } as const;
  if (trouble === 'other_log') return differs;
  // The first text of a chat waits for the same.
  if (status === null && why?.reason === 'log_differs') return differs;
  if (status === null) {
    // Not in it yet, but it can be written to: the first text brings the keys.
    const isOpen = isNew || outside !== null;
    return { state: asks ? 'request' : isOpen ? 'active' : 'starting', waitsFor: [] };
  }
  if (asks) return { state: 'request', waitsFor: [] };
  // It is the server alone that calls the account closed. A text that waits is not left without a word.
  const isHidden = isGone && !isWaiting;
  const waitsFor = status.waitsFor.filter(({ reason }) => !isHidden || reason !== 'log_differs');
  const isOnlyGone = waitsFor.length === 0 && status.waitsFor.length > 0;
  return { state: isOnlyGone ? 'active' : status.state, waitsFor };
}

/** A text on its way. Whatever holds it up, it waits, until the person is asked. */
function onItsWay({ state, waitsFor }: OutgoingRow): OutgoingState {
  return waitsFor !== null && (state === 'not_sent' || state === 'sending') ? 'waiting' : state;
}
const isText = ({ content, isDropped }: OutgoingRow): boolean => !isDropped && isShown(content);
/** One that goes once more by itself is no news: its line stands where it stood. */
const isOfThen = ({ content }: OutgoingRow): boolean =>
  content.t === 'text' && content.writtenAt !== undefined;
const isBubble = (row: OutgoingRow): boolean => isText(row) && !isOfThen(row);
/** Something the person wrote waits here, and not only what the device sends by itself. */
export const hasTextWaiting = async (kept: Kept, row: ChatRow): Promise<boolean> =>
  row.hasOutgoing && (await kept.waiting(row.chat)).some(isText);

/** Null for what is in no list: the own group, a chat without a word, and one with a blocked person. */
export async function chatView(kept: Kept, row: ChatRow): Promise<ChatView | null> {
  const { chat, kind, conversation, room, people, name, unread, readPlace } = row;
  const { account } = kept.core.device;
  if (kind === 'own') return null;
  const other = kind === 'dm' ? (people.find((one) => one !== account) ?? null) : null;
  if (other !== null && kept.blocked.has(other)) return null;
  // Nobody has said yet who is in it.
  if (kind === 'dm' && other === null && row.status === null) return null;
  const waiting = row.hasOutgoing ? (await kept.waiting(chat)).findLast(isBubble) : undefined;
  let last: ChatView['last'] = null;
  if (waiting !== undefined) {
    const { message, time, content } = waiting;
    last = { message, from: account, isOwn: true, time, content, state: onItsWay(waiting) };
  } else if (row.last !== null) {
    const { message, from, time, content } = row.last;
    const isOwn = from === account;
    last = {
      message,
      from,
      isOwn,
      time,
      content: kept.blocked.has(from) ? null : content,
      state: isOwn ? 'sent' : null,
    };
  }
  const asks = isAsked(row) && !isDeclined(row);
  return {
    chat,
    onScreen: onScreen(row, account),
    kind,
    conversation,
    room,
    other,
    people,
    ...standingOf(row, asks, {
      other,
      why: kept.whyOf(chat),
      isWaiting: await hasTextWaiting(kept, row),
    }),
    isNotOpened: !row.isOver && row.trouble === null && kept.isNotOpened(chat),
    unconfirmed: waiting === undefined ? null : unconfirmedOf(kept.whyOf(chat)),
    isTooOld: row.trouble === 'update',
    isRequest: asks,
    hasEnded: asks && row.isOver,
    name,
    last,
    unread,
    readPlace,
    orderDiffers: row.orderDiffersAt !== null,
  };
}

/** Newest first. A chat somebody has begun and not written in is not among them, nor a deleted one. */
export async function listView(kept: Kept): Promise<ChatView[]> {
  const rows = [...kept.chats.values()].filter(
    ({
      chat,
      status,
      trouble,
      last,
      hasOutgoing,
      outside,
      isCleared,
      isOver,
      previous,
      notJoined,
    }) =>
      !isCleared &&
      (notJoined === null || status !== null || hasOutgoing) &&
      previous === null &&
      (status !== null ||
        outside !== null ||
        trouble !== null ||
        last !== null ||
        hasOutgoing ||
        (kept.isNotOpened(chat) && !isOver)),
  );
  const chats = await Promise.all(rows.map((row) => chatView(kept, row)));
  return chats
    .filter((chat) => chat !== null)
    .sort((a, b) => (b.last?.time ?? 0) - (a.last?.time ?? 0) || (a.chat < b.chat ? -1 : 1));
}

export async function threadView(
  kept: Kept,
  { chat, before, limit }: { chat: Uuid; before: LineStand | null; limit: number },
): Promise<Omit<ThreadView, 'people'> | null> {
  const row = kept.chats.get(chat);
  const view = row === undefined ? null : await chatView(kept, row);
  if (view === null) return null;
  const order = before === null ? null : kept.orderIn(chat, before);
  // Counted in a chat that is none of these two any more: there is no page before it here.
  if (before !== null && order === null) return { chat: view, lines: [], hasBefore: false };
  const read = await kept.lines(chat, {
    ...(order === null ? {} : { before: order }),
    limit: limit + 1,
    isNewestFirst: true,
  });
  const hasBefore = read.length > limit;
  const rows = read.slice(0, limit).reverse();
  const outgoing = row?.hasOutgoing === true ? await kept.waiting(chat) : [];
  const page = new Map(
    rows.flatMap(({ line }) =>
      line.type === 'text' ? [[line.message, line] as [Uuid, TextRow]] : [],
    ),
  );
  const seen = view.isRequest || row === undefined ? null : await seenUpTo(kept, row);
  const lines: LineView[] = [];
  for (const { order, line } of rows) {
    if (line.type === 'text' && !isOnScreen(line)) continue;
    lines.push(
      line.type === 'text'
        ? await textView(kept, order, line, outgoing, page, seen)
        : noteView(kept, order, line),
    );
  }
  return { chat: view, lines, hasBefore };
}
/** Of whom a screen of a chat tells something. */
export function peopleOf({ chat, lines }: Pick<ThreadView, 'chat' | 'lines'>): Uuid[] {
  if (chat.other !== null) return [chat.other];
  return [
    ...new Set(lines.flatMap((line) => (line.type === 'text' && !line.isOwn ? [line.from] : []))),
  ];
}

function noteView(kept: Kept, order: number, note: Exclude<Line, TextRow>): LineView {
  const { at } = note;
  const base = {
    key: `${note.type}/${String(order)}`,
    order,
    stands: { chat: note.chat, order },
  };
  switch (note.type) {
    case 'unreadable':
    case 'restarted':
      return { ...base, type: note.type, at };
    case 'missing':
      return { ...base, type: 'missing', from: note.since ?? at, to: at };
    case 'people':
      return { ...base, type: 'people', at, by: note.by, came: note.came, left: note.left };
    case 'named':
      // What a blocked person writes stays from sight, a name as well.
      return {
        ...base,
        type: 'named',
        at,
        by: note.by,
        name: kept.blocked.has(note.by) ? '' : note.name,
      };
    case 'new_keys':
    case 'former_device':
    case 'set_aside':
    case 'left':
      return { ...base, type: note.type, at, by: note.by };
  }
}

/** Where the last text stands that the other one of two has read, in this chat. */
async function seenUpTo(kept: Kept, { chat, otherRead }: ChatRow): Promise<number | null> {
  const read = otherRead === null ? null : ((await kept.get('texts', otherRead)) as Line | null);
  return read?.chat === chat ? read.place : null;
}
/** The text that is shown for one that was sent more than once. */
async function shownFor(kept: Kept, chat: Uuid, text: TextRow): Promise<TextRow> {
  const by = text.from.account;
  const textOf = async (message: Uuid): Promise<TextRow | null> => {
    for (const key of [message, keyOfText(chat, by, message)]) {
      const one = (await kept.get('texts', key)) as TextRow | null;
      if (one?.chat === chat && one.from.account === by) return one;
    }
    return null;
  };
  let shown = text;
  for (let steps = 0; steps < PROTECTED_LIMITS.textsBefore && !isOnScreen(shown); steps += 1) {
    const before = shown.content?.t === 'text' ? (shown.content.again ?? []) : [];
    const ids = shown.sentAgainAs === undefined ? before.map(({ message }) => message) : [];
    const all = await Promise.all(
      [...ids, ...(shown.sentAgainAs === undefined ? [] : [shown.sentAgainAs])].map(textOf),
    );
    const next =
      all.find((one) => one !== null && isOnScreen(one)) ?? all.find((one) => one !== null);
    if (next == null) break;
    shown = next;
  }
  return isOnScreen(shown) ? shown : text;
}
/** The text that is answered, by its id and its mark. Null when it is not here. */
async function answeredBy(
  kept: Kept,
  { chat, replyMark }: TextRow,
  message: Uuid,
  page: ReadonlyMap<Uuid, TextRow>,
): Promise<TextRow | null> {
  const { kind = 'group', people = [] } = kept.chats.get(chat) ?? {};
  const isIt = (text: TextRow | null): text is TextRow =>
    text?.chat === chat && (replyMark === undefined || hasMark(text, replyMark, kind));
  const near = page.get(message) ?? null;
  if (isIt(near)) return shownFor(kept, chat, near);
  for (const key of [message, ...people.map((one) => keyOfText(chat, one, message))]) {
    const text = (await kept.get('texts', key)) as TextRow | null;
    if (isIt(text)) return shownFor(kept, chat, text);
  }
  // The one that is meant never came here, and its author has sent it once more.
  for (const one of people) {
    const second = (await kept.get('notes', keyOfAgain(one, message))) as Uuid | null;
    if (second === null) continue;
    for (const key of [second, keyOfText(chat, one, second)]) {
      const text = (await kept.get('texts', key)) as TextRow | null;
      if (text?.chat !== chat || text.from.account !== one || text.content?.t !== 'text') continue;
      const names = text.content.again?.find((before) => before.message === message);
      const isNamed = replyMark == null || names?.mark === replyMark;
      if (names !== undefined && isNamed) return shownFor(kept, chat, text);
    }
  }
  return null;
}
async function textView(
  kept: Kept,
  order: number,
  row: TextRow,
  outgoing: readonly OutgoingRow[],
  page: ReadonlyMap<Uuid, TextRow>,
  seen: number | null,
): Promise<LineView> {
  const { key, chat, message, time, place, content } = row;
  const from = row.from.account;
  const isOwn = from === kept.core.device.account;
  const isHidden = kept.blocked.has(from);
  // Of one that goes once more by itself nobody is told: as before, the server has the one from then.
  const isThen = row.standsAt !== undefined || row.goesTo !== undefined;
  const waiting =
    place === null && !isThen ? outgoing.find((one) => one.message === message) : undefined;
  const isOver = kept.chats.get(chat)?.isOver === true;
  const isGivenUp = (word: OutgoingRow): boolean =>
    word.state === 'refused' && (isOver || !restsForAnswer(word));
  const removing = isOwn
    ? outgoing.find(({ content: word }) => word.t === 'remove' && word.message === message)
    : undefined;
  let state: Extract<LineView, { type: 'text' }>['state'] = isOwn ? 'sent' : 'read';
  if (content === null) state = 'removed';
  else if (isHidden) state = 'blocked';
  else if (waiting !== undefined) state = onItsWay(waiting);
  const mayBeUnread =
    state === 'sent' &&
    row.isUnsure != null &&
    // While the queue is still being read, its place may come.
    (row.isUnsure !== 'place' || (kept.chats.get(chat)?.status?.place ?? 0) > order);
  let replyTo: Extract<LineView, { type: 'text' }>['replyTo'] = null;
  if (row.replyTo !== null && !isHidden) {
    const answered = await answeredBy(kept, row, row.replyTo, page);
    const by = answered?.from.account ?? null;
    replyTo = {
      message: answered?.message ?? row.replyTo,
      from: by,
      content: by !== null && kept.blocked.has(by) ? null : (answered?.content ?? null),
    };
  }
  return {
    key,
    order,
    stands: { chat, order },
    type: 'text',
    message,
    from,
    isOwn,
    time,
    place,
    content: isHidden ? null : content,
    replyTo,
    state,
    mayBeUnread,
    wentAgain: state === 'sent' && row.wentAgain === true,
    isSeen:
      state === 'sent' &&
      !mayBeUnread &&
      row.goesTo === undefined &&
      place !== null &&
      seen !== null &&
      place <= seen,
    waitsFor: waiting?.waitsFor?.reason ?? null,
    refusal: waiting?.refusal ?? null,
    removal: removing === undefined ? null : isGivenUp(removing) ? 'refused' : 'waiting',
  };
}
