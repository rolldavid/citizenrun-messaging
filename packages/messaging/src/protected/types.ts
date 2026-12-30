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
  /** `0x0022`: ML-KEM-1024, AES-256-GCM, SHA-384, ML-DSA-87. Each period names its own. */
  suite: 0x0022,
  devicesPerAccount: 5,
  groupPeople: 32,
  groupDevices: 160,
  /** Devices added with one change. A larger group is filled by several. */
  addPerChange: 40,
  /** A list without a confirmation for this long holds back the texts of contacts. */
  confirmEverySeconds: 14 * DAY,
  confirmationLastsSeconds: 35 * DAY,
  /** Keys are renewed after this time, in chats where texts came since. */
  renewAfterSeconds: 14 * DAY,
  /** So long a new device counts as new on the own list and cannot remove older ones. */
  newDeviceNoticeSeconds: 7 * DAY,
  linkSeconds: 600,
  linkSymbols: 6,
  envelopesKeptSeconds: 60 * DAY,
  /** How long a sender's device keeps an envelope, to send it again after a server went back. */
  sentKeptSeconds: 7 * DAY,
  packagesPerDevice: 10,
  packageLastsSeconds: 84 * DAY,
  ownLogCheckSeconds: DAY,
  contactLogCheckSeconds: 3 * DAY,
  /** A log state older than this starts no new chat. */
  logStateFreshSeconds: 3 * DAY,
  requestTexts: 3,
  requestLastsSeconds: 30 * DAY,
  changesPerHour: 20,
  challengeSeconds: 600,
  textCharacters: 2_000,
  filesPerText: 10,
  filePieceBytes: 64 * KB,
  /** The largest file before it is encrypted. The application may allow less for a kind. */
  fileBytes: 250 * MB,
  archivePieceBytes: 1 * MB,
} as const;

/** The most bytes of each thing that travels. Whatever is larger is refused before it is read. */
export const PROTECTED_BYTES_MAX = {
  listEntry: 16 * KB,
  confirmation: 6 * KB,
  package: 20 * KB,
  text: 32 * KB,
  /** Forty devices added at once. */
  change: 1 * MB,
  welcome: 512 * KB,
  tree: 3 * MB,
  linkCode: 256,
  linkOffer: 32 * KB,
  linkStep: 32 * KB,
  linkAnswer: 16 * KB,
  compareCode: 256,
  deviceAct: 6 * KB,
  logProof: 256 * KB,
  archiveHead: 8 * KB,
  archiveIndex: 1 * KB,
  body: 16 * KB,
} as const;

