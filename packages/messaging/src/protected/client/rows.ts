import type {
  ChatBrief,
  ChatKind,
  ChatRequest,
  DevicePackage,
  DeviceRef,
  Hash,
  HeldReason,
  OutgoingState,
  ProtectedContent,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import type { GroupAsked } from './group-questions.ts';
import type { GroupQuestion } from './group-views.ts';
import type { OutgoingChange, OutgoingText } from './post.ts';

// What this device keeps beside the records of the core. In a browser the names of the rows, the chat they
// stand under and their order can be read by whoever has the files; the rest cannot.

/** Why a chat stands still although nothing about its people is open. */
export type ChatTrouble =
  /** The application is too old for what came. */
  | 'update'
  /** Two contradicting answers about somebody's devices. */
  | 'stopped'
  /** This device is not in the chat. */
  | 'not_in';

export type ChatRow = {
  chat: Uuid;
  kind: ChatKind;
  conversation: Uuid | null;
  room: Uuid | null;
  /** Everybody in it, this person included. */
  people: readonly Uuid[];
  /** The server says that somebody unknown asks here. */
  isRequest: boolean;
  /** Made here: the server does not know it yet. */
  isNew: boolean;
  /** Null before this device has the keys of the chat. */
  status: ChatBrief | null;
  /** Where the chat stands on the server while this device is not in it and nobody has invited it. */
  outside: { period: number; place: number } | null;
  /** The place up to which the server was told that this device has it. */
  reported: number;
  /** An invitation that was taken and not yet reported. */
  takenAt: number | null;
  /** Where the period begins that this device has begun itself. */
  begunAt?: number | null;
  /** A change on its way. The core holds one as well: both are stored together. */
  pending: OutgoingChange | null;
  /** Changes and beginnings in a row that came to nothing, and when the next one may be tried. */
  /** `unheard`: so often it said that this person had not accepted a chat, which they had. */
  refusals: { count: number; notBefore: UnixSeconds; unheard?: number } | null;
  /** Periods this device has begun of late, and when it may begin the next one. */
  periods?: { count: number; notBefore: UnixSeconds } | null;
  /**
   * Packages that were asked for such a change. The next try goes with the same ones: a device has few,
   * and a server at fault must not use them up.
   */
  spare: { packages: readonly DevicePackage[]; since: UnixSeconds } | null;
  trouble: ChatTrouble | null;
  /**
   * The conversation was deleted here. What the sealed copy still brings of it stays away, also when no place was
   * known at that time.
   */
  isCopyCleared?: boolean;
  /** The sealed copy has said whose chat this is, and not the server alone. */
  isOfCopy?: boolean;
  /** Since when a text here waits for another own device to let this one in. */
  aloneSince?: UnixSeconds | null;
  /** The version of its people's lists this device has read, and the newest it heard of. */
  lists: number;
  newestLists: number;
  /** The version of the lists in which this device has looked for somebody who came back with a passkey. */
  lookedLists?: number;
  /** The lowest number the server takes for the next period, after a restore; missing or null: one more. */
  nextPeriod?: number | null;
  /** A text came since the keys of the chat were renewed. */
  wantsRenewal: boolean;
  /** Its devices are to be brought to the lists although nobody writes. */
  wantsChange: boolean;
  /** Places that were passed without a text, which a sender's next text will count as missing. */
  passed: number;
  /** Devices that wrote since then: what they left out has been said. */
  heardSince: readonly Uuid[];
  name: string | null;
  /** The newest line that is shown in a list. */
  last: LastLine | null;
  /** Something of this person may be on its way there. */
  hasOutgoing: boolean;
  /** Texts here are to go once more by themselves (`goesTo`), the next of them at this time. */
  goesOnAt?: UnixSeconds | null;
  /** When the newest text of somebody else was written that was deleted with the conversation: for the copy. */
  clearedAt?: UnixSeconds | null;
  /**
   * The same as the copy said it to a device that came back: up to there a device of before had everything. What
   * was deleted here since is known by its name alone, for an older text may come after a newer one.
   */
  clearedThen?: UnixSeconds | null;
  unread: number;
  readPlace: number;
  /** The newest text of somebody else that this device holds. */
  newestOther: { message: Uuid; place: number } | null;
  /**
   * In a chat of two: up to this place the other one had read when they wrote, by the word inside their
   * text. Their text alone says nothing of it: it may have crossed one of this person. 0: they have written,
   * and named none. Absent: they have never written here.
   */
  answered?: number;
  /**
   * In a chat of two, of each device of the other one: how many texts of this person it had missed by its
   * newest text, and up to which place it had read them.
   */
  missed?: Readonly<Record<Uuid, { count: number; place: number }>>;
  /**
   * Of each device of the other one: how many it had missed when words that take a text back went once more
   * because of it. Not the same as `missed`, which says of how many texts a line here has warned.
   */
  missedWords?: Readonly<Record<Uuid, number>>;
  /** In a chat of two: the text up to which this person has read, as far as any device knows. */
  read: Uuid | null;
  /** The same of the other one. */
  otherRead: Uuid | null;
  /** Place of the first text whose author had read these texts in another order than they came here. */
  orderDiffersAt: number | null;
  /** Deleted up to that place: nothing from before it is kept or shown again. */
  cleared: number;
  /**
   * Deleted before it was ever opened here: `cleared` is where the server said that it ended. The first answer
   * with what stands in it says so again, and what comes behind that is new.
   */
  isClearedUnopened?: boolean;
  /** Deleted up to there on another device of this person. It is done once this one has read so far. */
  clearTo: number | null;
  /** Nothing was written since: it is in no list. */
  isCleared: boolean;
  /** Deleted while it stood still before a text of a newer version: where the server said then that it ended. */
  hiddenTo?: number;
  /** Declined here, or gone on the server: the next text of a chat of two begins another one. */
  isOver: boolean;
  /** The person has accepted whoever began it, here or on another own device. The server never says so. */
  isAccepted: boolean;
  /**
   * This device did not begin the chat and knows of no yes of this person. A fact of its own, so from the
   * first row on. Only the person ends it, by accepting or by writing first (`isAccepted`): no state of the
   * group does, no new period, no restart and nothing the server says.
   */
  waitsForYes: boolean;
  /** Texts of this person that the server had were deleted here: what stands here says nothing of them. */
  hasWritten?: boolean;
  /**
   * A period this device stays out of: it went by older lists than the chat of the same two people before
   * it. A later one is looked at again. Nobody sees the chat meanwhile.
   */
  notJoined: number | null;
  /**
   * Of a chat of two: the period and the place of an invitation that did not open here. The others count
   * this device in, and it reads nothing: once this person writes or has said yes, the next period ends that.
   */
  unopened: { period: number; place: number } | null;
  /** The place of the last invitation that brought this device nowhere. The server goes on naming it. */
  passedInvitation?: number;
  /** The chat this one is to follow, as long as the server has not taken it. Nobody sees it before. */
  previous: Uuid | null;
  /** It took the place of this one before this device was in it: the core hears of that when it is. */
  follows?: Uuid | null;
  /** Of a group, by the keys. Absent before this device is in it. */
  group?: GroupRoles;
  /** Of a group: this person has said in it that they leave. */
  isLeaving?: boolean;
  /** Of a group: what it was called, by its people, when this person was in it before. */
  nameBefore?: string | null;
  /**
   * Of a group this device cannot follow any more: since when, and the keys with which it asks to be taken
   * in again. `at`: when the server heard of it, null before.
   */
  asksAgain?: { since: UnixSeconds; at: UnixSeconds | null; bytes: Uint8Array } | null;
  /** Of a group: where it stood when this person left it, here or on another device. */
  leftAt?: number | null;
  /** Of a group: the server names it no more, for this person is not in its room. */
  isOutside?: boolean;
  /** Of a group: where this device was let in last. What stands from there on is given out after a yes alone. */
  enteredAt?: number;
  /** Of a group: this person has been in it before, and what they read then stays theirs. */
  hasBeenIn?: boolean;
  /**
   * Of a group, while it waits for a yes: whose device has let this one in, by its signature, when that device is on
   * the newest list of theirs that is known here.
   */
  letInBy?: Uuid | null;
  /** The same: the names of the group that were signed in it since this device was let in, of each person the last. */
  signed?: readonly SignedName[];
  /** The same: the person has said yes to an invitation, and nothing shows yet that this is the group of it. */
  saidYes?: boolean;
  /** With it: who stood there then as the one who has let this one in. Being let in by them is what was agreed to. */
  agreedTo?: Uuid | null;
  /** The same: the yes was to another name than the one that is signed here, or to somebody else. It is asked again. */
  isOther?: boolean;
  /**
   * Of a group: somebody else has let people in, and has not signed its name for them. From then on a device of
   * whoever leads does.
   */
  nameFrom?: UnixSeconds | null;
  /** Of a group: whom this person has invited, as long as the keys have them as invited. Their device goes first. */
  invitedHere?: readonly Uuid[];
  /** Of a group: who was invited by somebody else and has said yes, and since when this device knows. */
  comers?: readonly { account: Uuid; since: UnixSeconds }[];
  /** Of a group: "Not now" was pressed then, and the room has not said yet that this person is out of it. */
  refusedAt?: UnixSeconds | null;
  /**
   * Of a group: whom this person has taken out, by the room's own answer, as long as the keys have them still.
   * Nothing is written to the group meanwhile.
   */
  takenOut?: readonly Uuid[];
  /** Of a group: the state (`moment`) up to which the person's other devices know of the yes. */
  toldYes?: Hash | null;
  /** Of a group: what it asks the person. */
  asked?: GroupAsked | null;
  /** Of a group: what would be asked, and since when. Another device of this person may be at it. */
  toAsk?: { key: string; since: UnixSeconds } | null;
  /** Of a group: what was answered with no, and holds up nothing. */
  declined?: readonly GroupQuestion[];
  /** Of a group that was not begun yet: the room had other people than it was to begin with. */
  isRoomOther?: boolean;
};
/** What a group is called, by the word of a device in it. `isNew`: from there on. */
export type SignedName = DeviceRef & { name: string; isNew: boolean };
/** Who leads a group and who is asked in. Everybody else in it is a member. */
export type GroupRoles = {
  owner: Uuid | null;
  admins: readonly Uuid[];
  invited: readonly Uuid[];
};
export function newChat(chat: Uuid, kind: ChatKind): ChatRow {
  return {
    chat,
    kind,
    conversation: null,
    room: null,
    people: [],
    isRequest: false,
    isNew: false,
    status: null,
    outside: null,
    reported: 0,
    takenAt: null,
    pending: null,
    refusals: null,
    spare: null,
    trouble: null,
    lists: 0,
    newestLists: 0,
    wantsRenewal: false,
    wantsChange: false,
    passed: 0,
    heardSince: [],
    name: null,
    last: null,
    hasOutgoing: false,
    unread: 0,
    readPlace: 0,
    newestOther: null,
    read: null,
    otherRead: null,
    orderDiffersAt: null,
    cleared: 0,
    clearTo: null,
    isCleared: false,
    isOver: false,
    isAccepted: false,
    waitsForYes: kind !== 'own',
    notJoined: null,
    unopened: null,
    previous: null,
  };
}

/** Nothing is left of a change once it is in the chat. */
export const CHANGE_IS_IN = { pending: null, refusals: null, spare: null } as const;
/**
 * Somebody unknown asks here, and nobody has answered. Before anything of theirs is here the server says
 * whether there is a question. A chat it calls none stands empty and can be written to, which is a yes.
 */
export const isAsked = ({ isRequest, newestOther, status, waitsForYes }: ChatRow): boolean =>
  waitsForYes && (isRequest || status !== null || newestOther !== null);
/**
 * Whether the server names an invitation that is worth a try: not one that was tried in vain, nor one from
 * before a period this device has begun itself and has no answer to yet.
 */
export function isInvited(
  row: ChatRow | undefined,
  { invitedAt, period }: { invitedAt: number | null; period: number },
): boolean {
  if (invitedAt === null) return false;
  if (row === undefined) return true;
  const { notJoined, passedInvitation = -1, pending } = row;
  if (period <= (notJoined ?? -1) || invitedAt <= passedInvitation) return false;
  const isBegunHere = pending !== null && pending.way !== 'change';
  return !isBegunHere || invitedAt >= pending.prepared.place;
}
/**
 * A group this device was out of without having read of it: whoever is not in the room is given nothing, and after
 * their return nothing of before. An invitation for a device that is in the group says so.
 */
export const isInAgain = (
  { kind, status }: ChatRow,
  { invitedAt, period }: { invitedAt: number | null; period: number },
): boolean =>
  kind === 'group' &&
  status !== null &&
  invitedAt !== null &&
  (status.state === 'broken' ||
    (status.state === 'active' && period === status.period && invitedAt > status.place));
/** A group this person has not said yes to. Whoever was in it before keeps the lines of then. */
/** Nothing of a yes is left. */
export const NO_YES: Partial<ChatRow> = {
  letInBy: null,
  signed: [],
  saidYes: false,
  agreedTo: null,
  isOther: false,
};
export const isShutGroup = ({ kind, status, waitsForYes }: ChatRow): boolean =>
  kind === 'group' && status !== null && waitsForYes;
/**
 * A group this person is in, and nobody whose word counts has signed here what it is called. The server could show it
 * under the room of another one. Nothing of it is given out, and nothing is written to it.
 */
export const isNameless = ({ kind, status, waitsForYes, isOutside, name }: ChatRow): boolean =>
  kind === 'group' &&
  status !== null &&
  status.state !== 'out' &&
  !waitsForYes &&
  isOutside !== true &&
  name === null;
/** A group they said no to, or were asked into and are not any more, and have never been in. */
export const isPassedGroup = ({ kind, waitsForYes, ...row }: ChatRow): boolean =>
  kind === 'group' &&
  waitsForYes &&
  row.hasBeenIn !== true &&
  (row.isOutside === true || row.refusedAt != null);
/** It has ended, and nothing of it is left here: it was declined. The next text begins another one. */
export const isDeclined = ({ isOver, cleared, newestOther }: ChatRow): boolean =>
  isOver && cleared > 0 && newestOther === null;
/** Two chats of the same two people. */
export const isPair = (one: readonly Uuid[], two: readonly Uuid[]): boolean =>
  one.length === 2 && two.length === 2 && one.every((each) => two.includes(each));

// Between reading a row and writing something for it the server is asked, and much can happen meanwhile.
// These say whether what is there now is still what was read.

/** The same people, in the same period of the same chat. */
export const isStill = (was: ChatRow, now: ChatRow): boolean =>
  was.chat === now.chat &&
  was.kind === now.kind &&
  (was.kind === 'dm'
    ? was.people.length === now.people.length && was.people.every((one) => now.people.includes(one))
    : true) &&
  was.status?.period === now.status?.period;
export function isSamePending(one: OutgoingChange | null, two: OutgoingChange | null): boolean {
  if (one === null || two === null) return one === two;
  const [first, second] = [one, two].map(({ way, prepared }) => {
    const { chat, period, epoch } = prepared;
    const at = 'sendNumber' in prepared ? prepared.sendNumber : prepared.place;
    return [way, chat, period, epoch, at].join('/');
  });
  return first === second;
}
export const isSameEnvelope = (one: OutgoingText | null, two: OutgoingText | null): boolean =>
  one?.period === two?.period && one?.epoch === two?.epoch && one?.sendNumber === two?.sendNumber;

export type LastLine = {
  message: Uuid;
  from: Uuid;
  time: UnixSeconds;
  place: number;
  content: ProtectedContent | null;
};

/**
 * A chat as a screen knows it: its id, and whose name stands over it. An id may lead to another chat by
 * the time something is said about it. What a person says is for the one whose name they saw. `person` is
 * null when nobody was named there.
 */
export type ChatOnScreen =
  | { readonly kind: 'dm'; readonly chat: Uuid; readonly person: Uuid | null }
  | { readonly kind: 'group'; readonly chat: Uuid };
/**
 * Where a line stands. The number counts in that chat alone, and another chat may take its place at any
 * time: so it is never told without the chat it was counted in.
 */
export type LineStand = { readonly chat: Uuid; readonly order: number };
export const onScreen = (
  { kind, chat, people }: Pick<ChatRow, 'kind' | 'chat' | 'people'>,
  self: Uuid,
): ChatOnScreen =>
  kind === 'dm'
    ? { kind, chat, person: people.find((one) => one !== self) ?? null }
    : { kind: 'group', chat };

/**
 * Whom something was written for. It is said once, when it is written, and goes with it wherever it goes:
 * into another chat, into another try, and through every start of the application.
 */
export type WrittenFor =
  | { readonly kind: 'dm'; readonly person: Uuid }
  | { readonly kind: 'own' }
  | { readonly kind: 'group'; readonly chat: Uuid };
/** In a chat as it stands. Null: nobody knows yet who is in it. */
export const writtenForIn = (
  { kind, chat, people }: Pick<ChatRow, 'kind' | 'chat' | 'people'>,
  self: Uuid,
): WrittenFor | null => {
  if (kind === 'own') return { kind };
  if (kind === 'group') return { kind, chat };
  const person = people.find((one) => one !== self);
  return person === undefined ? null : { kind, person };
};

export type TextRow = {
  type: 'text';
  /** The message id; where another person used that one first, with the chat and the sender before it. */
  key: string;
  chat: Uuid;
  message: Uuid;
  from: DeviceRef;
  time: UnixSeconds;
  /** Null until the server has it. */
  place: number | null;
  replyTo: Uuid | null;
  /** Null when it was removed. */
  content: ProtectedContent | null;
  /** Handles of its files, sealed for this device. */
  files: readonly Uint8Array[];
  state: 'read' | 'removed' | 'sending' | 'sent';
  /** Over the words, the reply and the files; null until it was read from its place. */
  contentHash: Hash | null;
  /**
   * What other texts name this one by, beside its id. A second one when it went once more in another chat:
   * whoever answers it may have either.
   */
  marks?: readonly Hash[];
  /** The mark of the text that is answered. Null when the id alone says which one it is. */
  replyMark?: Hash | null;
  /** Of an own text: takes its bytes away from the server. */
  removeToken: Uint8Array | null;
  /** Of an own text; null in one of somebody else. */
  writtenFor: WrittenFor | null;
  /** Of an own text to one person: the identity whose devices can open it. */
  sealedFor?: Hash | null;
  /** The chats this device has read it in before it went again. */
  stoodIn?: readonly Uuid[];
  /** It went once more by itself after the server had lost its chat, and stands where it came to stand then. */
  wentAgain?: true;
  /** Why this person may not have read an own text (`unsure.ts`). */
  isUnsure?: 'keys' | 'end' | 'place' | null;
  /** It was sent again under this id, and is not shown any more. */
  sentAgainAs?: Uuid;
  /** Its author has sent it before, and the text from then is shown here. This one is not. */
  isRepeat?: true;
  /** The order of its line, where that is not its place in the chat: it was written long before it came there. */
  standsAt?: number;
  /** Of an own text: it is to go once more by itself, for this device that came back with a passkey. */
  goesTo?: Uuid;
  /** The devices for which it has gone so, under this id or one before. */
  wentTo?: readonly Uuid[];
  /** Where it stands in its chat while it waits to go once more: there again, should it not go. */
  stood?: {
    chat: Uuid;
    place: number | null;
    order: number;
    contentHash: Hash | null;
    isUnsure: TextRow['isUnsure'];
  } | null;
  /** That chat is over, and it did not go once more for all that. It is not tried again for the same end. */
  letStandIn?: Uuid;
  /** Of an own text: when it was first taken back here. */
  removedAt?: UnixSeconds;
  /**
   * Of a text from the copy: the place the server gave it in this very chat. `place` says where it stands here,
   * above all that was read in the chat itself. Gone when another chat follows.
   */
  givenPlace?: number;
};
/** In the chat that follows another one, the places of that one say nothing. */
export function withoutGivenPlace(line: TextRow): TextRow {
  const row = { ...line };
  delete row.givenPlace;
  return row;
}
/** Nobody can say any more from which device a text of the sealed copy came. */
export const NO_DEVICE: Uuid = '00000000-0000-0000-0000-000000000000';
/** Where a text stands in its chat, and not on the screen. */
export const placeIn = ({ order, line }: { order: number; line: TextRow }): number =>
  line.standsAt === undefined ? order : (line.place ?? order);
/** It goes no more by itself. */
export function staysHere(line: TextRow): TextRow {
  const row = { ...line };
  delete row.goesTo;
  return row;
}
/** A little below the one it stands for, or below the line before it. */
export const BELOW = 0.000_01;
export const AGAIN = 'again';
/** Under which id somebody has sent a text a second time that is not here. */
export const keyOfAgain = (by: Uuid, message: Uuid): string => `${AGAIN}/${by}/${message}`;
/** The note that a text was deleted here with its conversation, by the name of the text. */
export const DELETED = 'deleted';
export const keyOfDeleted = (account: Uuid, message: Uuid): string =>
  `deleted/${account}/${message}`;
export function textOfDeleted(key: string): { from: Uuid; message: Uuid } | null {
  const [, from, message] = key.split('/');
  return from === undefined || message === undefined ? null : { from, message };
}
/** In such a note: it came from the copy, where it has no hash. */
export const OF_THE_COPY = true;
/** A text that was sent a second time is shown once. */
export const isOnScreen = ({ sentAgainAs, isRepeat }: TextRow): boolean =>
  sentAgainAs === undefined && isRepeat !== true;
/**
 * The person took a text back and has deleted the conversation since. No word of the text is here: only what
 * it takes to say once more that it was taken back, should the server have lost that.
 */
export type RemovedText = {
  message: Uuid;
  person: Uuid;
  removedAt: UnixSeconds;
  writtenFor: WrittenFor;
  sealedFor: Hash | null;
  mark?: Hash | null;
};
/** Of a second text under an id: somebody else used it before. */
export const keyOfText = (chat: Uuid, account: Uuid, message: Uuid): string =>
  `${chat}/${account}/${message}`;
/**
 * How another text names this one. One that went a second time in another chat has two names, and nobody
 * here knows which of them the other one has: between two people its id is enough then.
 */
export const markOf = ({ marks = [] }: Pick<TextRow, 'marks'>): Hash | null =>
  marks.length === 1 ? (marks[0] ?? null) : null;
/** Where either names none, of a version before, the id counts: between two people, and in no group. */
export const hasMark = (text: TextRow, mark: Hash | null, kind: ChatRow['kind']): boolean =>
  mark === null || (text.marks ?? []).length === 0
    ? kind !== 'group'
    : text.marks?.includes(mark) === true;
/** Its marks with one more, if it is one. */
export const withMark = (text: TextRow, mark: Hash | null): Pick<TextRow, 'marks'> =>
  mark === null || text.marks?.includes(mark) === true
    ? {}
    : { marks: [...(text.marks ?? []), mark] };
/** Lines between the texts. */
export type NoteRow = { chat: Uuid; place: number; at: UnixSeconds } & (
  | { type: 'people'; by: Uuid; came: readonly Uuid[]; left: readonly Uuid[] }
  | { type: 'named'; by: Uuid; name: string }
  | { type: 'left'; by: Uuid }
  | { type: 'restarted' }
  /** A text or a change that is there and says nothing to this device. */
  | { type: 'unreadable' }
  /**
   * `texts` of one sender, or every one between two times. `message`: the server says that this text was
   * taken away, and its author has not said so yet.
   */
  | { type: 'missing'; texts: number | null; since: UnixSeconds | null; message: Uuid | null }
  /** Somebody has another identity from here on. */
  | { type: 'new_keys'; by: Uuid; was?: Hash | null }
  /** The first text of somebody came from a device that was on their list no more. */
  | { type: 'former_device'; by: Uuid }
  /** A chat of the same person is not shown, for it goes by an older list than this one. */
  | { type: 'set_aside'; by: Uuid }
);
/** In the place of the hash of a text this device has deleted: its author has taken it back. */
export const TAKEN_BACK = 'taken_back';
export const keyOfMissing = (chat: Uuid, message: Uuid): string => `${chat}/missing/${message}`;
export function keyOfNote(note: NoteRow): string {
  const { chat, place, type } = note;
  if (type === 'missing' && note.message !== null) return keyOfMissing(chat, note.message);
  if (type === 'set_aside') return `${chat}/set_aside/${note.by}`;
  const by = type === 'new_keys' ? `/${note.by}` : '';
  return `${chat}/${String(place)}/${type}${by}`;
}
export type Line = TextRow | NoteRow;

/** Why a text waits. */
export type WaitReason =
  | HeldReason
  | 'offline'
  | 'later'
  /** Protected chats are closed for now. Nothing goes another way meanwhile. */
  | 'paused'
  /** Somebody's newest list is from days ahead: the clock of this device looks wrong. */
  | 'clock_wrong'
  /** A person's device has handed in no keys to begin with. */
  | 'keys_missing'
  /** So many keys of a person's devices were asked for today that the server gives no more. */
  | 'keys_later'
  | 'request'
  | 'update'
  | 'stopped'
  | 'not_in'
  /** The group is being changed, or somebody who leads it has to do that first. */
  | 'group';

/** A text that has to leave, or a word to the other devices that no screen shows. */
export type OutgoingRow = {
  chat: Uuid;
  message: Uuid;
  /** Nothing is encrypted for a group with anybody else in it. */
  writtenFor: WrittenFor;
  /** Later ones of a chat never go before earlier ones. */
  number: number;
  time: UnixSeconds;
  state: Extract<OutgoingState, 'not_sent' | 'sending' | 'waiting' | 'ask_again' | 'refused'>;
  waitsFor: { reason: WaitReason; account: Uuid | null } | null;
  /** The server's code for the screen. */
  refusal: string | null;
  /** The person pressed "Send now": its age is no question any more. */
  isWanted: boolean;
  /** Its chat was deleted while no answer had come: it is not shown, and not sent again. */
  isDropped: boolean;
  /**
   * It was sent before, and the server has lost its chat. True until the server was asked whether it is
   * there. It keeps its id, by which whoever had it knows it again: with the day it can go no more.
   */
  goesAgain?: boolean;
  /** Of a word that takes a text back: so often it came to a place that others had passed, and was said again. */
  saidAgain?: number;
  replyTo: Uuid | null;
  /** As this device knew it when the answer was written: the text may be gone from here by then. */
  replyMark?: Hash | null;
  content: ProtectedContent;
  files: readonly Uint8Array[];
  /** Uploads that go with it. */
  uploads: readonly Uuid[];
  /** Posted the same until an answer came. */
  sealed: OutgoingText | null;
};

/** Texts without a place stand after all others. */
export const UNPLACED = 1e15;

/** A request takes so many texts, and no more before the other one has answered. */
export const AWAITING_REPLY = 'awaiting_reply';
/**
 * A word that takes back a text of a request counts as one more text, and there may be no room for it. It
 * rests until the other one has answered: nothing is asked meanwhile, and the texts behind it do not wait.
 */
export const restsForAnswer = ({ state, refusal, content }: OutgoingRow): boolean =>
  state === 'refused' && refusal === AWAITING_REPLY && content.t === 'remove';
/**
 * What they hear of a press about somebody in a group: what was pressed about them before is over. `isDone`: the
 * room has said that it is so.
 */
export const pressNote = (chat: Uuid, { pressed, people, isDone }: PressedElsewhere) =>
  ({ t: 'own_chat', chat: { ...ofGroup(chat), pressed, people, isDone } }) as const;
export type PressedElsewhere = {
  pressed: 'invite' | 'remove' | 'role' | 'handOver';
  people: readonly Uuid[];
  isDone: boolean;
};
const ofGroup = (chat: Uuid) => ({
  ...{
    chat,
    person: null,
    kind: 'group' as const,
    period: 0,
    isRequest: false,
    waitsForYes: false,
  },
  ...{ request: null, readPlace: 0, clearedAt: null, mutedUntil: null, pinnedAt: null },
});
/** What they hear of a group this person has left: one that was not there then is told nothing by the server. */
export const leftNote = (chat: Uuid, leftAt: number, name: string | null) =>
  ({
    t: 'own_chat',
    chat: {
      ...ofGroup(chat),
      ...{ leftAt, name, people: [] },
    },
  }) as const;
/** What the other devices of this person hear of a chat they have said yes to. `person`: of two the other one. */
export const yesNote = (
  { chat, kind, status, outside, readPlace, people }: ChatRow,
  person: Uuid | null,
  request: ChatRequest | null,
) =>
  ({
    t: 'own_chat',
    chat: {
      chat,
      kind,
      person,
      period: status?.period ?? outside?.period ?? 0,
      isRequest: false,
      waitsForYes: false,
      request,
      people,
      readPlace: Math.max(readPlace, 0),
      clearedAt: null,
      mutedUntil: null,
      pinnedAt: null,
    },
  }) as const;
