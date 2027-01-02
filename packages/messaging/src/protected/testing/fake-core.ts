import type {
  DevicePackage,
  OfferedPeriod,
  Role,
  StoppedAccount,
  UnusableDevice,
} from '../types.ts';
import { fromBase64Url, fromUtf8, toBase64Url, toUtf8 } from '../client/bytes.ts';
import { requestOf } from '../client/link-code.ts';
import {
  PROTECTED_LIMITS,
  ProtectedError,
  type ChatBinding,
  type ChatBrief,
  type ChatRequest,
  type ChatStatus,
  type ContactView,
  type DeviceClass,
  type DeviceRef,
  type DeviceState,
  type Envelope,
  type HeldReason,
  type Invitation,
  type JoinInput,
  type LearnedList,
  type LinkRequestView,
  type ListAction,
  type ListEntryView,
  type ListView,
  type LogKeys,
  type LogName,
  type LogProof,
  type LogState,
  type NamedLogState,
  type LogValue,
  type SignedLogState,
  type Moved,
  type NeededChange,
  type OpenCore,
  type OpenInput,
  type Opened,
  type OpenedPage,
  type OpenedChange,
  type OpenedText,
  type PreparedChange,
  type ProtectedContent,
  type ProtectedCore,
  type ProtectedErrorCode,
  type RosterMember,
  type SealInput,
  type ChangeInput,
  type StateRecord,
  type StateWrite,
  type UnixSeconds,
  type Uuid,
} from '../types.ts';
import {
  devicesOf,
  entryHash,
  fakeHash,
  fromBytes,
  identityOf,
  isFree,
  isFull,
  listOf,
  plain,
  refuse,
  toBytes,
  viewOf,
  type Book,
  type Entry,
} from './fake-lists.ts';
import {
  agree,
  answerHandle,
  isLate,
  isNewIdentity,
  isUnnamed,
  missedHandle,
  wantHandle,
  nothingInLog,
  saysOf,
  viewInLog,
  type InLog,
} from './fake-in-log.ts';
import { HALF_A_SIGN, fakeRecovery } from './fake-recovery.ts';

export { FAKE_MARK, fakeHash, forgeFake, readFake } from './fake-lists.ts';

// NO PROTECTION. This core encrypts nothing and signs nothing: every envelope, list and record is JSON
// that anybody can read and forge. It answers with the shapes, states and refusals of the real core, so
// that a server, an app and its screens can be built and tested against them. The build of the package
// leaves out every `testing` folder, and a test checks that no entry reaches this file.

/**
 * Of the missing devices those that still fit: of people with the fewest first, then in the order of ids. For
 * everybody of `people` who can still come one place stays free of second and later devices.
 */
export function fittingDevices(
  missing: readonly DeviceRef[],
  stay: readonly DeviceRef[],
  most: number,
  people: number,
): DeviceRef[] {
  const accounts = new Set(stay.map(({ account }) => account));
  const come = new Set(missing.map(({ account }) => account));
  const first = [...come].filter((account) => !accounts.has(account)).length;
  const all = Math.max(0, most - stay.length);
  const open = Math.max(0, all - Math.max(0, people - accounts.size - first));
  if (missing.length <= open) return [...missing];
  const room = Math.min(all, Math.max(first, open));
  const has = new Map<Uuid, number>();
  const next = (account: Uuid): number => {
    const count = has.get(account) ?? 0;
    has.set(account, count + 1);
    return count;
  };
  for (const { account } of stay) next(account);
  const keyOf = ({ account, device }: DeviceRef) => `${account}/${device}`;
  return missing
    .toSorted((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1))
    .map((ref) => ({ ref, count: next(ref.account) }))
    .toSorted((a, b) => a.count - b.count)
    .slice(0, room)
    .map(({ ref }) => ref);
}

/** The people and roles a change names without the newcomers that do not fit, and who these are. */
export function fittingPeople(
  there: readonly Uuid[],
  asked: ChangeInput['roster'],
  most: number,
): { fit: ChangeInput['roster']; waiting: Uuid[] } {
  const gone = new Set(asked.filter(({ role }) => role === null).map(({ account }) => account));
  const people = new Set(there.filter((account) => !gone.has(account)));
  const fit: ChangeInput['roster'][number][] = [];
  const waiting: Uuid[] = [];
  for (const one of asked) {
    if (one.role === null || people.has(one.account) || people.size < most) {
      if (one.role !== null) people.add(one.account);
      fit.push(one);
    } else {
      waiting.push(one.account);
    }
  }
  return { fit, waiting };
}

/** States of a group in which own devices came in, the newest ones. */
const ENTERED_KEPT = 16;
const GROUP_ROOM = [PROTECTED_LIMITS.groupDevices, PROTECTED_LIMITS.groupPeople] as const;

type Answer = { is: 'answer'; request: Uuid; hash: string; welcome: string; secret: string };
type Offer = {
  is: 'offer';
  request: Uuid;
  account: Uuid;
  device: Uuid;
  deviceClass: DeviceClass;
  expiresAt: number;
  /** The identity of the list it expects to come onto. */
  list: string | null;
};
type Package = { is: 'package' } & DeviceRef & {
    deviceClass: DeviceClass;
    /** The identity of the list its device stood on. In another list the same device has another key. */
    identity: string | null;
    number: number;
    expiresAt: number;
    isLast?: boolean;
  };
type Member = DeviceRef & { deviceClass: DeviceClass };
type Change = {
  is: 'change';
  chat: Uuid;
  keys: string;
  period: number;
  epoch: number;
  by: DeviceRef;
  added: Member[];
  removed: DeviceRef[];
  roster: RosterMember[] | null;
  id: Uuid;
};
type Tree = {
  is: 'tree';
  binding: Omit<ChatBinding, 'roster'>;
  keys: string;
  epoch: number;
  members: Member[];
  moment: string;
  by: DeviceRef;
};
type Roster = { is: 'roster'; people: RosterMember[] };
type People = readonly RosterMember[];

/** The number a change gives to whoever is new in it or gets another role. */
export function nextSince(people: readonly { since: number }[]): number {
  return Math.max(0, ...people.map((person) => person.since)) + 1;
}
/** One that was stored by a version before has no name, and answers to any. */
const isLast = (chat: StoredChat, attempt: Uuid): boolean => (chat.attempt ?? attempt) === attempt;
/** Who follows when no owner is left: the longest admin, else the longest member. */
export function heirIn(
  people: readonly { account: Uuid; role: Role; since: number }[],
  gone: readonly Uuid[],
): Uuid | null {
  const left = people.filter((person) => !gone.includes(person.account));
  if (left.some(({ role }) => role === 'owner')) return null;
  const [first] = left
    .filter(({ role }) => role !== 'invited')
    .toSorted(
      (a, b) =>
        Number(b.role === 'admin') - Number(a.role === 'admin') ||
        a.since - b.since ||
        (a.account < b.account ? -1 : 1),
    );
  return first?.account ?? null;
}
/** Who leads: the owner who is not gone, else the one who follows. */
const leaderIn = (people: People, gone: readonly Uuid[]): Uuid | null => {
  const owners = people.filter(({ account, role }) => role === 'owner' && !gone.includes(account));
  const [first] = owners.toSorted((a, b) => a.since - b.since || (a.account < b.account ? -1 : 1));
  return first?.account ?? heirIn(people, gone);
};
const roleOf = (people: People, of: Uuid): Role | null =>
  people.find((person) => person.account === of)?.role ?? null;
/** What a person is shown of a group and says yes to. */
const shownOf = (people: People) =>
  people.map(({ account, role, since }) => ({ account, role, since }));
/** Who comes, goes or gets another role. */
const changesOf = (before: People, after: People) => [
  ...after
    .filter(({ account: of, role }) => roleOf(before, of) !== role)
    .map(({ account: of, role }) => ({ account: of, role })),
  ...before
    .filter(({ account: of }) => roleOf(after, of) === null)
    .map(({ account: of }) => ({ account: of, role: null })),
];
type Welcome = { is: 'welcome'; tree: string; roster: string };
type Secrets = { is: 'secrets'; welcome: string; device: Uuid; package?: number | undefined };
type Text = {
  is: 'text';
  /** Of the text. A core refuses one that is newer than those it knows. */
  version: number;
  chat: Uuid;
  keys: string;
  period: number;
  epoch: number;
  from: DeviceRef;
  message: Uuid;
  time: number;
  replyTo: Uuid | null;
  replyMark: string | null;
  /** Of this one message, also when it is sealed again. */
  markKey: string;
  running: number;
  void: number[];
  content: ProtectedContent;
  files: string[];
  ownList: number;
  read: OpenedText['authorRead'];
  readOfOther: OpenedText['readOfOther'];
  missedOfOther: number;
  logWord: LogWord | null;
};
/** Author, id and all a text says, with the key of this one message. */
const markOf = ({ from, message, replyTo, replyMark, files, content, markKey }: Text): string =>
  fakeHash(
    JSON.stringify([markKey, from.account, message, replyTo, replyMark, files, plain(content)]),
  );
type Handle = { is: 'handle'; bytes: number; hash: string };
/** What a proof says of a name. `split`: it stands on a state of which the log signed another one. */
type Said = { is: 'nothing' } | { is: 'split' } | { is: 'value'; value: LogValue | null };
type Proof = {
  is: 'proof';
  name: LogName;
  state: LogState;
  /** The oldest first. */
  values: { value: LogValue | null; epoch: number }[];
  /** So many older ones it says nothing of. */
  before: number;
};

type StoredChat = {
  binding: ChatBinding;
  /** Another one for each period that was begun: of one number there may be two, by two devices. */
  keys: string;
  epoch: number;
  place: number;
  sent: number;
  members: Member[];
  state: 'starting' | 'active' | 'broken' | 'out';
  /** Somebody else began this chat or put the person into it. Only the person's yes ends that. */
  waitsForYes: boolean;
  /** The place at which this device was let in, while the yes is open. */
  askedAt?: number;
  /** Of a group, while the yes is open: whose device let this one in. */
  letInBy?: DeviceRef;
  /** The same for all devices in one state of the group, and for no other state. */
  moment: string;
  /** Of a group: the states in which an own device came in, the newest last. */
  entered: { place: number; moment: string }[];
  /** The epoch with which this device was taken out. */
  outAt?: number;
  running: number;
  /** Own texts that were not read back yet, with their running numbers. */
  onTheirWay: { message: Uuid; running: number }[];
  /** By message: a text that is sealed again keeps its mark. */
  markKeys: Record<Uuid, string>;
  /** Numbers of texts the server said no to. Every text names them until one of those was read back. */
  void: number[];
  heard: Record<string, number>;
  /** Devices that were brought in again since. Whichever forgot the chat counts from the beginning. */
  anew: string[];
  /** The last text that was read, own ones included. */
  lastText: OpenedText['authorRead'];
  /** In a chat of two: the last one of the other person, and how many of theirs were missing so far. */
  readOfOther: OpenedText['readOfOther'];
  missedOfOther: number;
  pending: { change: Change; id: Uuid } | null;
  /** What this device made last. An answer to anything else comes late. */
  attempt: Uuid | null;
  /** People who said that they leave. */
  leaving: Uuid[];
  /** Listed devices without a package. */
  absent: string[];
  stopped: StoppedAccount[];
  renewAt: number;
  /** A change was lost on the way here. */
  isBehind: boolean;
  /** What the person was shown of a period and takes, although it does not follow. */
  takes: string | null;
  /** While an own start waits for the server: the chat as it counts until then. */
  before: StoredChat | null;
};
/** `isOut`: it never comes back. Two true lists of it were seen, or this device ended it itself. */
type Former = Book & { isOut: boolean };
type Compared = { at: number; identity: string; own: string; isOver: boolean; turns: number };
/** What another own device, or the copy, says of somebody. */
type Recalled = {
  identity: string;
  number: number;
  hash: string;
  firstSeen: number;
  compared: Compared | null;
};
type StoredContact = Book & {
  /** Lists of the identities before, the oldest first. */
  former: Former[];
  changedAt: number | null;
  firstSeen: number;
  /** `isOver`: this person had another identity since. `turns`: how many the own account had by then. */
  compared: Compared | null;
  log?: InLog;
};
/** Former identities whose list is held against whatever comes, and how many are remembered at all. */
const [WHOLE_LISTS, IDENTITIES] = [5, 1_005];
const DAY = 86_400;
type StoredDevice = {
  device: Uuid;
  state: DeviceState;
  entries: Entry[];
  fraud: boolean;
  former: Former[];
  /** How often the own identity has changed. */
  turns: number;
  /**
   * The identity whose list this device came onto. Another one in its place is a foreign list, whoever
   * stands on it.
   */
  identity: string | null;
  /** What this device was before the server gave its account another identity. */
  was: DeviceState | null;
  /** When the server gave the account another identity, or its own one back. */
  changedAt: number | null;
  /** People whose record could not be read, until their list is learned again. */
  lost: Uuid[];
  /** What this one is called once its fresh start is accepted. */
  next: Uuid | null;
  packages: number;
  /** Those that have brought this device in once. Their keys are gone; the last one's stay. */
  usedPackages: number[];
  log: LogState[];
  /** The log those are of, by its own key. What one log signed says nothing about another. */
  logOf?: string;
  /** When the log last gave this device something that holds. */
  logHeardAt?: number;
  unsettled: NamedLogState[];
  /** How many entries of a name were checked: of the account, and of one handle. */
  checked: { account: number | null; handle: { handle: string; count: number } | null };
  link: { offer: Offer; secret: string } | null;
  /** The list this device signed for with its code. It signs for no other. */
  expects?: string;
  /** The entry this device signed last, and the hashes of those it gave up. */
  signed: Entry | null;
  released: string[];
  isOwnSecond: boolean;
};
/** The words of this version. Another one comes from a later version. */
const CONTENTS = {
  text: 1,
  shared: 1,
  remove: 1,
  group_name: 1,
  leave: 1,
  help: 1,
  own_contact: 1,
  own_chat: 1,
  own_blocked: 1,
  own_summary: 1,
  own_device: 1,
  own_read: 1,
  own_cleared: 1,
  own_draft: 1,
  own_history: 1,
  own_history_wanted: 1,
  own_packages: 1,
} satisfies Record<ProtectedContent['t'], 1>;
function isLater(content: ProtectedContent): boolean {
  if (!Object.hasOwn(CONTENTS, content.t)) return true;
  if (content.t === 'shared') return !['office', 'person', 'user'].includes(content.kind);
  return (
    content.t === 'text' &&
    content.files.some(({ kind }) => !['photo', 'video', 'file'].includes(kind))
  );
}

