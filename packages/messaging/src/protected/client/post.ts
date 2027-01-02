import type {
  ChatKind,
  CopyKeys,
  DevicePackage,
  DeviceRef,
  Hash,
  JoinInput,
  LearnInput,
  LogProof,
  PreparedChange,
  PreparedStart,
  ProtectedCore,
  SealedPasskey,
  SealedText,
  UnixSeconds,
  Uuid,
  Role,
  StateRecord,
} from '../types.ts';

// Where envelopes come from and where they go. The engine knows of no route and no table: what the
// server is told can become less without a change to it.
//
// The engine relies on one promise: a text is taken only under the current epoch of its chat, and
// everything of one chat stands in one order, the same for every device.

/** A chat as the server has it. */
export type ChatNews = {
  chat: Uuid;
  kind: ChatKind;
  conversation: Uuid | null;
  room: Uuid | null;
  period: number;
  /** After a restore of the server: the lowest number the next period may have. Null: one more. */
  nextPeriod: number | null;
  /** The place of the newest envelope. */
  head: number;
  /** A welcome waits for this device at that place. */
  invitedAt: number | null;
  /** Somebody unknown asks: nothing is put into the queue before the person accepts. */
  isRequest: boolean;
  /** The version of the chat's people and of their lists. */
  lists: number;
  /** The other one of two people, also of a chat this device is not in. */
  person: Uuid | null;
  /** In a chat of two: the text up to which this person has read, on any device. */
  read: Uuid | null;
  /** The same of the other one. Null while it is a request, or somebody is blocked. */
  otherRead: Uuid | null;
  /** This person deleted the chat up to that place; 0: never. */
  cleared: number;
  /** No text has come since then. */
  isCleared: boolean;
  /** Devices in it that cannot follow any more, each with the keys it asks to be taken in again with. */
  asking: readonly DevicePackage[];
};

export type Arrived = { place: number; at: UnixSeconds } & (
  | {
      type: 'envelope';
      kind: 'text' | 'change';
      period: number;
      /** The server's word, for one thing alone: whether a change is missing here. */
      epoch: number;
      message: Uuid | null;
      bytes: Uint8Array;
    }
  /** A new period begins. Whoever is in it has an invitation at this place. */
  | { type: 'start'; period: number }
  /**
   * There is something, and the server does not give it. It names a text that its author took away before
   * this device fetched it, and nothing of one that it does not hand out to this device.
   */
  | { type: 'gone'; kind: 'text' | 'change'; message: Uuid | null }
  /** Every place up to this one has ended. */
  | { type: 'ended'; lostChange: boolean }
);

export type PostErrorCode =
  /** Whether it arrived is not known. Every other code says that nothing was stored. */
  | 'no_answer'
  /** What the envelope goes by is over: the queue is read first, then it is made anew. */
  | 'read_first'
  /** A limit, or a part that is closed for now. It goes by itself later. */
  | 'later'
  /** Never: blocked, declined, or not allowed. */
  | 'refused'
  /** This device sent more before than it remembers. */
  | 'state_old'
  /** This device is on no list any more. */
  | 'device_gone';

export class PostError extends Error {
  override readonly name = 'PostError';
  readonly code: PostErrorCode;
  /** With `refused` the server's own code for the screen, and with `later` as well. */
  readonly reason: string | null;
  readonly afterSeconds: number | null;
  /** What was asked, without any id of it. */
  readonly route: string | null;
  /** The server's code, whatever this application makes of it. */
  readonly said: string | null;
  constructor(
    code: PostErrorCode,
    reason: string | null = null,
    afterSeconds: number | null = null,
    route: string | null = null,
    said: string | null = reason,
  ) {
    super(code);
    this.said = said;
    this.code = code;
    this.reason = reason;
    this.afterSeconds = afterSeconds;
    this.route = route;
  }
}