/** Every format of our own starts with its number and the version of its layout, 16 bits each. */
export const PROTECTED_FORMATS = {
  deviceName: { number: 1, version: 1 },
  listEntry: { number: 2, version: 1 },
  confirmation: { number: 3, version: 1 },
  binding: { number: 5, version: 1 },
  text: { number: 6, version: 1 },
  linkCode: { number: 7, version: 1 },
  linkSymbols: { number: 8, version: 1 },
  linkAnswer: { number: 9, version: 1 },
  compareCode: { number: 10, version: 1 },
  deviceAct: { number: 11, version: 1 },
  file: { number: 12, version: 1 },
  archiveHead: { number: 13, version: 1 },
  archivePiece: { number: 14, version: 1 },
  record: { number: 15, version: 1 },
  logValue: { number: 16, version: 1 },
  linkOffer: { number: 17, version: 1 },
  archiveIndex: { number: 18, version: 1 },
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
  /** No confirmation for `confirmationLastsSeconds`. */
  | 'unconfirmed'
  /** Two valid entries with one number, or two roots of one log epoch. Only a new identity ends it. */
  | 'fraud';

export type ChatKind = 'dm' | 'group' | 'own';

export type ChatState =
  /** Made here; the server has not taken it yet. */
  | 'starting'
  | 'active'
  /** Other people's request: read, and nothing put into the queue before it is accepted. */
  | 'request'
  /** A change must go first: `neededChange` says which. */
  | 'change_needed'
  /** Something about a person is not settled; `waitsFor` of the status says what. */
  | 'held'
  /** The two sides do not match, or a change could not be read. A new period ends it. */
  | 'broken'
  /** This device was taken out. */
  | 'out';

export type HeldReason =
  | 'lists_missing'
  | 'list_unconfirmed'
  | 'fraud'
  | 'log_old'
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
  | 'refused'
  /** Not fetched within `envelopesKeptSeconds`. Never told of a request. */
  | 'not_delivered';

export type IncomingState =
  | 'read'
  /** From somebody this person blocked: kept from sight on this device alone. */
  | 'blocked'
  | 'removed'
  /** Hidden by the server's word alone. */
  | 'hidden'
  | 'unreadable'
  | 'missing';

export type RecoveryState = 'off' | 'only_this_device' | 'ready' | 'stale' | 'unavailable_here';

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
  /** The binding does not fit the chat, its people or its lists. */
  'binding_mismatch',
  /** The header inside a text does not fit where it was found. */
  'text_mismatch',
  /** Seen before: the same text, place or running number. */
  'repeated',
  'list_invalid',
  'list_older',
  'list_fraud',
  'signature_invalid',
  'too_many_devices',
  'too_many_people',
  'held',
  'device_not_active',
  'link_expired',
  'link_mismatch',
  'log_proof_invalid',
  'log_split',
  'file_damaged',
  'archive_damaged',
  /** This passkey, browser or phone gives no secret for an archive. */
  'passkey_unsupported',
  'passkey_cancelled',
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
 * names what it belongs to: `device`, `contact/<account>`, `package/<part>`, `recovery` and
 * `chat/<chat>/<part>`. The core's own names are given back as they are.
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
  'first' | 'add' | 'remove' | 'replace' | 'recovery_add' | 'recovery_remove';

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
  confirmedAt: UnixSeconds | null;
};

export type ContactView = {
  account: Uuid;
  state: ContactState;
  /** The newest list known. */
  list: ListView | null;
  /** When another identity took the place of the known one: one quiet line in the chat. */
  identityChangedAt: UnixSeconds | null;
  firstSeen: UnixSeconds | null;
  compared: { at: UnixSeconds; listNumber: number; stillTrue: boolean } | null;
};

export type LearnInput = {
  account: Uuid;
  /** Every entry this device does not have yet, in order. Of a new identity, all. */
  entries: readonly Uint8Array[];
  confirmation: Uint8Array | null;
  /** The account's newest list in the log. Null is allowed only for more devices of a known identity. */
  proof: LogProof | null;
  /** With the first keys of a person: the handle on the screen and its entry. */
  handle: { handle: string; proof: LogProof } | null;
  now: UnixSeconds;
};

/** What changed. Nobody is told of the devices of a contact; the own ones get a notice. */
export type LearnedList = Moved & { contact: ContactView; news: readonly ListEntryView[] };

export type SignedEntry = Moved & { entry: Uint8Array; view: ListEntryView };

// ---------------------------------------------------------------------------------------------------
// Linking a device

/**
 * The code the new device shows; `text` goes into the QR code. `offer` goes to the server: it holds the
 * keys, a package for the own group and the new device's own signature.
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

/** What the old device hands to the server: the entry, and the answer only the new one can use. */
export type LinkApproval = Moved & {
  entry: Uint8Array;
  answer: Uint8Array;
  /** The change that brings the new device into the own group. */
  ownChange: PreparedChange;
};

/**
 * Linking without a camera takes four messages, two of each device. Both then show the same symbols, and
 * the person says on the old device that they are the same.
 */
export type SymbolsStep = Moved & { message: Uint8Array };
/** Places in the table of 64 symbols, `linkSymbols` of them. */
export type Symbols = readonly number[];

// ---------------------------------------------------------------------------------------------------
// Chats

export type Role = 'owner' | 'admin' | 'member' | 'invited';
export type RosterMember = {
  account: Uuid;
  role: Role;
  /**
   * Null only for `invited`. Any member's change brings it up to date with the person's list; people
   * and roles are changed by an owner or an admin alone.
   */
  identity: Hash | null;
  /** The number of that person's list the group goes by. Every device judges a change by it. */
  listNumber: number | null;
};

/** What the group itself carries about the chat. Every device checks it before it joins. */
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
 * A change, not in force yet. The server stores all of it or nothing. It counts once `accepted` was
 * called, which happens when this device reads it at its place in the queue.
 */