const keyOf = (ref: DeviceRef): string => `${ref.account}/${ref.device}`;

const SIGNER = fakeHash('the key of the log');
/** A package is good from two days before the clock of its maker to its end. */
export const isInTime = (expiresAt: UnixSeconds, now: UnixSeconds): boolean =>
  now < expiresAt && now >= expiresAt - PROTECTED_LIMITS.packageLastsSeconds - 2 * DAY;

/** A state as a text names it: of which log, and how its root begins. */
type LogWord = { log: string; epoch: number; root: LogState['root'] };
const logMarkOf = ({ vrf }: LogKeys): string => fakeHash(vrf.join()).slice(0, 8);
const startOf = ({ root }: LogState): string => root.slice(0, 56);
/** What an app carries of a log of tests. */
export const fakeLogKeys = (first: LogState, vrf = new Uint8Array(32)): LogKeys => ({
  vrf,
  first,
  signers: [toBytes({ is: 'signer', key: SIGNER })],
});
/** A state as a log of tests signs it. */
export const fakeLogState = (state: LogState, time: UnixSeconds): SignedLogState => ({
  state,
  time,
  signer: SIGNER,
  signature: toBytes({ is: 'signed', state, time }),
});
/** A proof as a server of a test hands it out. `values` are all of a name, the oldest first. It gives `most` of them. */
export function fakeLogProof(
  name: LogName,
  values: { value: LogValue | null; epoch: number }[],
  state: LogState,
  time: UnixSeconds,
  most = Infinity,
): LogProof {
  const before = Math.max(0, values.length - most);
  const proof: Proof = { is: 'proof', name, state, values: values.slice(before), before };
  return { type: 'history', ...fakeLogState(state, time), bytes: toBytes(proof) };
}

export type FakeOptions = {
  /** Ids and random numbers of a test that wants the same ones each time. */
  random?: () => number;
  /** The version of the texts it writes, and the newest one it reads. */
  textVersion?: number;
};

