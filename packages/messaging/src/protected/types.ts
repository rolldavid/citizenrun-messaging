// The interface of protected chats: what the core offers, what bytes it makes, what a server keeps and
// answers, and every state a screen can meet. `PROTECTED.md` explains it. No library is loaded.

// ---------------------------------------------------------------------------------------------------
// Values. Waits, limits and sizes are read from here and are never written into a rule or a format.

const KB = 1024;
const MB = 1024 * KB;
const HOUR = 3_600;
const DAY = 24 * HOUR;

export const PROTECTED_LIMITS = {
  /** The number a list entry, a text and a chat carry. A device below it cannot take part. */
  contractVersion: 1,
  /**
   * `0x0020`: ML-KEM-768 with X25519, ChaCha20-Poly1305, SHA-384, ML-DSA-44. Each period names its own,
   * and the length of a key or a signature follows from it: no format fixes one.
   */
  suite: 0x0020,
  devicesPerAccount: 5,
  /**
   * Entries of one identity. A longer list is `list_full` for every device, before a signature is
   * looked at. Whoever wants another device then begins a new identity: `lists.reset` always works.
   */
  listEntries: 256,
  /** So many of them, the last ones, are only for taking devices off and for the recovery key. */
  listReserve: 16,
  /** The largest period of a chat and the largest epoch of a group or of the log. */
  turnMax: 2_147_483_647,
  groupPeople: 1_000,
  groupDevices: 3_000,
  /** Devices added to a running group with one change. A start may bring in all at once. */
  addPerChange: 100,
  /** So far may the number of a role (`since`) be above the place, after a server was set back. */
  numbersAhead: 1_000_000,
  /** Keys are renewed after this time, in chats where texts came since. */
  renewAfterSeconds: 14 * DAY,
  /** So many devices renew as soon as they are in. */
  renewOnEntering: 32,
  /**
   * After them so many a day in one chat, the longest waiting first. In a group of more than about 110
   * devices each one therefore renews less often than `renewAfterSeconds` says.
   */
  renewalsPerDay: 8,
  /** So long a new device counts as new on the own list and cannot remove older ones. */
  newDeviceNoticeSeconds: 7 * DAY,
  /** So long a code is good for the old device. */
  linkSeconds: 600,
  /**
   * So long, from the showing of the code on, the new device takes the answer, and so long the server
   * keeps it: the time to say yes, and as long again to fetch it.
   */
  linkAnswerSeconds: 1_200,
  envelopesKeptSeconds: 60 * DAY,
  /** How long a sender's device keeps an envelope, to send it again after a server went back. */
  sentKeptSeconds: 7 * DAY,
  packagesPerDevice: 10,
  packagesPerCall: 100,
  /** People asked for in one request, and devices of whom packages are asked. */
  peoplePerRequest: 100,
  /** Chats named in one request for envelopes, or in one that says what was fetched. */
  queuesPerRequest: 200,
  packageLastsSeconds: 84 * DAY,
  /** One that ends sooner is refused: each that follows on none stirs all chats of its account. */
  packageLastsAtLeastSeconds: DAY,
  ownLogCheckSeconds: DAY,
  /** So long the log may lack the newest own entry before the person is warned. */
  ownEntryInLogSeconds: 2 * DAY,
  /** An older log state says nothing about now: the server is asked again. An honest log signs each hour. */
  logStateFreshSeconds: 6 * HOUR,
  /** So many entries of one name the log gives at once. */
  logHistoryEntries: 60,
  /** So often the log has to be silent about one name, so far apart and for a day, before it counts. */
  logMisses: 3,
  logMissApartSeconds: 3 * HOUR,
  /** So long a doubt about an identity or a handle that went again counts for the next one. */
  logDoubtKeptSeconds: 30 * DAY,
  /** So long the server may take to settle a state that somebody named. Then it counts as another log. */
  namedStateSeconds: 1 * DAY,
  deviceProofSeconds: 600,
  requestTexts: 3,
  requestLastsSeconds: 30 * DAY,
  changesPerHour: 20,
  /** Unicode code points, as the ordinary messages count: an emoji is one. */
  textCharacters: 2_000,
  sharedTitleCharacters: 200,
  sharedSlugCharacters: 200,
  deviceNameCharacters: 60,
  /** Each may have a small picture of its own, so a text has twice as many handles at most. */
  filesPerText: 10,
  /** How many of the texts it was sent as before one names. */
  textsBefore: 4,
  filePieceBytes: 64 * KB,
  /** The largest file before it is encrypted. The application may allow less for a kind. */
  fileBytes: 250 * MB,
  /** Passkeys of one list that bring a device back. They count apart from the devices. */
  recoveryKeysPerAccount: 5,
  /** Lines of one piece of the copy, before they are encrypted: room for many small pieces joined into one. */
  archivePieceBytes: 512 * KB,
  /**
   * The front of the copy as it is sent, sealed and signed: a page that is being closed can send no more than
   * 64 KB, and base64 and the request come on top. A piece in its index takes 56 bytes.
   */
  archiveFrontBytes: 46 * KB,
  /** The last version a key of the copy can have. */
  copyVersions: 256,
  /** So long the core keeps what a passkey gave, unless it was let go before. */
  passkeyHeldSeconds: 120,
  /** So long the server still gives its part of a store that was set aside, after a proof. */
  storeAsideSeconds: 30 * DAY,
  /**
   * Browsers of one account whose stores the server knows, but for those that are over. One more keeps its
   * chats without its part.
   */
  storesPerAccount: 500,
  /** With those a restored server hears of again: after a backup it does not know them all. */
  storesKnownPerAccount: 1_000,
  /** So many new ones an account brings in a day: whoever has a session for a while can not use up the rest. */
  newStoresPerDay: 20,
  /** Sessions that wait for a yes for one and the same store. One more is not asked about. */
  askersPerStore: 10,
} as const;

/** The most bytes of each thing that travels. Whatever is larger is refused before it is read. */
export const PROTECTED_BYTES_MAX = {
  listEntry: 16 * KB,
  /** What a server keeps beside the newest entry. No device gets it. */
  listHead: 32 * KB,
  package: 12 * KB,
  text: 32 * KB,
  /** The first change after a start in the largest group, with a hundred devices added. */
  change: 8 * MB,
  /** The part for all, and what each device gets beside it. */
  welcome: 16 * KB,
  welcomeSecrets: 4 * KB,
  roster: 96 * KB,
  treePiece: 512 * KB,
  tree: 24 * MB,
  linkCode: 256,
  linkOffer: 16 * KB,
  deviceProof: 4 * KB,
  linkAnswer: 4 * KB,
  compareCode: 256,
  logProof: 256 * KB,
  recoveryKey: 8 * KB,
  /** One key of the copy, sealed for one device or passkey: about 4 KB, and 32 bytes for each older version. */
  copyKey: 16 * KB,
  /** The key of a browser's store, sealed for one passkey. */
  storeKey: 2 * KB,
  /** A piece of the copy in a request or an answer itself; a larger one is an object. */
  copyPiece: 64 * KB,
  /** The longest words and ten files with the longest names, as JSON. */
  body: 24 * KB,
} as const;

/** Every format of our own starts with its number and the version of its layout, 16 bits each. */
export const PROTECTED_FORMATS = {
  deviceName: { number: 1, version: 1 },
  /** Version 2 of an entry with which a device comes onto the list, 1 of every other one. */
  listEntry: { number: 2, version: 2 },
  /** Version 2 of a roster and of a change of one is written only where a number of a role needs 64 bits. */
  roster: { number: 4, version: 2 },
  binding: { number: 5, version: 1 },
  /** Versions 1 and 2 are read as well. The part beside the encryption stays at version 1. */
  text: { number: 6, version: 3 },
  linkCode: { number: 7, version: 1 },
  linkAnswer: { number: 9, version: 1 },
  compareCode: { number: 10, version: 1 },
  deviceProof: { number: 11, version: 1 },
  file: { number: 12, version: 1 },
  recoveryKey: { number: 13, version: 1 },
  archivePiece: { number: 14, version: 2 },
  record: { number: 15, version: 1 },
  logValue: { number: 16, version: 1 },
  linkOffer: { number: 17, version: 2 },
  rosterChange: { number: 19, version: 2 },
  logState: { number: 20, version: 1 },
  listHead: { number: 21, version: 1 },
  copyKey: { number: 22, version: 2 },
  storeKey: { number: 23, version: 1 },
} as const;

// ---------------------------------------------------------------------------------------------------
// Names

/** A uuid as text; 16 bytes inside a format. */
export type Uuid = string;
/** Seconds since 1970, by the clock of the device that wrote it. */
export type UnixSeconds = number;
/** Lower case hexadecimal: 96 characters for SHA-384, 64 for the root of the log. */
export type Hash = string;
/** Bytes in JSON: base64url without padding. */
export type Base64Url = string;

export type DeviceClass = 'ios' | 'android' | 'web' | 'recovery';

/** One device in a chat, as its signed name says. */
export type DeviceRef = { account: Uuid; device: Uuid };

/** A state of the key log. Two different roots of one epoch are proof of two logs. */
export type LogState = { epoch: number; root: Hash };

// ---------------------------------------------------------------------------------------------------
// States

/** What a device is to its own account. */
export type DeviceState =
  /** Made here, on no list yet. */
  | 'new'
  /** Shown its code; waits for an answer. */
  | 'linking'
  /** On the list, before it has the own group's summary. */
  | 'waiting'
  | 'active'
  | 'removed'
  /** The account has another identity now, made after its devices were lost. */
  | 'replaced'
  /** What it holds is older than what it sent before. It drops its chat keys and comes back new. */
  | 'state_old';

/** What this device knows of another person's keys. */
export type ContactState =
  /** No protected device was ever seen. */
  | 'none'
  /** The first keys of this person, seen today. */
  | 'first_seen'
  | 'known'
  /** Two valid entries with one number, or two roots of one log epoch. Only a new identity ends it. */
  | 'fraud';

export type ChatKind = 'dm' | 'group' | 'own';

export type ChatState =
  /** Made here; the server has not taken it yet. Texts are sealed already. */
  | 'starting'
  | 'active'
  /**
   * Somebody else wrote first, or put this person into a group: read, and nothing put into the queue
   * before `acceptRequest`. It stays one through a loss and through every new period of the others, and
   * this device begins none.
   */
  | 'request'
  /** A change must go first: `neededChange` says which. */
  | 'change_needed'
  /** Something about a person is not settled; `waitsFor` of the status says what. */
  | 'held'
  /**
   * This device cannot follow any more: a change was lost or could not be read. Another device takes it
   * in again (`askAgain`); when nobody can follow, a new period ends it.
   */
  | 'broken'
  /** This device was taken out. */
  | 'out';

export type HeldReason =
  | 'lists_missing'
  | 'fraud'
  /** The log of keys names other devices of this person than the server. It ends by itself once both agree. */
  | 'log_differs'
  | 'no_protected_device'
  | 'device_waiting';

/** What the sender sees of a text. `sent` means that it reached the server and no more. */
export type OutgoingState =
  | 'not_sent'
  | 'sending'
  | 'sent'
  | 'waiting'
  /** Older than a message id lives: the person is asked. */
  | 'ask_again'
  | 'refused';

export type IncomingState =
  | 'read'
  /** From somebody this person blocked: kept from sight on this device alone. */
  | 'blocked'
  | 'removed'
  | 'unreadable'
  | 'missing';

/** What a screen says of coming back with a passkey. */
export type RecoveryState =
  /** No passkey on the own list, and more than one device. */
  | 'off'
  | 'only_this_device'
  /**
   * This device made every recovery key on the own list, and saw no passkey open the copy. Such a key alone
   * may be taken away without the person: `remove`, then `create`.
   */
  | 'unfinished'
  /** The front that the server has would open. One that it did not take counts for nothing. */
  | 'ready'
  /**
   * That front is older than `renewAfterSeconds`, or nobody can read it, or there is none yet (`copy.front` is
   * 0 or null). Look at the one the server has (`seen`), and write one when it still says so. No passkey is
   * needed for it.
   */
  | 'stale'
  /** This device has no key of the copy, or an old one: `open` with the one the server has for it. */
  | 'unavailable_here';

// ---------------------------------------------------------------------------------------------------
// Errors