/** The server answered, and failed or made no sense. That may be so for this one question alone. */
export class ServerFault extends PostError {
  constructor(afterSeconds: number | null = null, route: string | null = null) {
    super('no_answer', null, afterSeconds, route);
  }
}
/** Protected chats are closed for now, or these two people write to each other in no other way. */
export const PAUSES: readonly (string | null)[] = ['protected_paused', 'chat_protected'];
/** The server takes nothing from this version of the application any more. */
export const TOO_OLD = 'upgrade_required';
/** The session is over, or not tied to this device. */
export const SIGNED_OUT = 'signed_out';
/** Somebody came back with a passkey a moment ago, and nobody but that device changes the list for now. */
export const WAIT_AFTER_RETURN = 'wait_after_return';
export const isWaitAfterReturn = (error: unknown): error is PostError =>
  error instanceof PostError && error.reason === WAIT_AFTER_RETURN;
/**
 * Whether an error stops everything: no connection, a session that is over, a device that is on no list,
 * an application that is too old, or protected chats closed for everybody. Every other one is about the chat that was asked for, and the
 * others go on.
 */
export function stopsAll(error: PostError): boolean {
  const { code, reason } = error;
  if (error instanceof ServerFault || code === 'refused' || code === 'read_first') return false;
  if (code !== 'later') return true;
  return [SIGNED_OUT, TOO_OLD, 'protected_paused', 'proof_invalid'].includes(reason ?? '');
}

/** A change or a start as it waits on this device and is posted, the same each time. */
export type OutgoingChange =
  | {
      way: 'change';
      prepared: PreparedChange;
      lists: number;
      /** The last place read when it was made. */
      behind: number;
    }
  | {
      way: 'start' | 'period';
      prepared: PreparedStart;
      previousPlace: number | null;
      kind: ChatKind;
      person: Uuid | null;
      room: Uuid | null;
      /** The first text goes with it: both are stored, or nothing. */
      text: OutgoingText | null;
      /** It was posted, and no answer came. */
      isUnanswered: boolean;
      madeAt?: UnixSeconds;
      /** The chat was left meanwhile. It is not posted again: either the server has it, or it is given up. */
      isLeft?: boolean;
      /** The core's records of the chat as they were. The core gives up the period before for a new one. */
      before?: readonly StateRecord[] | null;
    };
/** A sealed text, posted the same each time. */
export type OutgoingText = Pick<
  SealedText,
  'message' | 'period' | 'epoch' | 'envelope' | 'sendNumber' | 'removeHash'
> & {
  lists: number;
  uploads: readonly Uuid[];
  /** It is no word to anybody: no phone rings for it. */
  isQuiet?: boolean;
  /** The server said no to it for now: it has nothing of it, and gets the same once more. */
  isBack?: boolean;
  /** So often it said that a change came first, and gave none. */
  overs?: number;
};

export type PersonsLists = Omit<LearnInput, 'now'>;
/** What this device has of somebody's list. */
export type KnownList = { account: Uuid; identity: Hash | null; number: number };
export type OwnDevices = {
  entries: readonly Uint8Array[];
  proof: LogProof | null;
  packagesLeft: number;
  /** The server knows that this session belongs to this device. */
  isTied: boolean;
  /** Whether one of them is a phone, and whether a passkey opens the account. Null: it was not said. */
  hasReader: boolean;
  hasPasskey: boolean | null;
  /** When each was last there, by the day. */
  lastSeen: readonly { device: Uuid; on: string | null }[];
};
/** What the device that scanned a code hands in, all of it at once. */
export type LetIn = {
  entry: Uint8Array;
  /** The number of the entry before it. */
  expected: number;
  answer: Uint8Array;
  ownChange: PreparedChange;
  lists: number;
  copy?: CopyKeys | null;
};