/** Cores that know nothing of each other: what one makes has to be carried to the next by the test. */
export function fakeCores(options: FakeOptions = {}): OpenCore {
  const random = options.random ?? Math.random;
  const id = (): Uuid => {
    const hex = Array.from({ length: 32 }, () => Math.floor(random() * 16).toString(16)).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`;
  };
  return (input) => Promise.resolve(fakeCore(input, id, random, options.textVersion ?? 1));
}

function fakeCore(
  input: OpenInput,
  id: () => Uuid,
  random: () => number,
  textVersion: number,
): ProtectedCore {
  const { account, deviceClass } = input;
  const chats = new Map<Uuid, StoredChat>();
  /** Periods that were refused for their people. Not stored. */
  const offered = new Map<Uuid, OfferedPeriod>();
  const notGiven = new Map<Uuid, ChatStatus['notGiven']>();
  const forgetShown = (chat: Uuid): void => {
    offered.delete(chat);
    notGiven.delete(chat);
  };
  const contacts = new Map<Uuid, StoredContact>();
  let own: StoredDevice = {
    device: id(),
    state: 'new',
    entries: [],
    fraud: false,
    next: null,
    former: [],
    turns: 0,
    identity: null,
    was: null,
    changedAt: null,
    lost: [],
    packages: 0,
    usedPackages: [],
    log: [],
    unsettled: [],
    checked: { account: null, handle: null },
    link: null,
    signed: null,
    released: [],
    isOwnSecond: false,
  };
  let isKnown = false;
  let isClosed = false;

  type Kept = { is: 'record'; value: unknown };
  const keep = (key: string, value: unknown): StateWrite => ({
    key,
    value: toBytes({ is: 'record', value } satisfies Kept),
  });
  const read = (record: StateRecord): unknown => {
    try {
      return fromBytes<Kept>(record.value, 'record').value;
    } catch {
      return refuse('state_damaged');
    }
  };
  const recovery = fakeRecovery({
    account,
    deviceClass,
    id,
    own: () => own,
    isOnOwnList: () => isOnOwnList(),
    mustBeActive: () => {
      mustBeActive();
    },
    mustBeOneList: () => {
      mustBeOneList();
    },
    sign: (...of) => sign(...of),
    pendingOn: (entries) => pendingOn(entries),
    signed: (entry) => signed(entry),
    mustBeAsLogged: (...of) => {
      mustBeAsLogged(...of);
    },
    waitsOn: (entries) => {
      Object.assign(own, { entries, state: 'waiting', identity: entries[0]?.identity ?? null });
    },
    keep,
    call: (work) => call(work),
  });
  /** People this device was told of and has not met. */
  const recalled = new Map<Uuid, Recalled>();
  const lost: string[] = [];
  for (const record of input.records) {
    if (record.key === 'device') {
      own = read(record) as StoredDevice;
      isKnown = true;
    } else if (record.key === 'recovery') {
      recovery.read(read(record));
    } else if (record.key.startsWith('recalled/')) {
      recalled.set(record.key.slice(9), read(record) as Recalled);
    } else if (record.key.startsWith('contact/')) {
      // One person less, and not the whole device: this one is learned anew.
      try {
        const contact = read(record) as StoredContact;
        devicesOf(contact.entries);
        contacts.set(record.key.slice(8), contact);
      } catch {
        lost.push(record.key);
      }
    }
  }
  own.lost.push(...lost.map((key) => key.slice(8)));
  const logNow = input.log?.vrf.join();
  const isNewLog = logNow !== undefined && own.logOf !== logNow;
  if (isNewLog) {
    const nothing = { log: [], unsettled: [], checked: { account: null, handle: null } };
    Object.assign(own, { ...nothing, logOf: logNow });
    delete own.logHeardAt;
    for (const contact of contacts.values()) delete contact.log;
  }

  const ownRecord = (): StateWrite => keep('device', own);
  const chatRecord = (chat: Uuid): StateWrite => keep(`chat/${chat}/group`, chats.get(chat));
  const contactRecord = (of: Uuid): StateWrite => keep(`contact/${of}`, contacts.get(of));
  const me = (): DeviceRef => ({ account, device: own.device });
  const isMine = (ref: DeviceRef): boolean => ref.account === account && ref.device === own.device;
  const chatOf = (chat: Uuid): StoredChat => chats.get(chat) ?? refuse('chat_not_open');

  /** Every call waits for the one before and answers with a copy. */
  let turn: Promise<unknown> = Promise.resolve();
  const call = <T>(work: () => T): Promise<T> => {
    const answer = turn.then(() => {
      if (isClosed) {
        return refuse('keys_unavailable');
      }
      return work();
    });
    turn = answer.catch(() => undefined);
    return answer;
  };

  const mustBeActive = (): void => {
    if (own.state === 'state_old') {
      refuse('state_old');
    }
    if (own.state !== 'active') {
      refuse('device_not_active');
    }
  };

  /** Nothing is built on an own list there are two of. */
  const mustBeOneList = (): void => {
    if (own.fraud) refuse('own_list_fraud');
  };

  const sign = (action: ListAction, device: Uuid, kind: DeviceClass, now: number): Entry => {
    const last = action === 'first' ? undefined : own.entries.at(-1);
    return {
      is: 'entry',
      account,
      identity: last?.identity ?? fakeHash(`identity ${own.device} ${String(now)}`),
      number: (last?.number ?? 0) + 1,
      previous: last === undefined ? null : entryHash(last),
      action,
      device,
      deviceClass: kind,
      by: own.device,
      gone: null,
      touchedBy: null,
      time: now,
    };
  };
  /** Signed for the next number of this list, and not given up. */
  const pendingOn = (entries: readonly Entry[]): Entry | null => {
    const last = entries.at(-1);
    const { signed: one } = own;
    if (one === null || last === undefined || one.identity !== last.identity) return null;
    return one.number > last.number ? one : null;
  };
  const signed = (entry: Entry) => {
    if (entry.action !== 'first') {
      const pending = pendingOn(own.entries);
      if (pending !== null && entryHash(pending) !== entryHash(entry)) refuse('entry_pending');
      const devices = devicesOf(own.entries);
      const signer = devices.find(({ device }) => device === entry.by);
      const isForAll =
        ['remove', 'recovery_remove', 'swap'].includes(entry.action) ||
        signer?.deviceClass === 'recovery';
      const { listEntries, listReserve } = PROTECTED_LIMITS;
      if (entry.number > listEntries - listReserve && !isForAll) return refuse('list_full');
      const time = Math.max(...own.entries.map((one) => one.time), entry.time);
      if (signer !== undefined && entry.touchedBy === null) {
        if (!isFree(own.entries, devices, signer, entry, time)) refuse('passkey_needed');
      }
      devicesOf([...own.entries, entry]);
      own.signed = entry;
    }
    return { writes: [ownRecord()], entry: toBytes(entry), view: viewOf(entry) };
  };

  const viewContact = (of: Uuid, now: number): ContactView => {
    const contact = contacts.get(of);
    if (contact === undefined) {
      const list = of === account ? listOf(own.entries, now) : null;
      return {
        account: of,
        state: list === null ? 'none' : own.fraud ? 'fraud' : 'known',
        list,
        identityChangedAt: of === account ? own.changedAt : null,
        firstSeen: null,
        compared: null,
        isOwnSecond: of === account && own.isOwnSecond,
        log: null,
      };
    }
    const list = listOf(contact.entries, now);
    const state = contact.fraud
      ? 'fraud'
      : now - contact.firstSeen < 86_400
        ? 'first_seen'
        : 'known';
    return {
      account: of,
      state,
      list,
      identityChangedAt: contact.changedAt,
      firstSeen: contact.firstSeen,
      compared:
        contact.compared === null
          ? null
          : {
              at: contact.compared.at,
              stillTrue:
                !contact.fraud &&
                !contact.compared.isOver &&
                contact.compared.turns === own.turns &&
                contact.compared.identity === identityOf(contact) &&
                contact.compared.own === own.entries.at(-1)?.identity,
            },
      isOwnSecond: false,
      log:
        input.log === null || list === null
          ? null
          : viewInLog(contact.log ?? nothingInLog(), list.number),
    };
  };

  const listFor = (of: Uuid, now: number): ListView | null =>
    of === account ? listOf(own.entries, now) : viewContact(of, now).list;

  /** Somebody in a roster that follows `before`. */
  const withList = (of: Uuid, role: Role, now: number, before: People): RosterMember => {
    const list = role === 'invited' ? null : listFor(of, now);
    const same = before.find((person) => person.account === of && person.role === role);
    return {
      account: of,
      role,
      since: same?.since ?? nextSince(before),
      identity: list?.identity ?? null,
      listNumber: list?.number ?? null,
    };
  };

  /** The number of the list that is known here, when the group goes by one of that person behind it. */
  const endOf = ({ account: of, identity, listNumber }: RosterMember): number | null => {
    const contact = contacts.get(of);
    if (contact === undefined || contact.fraud || identityOf(contact) !== identity) return null;
    return contact.entries.length < (listNumber ?? 0) ? contact.entries.length : null;
  };
  /** Such a list was learned afterwards. Either there never was that entry, or it is kept back. */
  const isBeyond = ({ binding: { kind, roster } }: StoredChat): boolean =>
    kind === 'group' && roster.some((person) => endOf(person) !== null);
  const unlisted = (chat: StoredChat, now: number): Uuid[] =>
    chat.binding.roster
      .filter(
        (person) =>
          person.role !== 'invited' &&
          (listFor(person.account, now) === null ||
            (chat.binding.kind === 'group' && endOf(person) !== null)),
      )
      .map((person) => person.account);
  const isFraud = (of: Uuid): boolean => contacts.get(of)?.fraud === true;
  /** The log names other devices of this person than the server. */
  const isOtherInLog = (of: Uuid): boolean => {
    const contact = contacts.get(of);
    const last = contact?.entries.at(-1);
    return (
      input.log !== null &&
      last !== undefined &&
      saysOf(contact?.log ?? nothingInLog(), last.number) === 'differs'
    );
  };

  const waits = (chat: StoredChat, now: number): ChatStatus['waitsFor'] => {
    const reasons: { reason: HeldReason; account: Uuid | null }[] = [];
    if (own.state !== 'active') {
      reasons.push({ reason: 'device_waiting', account: null });
    }
    if (chat.binding.kind === 'group') {
      // Nobody holds a group up, but for the question who a stranger is.
      const gone = [...chat.leaving, ...chat.stopped.map((one) => one.account)];
      const missing = unlisted(chat, now).filter((one) => listFor(one, now) === null);
      for (const of of missing.filter((one) => !gone.includes(one))) {
        reasons.push({ reason: 'lists_missing', account: of });
      }
      return reasons;
    }
    for (const person of chat.binding.roster) {
      if (person.account === account || person.role === 'invited') {
        continue;
      }
      const contact = viewContact(person.account, now);
      const reason: HeldReason | null =
        contact.state === 'none'
          ? 'lists_missing'
          : contact.state === 'fraud'
            ? 'fraud'
            : isOtherInLog(person.account)
              ? 'log_differs'
              : contact.list?.devices.length === 0 || !isReachable(chat, person.account, now)
                ? 'no_protected_device'
                : null;
      if (reason !== null) {
        reasons.push({ reason, account: person.account });
      }
    }
    return reasons;
  };

  /** In a chat of two: whether any device of the person is in it or could come in. */
  const isReachable = (chat: StoredChat, of: Uuid, now: number): boolean =>
    chat.members.some((member) => member.account === of) ||
    (listFor(of, now)?.devices ?? []).some(
      ({ device }) => !chat.absent.includes(keyOf({ account: of, device })),
    );

  const heirOf = (chat: StoredChat, gone: readonly Uuid[]): Uuid | null =>
    chat.binding.kind === 'group' ? heirIn(chat.binding.roster, gone) : null;
  const closedIn = (chat: StoredChat): Uuid[] =>
    chat.stopped.filter((one) => one.isClosed).map((one) => one.account);

  /** What this device changes before it writes, and who waits for an owner or admin. */
  const due = (chat: StoredChat, now: number, room: readonly Uuid[] | null = null) => {
    // Whoever wants to leave and is still in the room stays: the server would refuse the whole change.
    const leaving = chat.leaving.filter((of) => room?.includes(of) !== true);
    const wanted = new Set<string>();
    const missing: DeviceRef[] = [];
    const roster: { account: Uuid; role: Role | null }[] = [];
    const waitsForLead: Uuid[] = [];
    const gone = [...leaving, ...closedIn(chat)];
    const ownRole = roleOf(chat.binding.roster, account);
    const follows = heirOf(chat, gone) === account;
    const named = heirOf(chat, leaving);
    const heir = named ?? (follows ? account : null);
    // Whoever is only named by this change leads from the next one on.
    const takesOver = follows && named === null;
    if (heir !== null) roster.push({ account: heir, role: 'owner' });
    for (const person of chat.binding.roster) {
      const isLeaving = leaving.includes(person.account);
      // Two lists of one person: whoever leads takes them out, like somebody whose account is stopped.
      const isStopped =
        isFraud(person.account) || chat.stopped.some((one) => one.account === person.account);
      const isKept =
        person.role === 'owner' &&
        !gone.includes(person.account) &&
        heirOf(chat, [...gone, person.account]) !== null;
      if (
        chat.binding.kind === 'group' &&
        person.account !== account &&
        (isLeaving || isStopped) &&
        !isKept
      ) {
        const leads = person.role === 'owner' || person.role === 'admin';
        if (isLeaving || takesOver || ownRole === 'owner' || (ownRole === 'admin' && !leads)) {
          roster.push({ account: person.account, role: null });
        } else {
          waitsForLead.push(person.account);
          for (const member of chat.members.filter((one) => one.account === person.account)) {
            wanted.add(keyOf(member));
          }
        }
        continue;
      }
      const list = listFor(person.account, now);
      if (list === null) {
        // Nothing is known of this person yet: nobody is taken out for that.
        for (const member of chat.members.filter((one) => one.account === person.account)) {
          wanted.add(keyOf(member));
        }
      }
      for (const { device } of list?.devices ?? []) {
        if (person.role === 'invited') {
          continue;
        }
        const ref = { account: person.account, device };
        wanted.add(keyOf(ref));
        const isIn = chat.members.some((member) => keyOf(member) === keyOf(ref));
        // While the log names others, none of theirs comes in that is not there.
        if (!isIn && !isOtherInLog(ref.account) && !chat.absent.includes(keyOf(ref))) {
          missing.push(ref);
        }
      }
    }
    const remove = chat.members
      .filter((member) => !wanted.has(keyOf(member)))
      .map((member) => ({ account: member.account, device: member.device }));
    const stay = chat.members.filter((member) => wanted.has(keyOf(member)));
    const add =
      chat.binding.kind === 'group' ? fittingDevices(missing, stay, ...GROUP_ROOM) : missing;
    const isAny = add.length + remove.length + roster.length > 0;
    return { needed: isAny ? { add, remove, roster } : null, waitsForLead };
  };
  const needed = (chat: StoredChat, now: number): NeededChange | null => due(chat, now).needed;

  /** The people with the lists they have now. Null when nothing is new. */
  const refreshed = (
    chat: StoredChat,
    now: number,
    people: readonly RosterMember[] | null = null,
  ): RosterMember[] | null => {
    const next = (people ?? chat.binding.roster).map(({ account: of, role }) =>
      withList(of, role, now, chat.binding.roster),
    );
    return JSON.stringify(next) === JSON.stringify(chat.binding.roster) ? null : next;
  };

  /**
   * Whether a change has to come before the next text. In a group only when a device has to go, and not for
   * the word of somebody that they leave: whoever says so and stays in the room could never be taken out.
   */
  const goesFirst = (chat: StoredChat, change: NeededChange | null, now: number): boolean => {
    if (change === null || chat.binding.kind !== 'group') return change !== null;
    const onlyLeaves = ({ account: of, device }: DeviceRef): boolean =>
      chat.leaving.includes(of) &&
      !isFraud(of) &&
      !chat.stopped.some((one) => one.account === of) &&
      (listFor(of, now)?.devices.some((one) => one.device === device) ?? false);
    return !change.remove.every(onlyLeaves);
  };

  const openRequest = (chat: StoredChat): ChatRequest | null => {
    if (!chat.waitsForYes) return null;
    const moment = chat.entered.at(-1)?.moment;
    const { period } = chat.binding;
    return { period, place: chat.askedAt ?? 0, ...(moment === undefined ? {} : { moment }) };
  };
  const saidOf = (chat: StoredChat): ChatRequest | null => {
    const last = chat.entered.at(-1);
    if (chat.waitsForYes || chat.state === 'starting' || last === undefined) return null;
    return { period: chat.binding.period, ...last };
  };
  /** Whether a yes to `request` is one to what is open here. */
  const isOpen = (chat: StoredChat, request: ChatRequest | null): boolean => {
    if (chat.entered.length > 0) {
      return chat.entered.some(({ moment }) => moment === request?.moment);
    }
    const open = openRequest(chat);
    return (
      request?.period === open?.period &&
      request?.place === open?.place &&
      request?.moment === undefined
    );
  };
  const enters = (chat: StoredChat, place: number): void => {
    if (chat.binding.kind !== 'group') return;
    chat.entered = [...chat.entered, { place, moment: chat.moment }].slice(-ENTERED_KEPT);
  };

  const wholeOf = (chatId: Uuid, now: number, room: readonly Uuid[] | null = null): ChatStatus => {
    const chat = chatOf(chatId);
    const waitsFor = waits(chat, now);
    const change = needed(chat, now);
    const { needed: possible, waitsForLead } = due(chat, now, room);
    const state: ChatStatus['state'] =
      chat.state !== 'active'
        ? chat.state
        : chat.waitsForYes
          ? 'request'
          : isBeyond(chat)
            ? 'broken'
            : waitsFor.length > 0
              ? 'held'
              : goesFirst(chat, change, now)
                ? 'change_needed'
                : 'active';
    return plain({
      chat: chatId,
      state,
      request: openRequest(chat),
      said: saidOf(chat),
      letInBy: chat.letInBy ?? null,
      period: chat.binding.period,
      epoch: chat.epoch,
      place: chat.place,
      waitsFor,
      isChangeNeeded: change !== null,
      binding: chat.binding,
      devices: chat.members,
      needed: possible,
      absent: chat.absent.map(refOf),
      waitsForLead,
      wantToLeave: chat.leaving,
      notGiven: notGiven.get(chatId) ?? [],
      // Further away than one whole interval: it was set by a clock that stood ahead.
      renewAt: chat.renewAt > now + renewEvery(chat.members.length) ? now : chat.renewAt,
      unchecked:
        chat.binding.kind === 'group' ? unlisted(chat, now).filter((of) => !isFraud(of)) : [],
      offered: offered.get(chatId) ?? null,
      hasWebDevice: chat.members.some((member) => member.deviceClass === 'web'),
    });
  };

  const briefOf = (chatId: Uuid, now: number): ChatBrief => {
    const whole = wholeOf(chatId, now);
    const { chat, state, request, said = null, letInBy = null, period, epoch, place } = whole;
    const { waitsFor, isChangeNeeded, renewAt } = whole;
    return {
      ...{ chat, state, request, said, letInBy, period, epoch, place },
      ...{ waitsFor, isChangeNeeded, renewAt },
    };
  };

  /** With which package a device is brought in. */
  const packageOf = new WeakMap<Member, number>();
  /** Who was in the chat before, by `inside`, stays in it also in a new period. */
  const readPackage = (one: DevicePackage, inside: readonly DeviceRef[], now: number): Member => {
    const isIn = inside.some((member) => keyOf(member) === keyOf(one));
    if (isOtherInLog(one.account) && !isIn) return refuse('held');
    const found = fromBytes<Package>(one.package, 'package');
    const list = listFor(found.account, now);
    // Under the name they were asked for.
    if (keyOf(found) !== keyOf(one)) return refuse('change_refused');
    if (!isInTime(found.expiresAt, now)) return refuse('clock_wrong');
    if (!list?.devices.some(({ device }) => device === found.device)) {
      return refuse('change_refused');
    }
    if (list.identity !== found.identity) return refuse('change_refused');
    const { account: of, device, deviceClass: kind, number, isLast = false } = found;
    const member: Member = { account: of, device, deviceClass: kind };
    if (!isLast) packageOf.set(member, number);
    return member;
  };
  /** Those that bring their device in, and the others with the reason. */
  const readPackages = (
    packages: readonly DevicePackage[],
    inside: readonly DeviceRef[],
    now: number,
  ) => {
    const good: Member[] = [];
    const unusable: UnusableDevice[] = [];
    for (const one of packages) {
      try {
        good.push(readPackage(one, inside, now));
      } catch (error) {
        if (!(error instanceof ProtectedError)) throw error;
        unusable.push({ account: one.account, device: one.device, error: error.code });
      }
    }
    return { good, unusable };
  };

  /** Whether `by` may make the people of this chat into these. */
  const whyNotPeople = (
    chat: StoredChat,
    people: People,
    by: Uuid,
    stopped: readonly Uuid[],
  ): 'list_older' | 'change_refused' | null => {
    const before = chat.binding.roster;
    const role = roleOf(before, by);
    const follows = heirOf(chat, [...chat.leaving, ...closedIn(chat)]) === by;
    // Whoever named them may not have read that they leave too, a phone of their own for one.
    const mayFollow = (one: Uuid) => {
      const others = chat.leaving.filter((left) => left !== one);
      return [heirOf(chat, chat.leaving), heirOf(chat, others)].includes(one);
    };
    // Whoever has not heard that the owner's account is closed asks the server first.
    if (role !== 'owner' && roleOf(people, by) === 'owner' && !mayFollow(by) && !follows) {
      return 'list_older';
    }
    const mayAll = role === 'owner' || (follows && !mayFollow(by));
    const leads = (one: Role | null) => one === 'owner' || one === 'admin';
    const mayPlace = (one: Role | null) => mayAll || (role === 'admin' && !leads(one));
    const isRight = changesOf(before, people).every((change) => {
      const old = roleOf(before, change.account);
      if (change.role === null) {
        return (
          mayPlace(old) || chat.leaving.includes(change.account) || stopped.includes(change.account)
        );
      }
      if (old === null) return mayPlace(change.role);
      const isJoining = old === 'invited' && change.role === 'member';
      return mayAll || isJoining || (change.role === 'owner' && mayFollow(change.account));
    });
    const next = nextSince(before);
    const isNumbered = people.every(({ account: of, role: now, since }) => {
      const same = before.find((person) => person.account === of && person.role === now);
      return since === (same?.since ?? next);
    });
    return isRight && isNumbered ? null : 'change_refused';
  };

  /** Whether the list a chat goes by for a person is one this device has not learned. */
  const isUnlearned = ({ account: of, identity, listNumber }: RosterMember): boolean => {
    if (identity === null) return false;
    const book = of === account ? own : contacts.get(of);
    const books = book === undefined ? [] : [...book.former, book];
    const named = books.find((one) => identityOf(one) === identity);
    return named === undefined || (named.entries.at(-1)?.number ?? 0) < (listNumber ?? 0);
  };

  /** What a chat is after a change. Refuses what the real core refuses. */
  const applied = (chat: StoredChat, change: Change): StoredChat => {
    const people = change.roster ?? chat.binding.roster;
    const gone = new Set(change.removed.map(keyOf));
    const members = [...chat.members.filter((member) => !gone.has(keyOf(member))), ...change.added];
    const accounts = new Set(people.map((person) => person.account));
    // Another identity: only the one this device knows as the present one.
    for (const { account: of, identity } of people) {
      const old = chat.binding.roster.find((person) => person.account === of)?.identity ?? null;
      const known = identityOf(of === account ? own : contacts.get(of));
      if (identity !== null && old !== null && identity !== old && identity !== known) {
        return refuse('list_older');
      }
    }
    // Of those the change is about every list is known first.
    const moving = [...change.added, ...change.removed].map((one) => one.account);
    for (const person of people) {
      const old = chat.binding.roster.find((one) => one.account === person.account);
      const isMoved =
        old?.identity !== person.identity ||
        old.listNumber !== person.listNumber ||
        moving.includes(person.account);
      if (isMoved && isUnlearned(person)) return refuse('list_older');
    }
    const why = whyNotPeople(chat, people, change.by.account, []);
    if (why !== null) return refuse(why);
    if (
      change.added.some((member) => !accounts.has(member.account)) ||
      new Set(members.map(keyOf)).size !== members.length
    ) {
      return refuse('change_refused');
    }
    if (people.length > PROTECTED_LIMITS.groupPeople) {
      return refuse('too_many_people');
    }
    if (members.length > PROTECTED_LIMITS.groupDevices) {
      return refuse('too_many_devices');
    }
    return {
      ...chat,
      binding: { ...chat.binding, roster: plain(people) },
      members,
      epoch: chat.epoch + 1,
      moment: fakeHash(JSON.stringify([chat.moment, change.id])),
      anew: [...chat.anew, ...change.added.map(keyOf)],
    };
  };

  /** The tree goes in two pieces, as a small one of the real core does. */
  const invite = (after: StoredChat, add: Member[]): Invitation | null => {
    if (add.length === 0) {
      return null;
    }
    const { roster: people, ...binding } = after.binding;
    const { epoch, keys, members, moment } = after;
    const tree = toBytes({
      ...{ is: 'tree', binding, keys, epoch, members, moment, by: me() },
    } satisfies Tree);
    const roster = toBytes({
      is: 'roster',
      people: plain(people) as RosterMember[],
    } satisfies Roster);
    const half = Math.floor(tree.length / 2);
    const welcome = toBytes({
      is: 'welcome',
      tree: fakeHash(tree.join()),
      roster: fakeHash(roster.join()),
    } satisfies Welcome);
    return {
      welcome,
      devices: add.map((member) => ({
        account: member.account,
        device: member.device,
        secrets: toBytes({
          is: 'secrets',
          welcome: fakeHash(welcome.join()),
          device: member.device,
          package: packageOf.get(member),
        } satisfies Secrets),
      })),
      tree: [tree.slice(0, half), tree.slice(half)].map((bytes) => ({
        hash: fakeHash(bytes.join()),
        bytes,
      })),
      roster,
    };
  };

  /** Whether a new role comes by itself: somebody invited is in, or the one who follows the owner leads. */
  const isDue = (old: StoredChat, of: Uuid, role: Role): boolean =>
    (role === 'member' && roleOf(old.binding.roster, of) === 'invited') ||
    (role === 'owner' && heirOf(old, [...old.leaving, ...closedIn(old)]) === of);
  /** Whoever is new in a group, or in a role that is not due, was named by the person of this device. */
  const mustBeGiven = (
    chat: Uuid,
    changes: readonly { account: Uuid; role: Role | null }[],
    before: People,
    { invites = [], rolesGiven = [] }: Pick<ChangeInput, 'invites' | 'rolesGiven'>,
  ): void => {
    const isNew = (of: Uuid): boolean => roleOf(before, of) === null;
    const missing = changes.flatMap(({ account: of, role }) => {
      if (role === null) return [];
      const leads = role === 'owner' || role === 'admin';
      const isGiven =
        (isNew(of) && !leads && invites.includes(of)) ||
        rolesGiven.some((one) => one.account === of && one.role === role);
      return isGiven ? [] : [{ account: of, role }];
    });
    notGiven.set(chat, missing);
    if (missing.length === 0) return;
    const isStranger = missing.some(({ account: of }) => isNew(of) && !invites.includes(of));
    refuse(isStranger ? 'not_invited' : 'role_not_given');
  };
  const prepare = (
    chatId: Uuid,
    chat: StoredChat,
    add: Member[],
    remove: DeviceRef[],
    roster: RosterMember[] | null,
    unusable: UnusableDevice[] = [],
    waiting: Uuid[] = [],
    word: Pick<ChangeInput, 'invites' | 'rolesGiven'> = {},
  ): Moved & { prepared: PreparedChange } => {
    if (add.length > PROTECTED_LIMITS.addPerChange) {
      return refuse('too_many_devices');
    }
    const change: Change = {
      is: 'change',
      chat: chatId,
      keys: chat.keys,
      period: chat.binding.period,
      epoch: chat.epoch,
      by: me(),
      added: add,
      removed: remove,
      roster,
      id: id(),
    };
    const after = applied(chat, change);
    const { kind, roster: before } = chat.binding;
    if (kind === 'group') {
      const given = changesOf(before, after.binding.roster).filter(
        ({ account: of, role: now }) => now === null || !isDue(chat, of, now),
      );
      mustBeGiven(chatId, given, before, word);
    }
    const sent = chat.sent + 1;
    const attempt = change.id;
    chats.set(chatId, { ...chat, sent, attempt, pending: { change, id: attempt } });
    const people = after.binding.roster;
    const isNewPeople = changesOf(chat.binding.roster, people).length > 0;
    const invitation = invite(after, add);
    return {
      writes: [chatRecord(chatId)],
      prepared: {
        attempt,
        chat: chatId,
        period: chat.binding.period,
        epoch: chat.epoch,
        change: toBytes(change),
        sendNumber: sent,
        invitation,
        removed: remove,
        roster:
          isNewPeople && invitation === null
            ? toBytes({ is: 'roster', people: plain(people) as RosterMember[] } satisfies Roster)
            : null,
        unusable,
        waiting,
        isRenewal: add.length + remove.length === 0 && roster === null,
      },
    };
  };

  const notSplit = (state: LogState): void => {
    const known = own.log.find((one) => one.epoch === state.epoch);
    if (known !== undefined && known.root !== state.root) {
      refuse('log_split');
    }
  };
  const wordNow = (): LogWord | null => {
    const newest = own.log.at(-1);
    if (input.log === null || newest === undefined) return null;
    return { log: logMarkOf(input.log), epoch: newest.epoch, root: startOf(newest) };
  };
  const hear = (word: LogWord, chat: Uuid, account: Uuid, now: UnixSeconds): void => {
    // Theirs is another version of the application, which goes by another log.
    if (input.log === null || word.log !== logMarkOf(input.log)) return;
    const { epoch, root } = word;
    const known = [...own.log, input.log.first].find((one) => one.epoch === epoch);
    if (known !== undefined && startOf(known) !== root) refuse('log_split');
    if (known !== undefined) return;
    const state = { epoch, root };
    const isSame = (one: NamedLogState): boolean => one.chat === chat && one.account === account;
    const since = own.unsettled.find(isSame)?.since ?? now;
    own.unsettled = [
      ...own.unsettled.filter((one) => !isSame(one)),
      { state, chat, account, since },
    ];
  };
  const learnState = (state: LogState): void => {
    notSplit(state);
    own.unsettled = own.unsettled.filter(
      (one) => one.state.epoch !== state.epoch || one.state.root !== startOf(state),
    );
    if (!own.log.some((one) => one.epoch === state.epoch)) {
      own.log = [...own.log, state].sort((one, two) => one.epoch - two.epoch);
    }
  };
  const isSigned = ({ state, time, signer, signature }: SignedLogState): boolean =>
    signer === SIGNER &&
    new TextDecoder().decode(signature) ===
      new TextDecoder().decode(fakeLogState(state, time).signature);
  const checkSigned = (given: SignedLogState): LogKeys => {
    if (input.log === null || !isSigned(given)) {
      return refuse('log_proof_invalid');
    }
    const { first } = input.log;
    if (given.state.epoch === first.epoch && given.state.root !== first.root) {
      return refuse('log_split');
    }
    return input.log;
  };
  /** The newest state is learned by whoever goes on to use what it proves. */
  const checkProof = (name: LogName, proof: LogProof, now: number): Proof => {
    const { first } = checkSigned(proof);
    notSplit(proof.state);
    const newest = Math.max(first.epoch, own.log.at(-1)?.epoch ?? 0);
    if (
      proof.state.epoch < newest ||
      Math.abs(now - proof.time) > PROTECTED_LIMITS.logStateFreshSeconds
    ) {
      return refuse('list_older');
    }
    let found: Proof;
    try {
      found = fromBytes<Proof>(proof.bytes, 'proof');
    } catch {
      return refuse('log_proof_invalid');
    }
    if (
      JSON.stringify(found.name) !== JSON.stringify(name) ||
      JSON.stringify(found.state) !== JSON.stringify(proof.state)
    ) {
      return refuse('log_proof_invalid');
    }
    return found;
  };
  /** What a proof says, if anything: what the log did not sign, or signed long ago, is nothing. */
  const provenOf = (name: LogName, proof: LogProof | null, now: number): Said => {
    if (proof === null) return { is: 'nothing' };
    if (input.log === null) return refuse('log_proof_invalid');
    try {
      return { is: 'value', value: checkProof(name, proof, now).values.at(-1)?.value ?? null };
    } catch (error) {
      if (!(error instanceof ProtectedError)) throw error;
      if (error.code === 'log_split') return { is: 'split' };
      if (['log_proof_invalid', 'list_older'].includes(error.code)) return { is: 'nothing' };
      throw error;
    }
  };
  const listSaid = (log: InLog, said: Said, entries: readonly Entry[], now: number): void => {
    if (said.is === 'nothing') return;
    if (said.is === 'split') {
      log.isSplit = true;
      return;
    }
    const { value } = said;
    const last = entries.at(-1);
    if (last === undefined) return;
    if (value?.type !== 'account' || value.identity !== last.identity) {
      isUnnamed(log, last.identity, now);
      return;
    }
    const entry = entries.find((one) => one.number === value.number);
    if (entry === undefined || entryHash(entry) !== value.listHash) log.isOther = true;
    else if (entry === last) agree(log, last.identity, value.number, now);
    else isLate(log, last.identity, now);
  };
  const handleSaid = (log: InLog, name: string, said: Said, of: Uuid, now: number): void => {
    if (said.is === 'nothing') wantHandle(log, name, now);
    else if (said.is === 'split') log.isSplit = true;
    else answerHandle(log, name, said.value?.type === 'handle' && said.value.account === of, now);
  };
  /** A list older than what the log names, or another one, is not signed for at the way back. */
  const mustBeAsLogged = (entries: readonly Entry[], proof: LogProof | null, now: number): void => {
    const said = provenOf({ type: 'account', account }, proof, now);
    if (said.is === 'split') return refuse('log_split');
    if (said.is === 'nothing' || proof === null) return;
    const last = entries.at(-1);
    const isOfIt = said.value?.type === 'account' && said.value.identity === last?.identity;
    const log = nothingInLog();
    listSaid(log, said, entries, now);
    if (said.value !== null && !isOfIt) return refuse('log_behind');
    if (log.isOther) return refuse('list_older');
    learnState(proof.state);
  };
  const checkedOf = (name: LogName): number | null => {
    if (name.type === 'account') {
      return name.account === account ? own.checked.account : null;
    }
    const { handle } = own.checked;
    return handle?.handle === name.handle.toLowerCase() ? handle.count : null;
  };
  /** Who made an entry of the own name. `false`: of this identity, and none of its devices did. */
  const whoseOf = (
    name: LogName,
    value: LogValue | null,
  ): 'own' | 'former' | 'false' | 'nobodys' => {
    if (value === null) {
      return name.type === 'handle' ? 'nobodys' : 'former';
    }
    if (value.type === 'handle') {
      return value.account === account ? 'own' : 'former';
    }
    const last = own.entries.at(-1) ?? refuse('device_not_active');
    if (value.identity !== last.identity) {
      return 'former';
    }
    if (value.number > last.number) {
      return refuse('list_older');
    }
    const entry = own.entries.find((one) => one.number === value.number);
    return entry !== undefined && entryHash(entry) === value.listHash ? 'own' : 'false';
  };
  const checkOwn = (name: LogName, proof: LogProof, now: number) => {
    if (proof.type !== 'history' || (name.type === 'account' && name.account !== account)) {
      return refuse('log_proof_invalid');
    }
    const { values: given, before } = checkProof(name, proof, now);
    const checked = checkedOf(name);
    const count = before + given.length;
    if (given.length === 0 || count < (checked ?? 0) || before > (checked ?? before)) {
      return refuse('log_proof_invalid');
    }
    // Whoever has checked nothing yet takes none that was cut short, unless it has as many as a log gives at once.
    if (checked === null && before > 0 && given.length < PROTECTED_LIMITS.logHistoryEntries) {
      return refuse('log_proof_invalid');
    }
    // What stood before a name was given up is in no proof.
    const values = given.slice(Math.max(0, given.map(({ value }) => value).lastIndexOf(null)));
    const isNew = Math.max(1, count - (checked ?? 0));
    const since = values.slice(-isNew);
    const whose = since.map(({ value }) => whoseOf(name, value));
    const from = checked === null ? whose.indexOf('own') : 0;
    const newest = whose.at(-1);
    const isForeign =
      whose.includes('false') ||
      (from >= 0 && whose.slice(from).includes('former')) ||
      (name.type === 'handle' && newest === 'former');
    const last = own.entries.at(-1);
    const value = values.at(-1)?.value;
    const isThere =
      name.type === 'handle'
        ? newest === 'own' || checked === null
        : last === undefined ||
          (value?.type === 'account' && value.listHash === entryHash(last)) ||
          proof.time - last.time < PROTECTED_LIMITS.ownEntryInLogSeconds;
    learnState(proof.state);
    own.logHeardAt = now;
    if (checked !== null || from >= 0) {
      if (name.type === 'account') {
        own.checked.account = count;
      } else {
        own.checked.handle = { handle: name.handle.toLowerCase(), count };
      }
    }
    return {
      writes: [ownRecord()],
      result: isForeign
        ? ('foreign_entry' as const)
        : isThere
          ? ('fine' as const)
          : ('not_there_yet' as const),
      values: values.toReversed(),
    };
  };

  const openText = (
    chatId: Uuid,
    chat: StoredChat,
    envelope: Envelope,
    now: number,
  ): OpenedText => {
    const text = fromBytes<Text>(envelope.bytes, 'text');
    if (text.period !== chat.binding.period) {
      return refuse('wrong_period');
    }
    if (text.epoch !== chat.epoch) {
      return refuse('wrong_epoch');
    }
    if (text.keys !== chat.keys) {
      return refuse('signature_invalid');
    }
    if (text.chat !== chatId || text.message !== envelope.message) {
      return refuse('text_mismatch');
    }
    if (!chat.members.some((member) => keyOf(member) === keyOf(text.from))) {
      return refuse('not_a_member');
    }
    if (text.version > textVersion) {
      return refuse('too_new');
    }
    // Of somebody never heard before, nothing is known to be missing.
    const known = chat.heard[keyOf(text.from)] ?? text.running - 1;
    const isAnew = text.running <= known && chat.anew.includes(keyOf(text.from));
    if (!isMine(text.from) && text.running <= known && !isAnew) {
      return refuse('repeated');
    }
    // The keys of an own text are used up as well once it was read back. One that was given up is still
    // read: the server may have had it all the same.
    const isBack =
      !chat.void.includes(text.running) &&
      !chat.onTheirWay.some(({ message }) => message === text.message);
    if (text.from.device === me().device && isBack) {
      return refuse('repeated');
    }
    const heard = isAnew ? 0 : known;
    chat.anew = chat.anew.filter((one) => one !== keyOf(text.from));
    // It has arrived, and does not count.
    if (text.from.device !== me().device && chat.leaving.includes(text.from.account)) {
      chat.heard[keyOf(text.from)] = Math.max(heard, text.running);
      return refuse('wants_to_leave');
    }
    if (text.logWord !== null) {
      hear(text.logWord, chatId, text.from.account, now);
    }
    if (text.from.device === me().device) {
      chat.onTheirWay = chat.onTheirWay.filter(({ message }) => message !== text.message);
      chat.void = chat.void.filter((number) => number > text.running);
    }
    const isVoid = (number: number): boolean => number > heard && number < text.running;
    chat.heard[keyOf(text.from)] = Math.max(heard, text.running);
    const missingBefore = isMine(text.from)
      ? 0
      : text.running - heard - 1 - text.void.filter(isVoid).length;
    const isDm = chat.binding.kind === 'dm';
    if (isDm && text.from.account !== account) chat.missedOfOther += missingBefore;
    if (isLater(text.content)) {
      return refuse('too_new');
    }
    if (text.content.t === 'leave' && !chat.leaving.includes(text.from.account)) {
      chat.leaving.push(text.from.account);
    }
    return {
      type: 'text',
      place: envelope.place,
      message: text.message,
      from: text.from,
      time: text.time,
      replyTo: text.replyTo,
      content: text.content,
      files: text.files.map((handle) => toBytes(JSON.parse(handle))),
      replyMark: text.replyMark,
      mark: markOf(text),
      contentHash: fakeHash(JSON.stringify([text.content, text.replyTo, text.files])),
      missingBefore,
      authorRead: text.read,
      readOfOther: isDm ? text.readOfOther : null,
      missedOfOther: isDm ? text.missedOfOther : 0,
      newerLists: text.ownList > (listFor(text.from.account, now)?.number ?? 0),
      isFormer:
        listFor(text.from.account, now)?.devices.every(
          ({ device }) => device !== text.from.device,
        ) ?? false,
    };
  };

  const openChange = (
    chatId: Uuid,
    chat: StoredChat,
    envelope: Envelope,
    now: number,
  ): OpenedChange | { type: 'out'; place: number; by: DeviceRef } => {
    const change = fromBytes<Change>(envelope.bytes, 'change');
    if (change.chat !== chatId || change.period !== chat.binding.period) {
      return refuse('wrong_period');
    }
    if (change.epoch !== chat.epoch) {
      return refuse('wrong_epoch');
    }
    if (change.keys !== chat.keys) {
      return refuse('signature_invalid');
    }
    if (!chat.members.some((member) => keyOf(member) === keyOf(change.by))) {
      return refuse('not_a_member');
    }
    const after = applied(chat, change);
    const isOwn = chat.pending?.id === change.id;
    // The keys of an own change stand with it, and are gone once it was dropped.
    if (!isOwn && isMine(change.by)) return refuse('change_refused');
    if (change.removed.some(isMine)) {
      // With the people as they are by then it compares when it is taken in again.
      const { roster } = after.binding;
      chats.set(chatId, {
        ...chat,
        binding: { ...chat.binding, roster },
        state: 'out',
        outAt: after.epoch,
        entered: roster.some((person) => person.account === account) ? chat.entered : [],
        pending: null,
      });
      return { type: 'out', place: envelope.place, by: change.by };
    }
    // What was known of somebody who is taken out does not hold when they come back.
    const stays = (of: Uuid): boolean => roleOf(after.binding.roster, of) !== null;
    const next = {
      ...after,
      leaving: after.leaving.filter(stays),
      stopped: after.stopped.filter((one) => stays(one.account)),
      pending: null,
      renewAt: isOwn ? now + renewEvery(after.members.length) : after.renewAt,
    };
    if (change.added.some((member) => member.account === account)) enters(next, envelope.place);
    chats.set(chatId, next);
    return {
      type: 'change',
      place: envelope.place,
      by: change.by,
      added: change.added.map(({ account: of, device }) => ({ account: of, device })),
      removed: change.removed,
      roster: changesOf(chat.binding.roster, after.binding.roster),
      isOwn,
    };
  };

  /** Requests this device has read and may approve. */
  const requests = new Map<Uuid, { offer: Offer; secret: string }>();
  /** The outer form of the real code: the id of the request stands behind six bytes. */
  const codeOf = (request: Uuid, hash: string, secret: string): string => {
    const id = request.replaceAll('-', '').match(/../g) ?? [];
    const head = [0, 0, 0, 0, 0, 0, ...id.map((byte) => Number.parseInt(byte, 16))];
    return `pc-link1:${toBase64Url(new Uint8Array([...head, ...toUtf8(`${hash}:${secret}`)]))}`;
  };
  const readCode = (text: string) => {
    const request = requestOf(text) ?? refuse('malformed');
    const bytes = fromBase64Url(text.slice('pc-link1:'.length)) ?? refuse('malformed');
    const [hash, secret] = fromUtf8(bytes.slice(22)).split(':');
    return secret === undefined ? refuse('malformed') : { request, hash, secret };
  };
  const newOffer = (now: number, list: string): Offer => ({
    is: 'offer',
    request: id(),
    account,
    device: own.device,
    deviceClass,
    expiresAt: now + PROTECTED_LIMITS.linkSeconds,
    list,
  });
  /** The old device has the first ten minutes to answer, the new one ten more to fetch it. */
  const isOver = ({ expiresAt }: Offer, now: number): boolean =>
    now > expiresAt - PROTECTED_LIMITS.linkSeconds + PROTECTED_LIMITS.linkAnswerSeconds;
  const linkView = (offer: Offer): LinkRequestView => ({
    request: offer.request,
    account: offer.account,
    device: offer.device,
    deviceClass: offer.deviceClass,
    expiresAt: offer.expiresAt,
  });
  const newPackages = (count: number, withLastResort: boolean, now: number) => {
    const expiresAt = now + PROTECTED_LIMITS.packageLastsSeconds;
    return Array.from({ length: count + (withLastResort ? 1 : 0) }, (_, at) => {
      own.packages += 1;
      const one: Package = {
        is: 'package',
        account,
        device: own.device,
        deviceClass,
        identity: identityOf(own),
        number: own.packages,
        expiresAt,
        isLast: at === count,
      };
      return { package: toBytes(one), lastResort: at === count, expiresAt };
    });
  };

  const learn: ProtectedCore['lists']['learn'] = (learnt) =>
    call((): LearnedList => {
      const entries = learnt.entries.map((bytes) => fromBytes<Entry>(bytes, 'entry'));
      if (entries.some((entry) => entry.account !== learnt.account)) {
        return refuse('list_invalid');
      }
      const { handle } = learnt;
      const byHandle =
        handle === null
          ? null
          : provenOf(
              { type: 'handle', handle: handle.handle.toLowerCase() },
              handle.proof,
              learnt.now,
            );
      // The two proofs of one answer can be of two logs as well.
      const [one, two] = [handle?.proof?.state, learnt.proof?.state];
      const isSplit =
        byHandle?.is === 'value' && one?.epoch === two?.epoch && one?.root !== two?.root;
      const proven = provenOf(
        { type: 'account', account: learnt.account },
        learnt.proof,
        learnt.now,
      );
      const said: Said = isSplit && proven.is === 'value' ? { is: 'split' } : proven;
      const isOwn = learnt.account === account;
      if (isOwn && own.entries.length === 0) return refuse('device_not_active');
      const before = isOwn ? own : contacts.get(learnt.account);
      const { book, former, news, isChanged } = told(
        before,
        entries,
        learnt.now,
        isOwn ? 0 : WHOLE_LISTS,
      );
      const newest = book.entries.at(-1);
      const proofs = [
        { proof: handle?.proof, of: byHandle },
        { proof: learnt.proof, of: said },
      ];
      for (const { proof, of } of proofs) {
        if (proof && of?.is === 'value') {
          learnState(proof.state);
          own.logHeardAt = learnt.now;
        }
      }
      if (isOwn) {
        if (isChanged) {
          own.turns += 1;
          own.changedAt = learnt.now;
        }
        const isGivenUp = [...book.entries, ...entries].some((entry) =>
          own.released.includes(entryHash(entry)),
        );
        own.isOwnSecond = book.fraud && (own.isOwnSecond || isGivenUp);
        if (identityOf(book) === own.identity) {
          own.state = own.was ?? own.state;
          own.was = null;
        } else {
          own.was ??= own.state;
          own.state = 'replaced';
        }
        const writes = setOwn({ ...book, former });
        writes.push(ownRecord());
        return { writes, contact: viewContact(account, learnt.now), news, isProved: false };
      }
      const known = contacts.get(learnt.account);
      const word = known === undefined ? recalled.get(learnt.account) : undefined;
      const isOther = word !== undefined && word.identity !== newest?.identity;
      if (word !== undefined && !isOther) {
        const entry = book.entries.find(({ number }) => number === word.number);
        if (entry === undefined) return refuse('list_older');
        if (entryHash(entry) !== word.hash) return refuse('list_fraud');
      }
      recalled.delete(learnt.account);
      // What was known of a person is lost, so nobody can say that nothing has changed.
      const isNew = isChanged || isOther || own.lost.includes(learnt.account);
      own.lost = own.lost.filter((one) => one !== learnt.account);
      const compared = known?.compared ?? word?.compared ?? null;
      const log = plain(known?.log ?? nothingInLog());
      if (isChanged) isNewIdentity(log, learnt.now);
      listSaid(log, said, book.entries, learnt.now);
      if (handle !== null && byHandle !== null) {
        handleSaid(log, handle.handle, byHandle, learnt.account, learnt.now);
      }
      contacts.set(learnt.account, {
        ...book,
        former,
        changedAt: isNew ? learnt.now : (known?.changedAt ?? null),
        firstSeen: isNew ? learnt.now : (known?.firstSeen ?? word?.firstSeen ?? learnt.now),
        compared: compared && { ...compared, isOver: compared.isOver || isNew },
        log,
      });
      return {
        writes: [
          ownRecord(),
          contactRecord(learnt.account),
          ...(word === undefined ? [] : [{ key: `recalled/${learnt.account}`, value: null }]),
        ],
        contact: viewContact(learnt.account, learnt.now),
        news,
        isProved: said.is === 'value',
      };
    });

  /**
   * An answer about somebody's lists beside what is known of them, on copies. Either all of it is taken or
   * nothing, and then the device ends with the identity the answer ends with. Nothing known is given up
   * for what came in: a list never gets shorter, and two entries under one number stay a proof.
   */
  const told = (
    known: (Book & { former: Former[] }) | undefined,
    entries: readonly Entry[],
    now: number,
    /** Of the former ones before these the end alone counts, so an answer has to bring all of it. */
    wholeLists: number,
  ): { book: Book; former: Former[]; news: ListEntryView[]; isChanged: boolean } => {
    let current: Book | null = null;
    if (known !== undefined && known.entries.length > 0) {
      current = plain({ entries: known.entries, fraud: known.fraud });
    }
    const former = plain(known?.former ?? []);
    const newest = entries.at(-1)?.identity;
    if (newest === undefined) {
      return { book: current ?? refuse('list_invalid'), former, news: [], isChanged: false };
    }
    /** Another entry stands under this number. Null: the list does not reach that far. */
    const differs = (book: Book, entry: Entry): boolean | null => {
      const same = book.entries.find(({ number }) => number === entry.number);
      return same === undefined ? null : entryHash(same) !== entryHash(entry);
    };
    /** Up to entry `seen` no time is asked for. True: there are two entries under one number. */
    const add = (book: Book, seen: number): boolean => {
      for (const entry of entries.filter(({ identity }) => identity === newest)) {
        const isOther = differs(book, entry);
        if (isOther === true) {
          book.fraud = true;
          return true;
        }
        if (isOther === null) {
          book.entries.push(entry);
          devicesOf(book.entries);
          if (entry.number > seen && entry.time > now + 2 * DAY) refuse('list_ahead');
        }
      }
      return false;
    };
    const whole = (): Former[] => former.slice(Math.max(0, former.length - wholeLists));
    const isOf = (identity: string) => (book: Book | null) =>
      book !== null && identityOf(book) === identity;

    // Of other identities than the one the answer is about, a proof alone is of use, and one that nobody
    // has heard of has no place there.
    let isDetour = false;
    for (const entry of entries.filter(({ identity }) => identity !== newest)) {
      const book = [...whole(), current].find(isOf(entry.identity));
      if (book) book.fraud ||= differs(book, entry) === true;
      else isDetour ||= !former.some(isOf(entry.identity));
    }
    if (current !== null && isOf(newest)(current)) {
      const before = current.entries.length;
      if (!add(current, 0) && isDetour) return refuse('list_older');
      const news = current.entries.slice(before).map(viewOf);
      return { book: current, former, news, isChanged: false };
    }

    // From here on it is a change: to a new identity, or back to one of before, with all that was known.
    const at = former.findIndex(isOf(newest));
    const back = former[at];
    if (isDetour) return refuse(back === undefined ? 'list_invalid' : 'list_older');
    if (back !== undefined && (back.isOut || back.fraud)) return refuse('list_older');
    const isWhole = back !== undefined && at >= former.length - wholeLists;
    const first = entries.find(({ identity }) => identity === newest);
    if (!isWhole && first?.action !== 'first') return refuse('list_invalid');
    const book: Book = { entries: isWhole ? back.entries : [], fraud: false };
    if (add(book, back?.entries.length ?? 0) && back !== undefined) return refuse('list_fraud');
    const end = back?.entries.at(-1);
    if (end !== undefined) {
      const shown = book.entries.find(({ number }) => number === end.number);
      if (shown === undefined) return refuse('list_older');
      if (entryHash(shown) !== entryHash(end)) return refuse('list_fraud');
      former.splice(at, 1);
    }
    if (current !== null) former.push({ ...current, isOut: false });
    return {
      book,
      // The one whose list this device came onto is never forgotten.
      former: former.filter(
        (one, place) => place >= former.length - IDENTITIES || identityOf(one) === own.identity,
      ),
      news: book.entries.map(viewOf),
      isChanged: current !== null,
    };
  };

  /** The own list has moved. What went by the one before goes with it. */
  const setOwn = (next: Book & { former: Former[] }): StateWrite[] => {
    const devices = devicesOf(next.entries);
    const isOn = (device: Uuid): boolean => devices.some((one) => one.device === device);
    Object.assign(own, next);
    if (!isOn(own.device) && own.state !== 'replaced') own.state = 'removed';
    for (const [request, { offer }] of requests) if (isOn(offer.device)) requests.delete(request);
    return recovery.follow();
  };
  const isOnOwnList = (): boolean => own.identity !== null && identityOf(own) === own.identity;
  const numberOf = (of: Uuid, now: number) => {
    const ownList = listFor(account, now) ?? refuse('device_not_active');
    const other = listFor(of, now) ?? refuse('unknown_chat');
    const half = (list: ListView): string[] => {
      const hash = fakeHash(`${list.account} ${list.identity}`);
      return Array.from({ length: 6 }, (_, at) =>
        String(Number.parseInt(hash.slice(at * 8, at * 8 + 8), 16) % 100_000).padStart(5, '0'),
      );
    };
    const halves = [ownList, other].sort((one, two) => (one.account < two.account ? -1 : 1));
    return {
      digits: halves.flatMap(half),
      code: `fake-compare:${halves.map((list) => `${list.account}.${list.identity}`).join(':')}`,
      own: ownList,
      other,
    };
  };
  const compare = (of: Uuid, now: number, matches: boolean) => {
    const contact = contacts.get(of) ?? refuse('unknown_chat');
    const list = listFor(of, now) ?? refuse('unknown_chat');
    if (matches) {
      const { identity } = own.entries.at(-1) ?? refuse('device_not_active');
      const { turns } = own;
      contact.compared = { at: now, identity: list.identity, own: identity, isOver: false, turns };
    }
    return { writes: matches ? [contactRecord(of)] : [], matches, contact: viewContact(of, now) };
  };

  return {
    isFake: true,
    get device() {
      return { account, device: own.device, deviceClass };
    },
    begin: (now) =>
      call(() => {
        const isLinkOver = own.link !== null && isOver(own.link.offer, now);
        if (isLinkOver) own.link = null;
        const writes: StateWrite[] = lost.splice(0).map((key) => ({ key, value: null }));
        if (!isKnown || isLinkOver || isNewLog || writes.length > 0) writes.push(ownRecord());
        if (isNewLog) writes.push(...[...contacts.keys()].map(contactRecord));
        isKnown = true;
        return { writes, state: own.state, list: listOf(own.entries, now) };
      }),
    close: () =>
      call(() => {
        isClosed = true;
      }),
    erase: () =>
      call(() => {
        isClosed = true;
        chats.clear();
        contacts.clear();
      }),

    lists: {
      first: (now) =>
        call(() => {
          if (own.entries.length > 0) {
            return refuse('list_invalid');
          }
          return signed(sign('first', own.device, deviceClass, now));
        }),
      reset: (now) =>
        call(() => {
          // Whoever was in use begins under other keys, and so as another device.
          own.next = own.state === 'new' || own.state === 'linking' ? null : id();
          return signed(sign('first', own.next ?? own.device, deviceClass, now));
        }),
      remove: (device, now, touch) =>
        call(() => {
          mustBeActive();
          const touchedBy = recovery.touched(touch, now);
          const list = listOf(own.entries, now);
          const other = list?.devices.find((one) => one.device === device);
          if (other === undefined) {
            return refuse('list_invalid');
          }
          const entry = sign('remove', device, other.deviceClass, now);
          return recovery.withCopy(signed({ ...entry, touchedBy }));
        }),
      replace: (now) =>
        call(() => {
          if (own.state !== 'state_old') mustBeActive();
          const before = own.device;
          const entry = { ...sign('replace', id(), deviceClass, now), by: before };
          return recovery.withCopy(signed(entry));
        }),
      accepted: (bytes) =>
        call(() => {
          const entry = fromBytes<Entry>(bytes, 'entry');
          const isFirst = entry.action === 'first';
          const isBack = recovery.cameBack(entry);
          if (isBack) own.state = 'active';
          const answer = (writes: StateWrite[]) => ({
            writes: [
              ...writes,
              ...(isBack ? [...recovery.follow(), recovery.written()] : []),
              ownRecord(),
            ],
            list: listOf(own.entries, entry.time) ?? refuse('list_invalid'),
          });
          // It stood on the list already.
          if (own.entries.some((one) => entryHash(one) === entryHash(entry))) return answer([]);
          const isNext = isFirst && entry.device === own.next;
          if (isFirst && !isNext && entry.device !== own.device) return refuse('list_invalid');
          // On a foreign list nothing of this device is taken.
          if (!isFirst && own.state === 'replaced') return refuse('list_invalid');
          const next = isFirst ? [entry] : [...own.entries, entry];
          devicesOf(next);
          const former = [...own.former];
          if (isFirst && own.entries.length > 0) {
            // Ended by this device itself, so it knows for certain that it is over.
            former.push({ entries: own.entries, fraud: own.fraud, isOut: true });
            own.turns += 1;
          }
          const writes = isFirst ? recovery.forget() : [];
          if (isNext) {
            own.device = entry.device;
            chats.clear();
          }
          if (isFirst) {
            own.next = null;
            // While the server shows a foreign list, the one this device came onto is not that one.
            for (const one of former) one.isOut ||= identityOf(one) === own.identity;
            own.identity = entry.identity;
            own.state = 'active';
            own.checked.account = null;
            own.link = null;
            own.was = null;
            own.changedAt = null;
            own.isOwnSecond = false;
          }
          if (entry.action === 'replace' && entry.by === own.device) {
            own.device = entry.device;
            own.state = 'waiting';
            chats.clear();
          }
          const moved = setOwn({ entries: next, fraud: !isFirst && own.fraud, former });
          return answer([...writes, ...moved]);
        }),
      release: (bytes) =>
        call(() => {
          const hash = entryHash(fromBytes<Entry>(bytes, 'entry'));
          if (own.released.includes(hash)) return { writes: [] };
          if (own.signed === null || entryHash(own.signed) !== hash) return refuse('list_invalid');
          own.signed = null;
          own.released = [...own.released, hash].slice(-32);
          return { writes: [ownRecord()] };
        }),
      learn,
      recall: (notes, isFormer) =>
        call(() => {
          const identity = identityOf(own) ?? refuse('device_not_active');
          const isNone = (number: number): boolean => number === 0 || number >= 2 ** 32;
          if (notes.some(({ listNumber }) => isNone(listNumber))) return refuse('malformed');
          const writes = notes.flatMap((note): StateWrite[] => {
            const { comparedAt: at } = note;
            const before = recalled.get(note.account);
            const isOlder = before?.identity === note.identity && before.number > note.listNumber;
            if (note.account === account || contacts.has(note.account) || isOlder) return [];
            const one: Recalled = {
              identity: note.identity,
              number: note.listNumber,
              hash: note.listHash,
              firstSeen: note.firstSeen,
              compared:
                at === null
                  ? null
                  : {
                      at,
                      identity: note.identity,
                      own: identity,
                      isOver: isFormer,
                      turns: own.turns,
                    },
            };
            recalled.set(note.account, one);
            return [keep(`recalled/${note.account}`, one)];
          });
          return { writes };
        }),
      contact: (of, now) => call(() => plain(viewContact(of, now))),
      own: (now) => call(() => listOf(own.entries, now)),
      ownFrom: (after) => call(() => (own.fraud ? [] : own.entries.slice(after).map(toBytes))),
    },

    link: {
      show: (now, given) =>
        call(() => {
          const entries = given.map((bytes) => fromBytes<Entry>(bytes, 'entry'));
          devicesOf(entries);
          const list = entries[0]?.identity ?? refuse('list_invalid');
          if (own.state === 'linking' && own.expects !== list) return refuse('link_mismatch');
          own.expects = list;
          const offer = newOffer(now, list);
          const secret = fakeHash(id());
          own.link = { offer, secret };
          own.state = 'linking';
          return {
            writes: [ownRecord()],
            request: offer.request,
            text: codeOf(offer.request, fakeHash(JSON.stringify(offer)), secret),
            offer: toBytes(offer),
            expiresAt: offer.expiresAt,
          };
        }),
      read: (text, bytes, now) =>
        call(() => {
          mustBeActive();
          mustBeOneList();
          const { request, hash, secret } = readCode(text);
          const offer = fromBytes<Offer>(bytes, 'offer');
          if (
            offer.request !== request ||
            offer.account !== account ||
            (offer.list !== null && offer.list !== identityOf(own)) ||
            fakeHash(JSON.stringify(offer)) !== hash
          ) {
            return refuse('link_mismatch');
          }
          // With the offer comes a package of the new device.
          const { linkSeconds, packageLastsSeconds } = PROTECTED_LIMITS;
          if (!isInTime(offer.expiresAt - linkSeconds + packageLastsSeconds, now)) {
            return refuse('clock_wrong');
          }
          if (offer.expiresAt < now) {
            return refuse('link_expired');
          }
          requests.set(offer.request, { offer, secret });
          return linkView(offer);
        }),
      approve: (request, now, gone = null, touch = null) =>
        call(() => {
          mustBeActive();
          mustBeOneList();
          const { offer: found, secret } = requests.get(request) ?? refuse('link_mismatch');
          if (found.expiresAt < now) {
            return refuse('link_expired');
          }
          const pending = pendingOn(own.entries);
          const isAgain = pending?.request === request && pending.gone === gone;
          if (!isAgain && isFull(devicesOf(own.entries)) !== (gone !== null)) {
            return refuse(gone === null ? 'too_many_devices' : 'list_invalid');
          }
          const entry =
            pending !== null && isAgain
              ? pending
              : {
                  ...sign(gone === null ? 'add' : 'swap', found.device, found.deviceClass, now),
                  gone,
                  touchedBy: recovery.touched(touch, now),
                  request,
                };
          if (pending !== null && !isAgain) return refuse('entry_pending');
          const group = [...chats.entries()].find(([, chat]) => chat.binding.kind === 'own');
          if (group === undefined) {
            return refuse('chat_not_open');
          }
          const member = { account, device: entry.device, deviceClass: entry.deviceClass };
          const { prepared, writes } = prepare(
            group[0],
            group[1],
            [member],
            group[1].members.filter(({ device }) => device === gone),
            refreshed(group[1], now),
          );
          const next = recovery.withCopy(signed(entry));
          return {
            writes: [...next.writes, ...writes],
            entry: next.entry,
            answer: toBytes({
              is: 'answer',
              request,
              hash: entryHash(entry),
              welcome: fakeHash(prepared.invitation?.welcome.join() ?? ''),
              secret,
            } satisfies Answer),
            ownChange: prepared,
            copy: next.copy,
          };
        }),
      finish: (given, now) =>
        call(() => {
          const link =
            own.link ?? refuse(own.state === 'linking' ? 'link_expired' : 'link_mismatch');
          if (isOver(link.offer, now)) return refuse('link_expired');
          const entries = given.entries.map((bytes) => fromBytes<Entry>(bytes, 'entry'));
          const answer = fromBytes<Answer>(given.answer, 'answer');
          const named = entries.find((entry) => entryHash(entry) === answer.hash);
          if (
            answer.request !== link.offer.request ||
            answer.secret !== link.secret ||
            answer.welcome !== fakeHash(given.join.welcome.join()) ||
            named?.device !== own.device
          ) {
            return refuse('link_mismatch');
          }
          devicesOf(entries);
          own.entries = entries;
          own.link = null;
          own.state = 'waiting';
          own.identity = identityOf(own);
          joinChat({ ...given.join, now });
          return {
            writes: [ownRecord(), chatRecord(given.join.expected.chat)],
            list: listOf(own.entries, now) ?? refuse('list_invalid'),
            own: briefOf(given.join.expected.chat, now),
          };
        }),
    },

    packages: {
      make: (count, withLastResort, now) =>
        call(() => {
          if (count > PROTECTED_LIMITS.packagesPerCall) {
            return refuse('malformed');
          }
          const packages = newPackages(count, withLastResort, now);
          return { writes: [ownRecord()], packages };
        }),
    },

    chats: {
      load: (chat, records, now) =>
        call(() => {
          const record = records.find((one) => one.key === `chat/${chat}/group`);
          if (record === undefined) {
            return refuse('state_damaged');
          }
          const kept = read(record) as StoredChat;
          chats.set(chat, kept);
          return briefOf(chat, now);
        }),
      unload: (chat) =>
        call(() => {
          chats.delete(chat);
        }),
      status: (chat, now, room = null) => call(() => wholeOf(chat, now, room)),
      start: (start) =>
        call(() => {
          mustBeActive();
          if (start.kind === 'dm' && start.roster.length !== 2) {
            return refuse('binding_mismatch');
          }
          const inside = start.roster.map((person) => person.account);
          if (new Set(inside).size !== inside.length) return refuse('malformed');
          if (start.period < 1 || !inside.includes(account)) return refuse('binding_mismatch');
          const place = (start.previousPlace ?? 0) + 1;
          const old = settledOf(chats.get(start.chat));
          if (old !== undefined) {
            // An invitation of the own account opens a chat on the other own devices: it takes a yes.
            if (old.waitsForYes) return refuse('held');
            mustFollow(old, start.period);
            const stays = ({ account: of }: { account: Uuid }): boolean =>
              old.binding.roster.some((person) => person.account === of);
            if (
              start.kind !== old.binding.kind ||
              (start.kind !== 'group' && !start.roster.every(stays))
            ) {
              return refuse('binding_mismatch');
            }
          } else if (start.kind === 'group' && start.period > 1 && start.isAccepted !== true) {
            return refuse('held');
          }
          const begun: StoredChat = {
            binding: {
              contractVersion: PROTECTED_LIMITS.contractVersion,
              kind: start.kind,
              chat: start.chat,
              period: start.period,
              suite: PROTECTED_LIMITS.suite,
              // The numbers of the server count only where there is no roster. First everybody has the same.
              roster: start.roster.map(({ account: of, role, since }) => {
                const person = withList(of, role, start.now, old?.binding.roster ?? []);
                const isTold = old === undefined && start.period > 1;
                return { ...person, since: (isTold ? since : null) ?? person.since };
              }),
              previousPlace: start.previousPlace,
            },
            keys: fakeHash(
              `${own.device}/${start.chat}/${String(start.period)}/${String(start.now)}`,
            ),
            epoch: 0,
            sent: old?.sent ?? 0,
            place,
            members: [{ ...me(), deviceClass }],
            state: 'starting',
            waitsForYes: old?.waitsForYes ?? false,
            moment: fakeHash(JSON.stringify([start.chat, start.period, id()])),
            entered: old === undefined || isLost(old) ? [] : old.entered,
            running: old?.running ?? 0,
            onTheirWay: old?.onTheirWay ?? [],
            markKeys: old?.markKeys ?? {},
            void: old?.void ?? [],
            heard: old?.heard ?? {},
            anew: Object.keys(old?.heard ?? {}),
            lastText: old?.lastText ?? null,
            readOfOther: old?.readOfOther ?? null,
            missedOfOther: old?.missedOfOther ?? 0,
            pending: null,
            attempt: id(),
            leaving: [],
            absent: [],
            stopped: [],
            renewAt: start.now + PROTECTED_LIMITS.renewAfterSeconds,
            isBehind: false,
            takes: null,
            before: old ?? null,
          };
          if (old !== undefined) mustFollowInPeople(old, begun.binding, account, null);
          else if (start.kind === 'group') {
            const others = begun.binding.roster.filter((one) => one.account !== account);
            mustBeGiven(start.chat, others, [], start);
          }
          checkNumbers(begun.binding, place);
          const isOther = start.roster.some((person) => isOtherInLog(person.account));
          if (start.kind === 'dm' && isOther) return refuse('held');
          const { good, unusable } = readPackages(
            start.packages,
            start.kind === 'group' ? (old?.members ?? []) : [],
            start.now,
          );
          const fitting =
            start.kind === 'group' ? fittingDevices(good, [me()], ...GROUP_ROOM) : good;
          const fit = new Set(fitting.map(keyOf));
          const added = good.filter((one) => fit.has(keyOf(one)));
          const [bad] = start.kind === 'group' ? [] : unusable;
          if (bad !== undefined) return refuse(bad.error);
          const others = start.roster.filter((person) => person.account !== account);
          if (start.kind === 'dm' && !added.some((one) => one.account === others[0]?.account)) {
            return refuse('held');
          }
          const chat: StoredChat =
            added.length === 0
              ? begun
              : applied(begun, {
                  is: 'change',
                  chat: start.chat,
                  keys: begun.keys,
                  period: start.period,
                  epoch: 0,
                  by: me(),
                  added,
                  removed: [],
                  roster: null,
                  id: id(),
                });
          enters(chat, place);
          chats.set(start.chat, chat);
          chat.absent = (needed(chat, start.now)?.add ?? []).map(keyOf);
          return {
            writes: [chatRecord(start.chat)],
            prepared: {
              attempt: chat.attempt ?? refuse('internal'),
              chat: start.chat,
              period: start.period,
              epoch: chat.epoch,
              place,
              invitation: invite(chat, added),
              roster:
                start.kind === 'group' && added.length === 0
                  ? toBytes({ is: 'roster', people: plain(chat.binding.roster) as RosterMember[] })
                  : null,
              unusable,
            },
            status: briefOf(start.chat, start.now),
          };
        }),
      started: (chat, attempt, now) =>
        call(() => {
          const found = chatOf(chat);
          if (isLast(found, attempt) && found.state === 'starting') {
            found.state = 'active';
            found.before = null;
          }
          return { writes: [chatRecord(chat)], status: briefOf(chat, now) };
        }),
      join: (join) =>
        call(() => {
          // The real one opens no invitation, and uses up no keys, while its device is on no list.
          if (own.state !== 'active' && own.state !== 'waiting') refuse('device_not_active');
          joinChat(join);
          return {
            writes: [ownRecord(), chatRecord(join.expected.chat)],
            status: briefOf(join.expected.chat, join.now),
          };
        }),
      acceptRequest: (chat, request, now) =>
        call(() => {
          const found = chatOf(chat);
          if (found.waitsForYes && !isOpen(found, request)) return refuse('request_changed');
          found.waitsForYes = false;
          delete found.askedAt;
          delete found.letInBy;
          return { writes: [chatRecord(chat)], status: briefOf(chat, now) };
        }),
      change: (change) =>
        call(() => {
          mustBeActive();
          const chat = chatOf(change.chat);
          if (chat.state !== 'active' || chat.waitsForYes) {
            return refuse('held');
          }
          if (isBeyond(chat)) return refuse('list_older');
          if (chat.pending !== null) {
            return refuse('change_pending');
          }
          const { fit: asked, waiting } =
            chat.binding.kind === 'group'
              ? fittingPeople(
                  chat.binding.roster.map((person) => person.account),
                  change.roster,
                  PROTECTED_LIMITS.groupPeople,
                )
              : { fit: change.roster, waiting: [] };
          const packages = change.add.filter((one) => !waiting.includes(one.account));
          if (waiting.length > 0 && asked.length + packages.length + change.remove.length === 0) {
            return refuse('too_many_people');
          }
          let roster: RosterMember[] | null = null;
          for (const { account: of, role } of asked) {
            const others: RosterMember[] = (roster ?? chat.binding.roster).filter(
              (person) => person.account !== of,
            );
            const before = chat.binding.roster;
            roster = role === null ? others : [...others, withList(of, role, change.now, before)];
          }
          const { good: added, unusable } = readPackages(packages, [], change.now);
          // Nobody is taken out who is not in it, or who has a place there: in a chat of two only whom the
          // lists take out, or who comes back by the same change.
          const due = new Set(
            (wholeOf(change.chat, change.now, null).needed?.remove ?? []).map(keyOf),
          );
          for (const one of (plain(change.remove) as DeviceRef[]).map(keyOf)) {
            if (!chat.members.some((member) => keyOf(member) === one))
              return refuse('not_a_member');
            const comes = change.add.some((back) => keyOf(back) === one);
            const isDue = comes || due.has(one) || chat.binding.kind === 'group';
            if (!isDue) return refuse('change_refused');
          }
          // Somebody who was to be taken in again by a bad package stays.
          const bad = new Set(unusable.map(keyOf));
          const remove = (plain(change.remove) as DeviceRef[]).filter(
            (one) => !bad.has(keyOf(one)),
          );
          const [first] = unusable;
          if (first !== undefined && added.length + remove.length + asked.length === 0) {
            return refuse(first.error);
          }
          // What does not fit stays out, but for a device that only comes back.
          const isBack = (one: DeviceRef) => remove.some((gone) => keyOf(gone) === keyOf(one));
          const stay = chat.members.filter(
            (one) => !isBack(one) || added.some((back) => keyOf(back) === keyOf(one)),
          );
          const named = added.filter((one) => !isBack(one));
          const fitting =
            chat.binding.kind === 'group' ? fittingDevices(named, stay, ...GROUP_ROOM) : named;
          const fit = new Set(fitting.map(keyOf));
          const come = added.filter((one) => isBack(one) || fit.has(keyOf(one)));
          if (packages.length > 0 && come.length + remove.length + asked.length === 0) {
            return refuse('too_many_devices');
          }
          const people = refreshed(chat, change.now, roster);
          return prepare(change.chat, chat, come, remove, people, unusable, waiting, change);
        }),
      absent: (of, devices, now, stopped) =>
        call(() => {
          chatOf(of).absent = devices.map(keyOf);
          if (stopped !== undefined) chatOf(of).stopped = [...stopped];
          return { writes: [chatRecord(of)], status: briefOf(of, now) };
        }),
      dropped: (chat, attempt) =>
        call(() => {
          const found = chatOf(chat);
          if (!isLast(found, attempt)) return { writes: [] };
          if (found.state !== 'starting') {
            found.pending = null;
          } else if (found.before === null) {
            chats.delete(chat);
            return { writes: [{ key: `chat/${chat}/group`, value: null }] };
          } else {
            chats.set(chat, settledOf(found) ?? found.before);
          }
          return { writes: [chatRecord(chat)] };
        }),
      unsent: (id, message) =>
        call(() => {
          letGo(chatOf(id), message);
          return { writes: [chatRecord(id)] };
        }),
      seal: (seal: SealInput) =>
        call(() => {
          const isWaiting =
            own.state === 'waiting' &&
            (seal.content.t === 'own_packages' || seal.content.t === 'own_history_wanted');
          if (!isWaiting) {
            mustBeActive();
          }
          const chat = chatOf(seal.chat);
          const status = briefOf(seal.chat, seal.time);
          if (isBeyond(chat)) return refuse('list_older');
          const canSend = chat.state === 'active' || chat.state === 'starting';
          const isHeld = status.waitsFor.some(({ reason }) => reason !== 'device_waiting');
          const isBlocked = goesFirst(chat, needed(chat, seal.time), seal.time);
          // After the own `leave` nobody would be shown it. The word itself may be said again.
          const wantsToLeave = chat.leaving.includes(account) && seal.content.t !== 'leave';
          if (!canSend || chat.waitsForYes || isHeld || isBlocked || wantsToLeave) {
            return refuse('held');
          }
          if (chat.pending !== null) {
            return refuse('change_pending');
          }
          const { replyTo, replyMark = null, content } = seal;
          // In a group an id is no name: somebody else can write other words under it.
          const isUnmarked =
            (replyTo !== null && replyMark === null) ||
            (content.t === 'remove' && (content.mark ?? null) === null);
          const isOfNothing = replyTo === null && replyMark !== null;
          if (isOfNothing || (chat.binding.kind === 'group' && isUnmarked)) {
            return refuse('malformed');
          }
          const stored = 'stored' in content ? content.stored.length : 0;
          if (stored !== seal.files.length) return refuse('malformed');
          if (HALF_A_SIGN.test(JSON.stringify(content))) return refuse('malformed');
          const markKey = (chat.markKeys[seal.message] ??= id());
          letGo(chat, seal.message);
          chat.running += 1;
          chat.onTheirWay.push({ message: seal.message, running: chat.running });
          chat.sent += 1;
          const removeToken = Uint8Array.from({ length: 32 }, () => Math.floor(random() * 256));
          const text: Text = {
            is: 'text',
            version: textVersion,
            chat: seal.chat,
            keys: chat.keys,
            period: chat.binding.period,
            epoch: chat.epoch,
            from: me(),
            message: seal.message,
            time: seal.time,
            replyTo,
            replyMark,
            markKey,
            running: chat.running,
            void: chat.void,
            content: plain(seal.content),
            files: seal.files.map((handle) => JSON.stringify(fromBytes<Handle>(handle, 'handle'))),
            ownList: own.entries.length,
            read: chat.lastText,
            readOfOther: chat.readOfOther,
            missedOfOther: chat.missedOfOther,
            logWord: wordNow(),
          };
          return {
            writes: [chatRecord(seal.chat)],
            message: seal.message,
            period: chat.binding.period,
            epoch: chat.epoch,
            envelope: toBytes(text),
            mark: markOf(text),
            sendNumber: chat.sent,
            removeToken,
            removeHash: fakeHash(removeToken.join()),
            status: briefOf(seal.chat, seal.time),
          };
        }),
      open: (envelope, now) => call(() => openNext(envelope, now)),
      openPage: (envelopes, now) =>
        call((): OpenedPage => {
          const chat = envelopes[0]?.chat ?? refuse('malformed');
          if (envelopes.some((one) => one.chat !== chat)) return refuse('malformed');
          const items: Opened['item'][] = [];
          const writes = new Map<string, StateWrite>();
          let stopped: ProtectedErrorCode | null = null;
          for (const envelope of envelopes) {
            try {
              const read = openNext(envelope, now);
              items.push(read.item);
              for (const write of read.writes) writes.set(write.key, write);
            } catch (error) {
              if (!(error instanceof ProtectedError)) throw error;
              stopped = error.code;
              break;
            }
          }
          return { writes: [...writes.values()], items, stopped, status: briefOf(chat, now) };
        }),
      skip: (chat, toPlace, lostChange, now) =>
        call(() => {
          const found = chatOf(chat);
          readsOn(found);
          found.place = Math.max(found.place, toPlace);
          if (lostChange) {
            // One that was taken out has no group that could break.
            if (found.state !== 'out') found.state = 'broken';
            found.isBehind = true;
          }
          return { writes: [chatRecord(chat)], status: briefOf(chat, now) };
        }),
      follows: (chat, previous, now) =>
        call(() => {
          const before = chatOf(previous);
          const found = chatOf(chat);
          const people = ({ binding: { kind, roster } }: StoredChat): string =>
            kind === 'dm' ? JSON.stringify(roster.map((one) => one.account).sort()) : '';
          if (chat === previous || people(found) === '' || people(found) !== people(before)) {
            return refuse('binding_mismatch');
          }
          if (found.lastText === null) {
            found.lastText = before.lastText && { ...before.lastText, place: 0 };
            found.readOfOther = before.readOfOther;
            found.missedOfOther = Math.max(found.missedOfOther, before.missedOfOther);
          }
          return { writes: [chatRecord(chat)], status: briefOf(chat, now) };
        }),
      askAgain: (chat, now, asItIs = null) =>
        call(() => {
          mustBeActive();
          const found = chatOf(chat);
          if (asItIs !== null) {
            const isShown = offered.get(chat)?.hash === asItIs;
            // While an own start waits, what comes is held against the chat as it counts until then.
            const counts = found.before ?? found;
            if (!isShown && !isLost(counts)) return refuse('held');
            counts.takes = asItIs;
          }
          const [one] = newPackages(1, false, now);
          return {
            writes: [ownRecord(), chatRecord(chat)],
            package: one?.package ?? refuse('internal'),
          };
        }),
      forget: (chat) =>
        call(() => {
          chatOf(chat);
          chats.delete(chat);
          return { writes: [{ key: `chat/${chat}/group`, value: null }] };
        }),
    },

    numbers: {
      make: (of, now) => call(() => numberOf(of, now)),
      scan: (of, code, now) => call(() => compare(of, now, code === numberOf(of, now).code)),
      confirm: (of, code, now) => call(() => compare(of, now, code === numberOf(of, now).code)),
    },

    files: {
      seal: (plainBytes) =>
        call(() => {
          if (plainBytes > PROTECTED_LIMITS.fileBytes) {
            return refuse('malformed');
          }
          let taken = 0;
          let sum = '';
          return {
            sealedBytes: plainBytes,
            piece: (bytes) =>
              call(() => {
                taken += bytes.length;
                sum = fakeHash(sum + bytes.join());
                return bytes.slice();
              }),
            finish: () =>
              call(() =>
                taken === plainBytes
                  ? { handle: toBytes({ is: 'handle', bytes: taken, hash: sum } satisfies Handle) }
                  : refuse('file_damaged'),
              ),
            cancel: () => undefined,
          };
        }),
      open: (handle) =>
        call(() => {
          const file = fromBytes<Handle>(handle, 'handle');
          let sum = '';
          return {
            plainBytes: file.bytes,
            piece: (bytes) =>
              call(() => {
                sum = fakeHash(sum + bytes.join());
                return bytes.slice();
              }),
            finish: () =>
              call(() => {
                if (sum !== file.hash) {
                  refuse('file_damaged');
                }
              }),
            cancel: () => undefined,
          };
        }),
      onDisk: null,
    },

    recovery: recovery.calls,

    log: {
      lookup: (name, proof, now) =>
        call(() => {
          const value = checkProof(name, proof, now).values.at(-1)?.value;
          learnState(proof.state);
          own.logHeardAt = now;
          return { writes: [ownRecord()], value: value ?? null };
        }),
      missed: (of, what, now) =>
        call(() => {
          const { logHeardAt: heard } = own;
          const isThere =
            input.log !== null &&
            heard !== undefined &&
            Math.abs(now - heard) <= PROTECTED_LIMITS.logStateFreshSeconds;
          const contact = contacts.get(of);
          if (!isThere || contact === undefined) {
            return { writes: [], contact: viewContact(of, now) };
          }
          contact.log ??= nothingInLog();
          if (what === 'list') isUnnamed(contact.log, contact.entries.at(-1)?.identity ?? '', now);
          else missedHandle(contact.log, now);
          return { writes: [contactRecord(of)], contact: viewContact(of, now) };
        }),
      own: (name, proof, now) => call(() => checkOwn(name, proof, now)),
      checked: (name) => call(() => checkedOf(name)),
      unsettled: () => call(() => plain(own.unsettled)),
      settle: (given) =>
        call(() => {
          checkSigned(given);
          learnState(given.state);
          const isOfEpoch = (one: NamedLogState): boolean => one.state.epoch === given.state.epoch;
          const split = own.unsettled.filter(isOfEpoch);
          own.unsettled = own.unsettled.filter((one) => !isOfEpoch(one));
          return { writes: [ownRecord()], split: plain(split) };
        }),
      newest: () => call(() => own.log.at(-1) ?? null),
    },

    sealRecord: (records) =>
      call(() =>
        records.map(({ key, value }) => ({
          key: appName(key),
          value: toBytes({ is: 'app', key, bytes: Array.from(value) }),
        })),
      ),
    openRecord: (records) =>
      call(() =>
        records.map(({ key, value }) => {
          const kept = fromBytes<{ is: 'app'; key: string; bytes: number[] }>(value, 'app');
          return kept.key === appName(key)
            ? { key, value: Uint8Array.from(kept.bytes) }
            : refuse('state_damaged');
        }),
      ),

    proveDevice: (input) =>
      call(() =>
        input.account !== account || input.value.length !== 32
          ? refuse('not_a_member')
          : {
              signature: toBytes({
                is: 'proof of device',
                ...input,
                value: Array.from(input.value),
              }),
            },
      ),
  };

  function refOf(key: string): DeviceRef {
    const [of = '', device = ''] = key.split('/');
    return { account: of, device };
  }

  /** So long between two renewals of one device, that all together keep to `renewalsPerDay`. */
  function renewEvery(devices: number): number {
    const spread = Math.ceil((devices * 86_400) / PROTECTED_LIMITS.renewalsPerDay);
    return Math.max(PROTECTED_LIMITS.renewAfterSeconds, spread);
  }

  function appName(key: string): string {
    return key.startsWith('app/') ? key : refuse('malformed');
  }

  /** The server refused this text, or it is sealed again under the same id. Its numbers stand for nothing. */
  function letGo(chat: StoredChat, message: Uuid): void {
    const isIt = (sealed: { message: Uuid }): boolean => sealed.message === message;
    chat.void.push(...chat.onTheirWay.filter(isIt).map(({ running }) => running));
    chat.onTheirWay = chat.onTheirWay.filter((sealed) => !isIt(sealed));
  }
  /** A chat as it counts: an own start changes nothing in it before the server has taken that. */
  function settledOf(chat: StoredChat | undefined): StoredChat | undefined {
    if (chat === undefined || chat.before === null) return chat;
    // The others may have read its texts after all: no number comes again. Here they are refused.
    const { sent, running, absent, stopped, markKeys, onTheirWay } = chat;
    const refused = [...chat.void, ...onTheirWay.map((sealed) => sealed.running)];
    return { ...chat.before, sent, running, absent, stopped, markKeys, void: refused };
  }
  /** What is behind an own start belongs to the new period, and a refusal would bring back what stood before. */
  function readsOn({ state }: StoredChat): void {
    if (state === 'starting') refuse('change_pending');
  }
  /**
   * Each step up takes a place, so in the first period no number is higher than the place at which somebody comes
   * in. After the server was set back the next period begins at a lower place and keeps the numbers.
   */
  function checkNumbers({ kind, roster, period }: ChatBinding, place: number): void {
    const highest = place + (period > 1 ? PROTECTED_LIMITS.numbersAhead : 0);
    const isMadeUp = ({ since }: RosterMember): boolean => since < 1 || since > highest;
    if (kind === 'group' && roster.some(isMadeUp)) refuse('change_refused');
  }
  function isLost(chat: StoredChat): boolean {
    return chat.state === 'broken' || chat.state === 'out' || isBeyond(chat);
  }
  /** A period follows the one before. Only a device that lost its place may have missed some. */
  function mustFollow(old: StoredChat, period: number): void {
    const known = old.binding.period;
    if (period <= known || (period !== known + 1 && !isLost(old))) refuse('wrong_period');
  }
  /** The lists a chat goes by never go back: to a former identity, or to a smaller number. */
  function goesBack(old: StoredChat, { account: of, identity, listNumber }: RosterMember): boolean {
    const before = old.binding.roster.find((person) => person.account === of);
    if (before?.identity == null || identity === null) return false;
    // Behind a number that nobody can show it goes back only as far as the list that is known here.
    const measure = endOf(before) ?? before.listNumber ?? 0;
    if (before.identity === identity) return (listNumber ?? 0) < measure;
    const contact = contacts.get(of);
    const all = [...(contact?.former ?? []), contact].map(identityOf);
    return all.includes(identity) && all.indexOf(identity) < all.indexOf(before.identity);
  }

  /** Opens the next place of a chat. */
  function openNext(envelope: Envelope, now: UnixSeconds): Opened {
    const chat = chatOf(envelope.chat);
    readsOn(chat);
    if (envelope.place !== chat.place + 1) {
      return refuse(envelope.place <= chat.place ? 'repeated' : 'text_mismatch');
    }
    const from = envelope.kind === 'text' ? senderOf(envelope.bytes) : null;
    if (from !== null && unlisted(chat, now).includes(from)) {
      return refuse('list_older');
    }
    let item: Opened['item'];
    try {
      item =
        envelope.kind === 'text'
          ? openText(envelope.chat, chat, envelope, now)
          : openChange(envelope.chat, chat, envelope, now);
    } catch (error) {
      // Nothing has moved. In a group a state of another log is passed, and says why.
      const isAgain = (code: ProtectedErrorCode): boolean =>
        code === 'list_older' || (code === 'log_split' && chat.binding.kind !== 'group');
      if (!(error instanceof ProtectedError) || isAgain(error.code)) {
        throw error;
      }
      item = {
        type: 'unreadable',
        place: envelope.place,
        kind: envelope.kind,
        error: error.code,
        from: ['log_split', 'repeated', 'too_new', 'wants_to_leave'].includes(error.code)
          ? fromBytes<Text>(envelope.bytes, 'text').from
          : null,
      };
      if (envelope.kind === 'change') {
        // Whoever is out waits to be let in, and has missed what the others changed meanwhile.
        if (chat.state === 'out') chat.isBehind = true;
        else chat.state = 'broken';
      }
    }
    const read = chatOf(envelope.chat);
    read.place = envelope.place;
    if (item.type === 'text') {
      const { place, message, mark, from } = item;
      read.lastText = { place, message, mark };
      if (read.binding.kind === 'dm' && from.account !== account) {
        read.readOfOther = { message, mark };
      }
    }
    if (item.type === 'text' && item.content.t === 'own_summary' && own.state === 'waiting') {
      own.state = 'active';
    }
    return {
      writes: [ownRecord(), chatRecord(envelope.chat)],
      item: plainItem(item),
      status: briefOf(envelope.chat, now),
    };
  }

  function joinChat(join: JoinInput): void {
    const welcome = fromBytes<Welcome>(join.welcome, 'welcome');
    const secrets = fromBytes<Secrets>(join.secrets, 'secrets');
    const bytes = Uint8Array.from(join.tree.flatMap((piece) => Array.from(piece)));
    const tree = fromBytes<Tree>(bytes, 'tree');
    const { people: roster } = fromBytes<Roster>(join.roster, 'roster');
    if (
      secrets.device !== own.device ||
      secrets.welcome !== fakeHash(join.welcome.join()) ||
      welcome.tree !== fakeHash(bytes.join())
    ) {
      refuse('not_a_member');
    }
    const used = secrets.package;
    if (used !== undefined && own.usedPackages.includes(used)) refuse('change_refused');
    const binding: ChatBinding = { ...tree.binding, roster };
    const { expected } = join;
    const people = roster.map((person) => person.account);
    if (
      welcome.roster !== fakeHash(join.roster.join()) ||
      binding.chat !== expected.chat ||
      binding.kind !== expected.kind ||
      binding.period !== expected.period ||
      !people.includes(account) ||
      (expected.people !== null && [...expected.people].sort().join() !== [...people].sort().join())
    ) {
      refuse('binding_mismatch');
    }
    if (binding.contractVersion > PROTECTED_LIMITS.contractVersion) {
      refuse('too_new');
    }
    if (join.place < 1) refuse('wrong_period');
    // The real one checks every device against its person's list. In a group that may come later.
    const isUnknown =
      binding.kind !== 'group' &&
      roster.some((person) => person.account !== account && isUnlearned(person));
    if (isUnknown) refuse('list_older');
    // What this device sent and heard in the chat goes on, also when it is taken in again.
    const old = settledOf(chats.get(binding.chat));
    // Of whom a list is known here, it has to be the one the roster names.
    const isOther = ({ account: of, identity, listNumber }: RosterMember): boolean => {
      const contact = of === account ? own : contacts.get(of);
      if (contact === undefined || identity === null) return false;
      if (identityOf(contact) === identity) return contact.entries.length < (listNumber ?? 0);
      return !contact.former.some((one) => identityOf(one) === identity);
    };
    forgetShown(binding.chat);
    if (roster.some(isOther)) refuse('list_older');
    if (old !== undefined && roster.some((person) => goesBack(old, person))) {
      refuse('change_refused');
    }
    checkNumbers(binding, join.place);
    const hasSaidSo =
      old !== undefined && mustFollowInPeople(old, binding, tree.by.account, tree.members);
    if (old !== undefined && expected.period !== old.binding.period) {
      mustFollow(old, expected.period);
    } else if (old !== undefined && !isLost(old)) {
      refuse('wrong_period');
    }
    if (used !== undefined) own.usedPackages.push(used);
    const isByOthers = binding.kind !== 'own' && tree.by.account !== account;
    const isAnew = old !== undefined && wasOut(old, binding, tree.epoch, join.place);
    const isPutIn = isByOthers && !hasSaidSo && isAnew;
    const waitsForYes = old === undefined ? isByOthers : old.waitsForYes || isPutIn;
    const at = tree.members.findIndex(isMine);
    const isFirst = at < PROTECTED_LIMITS.renewOnEntering;
    const joined: StoredChat = {
      binding,
      keys: tree.keys,
      epoch: tree.epoch,
      moment: tree.moment,
      // A yes of before is none to this.
      entered: old === undefined || isAnew ? [] : old.entered,
      sent: old?.sent ?? 0,
      place: join.place,
      members: tree.members,
      state: 'active',
      waitsForYes,
      ...(waitsForYes ? { askedAt: join.place } : {}),
      ...(waitsForYes && binding.kind === 'group' ? { letInBy: tree.by } : {}),
      running: old?.running ?? 0,
      onTheirWay: old?.onTheirWay ?? [],
      markKeys: old?.markKeys ?? {},
      void: old?.void ?? [],
      heard: old?.heard ?? {},
      anew: Object.keys(old?.heard ?? {}),
      lastText: old?.lastText ?? null,
      readOfOther: old?.readOfOther ?? null,
      missedOfOther: old?.missedOfOther ?? 0,
      pending: null,
      attempt: null,
      // Who said that they leave still does, unless they have gone and come again since.
      leaving: (old?.leaving ?? []).filter((of) => {
        const [was, is] = [old?.binding.roster ?? [], roster].map((all) =>
          all.find((person) => person.account === of),
        );
        return is !== undefined && is.since === was?.since && is.identity === was.identity;
      }),
      absent: [],
      stopped: [],
      renewAt: join.now + (isFirst ? 0 : Math.floor(random() * renewEvery(tree.members.length))),
      isBehind: false,
      takes: null,
      before: null,
    };
    enters(joined, join.place);
    chats.set(binding.chat, joined);
    forgetShown(binding.chat);
  }
  /** Whether the person was out of a group since, or may have been: a number can come again. */
  function wasOut(old: StoredChat, next: ChatBinding, epoch: number, place: number): boolean {
    const { kind, roster } = next;
    const own = (people: People) => people.find((person) => person.account === account);
    const [before, now] = [own(old.binding.roster), own(roster)];
    if (kind !== 'group') return false;
    if (before === undefined || now === undefined) return true;
    const isSame = before.role === now.role || old.leaving.includes(account);
    if (before.since !== now.since && isSame) return true;
    // The first number is given once. Any other can be a new one, unless every change up to here was read. Within
    // a period the epoch says so, for a place is the server's word. Places far above, or below, tell of a server that
    // was set back: a change can be lost whose epoch comes again.
    const known = old.outAt ?? old.epoch;
    const isNext =
      next.period === old.binding.period
        ? (epoch === known || epoch === known + 1) &&
          place >= old.place &&
          place - old.place <= 65_535
        : next.previousPlace === old.place;
    return now.since > 1 && !(isNext && old.state !== 'broken' && !old.isBehind);
  }
  /**
   * A period gives nobody a role: its people follow from those known here, or the person says yes. In an own
   * start nobody comes or gets another role at all, but for what is due: they are the server's word.
   * `coming`: the devices of the period, or null for an own start. True when it passes by the person's yes.
   */
  function mustFollowInPeople(
    old: StoredChat,
    next: ChatBinding,
    by: Uuid,
    coming: readonly DeviceRef[] | null,
  ): boolean {
    if (next.kind === 'own') return false;
    const changes = changesOf(old.binding.roster, next.roster);
    if (next.kind === 'dm') {
      if (changes.length > 0) refuse('binding_mismatch');
      return false;
    }
    const roster = shownOf(next.roster);
    const fallsBack = fallsBackIn(old, next.roster, coming);
    const hash = fakeHash(JSON.stringify([roster, fallsBack]));
    if (old.takes === hash) return true;
    const stopped = old.stopped.map((one) => one.account);
    const why = whyNotPeople(old, next.roster, by, stopped);
    const gone = [...old.leaving, ...closedIn(old)];
    const isQuiet = changes.every(({ account: of, role }) => role === null || isDue(old, of, role));
    if (why === null && (coming !== null || isQuiet) && !isBeyond(old)) return false;
    const { period } = next;
    const { isBehind } = old;
    const leadsAsOffered = leaderIn(next.roster, []);
    const leadsByKeys = leaderIn(old.binding.roster, gone);
    offered.set(next.chat, {
      period,
      by,
      hash,
      roster,
      leadsAsOffered,
      leadsByKeys,
      changes,
      isBehind,
      fallsBack,
    });
    return refuse(why === 'list_older' ? why : 'roster_differs');
  }
  /** Of whom the period goes by a shorter list than the group did, and which of their devices come with it. */
  function fallsBackIn(
    old: StoredChat,
    roster: People,
    coming: readonly DeviceRef[] | null,
  ): OfferedPeriod['fallsBack'] {
    const wereIn = new Set(old.state === 'out' ? [] : old.members.map(keyOf));
    const listed = (of: Uuid): DeviceRef[] =>
      devicesOf(contacts.get(of)?.entries ?? [])
        .filter(({ deviceClass: is }) => is !== 'recovery')
        .map(({ device }) => ({ account: of, device }));
    return roster.flatMap(({ account: of, identity, listNumber }) => {
      const before = old.binding.roster.find((person) => person.account === of);
      const [from, to] = [before?.listNumber ?? 0, listNumber ?? 0];
      if (before === undefined || before.identity !== identity || to >= from) return [];
      const devices = (coming ?? listed(of))
        .filter((one) => one.account === of && !wereIn.has(keyOf(one)))
        .map(({ device }) => ({ account: of, device }))
        .toSorted((a, b) => (a.device < b.device ? -1 : 1));
      return [{ account: of, from, to, devices }];
    });
  }

  function senderOf(bytes: Uint8Array): Uuid | null {
    try {
      return fromBytes<Text>(bytes, 'text').from.account;
    } catch {
      return null;
    }
  }

  /** A copy, so that a caller holds nothing of the core. Bytes stay bytes. */
  function plainItem(item: Opened['item']): Opened['item'] {
    return item.type === 'text' ? { ...item, content: plain(item.content) } : plain(item);
  }
}