export const PROTECTED_ERRORS = [
  /** The bytes are not what they claim to be, or larger than allowed. */
  'malformed',
  'wrong_suite',
  /** A newer format or a chat with a higher `contractVersion`: the app is too old. */
  'too_new',
  'unknown_chat',
  'chat_not_open',
  /** The server accepts another change first: call `dropped`, read the queue, try again. */
  'change_pending',
  'wrong_epoch',
  'wrong_period',
  'not_a_member',
  /** A change brings in or takes out somebody it must not. */
  'change_refused',
  /** Somebody new stands in the roster of a group whom the person of this device did not name in `invites`. */
  'not_invited',
  /** A yes to another invitation than the one that is open now: show that one, and ask again. */
  'request_changed',
  /** Somebody gets a role in a group that the person of this device did not name in `rolesGiven`. */
  'role_not_given',
  // A period of a group with people or roles that do not follow from those known here.
  'roster_differs',
  /** A text of somebody who had said before it that they want to leave the group. Nothing is shown for it. */
  'wants_to_leave',
  /** The binding does not fit the chat, its people or its lists. */
  'binding_mismatch',
  /** The header inside a text does not fit where it was found. */
  'text_mismatch',
  /** Seen before: the same text, place or running number. */
  'repeated',
  'list_invalid',
  'list_older',
  'list_fraud',
  /** More entries than one identity has. */
  'list_full',
  /**
   * A new entry from more than two days ahead, on a server from more than one. The clock of this device is behind, or that of the one that
   * signed it was wrong. It says nothing against the person: wait, and ask again later.
   */
  'list_ahead',
  /**
   * There are two lists of the own account, and nothing new is built on one of them: no device and no
   * recovery key. Reading and writing go on. `lists.reset` ends it.
   */
  'own_list_fraud',
  /**
   * This device has signed an entry for the next number of its list, and signs no other one before the list
   * has come as far. Send the stored bytes again, or give them up with `lists.release`.
   */
  'entry_pending',
  'signature_invalid',
  /** A package is good, but not at this time: the clock of this device is wrong, or that of its maker. */
  'clock_wrong',
  'too_many_devices',
  'too_many_people',
  'held',
  'device_not_active',
  'link_expired',
  'link_mismatch',
  'log_proof_invalid',
  'log_split',
  /** The log does not name the identity of the own list yet. In some minutes it can. */
  'log_behind',
  'file_damaged',
  /** The file to read is not there, or it changed while it was read. */
  'file_missing',
  /** The phone has no room for the file. */
  'storage_full',
  /** The one who asked for the file has stopped it. */
  'file_cancelled',
  /** It is not what a device of this list wrote, or was changed, or this passkey does not open it. */
  'archive_damaged',
  /** The server gave an older state of the copy than this device or its key knows, or there is a newer one. */
  'archive_older',
  /**
   * The front would be larger than `archiveFrontBytes`: texts have to move from it into a piece, or a new piece
   * has no room in its index and is given up with `found` and null. A known number has its room. From `turn`:
   * the key has had its last version, `copyVersions`. `begin` starts a new copy then.
   */
  'archive_full',
  /**
   * No front before `found` was called for each number of `inDoubt`: this device made these pieces and does not
   * know whether the server took them.
   */
  'piece_in_doubt',
  /**
   * This device cannot open the key of the copy, or has none of now. Taking a device off works all the same.
   */
  'copy_key_unavailable',
  /** This passkey, browser or phone gives no secret for an archive. */
  'passkey_unsupported',
  'passkey_cancelled',
  /** A passkey that `excludeCredentials` names is on this phone: none was made. */
  'passkey_exists',
  /**
   * This device came onto the list a short time ago, so this takes the touch of a passkey that is on it, or
   * some days. Nothing was signed. See `PasskeyTouch`.
   */
  'passkey_needed',
  /** The key of the system's store is gone or locked. */
  'keys_unavailable',
  'state_old',
  /** The stored state could not be read. */
  'state_damaged',
  /** A failure of the core itself. The chat is closed and opened again from what was stored. */
  'internal',
] as const;
export type ProtectedErrorCode = (typeof PROTECTED_ERRORS)[number];

