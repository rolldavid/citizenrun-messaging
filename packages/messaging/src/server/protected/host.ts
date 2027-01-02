import type { SQL } from 'drizzle-orm';
import type {
  ChatKind,
  DeviceClass,
  Hash,
  ListAction,
  ProtectedSwitch,
  Role,
  Uuid,
} from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import type { Host } from '../store/host.ts';

// What the rules of protected chats ask of the application, and of whatever checks signatures.

/** A list whose every entry holds, as it stands after the newest one. */
export type CheckedList = {
  account: Uuid;
  identity: Hash;
  number: number;
  hash: Hash;
  /** Who is on it, the recovery key included. */
  devices: readonly {
    device: Uuid;
    deviceClass: DeviceClass;
    signatureKey: Hash;
    /** False: it came onto the list before there was a copy, so nobody can seal the key for it yet. */
    hasCopyKey?: boolean | undefined;
  }[];
  newest: {
    number: number;
    hash: Hash;
    action: ListAction;
    device: Uuid;
    deviceClass: DeviceClass;
    by: Uuid;
    /** Whose place was taken: for `swap` and `recovery_replace` alone. */
    gone: Uuid | null;
    /** The recovery key whose passkey was touched for it, beside the device that signed. */
    touchedBy: Uuid | null;
    /** Of a passkey that is taken off: a device added it that came onto the list after the one that signs. */
    addedLater?: boolean | undefined;
    time: number;
    /** The pairing it answers. */
    request: Uuid | null;
    signatureKey: Hash;
  };
  /** What the next entry is checked against: kept beside the number and the hash, and given to nobody. */
  state: Uint8Array;
};

/**
 * What can be told of the copy of the chats without opening it. `version`: that of the key. `front` of a
 * key: the newest one that its maker knew. The piece with the number 0 is the front.
 */
export type CheckedSealed = { copy: Uuid; version: number; by: Uuid } & (
  | {
      is: 'key';
      to: Uuid;
      /** Of the public key of that version: one for everybody. */
      keyHash: Hash;
      front: { revision: number; hash: Hash } | null;
    }
  | { is: 'piece'; number: number; revision: number }
);

/** `since`: which change gave the role. The smaller, the longer in it. */
export type RosterPerson = { account: Uuid; role: Role; since: number };

/**
 * The signatures, checked by the core's build for servers. Nothing here knows how. Whatever throws is a
 * no: also a failure of the module itself.
 */
export type SignatureChecks = {
  /** SHA-384, as the core names a piece of a tree. */
  hashOf: (bytes: Uint8Array) => Hash;
  /** Every entry of one identity, from the first on. `now` in seconds: none is from days ahead. */
  checkList: (account: Uuid, entries: readonly Uint8Array[], now: number) => CheckedList;
  /**
   * One more entry, or a few, after the one that `state` came with, at the cost of the new ones alone. It
   * says what `checkList` says over all of them, and throws the same `code`. `state_old` says nothing about
   * the entry: then the whole list is read.
   */
  checkNext: (
    account: Uuid,
    head: { identity: Hash; number: number; hash: Hash },
    state: Uint8Array,
    entries: readonly Uint8Array[],
    now: number,
  ) => CheckedList;
  /**
   * A key of the copy, a piece or its front: a device of the list signed it at the place where the list of
   * `state` stands. Throws `list_older` for another place and `state_old` as `checkNext` does.
   */
  checkSealed: (state: Uint8Array, bytes: Uint8Array) => CheckedSealed;
  /** That this device signed the value for this session. Both are the server's own, never the request's. */
  checkProof: (
    device: { account: Uuid; device: Uuid; signatureKey: Uint8Array },
    session: Uuid,
    value: Uint8Array,
    signature: Uint8Array,
  ) => void;
  /**
   * `now` in seconds. Throws `clock_wrong` for a good package whose time has not begun or is over, and
   * another code for one that could bring nobody in. `expiresAt`, in seconds, stands in the package itself.
   */
  checkPackage: (
    device: { account: Uuid; device: Uuid; signatureKey: Uint8Array },
    bytes: Uint8Array,
    now: number,
  ) => { expiresAt: number };
  /** Who is in a group by the roster beside a change, as whoever sent it says. It is not signed. */
  readRoster: (roster: Uint8Array) => { people: readonly RosterPerson[] };
};

/** What the servers tell each other, once the transaction is committed: ids and places. */
export type ProtectedNote =
  /**
   * The own list, a pairing or the identity of the account `u` changed, or somebody they have an open chat with came back
   * or started afresh, and has a device that can be brought into it.
   */
  | { t: 'chat_devices'; u: string }
  /** The chat `q` has something at the place `h`. `u`: whose it is; null for a group, which is looked up. */
  | { t: 'chat_queue'; q: string; h: number; u: readonly string[] | null }
  /** The account `u` is no longer in the chat `q`. */
  | { t: 'chat_out'; u: string; q: string }
  /** Somebody has read up to the message `m`. `o`: it was `u`, on another device. */
  | { t: 'chat_read'; u: string; q: string; m: string; o: boolean }
  /** `u` deleted the chat `q` up to the place `h`. */
  | { t: 'chat_cleared'; u: string; q: string; h: number };

/**
 * A text came to a chat. `from` is who sent it, so that they are not woken by it: it is used for that
 * at once, and is written neither into a table nor into a log. A notice says that there is something
 * new, and neither from whom nor what.
 */
export type ProtectedNotice = {
  queueId: string;
  kind: ChatKind;
  place: number;
  from: string;
};

export type ProtectedHost = {
  checks: SignatureChecks;
  /** An id for a new row. It says nothing about when: a random one. */
  newId: () => string;
  /** SQL: whether this part is open, as the database says it now. */
  isOpen: (part: ProtectedSwitch) => SQL;
  emit: (tx: Tx, note: ProtectedNote) => Promise<void>;
  /** Wakes the people of a chat, if the transaction is committed. */
  wake: (tx: Tx, notice: ProtectedNotice) => Promise<void>;
  /** Signs these sessions out. */
  endSessions: (tx: Tx, sessionIds: readonly string[]) => Promise<void>;
  /** What the store of conversations and groups asks: who sees whom, limits of a first contact. */
  store: Pick<
    Host,
    | 'awaitsReply'
    | 'emit'
    | 'followsUser'
    | 'newId'
    | 'notify'
    | 'sendsOpen'
    | 'settleFlags'
    | 'settleNewChat'
    | 'visibleTo'
  >;
};