export type PreparedChange = {
  chat: Uuid;
  period: number;
  /** The epoch it ends. */
  epoch: number;
  change: Uint8Array;
  /** For the devices that come in: one welcome and one tree for all of them. */
  invitation: { welcome: Uint8Array; tree: Uint8Array; devices: readonly DeviceRef[] } | null;
  /** One higher with each text or change of this device in this chat. */
  sendNumber: number;
  lists: ListsMark;
};
export type Prepared = Moved & { prepared: PreparedChange };

/** The lists a sender goes by: its own, and all of the chat's as one hash. The server compares it. */
export type ListsMark = {
  own: { number: number; hash: Hash };
  all: Hash;
  /** For the server: account and number of each. */
  numbers: readonly { account: Uuid; number: number }[];
};

export type StartInput = {
  chat: Uuid;
  kind: ChatKind;
  /** 1 for the first group of a chat, one more for each new start. */
  period: number;
  /** The core fills in identities and list numbers. */
  roster: readonly { account: Uuid; role: Role }[];
  packages: readonly DevicePackage[];
  previousPlace: number | null;
  now: UnixSeconds;
};

export type JoinInput = {
  welcome: Uint8Array;
  tree: Uint8Array;
  /** The place of the change that brought this device in. */
  place: number;
  /** What the app believes this chat to be. Anything else is refused. */
  expected: { chat: Uuid; kind: ChatKind; period: number; people: readonly Uuid[] | null };
  now: UnixSeconds;
};
export type Joined = Moved & { status: ChatStatus };

export type ChangeInput = {
  chat: Uuid;
  add: readonly DevicePackage[];
  remove: readonly DeviceRef[];
  /** People who come, go or get another role, with this change. Only an owner or admin may. */
  roster: readonly { account: Uuid; role: Role | null }[];
  now: UnixSeconds;
};

/** What must change before this device may send: devices off a list, on a list, or people who left. */
export type NeededChange = { add: readonly DeviceRef[]; remove: readonly DeviceRef[] };

export type ChatStatus = {
  chat: Uuid;
  state: ChatState;
  binding: ChatBinding;
  epoch: number;
  /** The last place read. */
  place: number;
  devices: readonly (DeviceRef & { deviceClass: DeviceClass })[];
  waitsFor: readonly { reason: HeldReason; account: Uuid | null }[];
  needed: NeededChange | null;
  /** In a group: people without a fresh confirmation. They hold nobody back. */
  unconfirmed: readonly Uuid[];
  renewAt: UnixSeconds;
  hasWebDevice: boolean;
};

export type SealInput = {
  chat: Uuid;
  message: Uuid;
  time: UnixSeconds;
  replyTo: Uuid | null;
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
  /** One higher with each envelope of this device; the server refuses a step back. */
  sendNumber: number;
  /** Kept with the text by this device alone; the server gets `removeHash`. */
  removeToken: Uint8Array;
  removeHash: Hash;
  lists: ListsMark;
};