/** The core throws this and nothing else. The message names the code and holds no content. */
export class ProtectedError extends Error {
  override readonly name = 'ProtectedError';
  readonly code: ProtectedErrorCode;
  constructor(code: ProtectedErrorCode) {
    super(code);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------
// What the core keeps

/**
 * A sealed record of the core. Its value is encrypted under a key that only the core reaches; the key
 * names what it belongs to: `device`, `contact/<account>`, `recalled/<account>`, `package/<part>`,
 * `recovery` and `chat/<chat>/<part>`. The core's own names are given back as they are.
 */
export type StateRecord = { key: string; value: Uint8Array };
/** `null` takes the record away. */
export type StateWrite = { key: string; value: Uint8Array | null };

/**
 * Every call that moves the core on returns what has to be stored. **The caller stores it in one
 * transaction with what the call returned, before anything leaves the device.** When that fails it
 * calls `closeChat` (or `close`) and opens again from the store.
 */
export type Moved = { writes: readonly StateWrite[] };

// ---------------------------------------------------------------------------------------------------
// Device lists

export type ListAction =
  | 'first'
  | 'add'
  | 'remove'
  | 'replace'
  /** In a full list: one device goes and one that showed its code comes, in one entry. */
  | 'swap'
  | 'recovery_add'
  | 'recovery_remove'
  /** A device that comes back with the passkey takes the place of another, also where there is room. */
  | 'recovery_replace';

/** An entry, read. `bytes` stay what counts. */
export type ListEntryView = {
  account: Uuid;
  identity: Hash;
  number: number;
  previous: Hash | null;
  hash: Hash;
  action: ListAction;
  device: Uuid;
  deviceClass: DeviceClass;
  /** Who signed it: the device itself for `first` and `replace`. */
  by: Uuid;
  /** Whose place was taken: for `swap` and `recovery_replace` alone. */
  gone: Uuid | null;
  /** The recovery key whose passkey was touched for it, beside the device that signed. */
  touchedBy: Uuid | null;
  time: UnixSeconds;
};

export type ListedDevice = {
  device: Uuid;
  deviceClass: DeviceClass;
  since: UnixSeconds;
  addedBy: Uuid;
  /** Within `newDeviceNoticeSeconds`. */
  isNew: boolean;
};

export type ListView = {
  account: Uuid;
  identity: Hash;
  number: number;
  hash: Hash;
  devices: readonly ListedDevice[];
  hasRecoveryKey: boolean;
};

export type ContactView = {
  account: Uuid;
  state: ContactState;
  /** The newest list known. */
  list: ListView | null;
  /**
   * When another identity took the place of the known one, one of before included: one quiet line in the
   * chat. Of the own account: when the server gave it another identity, or its own one back.
   */
  identityChangedAt: UnixSeconds | null;
  firstSeen: UnixSeconds | null;
  /** True as long as the person has the same identity. A new device does not end it. */
  compared: { at: UnixSeconds; stillTrue: boolean } | null;
  /**
   * Of the own account with `fraud`, else false: one of the two entries is one that this device signed and
   * gave up with `lists.release`. It can explain them and excludes nothing.
   */
  isOwnSecond: boolean;
  /** Null for the own account, for somebody without a list, and when `OpenInput.log` is null: then nothing is checked. */
  log: ListInLog | null;
};

/**
 * `silent`: the log did not confirm this list, or not yet, and stops nobody. `differs`: it names another list, or has
 * nothing that holds under this one name for a day while it answers for others.
 */
export type LogSays = 'agrees' | 'silent' | 'differs';
/** What the log of keys says of a person's list and handle. */
export type ListInLog = {
  says: LogSays;
  /** When it last named the list, whether or not an entry came since. */
  agreedAt: UnixSeconds | null;
  /** When it last said something else or nothing, although it was there. Null: nothing is open. */
  missedAt: UnixSeconds | null;
  /** The handle was asked for and is not confirmed yet. */
  isHandleOpen: boolean;
};

export type LearnInput = {
  account: Uuid;
  /** Every entry this device does not have yet, in order. Of a new identity, all. */
  entries: readonly Uint8Array[];
  /**
   * The account's newest list in the log, or null when there is none. Nothing is refused for what it says or for a
   * proof that does not hold: `contact.log` of the answer tells. Without `OpenInput.log` a proof is refused.
   */
  proof: LogProof | null;
  /** With the first keys of a person: the handle on the screen and its entry, null when the server gave none. */
  handle: { handle: string; proof: LogProof | null } | null;
  now: UnixSeconds;
};

/** What changed. Nobody is told of the devices of a contact; the own ones get a notice. */
export type LearnedList = Moved & {
  contact: ContactView;
  news: readonly ListEntryView[];
  /** There was a proof of the list that holds now, whatever it says. False for the own account. */
  isProved: boolean;
};

export type SignedEntry = Moved & { entry: Uint8Array; view: ListEntryView };

/**
 * The key of the copy, for the request that carries the entry. `from`: the version it follows, 0 for a copy
 * that begins with it. When somebody goes there is a new version, with a key for everybody who stays. When
 * somebody only comes, `version` is `from` and there is one key, for the one who comes.
 */
export type CopyKeys = {
  version: number;
  from: number;
  /** `to`: a device or a recovery key of the list as it is after the entry. */
  keys: readonly { to: Uuid; sealed: Uint8Array }[];
};
/**
 * `copy` is null when this device has no key of the copy, or an old one, when it takes off itself, and when
 * the last passkey goes. The entry goes to the server as it is. Unless there are keys with it, a copy is due
 * after somebody went: the next device makes the key (`recovery.turn`) before it writes.
 */
export type EntryWithCopy = SignedEntry & { copy: CopyKeys | null };

// ---------------------------------------------------------------------------------------------------
// Linking a device

/**
 * The code the new device shows; `text` goes into the QR code. It holds the hash of `offer` and a random
 * secret that no server ever sees. `offer` goes to the server: keys, a package for the own group and the
 * new device's signature.
 */
export type LinkCode = Moved & {
  request: Uuid;
  text: string;
  offer: Uint8Array;
  expiresAt: UnixSeconds;
};

/** What the old device shows before it asks for the unlock. */
export type LinkRequestView = {
  request: Uuid;
  account: Uuid;
  device: Uuid;
  deviceClass: DeviceClass;
  expiresAt: UnixSeconds;
};

/** What the old device hands to the server. */
export type LinkApproval = Moved & {
  entry: Uint8Array;
  /** Only the device that showed the code can open it, and only one that saw the code can make it. */
  answer: Uint8Array;
  /**
   * The change that brings the new device into the own group, and the one that goes out of it at a swap.
   */
  ownChange: PreparedChange;
  /** As in `EntryWithCopy`. When there is no copy yet, `recovery.begin` before makes one. */
  copy: CopyKeys | null;
};

// ---------------------------------------------------------------------------------------------------
// Chats

/**
 * `invited`: somebody a person of the group has asked in, who is not in it yet. Every device of the group knows
 * them. An app shows them to those who lead the group and to nobody else.
 */
export type Role = 'owner' | 'admin' | 'member' | 'invited';
/** Known to every device of the chat, whole after joining and then by what each change says. */
export type RosterMember = {
  account: Uuid;
  role: Role;
  /** Which change of roles gave it: the smaller, the longer in the role. It decides who follows an owner. */
  since: number;
  /**
   * Null only for `invited`. Any member's change brings it up to date with the person's list; people
   * and roles are changed by an owner or an admin alone.
   */
  identity: Hash | null;
  /** The number of that person's list the group goes by. Every device judges a change by it. */
  listNumber: number | null;
};

/**
 * What the group itself carries about the chat. Every device checks it before it joins. Of the roster it
 * carries the hash, so that its size does not grow with the group.
 */
export type ChatBinding = {
  contractVersion: number;
  kind: ChatKind;
  chat: Uuid;
  period: number;
  suite: number;
  roster: readonly RosterMember[];
  /** The last place of the period before. */
  previousPlace: number | null;
};

export type DevicePackage = DeviceRef & { package: Uint8Array };

/**
 * For the devices that come in. The core cuts the welcome of MLS: `welcome` is the part for all of them,
 * `secrets` what each one needs beside it, and a device is given nothing of another one. The tree goes
 * in pieces, of which a change alters few: the server keeps them by hash and is sent only the others.
 */
export type Invitation = {
  welcome: Uint8Array;
  devices: readonly (DeviceRef & { secrets: Uint8Array })[];
  tree: readonly { hash: Hash; bytes: Uint8Array }[];
  roster: Uint8Array;
};

/**
 * A change, not in force yet. The server stores all of it or nothing. It counts when this device reads
 * it at its place in the queue.
 */
export type PreparedChange = {
  /** Its name for `dropped`. */
  attempt: Uuid;
  chat: Uuid;
  period: number;
  /** The epoch it ends. */
  epoch: number;
  change: Uint8Array;
  invitation: Invitation | null;
  /** Devices it takes out, for the server's own book. */
  removed: readonly DeviceRef[];
  /**
   * The roster it leads to, when people or roles change and no invitation brings it: the server sees no
   * change, and keeps role and `since` of everybody by it.
   */
  roster: Uint8Array | null;
  /** Devices of `add` whose package brings nobody in. Everybody else comes in without them. */
  unusable: readonly UnusableDevice[];
  /**
   * People of `roster` who are not in it, for the group has no room for them: those named first came in. They are
   * named again once there is room. When nothing else is in the change it is `too_many_people`.
   */
  waiting: readonly Uuid[];
  /** One higher with each text or change of this device in this chat. */
  sendNumber: number;
  /** Nothing but new keys. Of these the server takes `renewalsPerDay` in one chat, then says `later`. */
  isRenewal: boolean;
};
export type Prepared = Moved & { prepared: PreparedChange };

/** The client counts it as `absent` until the server has another package of it. */
export type UnusableDevice = DeviceRef & { error: ProtectedErrorCode };

/**
 * A new chat or period. `seal` works at once, and the first text goes to the server in the same request.
 * After its yes `started` is called; after a no, `dropped`.
 */
export type PreparedStart = {
  /** Its name for `started` and `dropped`. */
  attempt: Uuid;
  chat: Uuid;
  period: number;
  /** The epoch it begins with. */
  epoch: number;
  /** The place it takes: one after `previousPlace`, or 1. */
  place: number;
  invitation: Invitation | null;
  /** The roster of a group that nobody else is invited into. An invitation has its own. */
  roster: Uint8Array | null;
  /** In a group alone. In a chat of two such a package refuses the start. */
  unusable: readonly UnusableDevice[];
};
export type Started = Moved & { prepared: PreparedStart; status: ChatBrief };

export type StartInput = {
  chat: Uuid;
  kind: ChatKind;
  /** 1 for the first group of a chat, one more for each new start. Places and send numbers go on. */
  period: number;
  /**
   * The core fills in identities and list numbers. `since` as the server keeps it counts only where this
   * device has no roster of the group itself, and never in a first period, where everybody has 1.
   */
  roster: readonly { account: Uuid; role: Role; since?: number | null }[];
  /** Listed devices that are missing here count as `absent`. */
  packages: readonly DevicePackage[];
  previousPlace: number | null;
  /**
   * The person said yes to this group: out of the client's own notes, and never out of an answer of the
   * server. Without it a later period of a group this device has no record of (after a restore) is `held`.
   */
  isAccepted?: boolean;
  /**
   * As in `ChangeInput`: everybody but the own person. Read where this device has no roster of the group; of
   * one it knows, whoever is new is asked about by `offered`.
   */
  invites?: readonly Uuid[];
  /** As in `ChangeInput`: everybody but the own person who leads. Read where `invites` is. */
  rolesGiven?: readonly { account: Uuid; role: Role }[];
  now: UnixSeconds;
};

export type JoinInput = {
  welcome: Uint8Array;
  secrets: Uint8Array;
  /** All pieces, in the order of the invitation. */
  tree: readonly Uint8Array[];
  roster: Uint8Array;
  /** The place of the start or change that brought this device in. */
  place: number;
  /** What the app believes this chat to be. Anything else is refused. */
  expected: { chat: Uuid; kind: ChatKind; period: number; people: readonly Uuid[] | null };
  now: UnixSeconds;
};
export type Joined = Moved & { status: ChatBrief };

export type ChangeInput = {
  chat: Uuid;
  add: readonly DevicePackage[];
  /** A device in both `remove` and `add` is taken in again. */
  remove: readonly DeviceRef[];
  /** People who come, go or get another role, with this change. Only an owner or admin may. */
  roster: readonly { account: Uuid; role: Role | null }[];
  /**
   * Whom the person of this device invites or lets in, each shown by name and chosen by an own act, and never
   * out of an answer of the server. Whoever comes into the roster and is not here makes the change
   * `not_invited`, and nothing has moved. Whoever stands in the roster already, as `invited` too, is not asked
   * about again.
   */
  invites?: readonly Uuid[];
  /**
   * The roles the person of this device gives with this change, each by an own act and never out of an answer
   * of the server: also the own one, when they hand the group over, and that of somebody new who is to lead.
   * Any other new role makes the change `role_not_given`, and nothing has moved. What is due needs no word:
   * somebody invited becomes a member, and the one who follows the owner leads.
   */
  rolesGiven?: readonly { account: Uuid; role: Role }[];
  now: UnixSeconds;
};

/**
 * What this device has to change, and may, before it sends: devices off a list, on a list, people who
 * said that they leave, and for an owner or admin those whose account is stopped. All three go into one
 * `change`. A listed device without a package on the server is not among them (`absent`).
 */
export type NeededChange = {
  add: readonly DeviceRef[];
  remove: readonly DeviceRef[];
  /** People who go (`role` null), and the one who follows the last owner. */
  roster: readonly { account: Uuid; role: Role | null }[];
};
/**
 * An account the server has stopped, by its word. Suspended, the owner of a group stays its owner;
 * closed for good, whoever has been an admin longest follows, else whoever has been a member longest.
 */
export type StoppedAccount = { account: Uuid; isClosed: boolean };

/** What comes back with every call. */
/**
 * An invitation: the period, and the place in the queue at which this device was let in. Place 0: this was stored
 * by an older version, which did not note it.
 * `moment`: of a group, the newest state in which a device of this person came in, by MLS's `epoch_authenticator`.
 * Period and place come again after the server was set back, and this does not. It is for the own devices alone,
 * inside the encrypted note between them: never in a log or an error, to the server or to other members. Not there
 * in a chat of two, nor in what an older version stored.
 */
export type ChatRequest = { period: number; place: number; moment?: Hash };

export type ChatBrief = {
  chat: Uuid;
  state: ChatState;
  /** What the person is asked, in every state, as long as they have not said yes. */
  request: ChatRequest | null;
  /**
   * Of a group the person has said yes to: what the other own devices are told, and give to `acceptRequest`.
   * Another one when one more of them came in: then it is told again. Null in a chat of two, as long as
   * nobody has said yes here or an own start waits, and where an older version stored the group.
   */
  said?: ChatRequest | null;
  /**
   * Of a group, as long as there is a `request`: the device that let this one in, by the signature of the
   * invitation. Null, or not there, where nobody knows: never a word for anybody. What the roster says of somebody
   * proves nothing, for whoever makes a group writes it. Whether the device is on that person's newest list is
   * for the caller to look at. It is for this device alone: never in a log or an error, nor to the server.
   */
  letInBy?: DeviceRef | null;
  period: number;
  epoch: number;
  /** The last place read. */
  place: number;
  waitsFor: readonly { reason: HeldReason; account: Uuid | null }[];
  /**
   * `status` says which. In a group it holds texts up, as `change_needed`, only when a device has to go:
   * one that only has to come in reads from then on, and somebody who said `leave` goes with the next
   * change, whenever that is taken.
   */
  isChangeNeeded: boolean;
  renewAt: UnixSeconds;
};
/** The whole of it: for a large group only when a screen or a change asks. */
export type ChatStatus = ChatBrief & {
  binding: ChatBinding;
  devices: readonly (DeviceRef & { deviceClass: DeviceClass })[];
  needed: NeededChange | null;
  /** Listed devices the server has no package of. Texts go on without them. */
  absent: readonly DeviceRef[];
  /**
   * People to be taken out by somebody else: this device is neither the owner nor an admin who may.
   * Texts go on; until then the server alone keeps new ones from their devices.
   */
  waitsForLead: readonly Uuid[];
  /**
   * People who said `leave`. They want to leave and have not left: they are in the group until a change has
   * taken them out, and that comes after they left the room.
   */
  wantToLeave: readonly Uuid[];
  /**
   * Whom the last own change was about when it was `not_invited` or `role_not_given`, and as what they would
   * have been in the group. The person is asked by name. It lies in the memory alone, until the next change.
   */
  notGiven: readonly { account: Uuid; role: Role }[];
  /**
   * In a group: people whose list is not known here yet. A text of theirs is opened once their list is
   * here, and never shown before. No own text goes out before either (`held`, `lists_missing`): whoever
   * invited could have put a device of their own under that name.
   */
  unchecked: readonly Uuid[];
  /** The last period of a group that was refused here for its people or roles. Not stored. */
  offered: OfferedPeriod | null;
  hasWebDevice: boolean;
};

/**
 * A period of a group that does not follow from what is known here. It may be true, when this device missed
 * changes (`isBehind`), or somebody took the group over, or the server keeps back what somebody's list says
 * (`fallsBack`). The person is shown who leads, who is in it and whose list falls back, and says yes with
 * `askAgain`, or leaves it. The yes counts for exactly what is in here, and for no other period.
 */
export type OfferedPeriod = {
  period: number;
  /** Who began it, or brought this device in. */
  by: Uuid;
  hash: Hash;
  roster: readonly { account: Uuid; role: Role; since: number }[];
  /**
   * Who leads by this period, and who by the roster of this device: its owner, or whoever follows one who
   * wants to leave. They may be two people. In an own start the first is whom the room names.
   */
  leadsAsOffered: Uuid | null;
  leadsByKeys: Uuid | null;
  /** Against what this device knows. `role` null: somebody who is not in it any more. */
  changes: readonly { account: Uuid; role: Role | null }[];
  /** This device missed changes. */
  isBehind: boolean;
  /**
   * Of whom the group went by a longer list (`from`) than this period does (`to`), which nobody can show here.
   * `devices` were not in the group and come in with the period: the person may have taken them off. Of an own
   * start they are those that would come in. The list is empty in every ordinary case.
   *
   * An entry may name no device, also when nothing else differs: nobody comes back then, and the longer list
   * may have held a newer device of theirs that is missing now. It is asked about like every other one.
   * Without a yes the period is refused and the chat does not go on.
   */
  fallsBack: readonly {
    account: Uuid;
    from: number;
    to: number;
    devices: readonly DeviceRef[];
  }[];
};

export type SealInput = {
  chat: Uuid;
  message: Uuid;
  time: UnixSeconds;
  replyTo: Uuid | null;
  /**
   * The `mark` of the text in `replyTo`, as `open` or `seal` gave it out. In a group a reply without it is
   * `malformed`, and so is a `remove`: somebody else can write other words under the same id.
   */
  replyMark?: Hash | null;
  content: ProtectedContent;
  /** Handles of `sealFile`, in the order `content` counts them. */
  files: readonly Uint8Array[];
};
/** The same envelope is sent again until the server has answered. */
export type SealedText = Moved & {
  message: Uuid;
  period: number;
  epoch: number;
  envelope: Uint8Array;
  /** What other texts name this one by, beside its id. The same when it is sealed again. Kept with the text. */
  mark: Hash;
  /** One higher with each envelope of this device; the server refuses a step back. */
  sendNumber: number;
  /** Kept with the text by this device alone; the server gets `removeHash`. */
  removeToken: Uint8Array;
  removeHash: Hash;
  status: ChatBrief;
};

/** `start` has no bytes: whoever is in the new period has an invitation at that place. */
export type EnvelopeKind = 'text' | 'change' | 'start';
export type Envelope = {
  chat: Uuid;
  period: number;
  place: number;
  kind: Exclude<EnvelopeKind, 'start'>;
  message: Uuid | null;
  bytes: Uint8Array;
};

export type OpenedText = {
  type: 'text';
  place: number;
  message: Uuid;
  from: DeviceRef;
  time: UnixSeconds;
  replyTo: Uuid | null;
  /**
   * The `mark` of the text that is answered. **An answer belongs to the text whose id and mark both fit, and to
   * no other.** Null in a text of an older version: in a chat of two its id is enough then, in a group the
   * text it answers counts as not here.
   */
  replyMark: Hash | null;
  /**
   * What other texts name this one by, beside its id. The core makes it out of the author, the id, the words,
   * the reply and the files, with random bytes of this one message as the key, so it says nothing to somebody
   * who does not have the text. Null in a text of an older version.
   */
  mark: Hash | null;
  content: ProtectedContent;
  /** Sealed for this device; `openFile` takes them. No key is in reach of the caller. */
  files: readonly Uint8Array[];
  /**
   * SHA-384 over the words, the reply and the files. The same text sealed again has the same one. It
   * stays on the device and is never sent.
   */
  contentHash: Hash;
  /** Running numbers of this sender that never came. */
  missingBefore: number;
  /**
   * The last text its author had read when this one was sealed, in the order of the author's device. Its
   * own texts count once the server has given them back; places without a text, changes and what could not
   * be read do not. It goes on through a new period, and through `follows` into another chat of the same
   * two: then `place` is 0, for places are of one chat alone. Null when there was none, and in a text of a device
   * that did not say it yet. The author's word: the core does not judge it, whoever shows the texts
   * compares place, id and `mark`. Without a mark, from an older version, place and id have to do.
   */
  authorRead: { place: number; message: Uuid; mark: Hash | null } | null;
  /**
   * In a chat of two: the newest text of the other person that its author's device had read, whoever has
   * written since. It goes on as `authorRead` does. Null in every other kind of chat, when there was none,
   * and in a text of a device that did not say it yet.
   */
  readOfOther: { message: Uuid; mark: Hash | null } | null;
  /**
   * In a chat of two: how many texts of the other person were missing for its author's device, from the
   * first one it heard of each of their devices up to `readOfOther`. It only grows. Whoever takes
   * `readOfOther` for a sign that everything before it has arrived looks here first. What came and could
   * not be opened counts as missing, and so does a text in a later version of the format. A kind of content
   * that this device does not know yet has arrived.
   */
  missedOfOther: number;
  /** The sender's own list is newer than the one known here: it is fetched before anything is sent. */
  newerLists: boolean;
  /**
   * Its device is not on its person's list any more, as this device knows it: a phone that was lost, or
   * changed since. The text may still be a true one of before that.
   */
  isFormer: boolean;
};
export type OpenedChange = {
  type: 'change';
  place: number;
  by: DeviceRef;
  added: readonly DeviceRef[];
  removed: readonly DeviceRef[];
  /** People who came, changed or left (`role` null) with it. */
  roster: readonly { account: Uuid; role: Role | null }[];
  /** Our own change, now in force. */
  isOwn: boolean;
};
export type Opened = Moved & {
  item:
    | OpenedText
    | OpenedChange
    /** This device was taken out; its keys for the chat are gone. */
    | { type: 'out'; place: number; by: DeviceRef }
    /**
     * Could not be read. The place is passed; a change of this kind makes the chat `broken`. A text that
     * is `too_new` is whole and comes from a later version of the application.
     */
    | {
        type: 'unreadable';
        place: number;
        kind: Envelope['kind'];
        error: ProtectedErrorCode;
        /** Who wrote the text, where that much was certain: always with `log_split`. */
        from: DeviceRef | null;
      };
  status: ChatBrief;
};
/** What a page of envelopes came to: the items in their order, and why the next one was not opened. */
export type OpenedPage = Moved & {
  items: readonly Opened['item'][];
  /** What `open` would throw for the envelope after the last item. Null when all were opened. */
  stopped: ProtectedErrorCode | null;
  status: ChatBrief;
};

// ---------------------------------------------------------------------------------------------------
// What people write, inside the encryption. JSON in UTF-8, at most `PROTECTED_BYTES_MAX.body`.

export type ProtectedFile = {
  kind: 'photo' | 'video' | 'file';
  /** Which of `files` holds the thing itself, and which its small picture. */
  file: number;
  thumb: number | null;
  name: string | null;
  contentType: string;
  bytes: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
};

/**
 * The server's id of each stored file, in the order of the handles that go with the content; `POST
 * /chat-files/links` takes them. `seal` refuses another number than there are handles (`malformed`). A text of
 * somebody else is given out all the same: its words are shown, and its files as damaged. None: no handles.
 */
export type Stored = { stored?: readonly Uuid[] };

/**
 * Another text of the same author, by its id and its mark: "Send again" under one that may not have been read
 * names it. Whoever has both and finds the same words in them shows one. A version that does not know this
 * shows both.
 */
export type TextBefore = { message: Uuid; mark: Hash | null };
export type ProtectedContent =
  | ({
      t: 'text';
      body: string | null;
      files: readonly ProtectedFile[];
      again?: readonly TextBefore[];
      /**
       * It goes once more by itself, for a device that came back with a passkey: when it was written. There it stands
       * at that time. Without it, it is a text of now.
       */
      writtenAt?: UnixSeconds;
    } & Stored)
  /** `user`: the profile of a member. Where a press leads is built from kind, slug and id alone. */
  | {
      t: 'shared';
      body: string | null;
      kind: 'office' | 'person' | 'user';
      id: Uuid;
      /** The sender's word for what was shared, one line that is drawn as text and nothing else. */
      title: string | null;
      /** One part of an address of the application: small letters, digits, `-`, `_` and `.`. */
      slug: string | null;
    }
  /** From a device of the author. Only then is the text deleted elsewhere. */
  /**
   * Takes back a text of the same author: account, id and `mark` have to fit. Without a mark, from an older
   * version, it counts in a chat of two and not in a group.
   */
  | { t: 'remove'; message: Uuid; mark?: Hash | null }
  | { t: 'group_name'; name: string }
  /** This person leaves; any other device takes the devices out. */
  | { t: 'leave' }
  /** "I'll help", sent by the helper's own device. */
  | { t: 'help'; body: string }
  /** The own group alone, all below. */
  | { t: 'own_contact'; contact: OwnContactNote }
  | { t: 'own_chat'; chat: OwnChatNote }
  /** All blocked people. */
  | { t: 'own_blocked'; people: readonly Uuid[] }
  /**
   * Closes the small part: contacts, chats, blocked people, drafts. A new device is `active` only after
   * it. The history follows.
   */
  | { t: 'own_summary'; contacts: number; chats: number }
  /** What a device is called, 60 letters at most, for the person's other devices alone. */
  | { t: 'own_device'; device: Uuid; name: string }
  /** What this person has read, sent together after a pause. */
  | { t: 'own_read'; chats: readonly { chat: Uuid; place: number }[] }
  /**
   * "Delete conversation": up to the place this device had read itself. Another device does it once it has
   * read that far, never before: the place is no reason to keep back what comes. `onTheirWay`: own texts
   * that were deleted with it before anybody knew whether they had arrived. Wherever they come, they are
   * not shown. Absent in the word of an older version.
   */
  | { t: 'own_cleared'; chat: Uuid; place: number; onTheirWay?: readonly Uuid[] }
  | { t: 'own_draft'; chat: Uuid; body: string | null; time: UnixSeconds }
  /** History for a new device, the newest first: a file of `HistoryLine`s, one JSON object a line. */
  | ({ t: 'own_history'; request: Uuid; part: number; parts: number } & Stored)
  /** Sent again after a break, with the last part that came. */
  | { t: 'own_history_wanted'; request: Uuid; device: Uuid; after: number | null }
  /** Packages of a new device, one for each chat, for the device that takes it in: `count` files. */
  | ({ t: 'own_packages'; device: Uuid; count: number } & Stored);

/** A person who was ever protected, and what the screens show before anything is fetched. */
export type OwnContactNote = {
  account: Uuid;
  identity: Hash;
  listNumber: number;
  listHash: Hash;
  firstSeen: UnixSeconds;
  comparedAt: UnixSeconds | null;
  handle: string | null;
  name: string | null;
  picture: string | null;
};
/** The part of the note that the core holds a list against. */
export type RecalledContact = Pick<
  OwnContactNote,
  'account' | 'identity' | 'listNumber' | 'listHash' | 'firstSeen' | 'comparedAt'
>;
export type OwnChatNote = {
  chat: Uuid;
  kind: ChatKind;
  /** The other one of two. An id alone says nothing: the server may give it to another chat. */
  person: Uuid | null;
  period: number;
  isRequest: boolean;
  /** As in `ChatBrief`: only the person's own yes ends it, also on a device that comes back. */
  waitsForYes: boolean;
  /**
   * The invitation the person said yes to, as the device they pressed on had it. None when they said it before
   * that device was in the chat, and not there from an older version. In a chat of two the yes is to the
   * person, and counts whatever stands here.
   */
  request?: ChatRequest | null;
  /** Who is in it, so that a device that comes back can name the chat before it is in it again. */
  people: readonly Uuid[];
  readPlace: number;
  clearedAt: UnixSeconds | null;
  /** Null: not muted. 0: until the person says otherwise. */
  mutedUntil: UnixSeconds | null;
  pinnedAt: UnixSeconds | null;
};
export type HistoryLine = {
  chat: Uuid;
  message: Uuid;
  from: Uuid;
  time: UnixSeconds;
  /**
   * Where the server has placed it in `chat`: the order everybody in it sees, whatever clock the author goes by.
   * Not there when this device did not know it, and in lines from before there was this field.
   */
  place?: number;
  replyTo: Uuid | null;
  /** As in `OpenedText`, so that answers find their text on a new device and after a restore too. */
  replyMark?: Hash | null;
  mark?: Hash | null;
  content: ProtectedContent;
  /** Sealed for the new device by the core. */
  files: readonly Base64Url[];
};

// ---------------------------------------------------------------------------------------------------
// Comparing

export type SafetyNumber = {
  /** Twelve groups of five digits; the half of the smaller account id first. */
  digits: readonly string[];
  /** For a QR code: both fingerprints. */
  code: string;
  own: ListView;
  other: ListView;
};
export type Comparison = Moved & { matches: boolean; contact: ContactView };

// ---------------------------------------------------------------------------------------------------
// Files

/**
 * A file is encrypted in pieces of `filePieceBytes`, all full but the last. Pieces are taken in order.
 * Thumbnails are files of their own. The handle is sealed for this device.
 */
export interface FileSealer {
  /** Encrypted size, for the upload. */
  readonly sealedBytes: number;
  piece(plain: Uint8Array): Promise<Uint8Array>;
  finish(): Promise<{ handle: Uint8Array }>;
  cancel(): void;
}
export interface FileOpener {
  readonly plainBytes: number;
  /** Throws `file_damaged` at the first wrong piece. Nothing is shown before `finish`. */
  piece(sealed: Uint8Array): Promise<Uint8Array>;
  finish(): Promise<void>;
  cancel(): void;
}

export type FileWatch = {
  /** Bytes read so far, and all there are. */
  progress?: (done: number, whole: number) => void;
  /** Ends it with `file_cancelled`, and nothing of the new file is left. */
  signal?: AbortSignal;
};
/**
 * From file to file on a phone: none of the bytes pass through JavaScript, and other calls are answered in
 * between. Files are named as `file://` addresses; one of another application (`content://`) is copied first.
 *
 * The new file lies in a folder of the module, under a random name and out of every backup. It has that name
 * only once it is whole and its end is proven. Whoever asked for it deletes it after use. The folder is
 * emptied when the application starts and by `erase`.
 */
export interface FilesOnDisk {
  /** Can be read while the phone is locked, for an upload that goes on. */
  seal(
    from: string,
    watch?: FileWatch,
  ): Promise<{ handle: Uint8Array; file: string; plainBytes: number; sealedBytes: number }>;
  /** `extension`: for the application that shows it, up to eight letters and digits. */
  open(
    handle: Uint8Array,
    from: string,
    watch?: FileWatch & { extension?: string },
  ): Promise<{ file: string; plainBytes: number }>;
}

// ---------------------------------------------------------------------------------------------------
// Recovery: the sealed copy of a person's chats, and the passkeys that bring a device back

/**
 * What a passkey gave. On the web a page asks for it and hands it over. On a phone the module asks
 * (`PhoneCore.askPasskey`), keeps the secret, and names it here: it never passes through JavaScript.
 */
export type PasskeySecret =
  { type: 'prf'; credential: Base64Url; output: Uint8Array } | { type: 'asked'; id: Uuid };

/** The salt both platforms ask the passkey with. */
export const PASSKEY_PRF_SALT = 'protected-chat recovery v1';

/**
 * Stands for a passkey that was touched. It opens nothing by itself and is worth nothing outside this core.
 * What stands behind it is in the memory alone: until `restore` was `accepted`, `letGo`, or
 * `passkeyHeldSeconds` later. After that a call that names it is `passkey_cancelled`.
 */
export type HeldPasskey = Uuid;

/**
 * "With the touch of a passkey": its signing key signs the same entry beside the device. `held` is what was
 * touched, `passkey` the `sealed` of its `SealedPasskey`, as the server has it.
 *
 * Who came first wins. A device takes off itself, every one that came after it, and the passkeys that such a
 * later one added, whenever it wants. Any other passkey goes with a touch alone. For an earlier device, and to
 * add a passkey, it has to be on the list for `newDeviceNoticeSeconds`, or a passkey of the list is touched.
 * The device that began the list adds one without that. Else the call is `passkey_needed`.
 */
export type PasskeyTouch = { held: HeldPasskey; passkey: Uint8Array };

/** What the server keeps of one passkey for as long as its key is on the list. */
export type SealedPasskey = {
  /** The id of the recovery key on the list. */
  device: Uuid;
  credential: Base64Url;
  /** The signing key of the recovery: random, made with the touch, and sealed for this passkey alone. */
  sealed: Uint8Array;
};
/** A key of the client's own store, sealed for one passkey of the list. */
export type StoreKey = { device: Uuid; sealed: Uint8Array };
export type RecoverySetup = EntryWithCopy & { passkey: SealedPasskey };

/** A piece as the server takes it. Number 0 is the front. `key`: the version of the key it is sealed for. */
export type ArchivePiece = Moved & {
  number: number;
  revision: number;
  key: number;
  bytes: Uint8Array;
};
export type ArchiveLine =
  | { a: 'contact'; note: OwnContactNote }
  | { a: 'chat'; note: OwnChatNote }
  | { a: 'text'; line: HistoryLine };

/** What a front says. `data` is the client's, as it was written. */
export type ArchiveFront = {
  data: string;
  revision: number;
  /**
   * The pieces, the highest number first. Those that an older front named stay, though this one leaves them
   * out: no device takes one away. The server may not have such a one any more.
   */
  pieces: readonly { number: number; revision: number }[];
  /**
   * A device of the list signed this one, and nobody can read it: `data` is empty, and `pieces` are those
   * known before. The next front comes after it all the same, written from what this device has. From
   * `restore` also when no key opened anything: this device made the next one then, and what was written
   * before stays with the server until a key of before turns up.
   */
  isDamaged: boolean;
  /**
   * The newest texts may be missing, and the person is told so. Something newer was given or named, and nothing
   * here opens it, or the server did not give it. Or this device knew a newer front. Or the writer of this one
   * was taken off, and the key that came with that, which names the front to go by, is not here.
   */
  isBehind: boolean;
  /**
   * The writer of this front left by itself, as its own signed entry says, and nobody has turned the key since.
   * Nothing says that something is missing, so it is never shown: the next key stands for the front. Never
   * together with `isBehind`.
   */
  isUnconfirmed: boolean;
};

export type RecoveryView = {
  state: RecoveryState;
  /** The recovery keys on the own list. */
  passkeys: readonly {
    device: Uuid;
    /** When it was added. */
    since: UnixSeconds;
    /**
     * The device that added it, by the id it has now, or had last. When that one goes the person is asked, with
     * the date, whether the passkey goes too: whoever holds it opens the copy for as long as it is on the list. None
     * ever goes by itself.
     */
    addedBy: Uuid;
    /** False alone for one that this device made without having seen its passkey open the copy. */
    isChecked: boolean;
  }[];
  /**
   * The copy as this device knows it. `isKeyOld`: before this device writes it has to `turn` the key, for
   * somebody went from the list since, a device made it that came onto the list after this one, it lacks an
   * older version that this device has, or it never counted.
   * `front`: the revision of the newest front this device read or knows to be taken. Null: it has to look
   * (`seen`) before it writes one.
   * `inDoubt`: the numbers of the pieces this device made and does not know whether the server has them. The
   * front it saw does not name them, or it was started anew since. They stay until `found`, and no front is
   * written before that.
   */
  copy: {
    version: number;
    isKeyOld: boolean;
    front: number | null;
    inDoubt: readonly number[];
  } | null;
};

/** What the server gives to whoever touches a passkey: the list and the copy that belong together. */
export type GivenBack = {
  /** The whole list. */
  entries: readonly Uint8Array[];
  /** `sealed` of `SealedPasskey`. */
  passkey: Uint8Array;
  /**
   * The keys that were sealed for this passkey, the newest first, each with the version that the server names
   * beside it, all of one copy. Empty when there is no copy. Give all there are, up to `copyVersions`: every
   * one that opens counts, so that one that a thief made hides nothing.
   */
  copies: readonly { version: number; sealed: Uint8Array }[];
  /** The one that counts first, then the ones before. Empty when there is none. */
  fronts: readonly Uint8Array[];
  /**
   * For `restore`: what the log has under the own account. Does it name a longer list than `entries` or another one,
   * nothing is signed (`list_older`), and neither when it names another identity (`log_behind`): try again in some
   * minutes. Left out or null: the log was not there, and nobody waits.
   */
  proof?: LogProof | null;
};

export type RecoveredDevice = Moved & {
  /** The new device's entry, signed by the recovery key. */
  entry: Uint8Array;
  /** Null when the server had no copy, or has the entry already. */
  copy: CopyKeys | null;
  front: ArchiveFront | null;
};

// ---------------------------------------------------------------------------------------------------
// The log

/** What somebody named in a text. It is that person's word: the log has not confirmed it. */
export type NamedLogState = {
  /** Of the log this application goes by. Of the root a text says the first 28 bytes. */
  state: LogState;
  chat: Uuid;
  account: Uuid;
  /** Since when a word of this person waits for the log. */
  since: UnixSeconds;
};
/** A state as the log signed it. The core checks the signature and nobody else has to. */
export type SignedLogState = {
  state: LogState;
  /** When this was the newest state, by the log's word. */
  time: UnixSeconds;
  /** Which key signed: SHA-384 of the public one. */
  signer: Hash;
  signature: Uint8Array;
};
/** What `akd` proves, as bytes of its own format. */
export type LogProof = SignedLogState & {
  /** `lookup`: the newest value of a name. `history`: its values since the one checked last. */
  type: 'lookup' | 'history';
  bytes: Uint8Array;
};
export type LogName = { type: 'account'; account: Uuid } | { type: 'handle'; handle: string };
export type LogValue =
  | { type: 'account'; identity: Hash; number: number; listHash: Hash }
  | { type: 'handle'; account: Uuid };
export type LogKeys = {
  /** Public key of the log's name-hiding function, 32 bytes. Part of the app, never the server's word. */
  vrf: Uint8Array;
  /** The first state this app accepts. */
  first: LogState;
  /** Public keys of ML-DSA-44 that sign the states: the one in use, and the one kept in reserve. */
  signers: readonly Uint8Array[];
};

export type OwnLogCheck = Moved & {
  result:
    | 'fine'
    /**
     * The log still lacks the newest own entry, `ownEntryInLogSeconds` after it was made, or nobody
     * holds the own handle there any more: the person is warned. By the time of the state, so that a log
     * that stands still warns nobody.
     */
    | 'not_there_yet'
    /** An entry under this name that none of the own devices made. */
    | 'foreign_entry';
  /** The newest first. Null: the name was given up there. */
  values: readonly { value: LogValue | null; epoch: number }[];
};

// ---------------------------------------------------------------------------------------------------
// The core

export type OpenInput = {
  account: Uuid;
  deviceClass: Exclude<DeviceClass, 'recovery'>;
  /**
   * `trusted` keeps the key of the records in the system's store. `session` keeps it in memory alone:
   * after the tab or the app is closed the records are waste.
   */
  keep: 'trusted' | 'session';
  /** Every record of the core but those of the chats, which are opened one by one. */
  records: readonly StateRecord[];
  log: LogKeys | null;
};

/** One device of one account. Calls are answered in the order they are made. */
export interface ProtectedCore {
  /** True only for the core of `testing/`, which protects nothing. */
  readonly isFake: boolean;
  readonly device: { account: Uuid; device: Uuid; deviceClass: DeviceClass };

  /** Makes keys for a device without any. `writes` is empty when there were some. */
  begin(now: UnixSeconds): Promise<Moved & { state: DeviceState; list: ListView | null }>;
  close(): Promise<void>;
  /** Sign-out: forgets the key of the records, so that whatever is left of them is waste. */
  erase(): Promise<void>;

  readonly lists: {
    /** Entry 1, for an account without a list. */
    first(now: UnixSeconds): Promise<SignedEntry>;
    /** A new identity after all devices were lost. */
    reset(now: UnixSeconds): Promise<SignedEntry>;
    /**
     * Of the copy: read its newest front first (`recovery.seen`), for the new key names it. A device that
     * takes off itself makes no key, for it would know it: the next one does (`recovery.turn`).
     */
    remove(device: Uuid, now: UnixSeconds, touch?: PasskeyTouch | null): Promise<EntryWithCopy>;
    /** This device, whose keys lost their place, under new keys. */
    replace(now: UnixSeconds): Promise<EntryWithCopy>;
    /**
     * The own entry stands: the server took it, and the keys of the copy that were made for it count. A
     * device that came back with a passkey is `active` from here on.
     */
    accepted(entry: Uint8Array): Promise<Moved & { list: ListView }>;
    /**
     * Gives up an entry this device signed, so that another one can be signed under its number. Only when it
     * never left the device, or when the server has refused it for good and the person has pressed again.
     * Never by itself: whoever kept the first one then has two.
     */
    release(entry: Uint8Array): Promise<Moved>;
    learn(input: LearnInput): Promise<LearnedList>;
    /**
     * What the copy or another own device says of people, before the first `learn` of any of them. Else a new
     * device meets everybody for the first time, and a server could show it somebody else unnoticed. With
     * it the list that comes is held against the word: another identity is a change with its line, a shorter
     * list `list_older`, another one `list_fraud`. Whoever this device knows already stays as they are.
     * `isFormer`: out of the copy of an identity this account had before. What was compared then is over.
     */
    recall(notes: readonly RecalledContact[], isFormer: boolean): Promise<Moved>;
    contact(account: Uuid, now: UnixSeconds): Promise<ContactView>;
    own(now: UnixSeconds): Promise<ListView | null>;
    /**
     * The signed entries of the own list after this number, the oldest first, to hand them back to a server
     * that has lost them. Nothing is signed by it. Without an entry that was not `accepted` or was given up,
     * and empty when two versions of the own list were seen.
     */
    ownFrom(after: number): Promise<Uint8Array[]>;
  };

  readonly link: {
    /**
     * The new device. `entries`: the account's list as the server gives it, never empty. This device signs
     * for that list, and its words count on no other. When the server gives a false one, the old device says
     * `link_mismatch`. A device that has shown a code for one list shows none for another (`link_mismatch`
     * here): it begins anew, with a core opened without records, which has another name and other keys.
     */
    show(now: UnixSeconds, entries: readonly Uint8Array[]): Promise<LinkCode>;
    /** The old device, from its devices screen alone. */
    read(text: string, offer: Uint8Array, now: UnixSeconds): Promise<LinkRequestView>;
    /**
     * After the person unlocked the phone. `gone`: the one device that goes for the new one. Only a full list
     * allows it, and wants it: without it `approve` is `too_many_devices` there. Never this device itself.
     * `touch` as for `lists.remove`, when `gone` came before this device.
     */
    approve(
      request: Uuid,
      now: UnixSeconds,
      gone?: Uuid | null,
      touch?: PasskeyTouch | null,
    ): Promise<LinkApproval>;
    /** The new device. `entries` are the whole list, the own one included. */
    finish(
      input: {
        entries: readonly Uint8Array[];
        answer: Uint8Array;
        join: Omit<JoinInput, 'now'>;
      },
      now: UnixSeconds,
    ): Promise<Moved & { list: ListView; own: ChatBrief }>;
  };

  readonly packages: {
    /** Fresh ones; the last resort one replaces the one before. */
    make(
      count: number,
      withLastResort: boolean,
      now: UnixSeconds,
    ): Promise<
      Moved & {
        packages: readonly { package: Uint8Array; lastResort: boolean; expiresAt: UnixSeconds }[];
      }
    >;
  };

  readonly chats: {
    /** The records of one chat, `chat/<chat>/…`. */
    load(chat: Uuid, records: readonly StateRecord[], now: UnixSeconds): Promise<ChatBrief>;
    unload(chat: Uuid): Promise<void>;
    /**
     * `room`: everybody the room still names, given before a change is made. Whoever wants to leave and is
     * still among them is then not in `needed`: the server would refuse the whole change.
     */
    status(chat: Uuid, now: UnixSeconds, room?: readonly Uuid[] | null): Promise<ChatStatus>;
    /**
     * People and roles of a group this device knows are held against its own roster, as `join` does it, for
     * they are the server's word. `roster_differs` and `list_older` mean the same as there; a yes with
     * `askAgain` lets the same start through.
     */
    start(input: StartInput): Promise<Started>;
    /**
     * The server took the start with this name. Until then the chat is what it was, and nothing behind that
     * place is opened. An answer to anything but the last start or change of this device changes nothing,
     * here and in `dropped`: it came late.
     */
    started(chat: Uuid, attempt: Uuid, now: UnixSeconds): Promise<Joined>;
    /**
     * `roster_differs`: `status` says in `offered` how. `list_older`: a list is missing. Said again after
     * all lists and stopped accounts were asked for it is final: either `offered` is there, or somebody in
     * it has another identity than the one known here, and this device stays out.
     */
    join(input: JoinInput): Promise<Joined>;
    /**
     * The person's own yes to a request or to being in a group, in every state. From here on this device
     * may put something into the queue. Said again, or of a chat that was begun here, it changes nothing.
     * Whoever was out of a group as a person and is put in again is asked anew. So is whoever may have been:
     * this device has missed a change, or the server was set back.
     * `request`: the one of the status that the person was shown, or what another own device `said`. When
     * another one is open by now this is `request_changed`, and nothing was said. What another device said may
     * also name a state this one has not read of yet: it counts here once that was read.
     */
    acceptRequest(chat: Uuid, request: ChatRequest | null, now: UnixSeconds): Promise<Joined>;
    /** Without anything to add or remove it renews the keys. */
    change(input: ChangeInput): Promise<Prepared>;
    /**
     * All listed devices of the people in this chat that have no package on the server, by its word. A
     * device that is no longer named is `needed` again.
     */
    absent(
      chat: Uuid,
      devices: readonly DeviceRef[],
      now: UnixSeconds,
      /** All stopped accounts among them. Without it they stay as they were. */
      stopped?: readonly StoppedAccount[],
    ): Promise<Joined>;
    /**
     * The server took another change or start first, or refused this one. After a start the chat is again
     * what it was before; one that nobody had begun is gone.
     */
    dropped(chat: Uuid, attempt: Uuid): Promise<Moved>;
    /**
     * The server said no to this text. Its running number is void: it is never used again, and the next
     * text names it inside its encryption, so that nobody is told of a missing one. Only after a definite
     * no, never after a lost answer.
     */
    unsent(chat: Uuid, message: Uuid): Promise<Moved>;
    seal(input: SealInput): Promise<SealedText>;
    /** In the order of the places, without a gap but for those the server says have ended. */
    open(envelope: Envelope, now: UnixSeconds): Promise<Opened>;
    /**
     * Several envelopes of one chat, in the order of their places: the same items as `open` one after the
     * other, and stored once, which is many times faster. One that cannot be read costs no other. As with
     * every call the server hears that they were fetched only after the transaction, and nothing else goes
     * out before it. `malformed` without an envelope, or with those of two chats.
     */
    openPage(envelopes: readonly Envelope[], now: UnixSeconds): Promise<OpenedPage>;
    /** Places the server no longer has. A missing change makes the chat `broken`. */
    skip(chat: Uuid, toPlace: number, lostChange: boolean, now: UnixSeconds): Promise<Joined>;
    /**
     * `chat` goes on where `previous` ended, another chat of the same two people: its texts say what was
     * read there until something is read here. Called after `start` or `join` and before the first `seal`,
     * with both loaded; called again it changes nothing, nor does it once a text was read in `chat`.
     * `binding_mismatch` for two chats that are not of the same two people.
     */
    follows(chat: Uuid, previous: Uuid, now: UnixSeconds): Promise<Joined>;
    /**
     * A package with which any device of the chat takes this one in again: `POST …/rejoin`. `asItIs`, the
     * `hash` of what was `offered`, only after the person was shown that and said so: these people and
     * roles are taken, and no others. The invitation or the own start that was refused can be tried once
     * more then. In a chat that is neither `broken` nor `out` it takes the hash that is `offered` now, and
     * is `held` with any other; the package is not needed there.
     */
    askAgain(
      chat: Uuid,
      now: UnixSeconds,
      asItIs?: Hash | null,
    ): Promise<Moved & { package: Uint8Array }>;
    /** Takes away all keys of a chat on this device. */
    forget(chat: Uuid): Promise<Moved>;
  };

  readonly numbers: {
    make(account: Uuid, now: UnixSeconds): Promise<SafetyNumber>;
    /** A scanned code. A match is remembered with the list it holds for. */
    scan(account: Uuid, code: string, now: UnixSeconds): Promise<Comparison>;
    /**
     * The person says that the digits are the same: `code` is the one `make` gave with those on the screen.
     * When it is not the code of now, `matches` is false and nothing is remembered.
     */
    confirm(account: Uuid, code: string, now: UnixSeconds): Promise<Comparison>;
  };

  readonly files: {
    seal(plainBytes: number): Promise<FileSealer>;
    open(handle: Uint8Array): Promise<FileOpener>;
    /** Null in a browser, and with a module of before. */
    readonly onDisk: FilesOnDisk | null;
  };

  readonly recovery: {
    state(now: UnixSeconds): Promise<RecoveryView>;

    /**
     * Takes in what a passkey gave, once for all calls that follow. Two at a time, for a new passkey is added
     * with the touch of one that is there: a third ends the first.
     */
    hold(
      secret: PasskeySecret,
      now: UnixSeconds,
    ): Promise<{ held: HeldPasskey; credential: Base64Url }>;
    letGo(held: HeldPasskey): Promise<void>;

    /**
     * Begins a copy, without a passkey. What was known of one before is dropped here. `copy` has a key for
     * everybody on the list. It can go to the server alone, or with the next entry, which gives the keys
     * again, with one for whoever comes.
     */
    begin(now: UnixSeconds): Promise<Moved & { copy: CopyKeys }>;
    /**
     * Puts a passkey on the list. Begins a copy when this device knows of none. With an old key of the copy
     * it is `copy_key_unavailable`. `touch`: another passkey, one that is on the list already.
     */
    create(
      held: HeldPasskey,
      now: UnixSeconds,
      touch?: PasskeyTouch | null,
    ): Promise<RecoverySetup>;
    /**
     * Whether the passkey really opens everything, with the bytes as the server gives them back. "Ready" is
     * shown only after it. With the same `held` as `create`, so there is no second touch. A device without
     * the key of the copy, or with an older one, has it from here on.
     */
    check(
      held: HeldPasskey,
      given: { passkey: Uint8Array; copy: Uint8Array },
      now: UnixSeconds,
    ): Promise<Moved & { opens: boolean }>;
    /**
     * Takes one passkey off the list, with a touch, but for one that a later device added: `PasskeyTouch`.
     * With the last one the server sets the copy aside. `touch` may be the one of the very passkey that goes.
     */
    remove(device: Uuid, now: UnixSeconds, touch?: PasskeyTouch | null): Promise<EntryWithCopy>;

    /**
     * The 32 bytes of a key of the client's own store, sealed for every passkey of the own list. They stay in
     * that store: with one of the passkeys it opens where the server does not give its part. `name` says
     * which store it is.
     */
    sealHere(name: string, key: Uint8Array): Promise<readonly StoreKey[]>;
    /**
     * For a core of the same account with no records at all, for they may lie in the store that is closed.
     * `archive_damaged`: another passkey, another store, or changed bytes.
     */
    openHere(
      held: HeldPasskey,
      name: string,
      sealed: Uint8Array,
      now: UnixSeconds,
    ): Promise<Uint8Array>;

    /**
     * The key of the copy as the server has it for this device: after a linking, after another device has
     * taken somebody off, and whenever the server names another version than `state`. It says as well that a
     * copy this device began has been taken, and whether the server took the keys that went with an entry: it
     * may have taken the entry alone.
     *
     * `opens` false: it opens nothing here, or contradicts what this device knows. That is no refusal, for it is
     * stored: `state` says `isKeyOld` from here on, also after a new start, and nothing is written before the
     * next key. When `opens` is false, or `isKeyOld` stands in `state` after it, `turn` comes next.
     *
     * After it the client looks at the front (`seen`). When nobody here could read the last one, `front` is
     * `archive_older` until then, for with this key it may open and name pieces that nothing here knows of. So
     * it is after a `check` that brought the key.
     */
    open(sealed: Uint8Array, now: UnixSeconds): Promise<Moved & { opens: boolean }>;
    /**
     * The next version of the key for everybody on the list, without an entry: the one there is counts as old
     * here (`isKeyOld`), or does not open. `from` is the version that the server has, `front` the front that
     * counts there, null when there is none; what the front says is answered. The new key counts after `open`
     * with the own one, once the server has taken it. When another device was faster the server refuses, and
     * its key is opened in place of this one. A device that opened nothing yet needs `front`, or an `open`
     * before, for it says which copy it is.
     */
    turn(given: {
      from: number;
      front: Uint8Array | null;
    }): Promise<Moved & { copy: CopyKeys; front: ArchiveFront | null }>;

    /**
     * The front as the server has it, null when there is none yet. An active device reads it before it
     * writes its first one, and whenever another device was faster. An older one than the key names is taken
     * as well, with `isBehind`, when this device has seen no newer one itself: nobody may have that one any more.
     *
     * Pieces this device made that this front does not name are in doubt from here on (`inDoubt` in `state`).
     */
    seen(
      front: Uint8Array | null,
      now: UnixSeconds,
    ): Promise<Moved & { front: ArchiveFront | null }>;
    /**
     * Any piece at any time, in any order. `archive_older`: the front names a later one. A later one than the
     * front names counts as long as the device that wrote it is on the list. A piece of the former copy that
     * `readFormer` opened is read as well. Whatever in it is no object with a kind (`a`) is left out. What the
     * others say was written by any device of the list, and is for the caller to check.
     */
    read(
      number: number,
      bytes: Uint8Array,
    ): Promise<Moved & { revision: number; lines: readonly ArchiveLine[] }>;
    /**
     * A new piece, or a known one written again: `revision` is one more than the one before, 1 for the first.
     * It goes to the server in one request with the `front` that names it, and never without one. Without an
     * answer, or after a refusal: `seen`, and `found` with what the server has. `malformed`: one of the lines
     * names no kind, or there is half a sign in it.
     */
    piece(
      input: { number: number; revision: number; lines: readonly ArchiveLine[] },
      now: UnixSeconds,
    ): Promise<ArchivePiece>;
    /**
     * What the server has now under the number of a piece that this device made, null when it has none. The
     * next front names it, or leaves it out. Bytes that nobody can read are an answer as well. Without effect
     * for a number of which nothing is open.
     */
    found(number: number, bytes: Uint8Array | null): Promise<Moved>;
    /**
     * The front with the client's own data, about 25 KB with 256 pieces. Asked again before `taken`, it has
     * the same revision. `archive_older` before the one that is there was `seen`,
     * `piece_in_doubt` while `inDoubt` names a number.
     */
    front(data: string, now: UnixSeconds): Promise<ArchivePiece>;
    /** The server has taken the front of this revision, and with it every piece it names. */
    taken(revision: number): Promise<Moved>;

    /**
     * A device without any other one comes back. Nothing is asked of the person again: until the server has
     * taken the entry this may be called as often as needed, also with a longer list, and it gives the same
     * entry. For another `gone` the first one is given up with `lists.release`, else it is `entry_pending`.
     * `list_older`: the server gave a shorter list than the copy knows, and nothing was signed. When the key
     * is due, or none opens, this device makes the next one with its entry. After `lists.accepted` the device
     * is `active` and reads the pieces, the newest first.
     */
    restore(
      held: HeldPasskey,
      given: GivenBack & {
        /**
         * The one device that goes in the same entry. A full list wants it: without it `restore` throws
         * `too_many_devices` there. Where there is room it is for a device the person does not know: that one
         * came before this one, and could take it off again.
         */
        gone?: Uuid | null;
      },
      now: UnixSeconds,
    ): Promise<RecoveredDevice>;

    /**
     * After a fresh start: the copy of a former identity, to read and never to write. `entries` is the list
     * of then, and neither `copies` nor `fronts` is empty. Kept in the memory alone, until `leaveFormer` or
     * the core is closed.
     */
    readFormer(
      held: HeldPasskey,
      given: GivenBack,
      now: UnixSeconds,
    ): Promise<{ front: ArchiveFront }>;
    leaveFormer(): Promise<void>;
  };

  readonly log: {
    /** Null: the name was given up. */
    lookup(
      name: LogName,
      proof: LogProof,
      now: UnixSeconds,
    ): Promise<Moved & { value: LogValue | null }>;
    /**
     * The server had nothing that holds under this name, and after that a proof for another one that does. A day
     * and `logMisses` of them, `logMissApartSeconds` apart, count as `differs`. Without anything from the log in the
     * last hours it changes nothing. Never for "too many requests", which the server says without a name.
     */
    missed(
      account: Uuid,
      of: 'list' | 'handle',
      now: UnixSeconds,
    ): Promise<Moved & { contact: ContactView }>;
    /**
     * The daily look at the own account and handle, with a proof of type `history`. `list_older`: the
     * log has an entry of the own list that this device has not learned. It learns the own list and asks
     * again; is it `list_older` once more, nobody can show that entry, and it is shown as a foreign one.
     */
    own(name: LogName, proof: LogProof, now: UnixSeconds): Promise<OwnLogCheck>;
    /** The number of the newest entry checked, for the query of `GET /chat-log/own`. */
    checked(name: LogName): Promise<number | null>;
    /**
     * States that texts named and this device never saw: the newest word of each person in each chat.
     * The server is asked for each epoch.
     */
    unsettled(): Promise<readonly NamedLogState[]>;
    /**
     * The server's state of that epoch. `split`: who named another root of it, told once. Throws
     * `log_split` when the log itself signed two roots of one epoch.
     */
    settle(given: SignedLogState): Promise<Moved & { split: readonly NamedLogState[] }>;
    newest(): Promise<LogState | null>;
  };

  /**
   * Seals what the client itself keeps, texts above all, with the key of the records. A name starts
   * with `app/`; the core's own records are not opened here. The names stay readable: nothing of a
   * text belongs in one.
   */
  sealRecord(records: readonly StateRecord[]): Promise<readonly StateRecord[]>;
  openRecord(records: readonly StateRecord[]): Promise<readonly StateRecord[]>;

  /** For a device that still has its keys and signs in again. The core refuses another account. */
  proveDevice(input: ProofInput): Promise<{ signature: Uint8Array }>;
}

export type ProofInput = {
  /** 32 random bytes of the server, for this session and one use. */
  value: Uint8Array;
  account: Uuid;
  session: Uuid;
};

export type OpenCore = (input: OpenInput) => Promise<ProtectedCore>;

/** `answer`: JSON of WebAuthn, made of its named fields alone. */
export type PasskeyGiven = { answer: string; secret: PasskeySecret | null };

/** What the module of the phones offers beside `open`. */
export type PhoneCore = {
  open: OpenCore;
  /**
   * The folder for the client's store, a plain database whose values were sealed. The module makes it,
   * keeps it out of every backup and sets the system's file protection on it: open after the first unlock.
   */
  storeDirectory(): Promise<string>;
  /**
   * One window for signing in and, with `isForChats`, for the chats, before any core is open. Without it the
   * passkey is asked for no secret, and `secret` is null. `options` is the request of WebAuthn
   * as JSON without `extensions`: the module adds the salt. `answer` is what the passkey says for signing in,
   * as JSON, without the secret: that stays in the module, for one `recovery.hold` and
   * `passkeyHeldSeconds` at most, and until `forgetPasskey` or the `close` or `erase` of any core. `secret` is null
   * when the passkey gave none; signing in works all the same. `passkey_unsupported` also when a passkey puts the
   * secret into its answer: then nothing is given on.
   */
  askPasskey(options: string, isForChats: boolean): Promise<PasskeyGiven>;
  /**
   * The same for a new passkey, with the request to make one. `canGiveSecret`: the system says that it can.
   * It says so without `isForChats` as well, and makes no secret for it. When `secret` is null all the same,
   * `askPasskey` asks for it. False also when the system says nothing.
   */
  makePasskey(
    options: string,
    isForChats: boolean,
  ): Promise<PasskeyGiven & { canGiveSecret: boolean }>;
  /**
   * Wipes what is kept under this name (`secret.id`) at once: after every use, also of one that failed. A name
   * that is not known, or that the core has taken, is no error.
   */
  forgetPasskey(id: string): Promise<void>;
};

// ---------------------------------------------------------------------------------------------------
// The server

export const PROTECTED_SWITCHES = [
  /** On: the server refuses every readable private message. */
  'protected_only',
  'protected_devices_open',
  'protected_start_open',
  /** Texts alone. */
  'protected_send_open',
  /** Changes of a group: a device that has to leave leaves while nobody may write. */
  'protected_changes_open',
  'protected_files_open',
  'protected_groups_open',
  'protected_recovery_open',
  'protected_reports_open',
] as const;
export type ProtectedSwitch = (typeof PROTECTED_SWITCHES)[number];

/** Beside the errors an application has already. */
export const PROTECTED_SERVER_ERRORS = {
  epoch_over: 409,
  period_over: 409,
  members_changed: 409,
  list_changed: 409,
  /** The entries of this identity are used up, or all but `listReserve` and this one is not for them. */
  list_full: 409,
  /** The clock of the device is more than a day ahead. */
  list_ahead: 409,
  /** Packages whose time has not begun or is over: the clock of the device that made them is wrong. */
  clock_wrong: 409,
  state_old: 409,
  /** A readable private message. The server takes none. */
  chat_protected: 409,
  /** Names the pieces the server does not have. */
  tree_missing: 409,
  /** The sealed copy needs a new key before a piece is written: somebody went. The answer has a `CopyState`. */
  copy_missing: 409,
  /** Another device was faster. The answer has a `CopyState`. */
  copy_moved: 409,
  /**
   * Not one key for each on the list, one from somebody who goes, or a key or piece that no device of the
   * list signed for the place it is sent to.
   */
  copy_invalid: 400,
  copy_full: 409,
  proof_invalid: 403,
  device_not_active: 403,
  /** Only the touch of a passkey on the list takes one off. */
  passkey_touch_required: 403,
  too_many_changes: 429,
  /**
   * For the list of devices and the key of the copy, in the hour after somebody came back with a passkey: from
   * every device but that one. It is no fault. The same goes through after the time the answer names, or at
   * once with the touch of a passkey, where one can be touched for it.
   */
  wait_after_return: 429,
  /** One renewal more than `renewalsPerDay`: `dropped`, and again on another day. */
  later: 429,
  protected_paused: 503,
} as const satisfies Record<string, number>;
export type ProtectedServerError = keyof typeof PROTECTED_SERVER_ERRORS;

/** Rows of the tables. Bytes are `bytea`, times `timestamptz`, numbers `bigint` where they grow. */
export type ProtectedTables = {
  chat_devices: {
    id: Uuid;
    account_id: Uuid;
    device_class: DeviceClass;
    signature_key: Uint8Array;
    status: 'active' | 'removed';
    session_id: Uuid | null;
    /** A day, no time. */
    last_seen_on: string | null;
    created_at: Date;
    removed_at: Date | null;
  };
  /** Insert only. Key: account, identity, number. */
  chat_device_lists: {
    account_id: Uuid;
    identity: Uint8Array;
    number: number;
    hash: Uint8Array;
    entry: Uint8Array;
    created_at: Date;
  };
  /** One `current` per account. */
  chat_identities: {
    account_id: Uuid;
    identity: Uint8Array;
    state: 'current' | 'replaced';
    created_at: Date;
    list_number: number;
    list_hash: Uint8Array;
    /**
     * What the check of the list gave out at that number, written with it. Null, or `state_old` from
     * `checkNext`: all entries are read once, and what that gives out is kept.
     */
    list_state: Uint8Array | null;
    /** The newest device that came back with a passkey, and when. */
    returned_id: Uuid | null;
    returned_at: Date | null;
  };
  chat_key_packages: {
    id: Uuid;
    device_id: Uuid;
    package: Uint8Array;
    last_resort: boolean;
    expires_at: Date;
    claimed_at: Date | null;
  };
  chat_pairings: {
    id: Uuid;
    account_id: Uuid;
    /** Of the new device. */
    session_id: Uuid;
    offer: Uint8Array;
    answer: Uint8Array | null;
    /** The entry that answered it. */
    list_number: number | null;
    expires_at: Date;
    used_at: Date | null;
  };
  /** One for each chat. `conversation_id`, `room_id` or `account_id`: exactly one is set. */
  chat_queues: {
    id: Uuid;
    kind: ChatKind;
    conversation_id: Uuid | null;
    room_id: Uuid | null;
    account_id: Uuid | null;
    period: number;
    epoch: number;
    head_place: number;
    /** Places up to here have ended. */
    ended_place: number;
    /** One higher whenever somebody comes or goes, or the list of somebody in it changes. */
    lists: number;
    created_at: Date;
  };
  /**
   * Key: queue, place. Unique: queue and message. Who sent it is checked while it is taken and is not
   * kept: neither here, nor beside its files, nor in a log.
   */
  chat_envelopes: {
    queue_id: Uuid;
    place: number;
    period: number;
    epoch: number;
    kind: EnvelopeKind;
    message_id: Uuid | null;
    /** SHA-384 of the token its author's device keeps to take it away. Null for a change. */
    remove_hash: Uint8Array | null;
    /** Null for a start, and once it was removed; the place stays. */
    bytes: Uint8Array | null;
    created_at: Date;
  };
  /** One for each start or change that brings devices in, until all of them have taken it. */
  chat_invitations: {
    queue_id: Uuid;
    place: number;
    welcome: Uint8Array;
    roster: Uint8Array;
    /** Hashes of the pieces, in order. */
    tree: Uint8Array[];
  };
  chat_welcomes: {
    queue_id: Uuid;
    place: number;
    device_id: Uuid;
    secrets: Uint8Array | null;
    taken_at: Date | null;
  };
  /** Of an application that gives its part of the keys of browsers, as the next one. */
  chat_stores: {
    account_id: Uuid;
    id: Uuid;
    session_id: Uuid | null;
    aside_at: Date | null;
    aside_identity: Uint8Array | null;
    asked_at: Date | null;
  };
  /** By SHA-384 of the bytes. Goes when no invitation names it and a day has passed. */
  chat_tree_pieces: { hash: Uint8Array; object_key: string; bytes: number; created_at: Date };
  chat_cursors: {
    queue_id: Uuid;
    device_id: Uuid;
    status: 'active' | 'out';
    fetched_place: number;
    /** The last one taken. A lower or equal one is refused with `state_old`. */
    send_number: number;
    /** The package of a device that asks to be taken in again. */
    rejoin_package: Uint8Array | null;
  };
  /** Encrypted objects. The store of objects holds the bytes; nothing says what they are. */
  chat_sealed_files: {
    id: Uuid;
    queue_id: Uuid | null;
    message_id: Uuid | null;
    /** Who uploads. Null as soon as a text names the file. */
    account_id: Uuid | null;
    object_key: string;
    sealed_bytes: number;
    state: 'uploading' | 'ready' | 'gone';
    created_at: Date;
  };
  chat_archives: {
    account_id: Uuid;
    identity: Uint8Array;
    credential: Uint8Array;
    pieces: number;
    /** The recovery key the archive belongs to, and its sealed private half. */
    recovery: Uuid;
    sealed_key: Uint8Array;
    updated_at: Date;
  };
  /** One for each session, taken away when it is used. */
  chat_device_proofs: { session_id: Uuid; value: Uint8Array; expires_at: Date };
  chat_archive_pieces: { account_id: Uuid; number: number; object_key: string; bytes: number };
  /** A report says who, and nothing else. */
  chat_reports: {
    /** Random, made by the app: the same report sent twice is one. */
    id: Uuid;
    account_id: Uuid;
    created_at: Date;
  };
};

// Requests and answers. Every path is under the version prefix of the application.

export type DeviceListAnswer = {
  account: Uuid;
  identity: Hash;
  /** From the number asked for on. */
  entries: readonly Base64Url[];
  proof: LogProofAnswer | null;
  handleProof: LogProofAnswer | null;
  /**
   * Which handle `handleProof` is for: the one the account had when it was read, in lower case. There only
   * beside such a proof. One that a device shows and that differs is out of date, and no lie.
   */
  provenHandle?: string | undefined;
};
export type SignedLogStateAnswer = Omit<SignedLogState, 'signature'> & { signature: Base64Url };
export type LogProofAnswer = SignedLogStateAnswer & { type: LogProof['type']; bytes: Base64Url };
export type InvitationBody = {
  welcome: Base64Url;
  devices: readonly (DeviceRef & { secrets: Base64Url })[];
  /** All pieces by hash, in order, and those the client believes to be new. */
  tree: readonly Hash[];
  pieces: readonly Base64Url[];
  roster: Base64Url;
};
export type ChangeBody = {
  period: number;
  epoch: number;
  change: Base64Url;
  invitation: InvitationBody | null;
  removed: readonly DeviceRef[];
  sendNumber: number;
  /** `lists` of the chat as this device knows it. Another number: `list_changed`. */
  lists: number;
  isRenewal: boolean;
  /**
   * In a group, `roster` of the prepared change: whom it leads to when people or roles change and no
   * invitation brings it.
   */
  roster?: Base64Url | null | undefined;
};
export type StartBody = {
  period: number;
  epoch: number;
  previousPlace: number | null;
  invitation: InvitationBody | null;
  /** In a group that nobody is invited to with it: who is in it. */
  roster?: Base64Url | null | undefined;
  /** Stored with the start, or neither of them. */
  text: TextBody | null;
};
export type TextBody = {
  message: Uuid;
  period: number;
  epoch: number;
  envelope: Base64Url;
  sendNumber: number;
  /** As in a change; a first text beside a start says 0. */
  lists: number;
  removeHash: Hash;
  files: readonly Uuid[];
};
export type EnvelopeAnswer = {
  place: number;
  period: number;
  epoch: number;
  kind: EnvelopeKind;
  message: Uuid | null;
  /** Null for a start and for a message that was removed. */
  bytes: Base64Url | null;
  /**
   * Which device sent a change of a group, by the word of the server: whoever cannot read the change can say
   * whose it was. Missing or null for all else.
   */
  sender?: DeviceRef | null | undefined;
  createdAt: string;
};
export type QueueAnswer = {
  chat: Uuid;
  kind: ChatKind;
  conversationId: Uuid | null;
  roomId: Uuid | null;
  period: number;
  /**
   * The lowest number the next period may have, after a restore of the server's database and until one was
   * begun: above every number that was ever given, so that no device takes a new period for one it knows.
   * Null or missing: one more than this period.
   */
  nextPeriod?: number | null | undefined;
  epoch: number;
  head: number;
  ended: number;
  fetched: number;
  /** A welcome waits for this device at that place. */
  invitedAt: number | null;
  isRequest: boolean;
  /** In a chat of two: the other one, also while this device is not in it yet. */
  person: Uuid | null;
  /** In a chat of two: the newest message this person has read, by its id. */
  read: Uuid | null;
  /** That of the other one. Null in a request, and while one of them has blocked the other. */
  otherRead: Uuid | null;
  /** This person deleted the chat up to that place: the devices erase what they hold of it. 0: never. */
  cleared: number;
  /** No text came since, so it stands in no list. */
  isCleared: boolean;
  /** A hint when to ask for the people and their lists. What binds is the core's own check. */
  lists: number;
  /** Devices that ask to be taken in again, for whoever makes the next change. */
  rejoins: readonly (DeviceRef & { package: Base64Url })[];
};

/**
 * The key of the sealed copy, once for each device and each passkey on the list: beside an entry, or alone.
 * `version` is one after `from`: a key for everybody on the list. It is
 * `from` itself: one for whoever comes with the entry. Whoever takes themselves off gives none. Where somebody
 * goes and no new version comes, the copy is due for one (`isDue`), and the next on the list turns the key
 * before a piece is written. 409 `copy_moved`: `from` is not the version of now, or it is another copy.
 */
export type CopyBody = {
  version: number;
  from: number;
  keys: readonly { to: Uuid; sealed: Base64Url }[];
};
/** `key`: the version of the key it is sealed with. The front piece has the number 0. */
export type CopyPieceRef = { number: number; revision: number; key: number };
/** In the answer itself, or an object to fetch. */
export type CopyPieceAnswer = CopyPieceRef & {
  bytes: number;
  data: Base64Url | null;
  url: string | null;
};
export type CopyState = {
  version: number;
  highest: number;
  /** Nothing is written before there is a new key: 409 `copy_missing` with a `CopyState`. */
  isDue: boolean;
  /** Null: there is none, or it was taken away. */
  revisions: { front: number | null; highest: number | null };
};
export type CopyKeyAnswer = {
  version: number;
  to: Uuid;
  sealed: Base64Url;
  /** When it goes, once its passkey is off the list or the account. Those of before stay until then. */
  until: string | null;
};
export type CopyAnswer = CopyState & {
  copy: Uuid;
  /**
   * The keys, sealed for `to`: the device that asks, or a signing key of the passkey. A device gets the one of
   * now. A passkey gets all those of before too, the newest first, for a device of the list may have made
   * the newest ones for nobody. A passkey that was taken off gets only those of before.
   */
  keys: readonly CopyKeyAnswer[];
  /** `GET /chat-copy/keys` has older ones. A device that comes back asks until there are no more. */
  moreKeys: boolean;
  /**
   * The front pieces they open: that of now if they open it, then the last one of each device under each key,
   * the newest key first. A device can have written one that nobody goes by.
   */
  fronts: readonly CopyPieceAnswer[];
  /** The same for them: `GET /chat-copy/fronts`. */
  moreFronts: boolean;
  updatedAt: string;
  /** Set aside, and to be opened until then. Null for the one that counts. */
  asideUntil: string | null;
  /** The list it was written under, where that is not the list of now. Else null. */
  entries: readonly Base64Url[] | null;
};

export type ProtectedRoutes = {
  'GET /chat-devices': {
    answer: DeviceListAnswer & {
      devices: readonly {
        device: Uuid;
        deviceClass: DeviceClass;
        lastSeenOn: string | null;
        isThis: boolean;
      }[];
      packagesLeft: number;
      /**
       * The list has a recovery key. Like the classes above it is the server's word, and only decides
       * which page a new device shows: nothing may be sent, opened or trusted because of it.
       */
      hasRecoveryKey?: boolean | undefined;
    };
  };
  /** Ties a new session to a device that still has its keys: `proveDevice`. */
  'POST /chat-devices/proofs': {
    body: null;
    answer: { value: Base64Url; session: Uuid; expiresAt: string };
  };
  'POST /chat-devices/proofs/answer': {
    body: { device: Uuid; value: Base64Url; signature: Base64Url };
    answer: null;
  };
  /** `expected` is the number of the entry before. 409 `list_changed`, `list_full`. */
  'POST /chat-devices/entries': {
    body: {
      entry: Base64Url;
      expected: number;
      device: { signatureKey: Base64Url } | null;
      copy?: CopyBody | undefined;
      /** With `recovery_add`, and never else. `sealed`: the passkey's signing key. */
      passkey?: { credential: Base64Url; sealed: Base64Url } | undefined;
    };
    answer: { number: number };
  };
  'POST /chat-devices/packages': {
    body: {
      packages: readonly { package: Base64Url; lastResort: boolean; expiresAt: UnixSeconds }[];
    };
    answer: { left: number };
  };
  /**
   * The server's part of the key of a browser's store, for the live session of its account. Never cached,
   * never logged. `version` is the one the store was sealed with, null for the newest; `isFirst` says that
   * nothing is sealed with it yet. `aside`: "Log out everywhere" was pressed elsewhere. `over`: thirty days
   * ago. `none`: the server gives none, and a store that has none goes on without it.
   */
  'POST /protected-stores/part': {
    body: { store: Uuid; version: number | null; isFirst: boolean };
    answer:
      | { state: 'open'; version: number; part: Base64Url }
      | { state: 'aside' }
      | { state: 'over' }
      | { state: 'none' };
  };
  /**
   * For a listed device: the sessions that wait for the part of a store that was set aside, each with its
   * store; two for one store are two browsers that want the same. `session` opens nothing, `isMine` says
   * that it is the one that reads this, `signedInAt` is its sign-in. `browser` is what the browser says of
   * itself: for the screen, and nothing is decided by it.
   */
  'GET /protected-stores/aside': {
    answer: {
      stores: readonly {
        store: Uuid;
        asideAt: string;
        askedAt: string;
        session: Uuid;
        isMine: boolean;
        signedInAt: string;
        browser: { name: string; system: string } | null;
      }[];
    };
  };
  /**
   * A device that was on the list lets a store have its part again, for the session that was shown and no
   * other. 403 `device_not_active`, 404 where that one has not asked or is over.
   */
  'POST /protected-stores/{id}/open': { body: { session: Uuid }; answer: null };
  'POST /chat-devices/pairings': {
    body: { request: Uuid; offer: Base64Url };
    answer: { expiresAt: string };
  };
  /** `entries`, `answer` and `place` come once it was answered. */
  'GET /chat-devices/pairings/{id}': {
    answer: {
      offer: Base64Url;
      entries: readonly Base64Url[];
      answer: Base64Url | null;
      place: number | null;
    };
  };
  /** The entry and the change of the own group are stored together, or neither. */
  'POST /chat-devices/pairings/{id}': {
    body: {
      entry: Base64Url;
      expected: number;
      answer: Base64Url;
      ownChange: ChangeBody;
      copy?: CopyBody | undefined;
    };
    answer: { place: number };
  };
  /** Needs a sign-in of the last ten minutes. The copy there is is set aside; `copy` begins a new one. */
  'POST /chat-devices/reset': {
    body: { entry: Base64Url; copy?: CopyBody | undefined };
    answer: null;
  };
  /**
   * The lists of up to `peoplePerRequest` people, each from the number known on. Who has no device yet is
   * left out. With `handles` each comes with the proof of its handle.
   */
  'POST /chat-identities': {
    body: {
      people: readonly { account: Uuid; known: number; identity: Hash | null }[];
      handles: boolean;
      /**
       * Asks for what the log of keys says of these people. Only a core with `LogKeys` can use it, and one
       * without them refuses a list that has a proof beside it: whoever does not ask gets none.
       */
      proofs?: boolean | undefined;
    };
    answer: { lists: readonly DeviceListAnswer[] };
  };
  'POST /chat-packages': {
    body: {
      chat: Uuid | null;
      devices: readonly DeviceRef[];
      /**
       * A random id. The same device that asks again with it, for the same chat and the same devices, gets
       * the same packages for fifteen minutes: nothing is taken or counted twice. A server from before
       * this field refuses it.
       */
      request?: Uuid | undefined;
    };
    answer: { packages: readonly (DeviceRef & { package: Base64Url })[] };
  };
  /** Pieces of a large tree ahead of the change that names them, about 1 MB a request. */
  'POST /chat-trees': { body: { pieces: readonly Base64Url[] }; answer: null };
  /** A new chat of two people, a group or the own group. All of it is stored, or nothing. */
  'POST /protected-chats': {
    body: {
      chat: Uuid;
      kind: 'dm' | 'group' | 'own';
      /** The other person of a `dm`. */
      person: Uuid | null;
      room: Uuid | null;
      start: StartBody;
    };
    answer: QueueAnswer;
  };
  'GET /chat-queues': {
    query: { cursor?: string };
    /** `moreRequests`: others wait beside the twenty requests that are named. Missing: none. */
    answer: {
      queues: readonly QueueAnswer[];
      nextCursor: string | null;
      moreRequests?: boolean | undefined;
    };
  };
  /** Null when `known` is still the number. */
  'GET /chat-queues/{id}/people': {
    query: {
      known?: number;
      /** Of a group, with `known`: only the people of whom something moved since, and all the invited. */
      only?: 'moved';
    };
    answer: {
      lists: number;
      /**
       * There when only those who moved are named: who has left since. Whoever is in neither stands as this
       * device knows them.
       */
      gone?: readonly Uuid[] | undefined;
      /**
       * With `gone`: how many are in the group then, without the invited. Whoever comes to another number asks
       * again without `known`.
       */
      count?: number | undefined;
      people: readonly {
        account: Uuid;
        /** `invited`: for those alone who lead the group. Such an invitation does not raise `lists`. */
        role: Role;
        /**
         * In a group, for `start`: which change gave this role, by the last roster. Null when it is not known
         * there, or the role of the room is another by now: the core gives a new number then.
         */
        since?: number | null | undefined;
        /** Whose list it is: with another one it began anew. Null while there is none. */
        identity: Hash | null;
        listNumber: number | null;
        /** In the group by the server's book. */
        devices: readonly Uuid[];
        /** On the list, and without a package. The first one it leaves raises `lists`. */
        absent: readonly Uuid[];
        /**
         * The account is closed for good, and its devices get nothing more. The next device of an owner or
         * admin takes the person out with an ordinary change; until then the others write on.
         */
        isClosed: boolean;
        /**
         * The same until the suspension is over. A suspended owner stays the owner. Missing: no, or whoever asks
         * is a member, who is not told.
         */
        isSuspended?: boolean | undefined;
      }[];
    } | null;
  };
  /**
   * Many chats at once, about 1 MB an answer. With `more` the client asks again from where it is.
   * A chat this device is not in is left out.
   */
  'POST /chat-queues/envelopes': {
    body: { queues: readonly { chat: Uuid; after: number }[] };
    answer: {
      queues: readonly {
        chat: Uuid;
        envelopes: readonly EnvelopeAnswer[];
        head: number;
        ended: number;
        lostChange: boolean;
      }[];
      more: boolean;
    };
  };
  'POST /chat-queues/{id}/texts': { body: TextBody; answer: { place: number; createdAt: string } };
  /** Clears the bytes for whoever has not fetched them. `token` is the author's device's alone. */
  'POST /chat-queues/{id}/removals': {
    body: { message: Uuid; token: Base64Url };
    answer: null;
  };
  'POST /chat-queues/{id}/changes': { body: ChangeBody; answer: { place: number } };
  'GET /chat-queues/{id}/invitation': {
    query: { place: number };
    answer: {
      place: number;
      welcome: Base64Url;
      secrets: Base64Url;
      roster: Base64Url;
      /** In order. A small tree comes with its bytes, a large one with an address for each piece. */
      tree: readonly { hash: Hash; bytes: Base64Url | null; url: string | null }[];
    };
  };
  'POST /chat-queues/{id}/invitation/taken': { body: { place: number }; answer: null };
  'POST /chat-queues/fetched': {
    body: { queues: readonly { chat: Uuid; place: number }[] };
    answer: null;
  };
  /** A chat of two. The id of a message of the other one; it only ever moves on. */
  'POST /chat-queues/{id}/read': { body: { message: Uuid }; answer: null };
  /**
   * Deletes a chat of two for this person: `place` is the last one that was on the screen. A request
   * that waits for this person is declined with it.
   */
  'POST /chat-queues/{id}/cleared': { body: { place: number }; answer: null };
  'POST /chat-queues/{id}/periods': {
    body: StartBody;
    answer: QueueAnswer;
  };
  /** A device that cannot follow asks the others. Its keys on the list have signed the package. */
  'POST /chat-queues/{id}/rejoin': { body: { package: Base64Url }; answer: null };
  /** Looks the id up before it judges its age. */
  'GET /messages/{id}/state': { answer: { stored: boolean; place: number | null } };
  'POST /chat-files': {
    body: { chat: Uuid | null; sealedBytes: number };
    answer: { file: Uuid; upload: { url: string; fields: Record<string, string> } };
  };
  'POST /chat-files/links': {
    body: { files: readonly Uuid[] };
    answer: { links: readonly { file: Uuid; url: string; expiresAt: string }[] };
  };
  /**
   * The sealed copies whoever asks can open, the one that counts first: for a device on the list that one
   * alone, for a session that has just proved a passkey also those that were set aside. None: an empty list.
   */
  'GET /chat-copy': {
    answer: {
      /**
       * Of the passkey, sealed with it: each opens the keys that name it in `to`, and those without `until`
       * sign for the list of now, also when there is no copy. One passkey can have two, of which a device of
       * the list may have made one for nobody. None for a device, which has its own.
       */
      signingKeys: readonly { id: Uuid; sealed: Base64Url; until: string | null }[];
      copies: readonly CopyAnswer[];
    };
  };
  /** The keys of one, those below the version `before`. */
  'GET /chat-copy/keys': {
    query: { copy: Uuid; before: number };
    answer: { keys: readonly CopyKeyAnswer[]; more: boolean };
  };
  /** The front pieces of one, those sealed with a key below the version `before`. */
  'GET /chat-copy/fronts': {
    query: { copy: Uuid; before: number };
    answer: { fronts: readonly CopyPieceAnswer[]; more: boolean };
  };
  /**
   * Without an entry, a key for everybody on the list: version 1 from 0 begins a copy while there is none,
   * and the next version turns the key. Else 409 `copy_moved`.
   */
  'POST /chat-copy': { body: CopyBody; answer: null };
  /**
   * Small pieces, all of them or none. `revision` is one more than that of the piece whose place it takes.
   * 409 `copy_moved` with a `CopyState`: another device was faster.
   */
  'POST /chat-copy/pieces': {
    body: { pieces: readonly (CopyPieceRef & { data: Base64Url })[] };
    answer: null;
  };
  /**
   * Takes pieces away whole, with a front piece that names them no more. No limit of a day holds it up. Their
   * numbers do not come again: what is left of them is written as new pieces.
   */
  'POST /chat-copy/pieces/removed': {
    body: {
      numbers: readonly number[];
      front: { revision: number; key: number; data: Base64Url };
    };
    answer: null;
  };
  /** The newest first, those below `before`; the front piece stands in `GET /chat-copy`. */
  'GET /chat-copy/pieces': {
    query: { copy: Uuid; before: number; limit?: number };
    answer: { pieces: readonly CopyPieceAnswer[]; more: boolean };
  };
  /** The place for a large piece. It counts with `arrived`, and until then the one before it. */
  'POST /chat-copy/pieces/{number}': {
    body: { revision: number; key: number; bytes: number };
    answer: { upload: { url: string; fields: Record<string, string> } };
  };
  /** Its object is there. The front piece that names it comes with it, both or neither. */
  'POST /chat-copy/pieces/{number}/arrived': {
    body: { revision: number; front: { revision: number; key: number; data: Base64Url } };
    answer: null;
  };
  /** Never a text, a file or a part of one: nobody but the people in a chat ever sees any. */
  'POST /protected-reports': {
    body: { id: Uuid; person: Uuid };
    answer: { received: true };
  };
  'GET /chat-log/state': {
    query: { epoch?: number };
    answer: SignedLogStateAnswer;
  };
  /** `account` and `handle` are what `log.checked` gives, left out where it is null. */
  'GET /chat-log/own': {
    query: { account?: number; handle?: number };
    answer: { account: LogProofAnswer; handle: LogProofAnswer | null };
  };
  /** For a watcher outside: that nothing was taken away between two states. No device asks for it. */
  'GET /chat-log/follow': { query: { from: number; to: number }; answer: { proof: Base64Url } };
};
export type ProtectedRoute = keyof ProtectedRoutes;

/** Frames over the open socket. No sender, no size, no text. */
export type ProtectedFrame =
  | { type: 'chat_queue'; chat: Uuid; head: number }
  /** The own list, a pairing or a new identity changed. */
  | { type: 'chat_devices' }
  | { type: 'chat_out'; chat: Uuid }
  /** Somebody has read up to a message: this person on another device, or the other one. */
  | { type: 'chat_read'; chat: Uuid; message: Uuid; isOwn: boolean }
  /** This person deleted the chat up to that place, on another device. */
  | { type: 'chat_cleared'; chat: Uuid; place: number };
