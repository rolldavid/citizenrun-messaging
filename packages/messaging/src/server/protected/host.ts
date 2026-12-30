import type { SQL } from 'drizzle-orm';
import type {
  DeviceClass,
  Hash,
  ListAction,
  ProtectedSwitch,
  Uuid,
} from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';

// What the rules of protected chats ask of the application, and of whatever checks signatures.

/** A list whose every entry holds, as it stands after the newest one. */
export type CheckedList = {
  account: Uuid;
  identity: Hash;
  number: number;
  hash: Hash;
  /** Who is on it, the recovery key included. */
  devices: readonly { device: Uuid; deviceClass: DeviceClass; signatureKey: Hash }[];
  newest: {
    number: number;
    hash: Hash;
    action: ListAction;
    device: Uuid;
    deviceClass: DeviceClass;
    by: Uuid;
    time: number;
    /** The pairing it answers. */
    request: Uuid | null;
    signatureKey: Hash;
  };
};

/**
 * The signatures, checked by the core's build for servers. Nothing here knows how. Whatever throws is a
 * no: also a failure of the module itself.
 */
export type SignatureChecks = {
  /** Every entry of one identity, from the first on. */
  checkList: (account: Uuid, entries: readonly Uint8Array[]) => CheckedList;
  /** The time it holds from; null for one of an older list. */
  checkConfirmation: (
    account: Uuid,
    entries: readonly Uint8Array[],
    confirmation: Uint8Array,
    now: number,
  ) => number | null;
  checkAct: (
    key: Uint8Array,
    act: {
      act: string;
      chat: string | null;
      challenge: Uint8Array;
      count: number;
      /** SHA-384 of the body's text. */
      bodyHash: Hash;
    },
    signature: Uint8Array,
  ) => void;
  checkPackage: (
    device: { account: Uuid; device: Uuid; signatureKey: Uint8Array },
    bytes: Uint8Array,
  ) => void;
};

/** What the servers tell each other, once the transaction is committed. */
export type ProtectedNote =
  /** The own list, a pairing or the identity of the account `u` changed. */
  { t: 'chat_devices'; u: string };

export type ProtectedHost = {
  checks: SignatureChecks;
  /** An id for a new row. It says nothing about when: a random one. */
  newId: () => string;
  /** SQL: whether this part is open, as the database says it now. */
  isOpen: (part: ProtectedSwitch) => SQL;
  emit: (tx: Tx, note: ProtectedNote) => Promise<void>;
  /** Signs these sessions out. */
  endSessions: (tx: Tx, sessionIds: readonly string[]) => Promise<void>;
};