export type EnvelopeKind = 'text' | 'change';
export type Envelope = {
  chat: Uuid;
  period: number;
  place: number;
  kind: EnvelopeKind;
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
  content: ProtectedContent;
  /** Sealed for this device; `openFile` takes them. No key is in reach of the caller. */
  files: readonly Uint8Array[];
  /** Running numbers of this sender that never came. */
  missingBefore: number;
  /** The newest log state the sender has seen; compared already when this device knew that epoch. */
  logState: LogState | null;
  /** The sender goes by a newer list than this device: it is fetched before anything is sent. */
  newerLists: boolean;
};
export type OpenedChange = {
  type: 'change';
  place: number;
  by: DeviceRef;
  added: readonly DeviceRef[];
  removed: readonly DeviceRef[];
  roster: readonly RosterMember[] | null;
  /** Our own change, now in force. */
  isOwn: boolean;
};
export type Opened = Moved & {
  item:
    | OpenedText
    | OpenedChange
    /** This device was taken out; its keys for the chat are gone. */
    | { type: 'out'; place: number; by: DeviceRef }
    /** Could not be read. The place is passed; a change of this kind makes the chat `broken`. */
    | { type: 'unreadable'; place: number; kind: EnvelopeKind; error: ProtectedErrorCode };
  status: ChatStatus;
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

export type ProtectedContent =
  | { t: 'text'; body: string | null; files: readonly ProtectedFile[] }
  | { t: 'shared'; body: string | null; kind: 'office' | 'person'; id: Uuid }
  /** From a device of the author. Only then is the text deleted elsewhere. */
  | { t: 'remove'; message: Uuid }
  | { t: 'group_name'; name: string }
  /** This person leaves; any other device takes the devices out. */
  | { t: 'leave' }
  /** "I'll help", sent by the helper's own device. */
  | { t: 'help'; body: string }
  /** The own group alone, all below. */
  | { t: 'own_contact'; contact: OwnContactNote }
  | { t: 'own_chat'; chat: OwnChatNote }
  /** Closes a summary: a new device is `active` only after it. */
  | { t: 'own_summary'; contacts: number; chats: number }
  | { t: 'own_device_name'; device: Uuid; name: string }
  /** What this person has read, sent together after a pause. */
  | { t: 'own_read'; chats: readonly { chat: Uuid; place: number }[] }
  | { t: 'own_draft'; chat: Uuid; body: string | null; time: UnixSeconds }
  /** History for a new device: a file of `HistoryLine`s, one JSON object a line. */
  | { t: 'own_history'; request: Uuid; part: number; parts: number }
  | { t: 'own_history_wanted'; request: Uuid; device: Uuid }
  /** The key of the archive for the other own devices. The core adds it and takes it out by itself. */
  | { t: 'own_archive' };

export type OwnContactNote = {
  account: Uuid;
  identity: Hash;
  listNumber: number;
  listHash: Hash;
  firstSeen: UnixSeconds;
  compared: { at: UnixSeconds; listNumber: number } | null;
};
export type OwnChatNote = {
  chat: Uuid;
  kind: ChatKind;
  period: number;
  clearedAt: UnixSeconds | null;
};
export type HistoryLine = {
  chat: Uuid;
  message: Uuid;
  from: Uuid;
  time: UnixSeconds;
  replyTo: Uuid | null;
  content: ProtectedContent;
  /** Sealed for the new device by the core. */
  files: readonly Base64Url[];
};

// ---------------------------------------------------------------------------------------------------
// Comparing

export type SafetyNumber = {
  /** Twelve groups of five digits; the half of the smaller account id first. */
  digits: readonly string[];
  /** For a QR code: the full fingerprints and both list hashes. */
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

// ---------------------------------------------------------------------------------------------------
// Recovery

/**
 * Where the secret of a passkey comes from. On the web a page asks for it and hands it over; on a phone
 * the module asks by itself, so that no secret passes through JavaScript.
 */
export type PasskeySecret =
  { type: 'prf'; credential: Base64Url; output: Uint8Array } | { type: 'ask'; options: string };

/** The salt both platforms ask the passkey with. */
export const PASSKEY_PRF_SALT = 'protected-chat recovery v1';

export type RecoverySetup = Moved & {
  /** The recovery key as an entry of the device list. */
  entry: Uint8Array;
  /** Written once: the key of the archive and the recovery key, under the passkey. */
  head: Uint8Array;
  /** Written with each piece: how many there are and what the last one was. */
  index: Uint8Array;
  credential: Base64Url;
};
export type ArchivePiece = Moved & { number: number; bytes: Uint8Array; index: Uint8Array };
export type ArchiveLine =
  | { a: 'contact'; note: OwnContactNote }
  | { a: 'chat'; note: OwnChatNote }
  | { a: 'text'; line: HistoryLine }
  | { a: 'removed'; chat: Uuid; message: Uuid };
export type RecoveredDevice = Moved & {
  /** The new device's entry, signed by the recovery key. */
  entry: Uint8Array;
  pieces: number;
  /** Time of the newest piece. */
  updatedAt: UnixSeconds;
};

// ---------------------------------------------------------------------------------------------------
// The log

/** What `akd` proves, as bytes of its own format. */
export type LogProof = {
  /** `lookup`: the newest value of a name. `history`: every value of a name. */
  type: 'lookup' | 'history';
  state: LogState;
  /** When the server made the state. */
  time: UnixSeconds;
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
};

export type OwnLogCheck = Moved & {
  result:
    | 'fine'
    /** The newest own entry is not in the log yet. */
    | 'not_there_yet'
    /** An entry under this name that none of the own devices made. */
    | 'foreign_entry';
  values: readonly { value: LogValue; epoch: number }[];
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
    remove(device: Uuid, now: UnixSeconds): Promise<SignedEntry>;
    /** This device, whose keys lost their place, under new keys. */
    replace(now: UnixSeconds): Promise<SignedEntry>;
    /** The own entry stands: the server took it. */
    accepted(entry: Uint8Array): Promise<Moved & { list: ListView }>;
    confirm(now: UnixSeconds): Promise<Moved & { confirmation: Uint8Array }>;
    learn(input: LearnInput): Promise<LearnedList>;
    contact(account: Uuid, now: UnixSeconds): Promise<ContactView>;
    own(now: UnixSeconds): Promise<ListView | null>;
  };

  readonly link: {
    /** The new device. */
    show(now: UnixSeconds): Promise<LinkCode>;
    /** The old device, from its devices screen alone. */
    read(text: string, offer: Uint8Array, now: UnixSeconds): Promise<LinkRequestView>;
    /** After the person unlocked the phone. */
    approve(request: Uuid, now: UnixSeconds): Promise<LinkApproval>;
    /** The new device. `entries` are the whole list, the own one included. */
    finish(
      input: { entries: readonly Uint8Array[]; answer: Uint8Array; join: Omit<JoinInput, 'now'> },
      now: UnixSeconds,
    ): Promise<Moved & { list: ListView; own: ChatStatus }>;
    /** Without a camera. Every message goes through the server and is the next of its pairing. */
    readonly symbols: {
      /** New device, message 1: its keys and a commitment. */
      commit(now: UnixSeconds): Promise<SymbolsStep & { request: Uuid }>;
      /** Old device, message 2: its own keys and a commitment. */
      offer(message: Uint8Array, now: UnixSeconds): Promise<SymbolsStep & { request: Uuid }>;
      /** New device, message 3: opens its commitment. */
      reveal(message: Uint8Array): Promise<SymbolsStep>;
      /** Old device, message 4: opens its own. It shows the symbols, and `approve` follows. */
      show(message: Uint8Array): Promise<SymbolsStep & { symbols: Symbols; view: LinkRequestView }>;
      /** New device: what it shows. */
      see(message: Uint8Array): Promise<Moved & { symbols: Symbols }>;
    };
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
    load(chat: Uuid, records: readonly StateRecord[]): Promise<ChatStatus>;
    unload(chat: Uuid): Promise<void>;
    status(chat: Uuid, now: UnixSeconds): Promise<ChatStatus>;
    start(input: StartInput): Promise<Prepared>;
    join(input: JoinInput): Promise<Joined>;
    /** After "Accept" in a request. From here on this device may put something into the queue. */
    acceptRequest(chat: Uuid, now: UnixSeconds): Promise<Joined>;
    /** Without anything to add or remove it renews the keys. */
    change(input: ChangeInput): Promise<Prepared>;
    /** The server stored it: it still counts only when it is read in the queue. */
    dropped(chat: Uuid): Promise<Moved>;
    seal(input: SealInput): Promise<SealedText>;
    /** In the order of the places, without a gap but for those the server says have ended. */
    open(envelope: Envelope, now: UnixSeconds): Promise<Opened>;
    /** Places the server no longer has. A missing change makes the chat `broken`. */
    skip(chat: Uuid, toPlace: number, lostChange: boolean): Promise<Joined>;
    /** Takes away all keys of a chat on this device. */
    forget(chat: Uuid): Promise<Moved>;
  };

  readonly numbers: {
    make(account: Uuid, now: UnixSeconds): Promise<SafetyNumber>;
    /** A scanned code. A match is remembered with the list it holds for. */
    scan(account: Uuid, code: string, now: UnixSeconds): Promise<Comparison>;
    /** The person says that the digits are the same. */
    confirm(account: Uuid, now: UnixSeconds): Promise<Comparison>;
  };

  readonly files: {
    seal(plainBytes: number): Promise<FileSealer>;
    open(handle: Uint8Array): Promise<FileOpener>;
  };

  readonly recovery: {
    state(now: UnixSeconds): Promise<RecoveryState>;
    create(secret: PasskeySecret, now: UnixSeconds): Promise<RecoverySetup>;
    /** Whether the passkey really opens the archive. "Ready" is shown only after it. */
    check(secret: PasskeySecret, head: Uint8Array): Promise<Moved & { opens: boolean }>;
    /**
     * `index` is the server's newest. Two devices may write at once: the server takes the one with the
     * next number, and the other calls again.
     */
    add(lines: readonly ArchiveLine[], index: Uint8Array, now: UnixSeconds): Promise<ArchivePiece>;
    /** A device without any other one: opens the archive and signs itself in. */
    restore(
      secret: PasskeySecret,
      input: { head: Uint8Array; index: Uint8Array; entries: readonly Uint8Array[] },
      now: UnixSeconds,
    ): Promise<RecoveredDevice>;
    read(number: number, bytes: Uint8Array): Promise<{ lines: readonly ArchiveLine[] }>;
    remove(now: UnixSeconds): Promise<SignedEntry>;
  };

  readonly log: {
    lookup(name: LogName, proof: LogProof): Promise<{ value: LogValue }>;
    own(name: LogName, proof: LogProof, now: UnixSeconds): Promise<OwnLogCheck>;
    /** States that texts named and this device never saw. The server is asked for each. */
    unsettled(): Promise<readonly LogState[]>;
    /** The server's state of that epoch. Throws `log_split` when a text named another root. */
    settle(state: LogState): Promise<Moved>;
    newest(): Promise<LogState | null>;
  };

  /**
   * Seals what the client itself keeps, texts above all, with the key of the records. A name starts
   * with `app/`; the core's own records are not opened here. The names stay readable: nothing of a
   * text belongs in one.
   */
  sealRecord(records: readonly StateRecord[]): Promise<readonly StateRecord[]>;
  openRecord(records: readonly StateRecord[]): Promise<readonly StateRecord[]>;

  /** Signs what a device does at the server beside sending texts. */
  signAct(act: DeviceAct): Promise<{ signature: Uint8Array }>;
}

export type OpenCore = (input: OpenInput) => Promise<ProtectedCore>;

/** What the module of the phones offers beside `open`. */
export type PhoneCore = {
  open: OpenCore;
  /**
   * The folder for the client's store. The module makes it, keeps it out of every backup and sets the
   * system's file protection on it: open after the first unlock.
   */
  storeDirectory(): Promise<string>;
};

// ---------------------------------------------------------------------------------------------------
// The server

export const DEVICE_ACTS = [
  'packages',
  'change',
  'period',
  'fetched',
  'invitation_taken',
  'archive_write',
  'archive_remove',
] as const;
export type DeviceActName = (typeof DEVICE_ACTS)[number];
export type DeviceAct = {
  act: DeviceActName;
  /** The chat, or null for the account and for `fetched`, which names many. */
  chat: Uuid | null;
  /** From `GET /chat-devices/challenge`. */
  challenge: Base64Url;
  /** One higher with each act under one challenge. */
  count: number;
  /** `body` of the signed request, letter for letter. The core hashes it. */
  body: string;
};
/** What a signed route is sent: `body` is the JSON of the request as text, and SHA-384 of its UTF-8 is what is signed. */
export type SignedRequest = {
  act: { device: Uuid; challenge: Base64Url; count: number; signature: Base64Url };
  body: string;
};

export const PROTECTED_SWITCHES = [
  /** On: the server refuses every readable private message. */
  'protected_only',
  'protected_devices_open',
  'protected_start_open',
  'protected_send_open',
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
  state_old: 409,
  /** A readable private message. The server takes none. */
  chat_protected: 409,
  archive_moved: 409,
  act_invalid: 403,
  device_not_active: 403,
  too_many_changes: 429,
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
    confirmation: Uint8Array | null;
    confirmed_at: Date | null;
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
    way: 'code' | 'symbols';
    /** The messages of the symbols in order, or the answer to a code. */
    messages: Uint8Array[];
    entry: Uint8Array | null;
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
    /** Null once it was removed or hidden; the place stays. */
    bytes: Uint8Array | null;
    hidden: boolean;
    created_at: Date;
  };
  /** One for each change that brings devices in; who has not taken it stands in the second table. */
  chat_welcomes: { queue_id: Uuid; place: number; welcome: Uint8Array; tree: Uint8Array };
  chat_welcome_devices: { queue_id: Uuid; place: number; device_id: Uuid; taken_at: Date | null };
  chat_cursors: {
    queue_id: Uuid;
    device_id: Uuid;
    status: 'active' | 'out';
    fetched_place: number;
    /** The last one taken. A lower or equal one is refused with `state_old`. */
    send_number: number;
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
    head: Uint8Array;
    archive_index: Uint8Array;
    pieces: number;
    updated_at: Date;
  };
  chat_archive_pieces: { account_id: Uuid; number: number; object_key: string; bytes: number };
  chat_challenges: { session_id: Uuid; challenge: Uint8Array; count: number; expires_at: Date };
  /** A report holds nothing of a chat but its name. */
  chat_reports: {
    /** Random, made by the app: the same report sent twice is one. */
    id: Uuid;
    /** Null when the group itself is reported. */
    account_id: Uuid | null;
    queue_id: Uuid;
    created_at: Date;
  };
};