/** What goes with an entry of the own list: keys of the sealed copy, and a passkey that comes onto it. */
export type WithEntry = { copy?: CopyKeys | null; passkey?: SealedPasskey | null };
/** A piece of the sealed copy as the server has it. The front has the number 0. */
export type StoredPiece = { number: number; revision: number; key: number; bytes: Uint8Array };
export type StoredKey = { version: number; to: Uuid; sealed: Uint8Array };
/** A copy that whoever asks can open. */
export type StoredCopy = {
  copy: Uuid;
  /** The version of its key, and whether somebody has to make the next one before a piece is written. */
  version: number;
  isDue: boolean;
  /** The number of the newest piece there ever was. */
  highest: number;
  /** For a device its own alone. For a passkey all of before too, the newest first. */
  keys: readonly StoredKey[];
  moreKeys: boolean;
  /** The one that counts first, then those of before. */
  fronts: readonly StoredPiece[];
  moreFronts: boolean;
  /** Set aside: it can be read for some weeks and is never written to. */
  isAside: boolean;
  /** The list it was written under, of one that was set aside. */
  entries: readonly Uint8Array[] | null;
};

export type PersonOfChat = {
  account: Uuid;
  /** By the room of a group. */
  role: Exclude<Role, 'invited'>;
  /** Whose list it is: a new identity counts from 1 again. Null: this person has none. */
  identity: Hash | null;
  /** Of the newest list. Null: this person has none. */
  number: number | null;
  /** Those in the group, by the server's book. */
  devices: readonly Uuid[];
  /** Listed devices without a package. Texts go on without them. */
  absent: readonly Uuid[];
  /**
   * An owner's or admin's device takes the person out. A closed owner is followed by the next in line, and a
   * suspended one stays the owner.
   */
  stopped: 'closed' | 'suspended' | null;
};
export type PeopleOfChat = {
  /** The number all of this stands for. */
  lists: number;
  people: readonly PersonOfChat[];
  /** Named to those alone who lead. */
  invited: readonly Uuid[];
};
export interface Post {
  /** Every chat of this device. */
  chats(): Promise<{
    chats: readonly ChatNews[];
    /** There as well, but what is said of them makes no sense. */
    broken: readonly Uuid[];
    /** False: some may be missing, so that one which is not named may still be there. */
    isWhole: boolean;
    /** More people ask than the server names: a request that is missing is not over because of it. */
    hasMoreRequests: boolean;
  }>;
  /**
   * What came after a place, of many chats at once and in its order. With `more` there is something
   * left, and the engine asks again from where it is then.
   */
  arrived(wanted: readonly { chat: Uuid; after: number }[]): Promise<{
    chats: readonly { chat: Uuid; head: number; arrived: readonly Arrived[] }[];
    /** Those of which the answer makes no sense. */
    broken: readonly Uuid[];
    more: boolean;
  }>;
  /** The server may forget what stands up to these places. */
  fetched(places: readonly { chat: Uuid; place: number }[]): Promise<void>;
  invitation(
    chat: Uuid,
    place: number,
    kind: ChatKind,
  ): Promise<Pick<JoinInput, 'welcome' | 'secrets' | 'roster' | 'tree'>>;
  invitationTaken(chat: Uuid, place: number): Promise<void>;
  /** The person accepts a request: from now on the server takes texts of this side. */
  accept(chat: Uuid, conversation: Uuid | null): Promise<void>;
  /** This person has read a chat of two up to that text of the other one, who may see it. */
  read(chat: Uuid, message: Uuid): Promise<void>;
  /**
   * This person has deleted a chat of two up to a place: it leaves the lists of the server. The other
   * devices are told in the own group. A request that has no answer is declined by it, and the other one
   * is not told.
   */
  clear(chat: Uuid, place: number): Promise<void>;
  /** The application's own way to block somebody. */
  block(person: Uuid, isBlocked: boolean): Promise<void>;
  /** Who is reported, and nothing else. The same id again is the same report. */
  report(id: Uuid, person: Uuid): Promise<void>;

