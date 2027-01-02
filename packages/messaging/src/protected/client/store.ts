// What a device keeps of its protected chats: the sealed records of the core, and beside them what was
// read and written. All of it is in one place, because one transaction has to hold both: a key that has
// moved on without its text loses the text, and a text that is sent while its key is not stored may be
// sent twice with one key.
//
// No text lies open on a disk. Each row is sealed: on a phone by the core, whose key is in the system's
// store of keys; in a browser by the browser itself, under a key that cannot be taken out. In a browser
// that is used only for now, that key goes with the tab.

import type { StoreKey, Uuid } from '../types.ts';

export const TABLES = [
  /** Records of the core, sealed by it. Those of a chat stand in the group `chat/<chat>`. */
  'core',
  /** One for each chat. */
  'chats',
  /** What was read, and what was written here, by its chat. */
  'texts',
  /** What has to leave this device, in the order it was written. */
  'outgoing',
  /** Files on their way up or down. */
  'files',
  /** What the client itself remembers: dates, numbers and choices. */
  'notes',
] as const;
export type Table = (typeof TABLES)[number];

export type StoreRow = {
  /** Its name within the table. */
  key: string;
  /** Rows are listed by their group, and within it by their order. */
  group: string;
  order: number;
  bytes: Uint8Array;
};
/** `null` takes the row away. */
export type StoreChange = { table: Table; key: string; row: Omit<StoreRow, 'key'> | null };

export type Part = {
  /** Only rows whose order is above or below. */
  after?: number;
  before?: number;
  limit?: number;
  /** From the highest order down; else from the lowest up. */
  isNewestFirst?: boolean;
};

export type StoreErrorCode =
  /** The device has no room left. Nothing of the transaction is stored. */
  | 'full'
  /** Closed here, by the system or by another version of the application. */
  | 'closed'
  /** Made by a newer version of the application. */
  | 'too_new'
  /** Made by a version from before the first one anybody was given. Its rows lack what is needed now. */
  | 'too_old'
  /** A row was changed from outside, or its key is gone. */
  | 'damaged'
  /** The server's part of the key is not here. The rows stay as they are, and it is tried again. */
  | 'part_missing'
  /** The person has signed out everywhere: the server gives its part only after a proof. */
  | 'part_aside'
  /** The same, and the time for a proof is over. Nothing opens these rows any more. */
  | 'part_over'
  /** What the server gave is not its part of this key. The rows themselves may be whole. */
  | 'part_wrong'
  /** Anything else. Nothing of the transaction is stored. */
  | 'failed';

/** The message names the code alone: a store's own words may hold what was to be stored. */
export class StoreError extends Error {
  override readonly name = 'StoreError';
  readonly code: StoreErrorCode;
  /** With `part_aside`: another device of this person is there to say yes. */
  readonly canBeLetIn: boolean;
  constructor(code: StoreErrorCode, canBeLetIn = false) {
    super(code);
    this.code = code;
    this.canBeLetIn = canBeLetIn;
  }
}

export interface DeviceStore {
  /** False where everything is gone with this page. */
  readonly lasts: boolean;
  /** False where rows would lie open on a disk: then `sealedStore` goes around it. */
  readonly isSealed: boolean;
  get(table: Table, key: string): Promise<StoreRow | null>;
  list(table: Table, group: string, part?: Part): Promise<StoreRow[]>;
  /**
   * All of it or nothing, in one transaction. Once it is answered it also outlives a loss of power, as
   * far as the system keeps its word.
   */
  write(changes: readonly StoreChange[]): Promise<void>;
  /**
   * Only of a store whose key has the server's part. With one of these passkeys of the own list, sealed for by
   * `recovery.sealHere`, it opens without that part. Asked at each start and whenever a passkey came or went;
   * it writes only when something changed, and forgets those that are not named.
   */
  readonly forPasskeys?: (
    passkeys: readonly Uuid[],
    seal: (name: string, key: Uint8Array) => Promise<readonly StoreKey[]>,
  ) => Promise<void>;
  /** Takes everything away: the person has signed out. The store is closed after it. */
  erase(): Promise<void>;
  close(): Promise<void>;
}

/**
 * The layout of the rows. A store with another number is left alone: nothing in a row is optional because
 * an earlier version lacked it. Whoever changes a row later says here how the rows of before get it.
 */
export const STORE_VERSION = 2;