// Requests and answers. Every path is under the version prefix of the application.

export type DeviceListAnswer = {
  account: Uuid;
  identity: Hash;
  /** From the number asked for on. */
  entries: readonly Base64Url[];
  confirmation: Base64Url | null;
  proof: LogProofAnswer | null;
  handleProof: LogProofAnswer | null;
};
export type LogProofAnswer = {
  type: LogProof['type'];
  state: LogState;
  time: UnixSeconds;
  bytes: Base64Url;
};
export type InvitationBody = {
  welcome: Base64Url;
  tree: Base64Url;
  devices: readonly DeviceRef[];
};
export type ChangeBody = {
  period: number;
  epoch: number;
  change: Base64Url;
  invitation: InvitationBody | null;
  sendNumber: number;
  numbers: ListsMark['numbers'];
};
export type TextBody = {
  message: Uuid;
  period: number;
  epoch: number;
  envelope: Base64Url;
  sendNumber: number;
  numbers: ListsMark['numbers'];
  removeHash: Hash;
  files: readonly Uuid[];
};
export type EnvelopeAnswer = {
  place: number;
  period: number;
  epoch: number;
  kind: EnvelopeKind;
  message: Uuid | null;
  /** Null for a message that was removed or hidden. */
  bytes: Base64Url | null;
  hidden: boolean;
  createdAt: string;
};
export type QueueAnswer = {
  chat: Uuid;
  kind: ChatKind;
  conversationId: Uuid | null;
  roomId: Uuid | null;
  period: number;
  epoch: number;
  head: number;
  ended: number;
  fetched: number;
  /** A welcome waits for this device at that place. */
  invitedAt: number | null;
  isRequest: boolean;
  people: readonly Uuid[];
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
    };
  };
  'GET /chat-devices/challenge': { answer: { challenge: Base64Url; expiresAt: string } };
  /** `expected` is the number of the entry before. 409 `list_changed`. */
  'POST /chat-devices/entries': {
    body: { entry: Base64Url; expected: number; device: { signatureKey: Base64Url } | null };
    answer: { number: number };
  };
  'POST /chat-devices/confirm': { body: { confirmation: Base64Url }; answer: null };
  'POST /chat-devices/packages': {
    body: {
      packages: readonly { package: Base64Url; lastResort: boolean; expiresAt: UnixSeconds }[];
    };
    answer: { left: number };
  };
  'POST /chat-devices/pairings': {
    body: { request: Uuid; way: 'code' | 'symbols'; message: Base64Url | null };
    answer: { expiresAt: string };
  };
  'GET /chat-devices/pairings/{id}': {
    answer: {
      messages: readonly Base64Url[];
      isUsed: boolean;
      entries: readonly Base64Url[];
      place: number | null;
    };
  };
  'POST /chat-devices/pairings/{id}': {
    body:
      | { step: 'message'; message: Base64Url }
      | {
          step: 'approve';
          entry: Base64Url;
          expected: number;
          answer: Base64Url;
          ownChange: ChangeBody;
        };
    answer: null;
  };
  /** Needs a sign-in of the last ten minutes. */
  'POST /chat-devices/reset': { body: { entry: Base64Url }; answer: null };
  /** `known` is the newest number this device has. Null: this person has no device yet. */
  'GET /users/{id}/chat-identity': {
    query: { known?: number; identity?: Hash };
    answer: DeviceListAnswer | null;
  };
  'POST /users/{id}/chat-packages': {
    body: { chat: Uuid | null; devices: readonly Uuid[] | null };
    answer: { packages: readonly (DeviceRef & { package: Base64Url })[] };
  };
  /** A new chat of two people, a group or the own group. All of it is stored, or nothing. */
  'POST /protected-chats': {
    body: {
      chat: Uuid;
      kind: 'dm' | 'group' | 'own';
      /** The other person of a `dm`. */
      person: Uuid | null;
      room: Uuid | null;
      start: ChangeBody;
      text: TextBody | null;
    };
    answer: QueueAnswer;
  };
  'GET /chat-queues': {
    query: { cursor?: string };
    answer: { queues: readonly QueueAnswer[]; nextCursor: string | null };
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
    answer: { welcome: Base64Url; tree: Base64Url; place: number };
  };
  'POST /chat-queues/{id}/invitation/taken': { body: { place: number }; answer: null };
  'POST /chat-queues/fetched': {
    body: { queues: readonly { chat: Uuid; place: number }[] };
    answer: null;
  };
  'POST /chat-queues/{id}/periods': {
    body: { previousPlace: number; start: ChangeBody };
    answer: QueueAnswer;
  };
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
  'GET /chat-archive': {
    answer: {
      head: Base64Url;
      index: Base64Url;
      credential: Base64Url;
      pieces: number;
      updatedAt: string;
    } | null;
  };
  'POST /chat-archive': {
    body: { head: Base64Url; index: Base64Url; credential: Base64Url };
    answer: null;
  };
  /** `number` is the next one, or 409 `archive_moved`. It counts once the upload is there. */
  'POST /chat-archive/pieces': {
    body: { number: number; bytes: number; index: Base64Url };
    answer: { upload: { url: string; fields: Record<string, string> } };
  };
  'GET /chat-archive/pieces': {
    query: { from: number };
    answer: { pieces: readonly { number: number; url: string }[] };
  };
  'POST /chat-archive/remove': { body: null; answer: null };
  /** Never a text, a file or a part of one: nobody but the people in a chat ever sees any. */
  'POST /protected-reports': {
    body: { id: Uuid; chat: Uuid; person: Uuid | null };
    answer: { received: true };
  };
  'GET /chat-log/state': {
    query: { epoch?: number };
    answer: { state: LogState; time: UnixSeconds };
  };
  'GET /chat-log/own': { answer: { account: LogProofAnswer; handle: LogProofAnswer | null } };
  /** For a watcher outside: that nothing was taken away between two states. No device asks for it. */
  'GET /chat-log/follow': { query: { from: number; to: number }; answer: { proof: Base64Url } };
};
export type ProtectedRoute = keyof ProtectedRoutes;

/** The routes that need a signed act, and its name. */
export const SIGNED_ROUTES = {
  'POST /chat-devices/packages': 'packages',
  'POST /chat-queues/{id}/changes': 'change',
  'POST /chat-queues/{id}/periods': 'period',
  'POST /chat-queues/fetched': 'fetched',
  'POST /chat-queues/{id}/invitation/taken': 'invitation_taken',
  'POST /chat-archive': 'archive_write',
  'POST /chat-archive/pieces': 'archive_write',
  'POST /chat-archive/remove': 'archive_remove',
} as const satisfies Partial<Record<ProtectedRoute, DeviceActName>>;

/** Frames over the open socket. No sender, no size, no text. */
export type ProtectedFrame =
  | { type: 'chat_queue'; chat: Uuid; head: number }
  /** The own list, a pairing or a new identity changed. */
  | { type: 'chat_devices' }
  | { type: 'chat_out'; chat: Uuid };