  /** The same text again gets the same answer. */
  text(chat: Uuid, text: OutgoingText): Promise<{ place: number }>;
  /** The same change again is answered with `read_first`: the queue says whether it is there. */
  change(chat: Uuid, prepared: PreparedChange, lists: number): Promise<{ place: number }>;
  /** This device cannot follow any more. A device of whoever leads takes it in again with this package. */
  askAgain(chat: Uuid, bytes: Uint8Array): Promise<void>;
  /**
   * A new chat, with the server's news of it. Another chat than the one asked for: these two people have
   * one already.
   */
  start(chat: Uuid, start: Extract<OutgoingChange, { way: 'start' | 'period' }>): Promise<ChatNews>;
  /** Whether the server has a text, however old. */
  isStored(message: Uuid): Promise<boolean>;
  /** Takes the bytes of an own text away from the server. */
  remove(chat: Uuid, message: Uuid, token: Uint8Array): Promise<void>;

  /** The people of a chat and the numbers of their lists, when they changed since a version. */
  people(
    chat: Uuid,
    since: number,
    isPart?: boolean,
  ): Promise<(PeopleOfChat & { moved: { gone: readonly Uuid[]; count: number } | null }) | null>;
  /** What is new of the lists of these people. Who has no protected device is left out. */
  lists(known: readonly KnownList[]): Promise<{
    lists: readonly PersonsLists[];
    /** Whose list makes no sense, or is longer than any may be. */
    broken: readonly Uuid[];
  }>;
  /**
   * One package for each device. A device without any is left out. Asked again with the same `request`, for
   * the same chat and devices, the server takes and counts nothing more for a quarter of an hour.
   */
  packages(
    chat: Uuid | null,
    devices: readonly DeviceRef[],
    request: Uuid,
  ): Promise<readonly DevicePackage[]>;

  // This account's own devices
  ownDevices(): Promise<OwnDevices>;
  /** `expected` is the number of the entry before it. */
  entry(entry: Uint8Array, expected: number, also?: WithEntry): Promise<void>;
  /** A new identity, after every device was lost. The other devices of the account are none any more. */
  reset(entry: Uint8Array): Promise<void>;
  /** Ties this session to the device, which signs a value of the server for it. */
  tie(prove: ProtectedCore['proveDevice']): Promise<void>;
  /** Leaves what a new device offers, for whoever scans its code. */
  offer(request: Uuid, offer: Uint8Array): Promise<void>;
  /** What stands under a code. `answer` and `place` once somebody let the device in. Null: it is over. */
  pairing(request: Uuid): Promise<{
    offer: Uint8Array;
    entries: readonly Uint8Array[];
    answer: Uint8Array | null;
    /** Of the invitation into the own group. */
    place: number | null;
  } | null>;
  letIn(request: Uuid, given: LetIn): Promise<void>;

  // The sealed copy of the chats
  /**
   * The copies this device opens, or the passkey that this session has just proved, the one that counts first.
   * `signingKeys`: of that passkey, for the list of now.
   */
  copies(): Promise<{
    signingKeys: readonly { id: Uuid; sealed: Uint8Array }[];
    copies: readonly StoredCopy[];
  }>;
  /** The keys and the fronts of before, below a version. */
  copyKeys(copy: Uuid, before: number): Promise<{ keys: readonly StoredKey[]; more: boolean }>;
  copyFronts(
    copy: Uuid,
    before: number,
  ): Promise<{ fronts: readonly StoredPiece[]; more: boolean }>;
  /** The newest first, those below a number. */
  copyPieces(
    copy: Uuid,
    before: number,
    limit: number,
  ): Promise<{ pieces: readonly StoredPiece[]; more: boolean }>;
  /** Keys for everybody on the list without an entry: a new copy, or the next version. */
  turnCopy(keys: CopyKeys): Promise<void>;
  /** All of them or none. `read_first`: another device was faster, or the key is due. */
  writeCopy(pieces: readonly StoredPiece[]): Promise<void>;
  givePackages(
    packages: readonly { package: Uint8Array; lastResort: boolean; expiresAt: UnixSeconds }[],
  ): Promise<void>;
}
