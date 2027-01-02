import {
  PROTECTED_LIMITS,
  ProtectedError,
  type ArchiveFront,
  type ArchiveLine,
  type CopyKeys,
  type DeviceClass,
  type EntryWithCopy,
  type GivenBack,
  type ListAction,
  type Hash,
  type LogProof,
  type PasskeySecret,
  type PasskeyTouch,
  type ProtectedCore,
  type SignedEntry,
  type StateWrite,
  type Uuid,
} from '../types.ts';
import {
  cameAt,
  devicesOf,
  entryHash,
  fakeHash,
  fromBytes,
  identityOf,
  isFull,
  listOf,
  hasLeftAlone,
  nowOf,
  plain,
  refuse,
  toBytes,
  type Book,
  type Entry,
} from './fake-lists.ts';

// NO PROTECTION, like all of `testing/`: the sealed copy of the chats as the real core keeps it, with the
// same answers and refusals, and nothing in it is secret.

type Named = { revision: number; hash: string };
type Index = Record<string, Named>;
type Seed = { version: number; seed: string };
/** The key of the copy with the older ones, the oldest first. One that did not open is missing. */
type Key = {
  copy: Uuid;
  at: number;
  front: Named | null;
  /** Who sealed it for this device. Null: this one made it. */
  by: Uuid | null;
  seeds: Seed[];
  /** The versions whose seed fits what a key of that version named. */
  sure: number[];
  /**
   * The others about which a piece has spoken, and when whoever stands for the seed there is came onto the
   * list. From then on nobody but one who came earlier says another one.
   */
  told: Readonly<Record<string, number>>;
  /** The sure versions that a later key contradicted, until a key with the right seed is that of now. */
  denied: number[];
  /** And those of which that is over: everybody was told, and it is not said again. */
  answered: number[];
  /** What later keys said instead of one that is not sure. */
  beside: Seed[];
};
type Shelf = {
  /** Whether this device knows which front the server has, or that it has none. */
  isKnown: boolean;
  front: Named | null;
  /** Who wrote it: the front of a device that has gone binds nobody. */
  by: Uuid | null;
  index: Index;
  /** Pieces newer than what the front names, that were read. */
  ahead: Index;
  /** Those this device made. */
  made: Index;
  /** Those of them of which it does not know whether the server has them. No front is written before that. */
  doubts: Index;
  /** The front this device wrote last, until the server has taken it. */
  written: { front: Named; index: Index; at: number } | null;
};
type Copy = {
  key: Key;
  isTaken: boolean;
  /** The version the server has: another one than that of `key` when it does not open here. */
  newest: number;
  /** It is the newest, and this device turns it all the same before it writes. */
  isSplit: boolean;
  /** The key as it is once the entry with this hash stands. */
  next: { of: string; key: Key } | null;
  /** What to go back to while the server has not shown the key made here. Null: it has. */
  before: { copy: Copy | null } | null;
  shelf: Shelf;
  /** The time of the front that the server has, and 0 while there is none or nobody can read that one. */
  writtenAt: number;
};
type Stored = {
  copy: Copy | null;
  /** Recovery keys this device made and saw no passkey open. */
  unchecked: Uuid[];
  /** Copies this device left. They never come back. */
  left: Uuid[];
  isRestoring: boolean;
};

/** What a server sees of a sealed key or a piece of the copy. */
export type SealedView = { copy: Uuid; version: number; by: Uuid } & (
  | { is: 'key'; to: Uuid; keyHash: Hash; front: { revision: number; hash: Hash } | null }
  | { is: 'piece'; number: number; revision: number }
);
type SealedKey = {
  is: 'copy_key';
  account: Uuid;
  identity: string | null;
  to: Uuid;
  by: Uuid;
  list: { number: number; hash: string };
  keyHash: string;
  /** `beside`: what is in doubt goes along, the last heard at the end. */
  key: Pick<Key, 'copy' | 'at' | 'front' | 'seeds' | 'beside'>;
};
type Piece = {
  is: 'piece';
  account: Uuid;
  identity: string | null;
  copy: Uuid;
  key: number;
  /** Which seed opens it. */
  seed: string;
  number: number;
  revision: number;
  time: number;
  list: { number: number; hash: string };
  by: Uuid;
  index: Index;
  text: string;
};
type SealedPasskey = {
  is: 'recovery';
  account: Uuid;
  identity: string | null;
  device: Uuid;
  secret: string;
};
type SealedStoreKey = {
  is: 'store key';
  account: Uuid;
  name: string;
  opensFor: string;
  key: readonly number[];
};
type Former = { entries: Entry[]; key: Key; shelf: Shelf };

const EMPTY: Stored = { copy: null, unchecked: [], left: [], isRestoring: false };
const newShelf = (): Shelf => ({
  isKnown: false,
  front: null,
  by: null,
  index: {},
  ahead: {},
  made: {},
  doubts: {},
  written: null,
});
const versionOf = (key: Key): number => key.seeds.at(-1)?.version ?? 0;
const newCopy = (key: Key): Copy => ({
  key,
  isTaken: false,
  newest: versionOf(key),
  isSplit: false,
  next: null,
  before: null,
  shelf: newShelf(),
  writtenAt: 0,
});
const isRemoval = ({ action }: Entry): boolean =>
  ['remove', 'replace', 'swap', 'recovery_replace', 'recovery_remove'].includes(action);
const leftAt = (entries: readonly Entry[]): number => entries.findLast(isRemoval)?.number ?? 0;
const isNamed = (one: Named | null | undefined, other: Named): boolean =>
  one?.revision === other.revision && one.hash === other.hash;
const isNewest = ({ key, newest }: Copy, left: number): boolean =>
  key.at >= left && versionOf(key) === newest;
const isOfNow = (copy: Copy, left: number): boolean => isNewest(copy, left) && !copy.isSplit;
const seedOf = (key: Pick<Key, 'seeds'>, of: number): string | undefined =>
  key.seeds.find(({ version }) => version === of)?.seed;
const inOrder = (seeds: readonly Seed[]): Seed[] => seeds.toSorted((a, b) => a.version - b.version);
const isSame = (one: Seed, other: Seed): boolean =>
  one.version === other.version && one.seed === other.seed;
/** Of a copy that nothing opens here. */
const unknownKey = (copy: Uuid): Key => ({
  ...{ copy, at: 0, front: null, by: null },
  ...{ seeds: [], sure: [], told: {}, denied: [], answered: [], beside: [] },
});
const contradicts = (key: Key, known: Key): number[] =>
  key.seeds
    .filter(({ version, seed }) => known.sure.includes(version) && seedOf(known, version) !== seed)
    .map(({ version }) => version);
/** Whether it can come after what this device knows, and contradicts nothing of it that is sure. */
const follows = (key: Key, known: Key): boolean =>
  key.copy === known.copy &&
  versionOf(key) >= versionOf(known) &&
  contradicts(key, known).length === 0;
/**
 * The later key with what this device knows already, which stays. What only a piece has shown gives way to a
 * key of a device that came earlier than the one that wrote it. `came`: when the maker of the key came.
 * `isFalse`: it contradicts what is sure, and no key with the right one was the newest since. `hasGone`:
 * somebody went off the list since the known key, and it is said anew. Null: it is an older one, or another
 * one of the same version.
 */
function joined(
  key: Key,
  known: Key,
  came: number,
  hasGone: boolean,
): { key: Key; isFalse: boolean } | null {
  const mine = known.seeds.at(-1);
  const isOther = versionOf(key) === mine?.version && seedOf(key, mine.version) !== mine.seed;
  if (key.copy !== known.copy || versionOf(key) < versionOf(known) || isOther) return null;
  const wasSaid = (version: number): boolean => seedOf(key, version) === seedOf(known, version);
  const answered = [...(hasGone ? [] : known.answered), ...known.denied.filter(wasSaid)];
  const isOpen = (version: number): boolean => !answered.includes(version);
  const all: Key = {
    ...known,
    ...{ copy: key.copy, at: key.at, front: key.front, by: key.by },
    seeds: known.seeds.map((one) => ({ ...one })),
    sure: [...new Set([...known.sure, ...key.sure])],
    denied: [...new Set([...known.denied, ...contradicts(key, known)])].filter(isOpen),
    answered,
  };
  // First what goes along, and then what its maker believes, which is the last to be pushed out.
  const isDoubted = ({ version, seed }: Seed): boolean =>
    !known.sure.includes(version) && seedOf(known, version) !== seed;
  all.beside = besideWith(known.beside, key.beside.filter(isDoubted));
  for (const one of key.seeds) {
    const there = seedOf(known, one.version);
    if (there === undefined) all.seeds.push({ ...one });
    if (there === undefined || there === one.seed || known.sure.includes(one.version)) continue;
    if (came <= (known.told[one.version] ?? -1)) {
      putFirst(all, one);
      all.told = { ...all.told, [one.version]: came };
    } else {
      all.beside = besideWith(all.beside, [one]);
    }
  }
  all.seeds = inOrder(all.seeds);
  return { key: all, isFalse: contradicts(key, known).some(isOpen) };
}
/** This seed for a version that has another one, which is tried on the pieces as before. */
function putFirst(key: Key, one: Seed): void {
  const place = key.seeds.find(({ version }) => version === one.version);
  if (place === undefined) return;
  const beside = key.beside.filter((other) => !isSame(one, other));
  key.beside = besideWith(beside, [{ ...place }]);
  place.seed = one.seed;
}
/** The last ones heard of each version stay, one for each other device, and one said again was heard again. */
function besideWith(known: readonly Seed[], more: readonly Seed[]): Seed[] {
  let all = [...known];
  for (const one of more) {
    all = all.filter((other) => !isSame(one, other));
    const ofIt = all.filter(({ version }) => version === one.version);
    if (ofIt.length >= BESIDE) all = all.filter((other) => other !== ofIt[0]);
    all.push({ ...one });
  }
  return all;
}
const BESIDE = PROTECTED_LIMITS.devicesPerAccount - 1;
/** All seeds in one sealed key: with all its versions there is room for 64 more. */
const SEEDS = PROTECTED_LIMITS.copyVersions + 64;
/** Whatever is in doubt goes along, and the last heard when there is no room for all. */
function inDoubt({ beside, sure, seeds }: Key): Seed[] {
  const all = beside.filter(({ version }) => !sure.includes(version));
  return all.slice(Math.max(0, all.length - (SEEDS - seeds.length)));
}
/**
 * This seed opened a piece. `came`: when whoever wrote that came onto the list. It counts once, and then again
 * only for somebody who came earlier. Whether it took the place of another one, so that the key has to be
 * turned.
 */
function proved(key: Key, one: Seed, came: number): boolean {
  const { version, seed } = one;
  if (key.sure.includes(version) || (key.told[version] ?? Infinity) <= came) return false;
  key.told = { ...key.told, [version]: came };
  if (seedOf(key, version) === undefined || seedOf(key, version) === seed) return false;
  putFirst(key, one);
  return true;
}
/**
 * Of all keys that a passkey opened, which may contradict each other. `named`: the hash of each version by a
 * key of that very version. About one that nobody names, whoever came first on the list is believed, and
 * what the others say, or goes along with their keys, is tried on its pieces.
 */
function ofAll(
  entries: readonly Entry[],
  opened: readonly { key: Key; by: Uuid }[],
  named: ReadonlyMap<number, string>,
): { key: Key; isDue: boolean } | null {
  const inTurn = opened.toSorted((a, b) => versionOf(a.key) - versionOf(b.key));
  const newest = inTurn.at(-1)?.key;
  if (newest === undefined) return null;
  const ranked = opened.toSorted(
    (a, b) => cameAt(entries, a.by) - cameAt(entries, b.by) || versionOf(b.key) - versionOf(a.key),
  );
  const all: Key = {
    ...newest,
    seeds: [],
    sure: [],
    told: {},
    denied: [],
    answered: [],
    beside: [],
  };
  for (const one of ranked.flatMap(({ key }) => key.seeds)) {
    const { version, seed } = one;
    if (all.sure.includes(version)) continue;
    const [hash, there] = [named.get(version), seedOf(all, version)];
    if (hash !== undefined) {
      if (fakeHash(seed) === hash) {
        all.seeds.push({ ...one });
        all.sure.push(version);
      }
    } else if (there === undefined) {
      all.seeds.push({ ...one });
    }
  }
  const isOther = ({ version, seed }: Seed): boolean => {
    const there = seedOf(all, version);
    return !all.sure.includes(version) && there !== undefined && there !== seed;
  };
  const heard = inTurn.flatMap(({ key }) => [...key.beside, ...key.seeds]);
  all.beside = besideWith([], heard.filter(isOther));
  all.seeds = inOrder(all.seeds);
  const isDue = newest.seeds.some(({ version, seed }) => seedOf(all, version) !== seed);
  return { key: all, isDue };
}

/** What a front costs beside the client's own words: a key, a signature, and each piece it names. */
const [FRONT_COSTS, PIECE_NAMED] = [3_736, 56];
const sizeOf = (text: string): number => new TextEncoder().encode(text).length;

/** Puts in what only an older front names, or in a later state. */
function addOlder(index: Index, older: Index): void {
  for (const [number, is] of Object.entries(older)) {
    if ((index[number]?.revision ?? 0) < is.revision) index[number] = is;
  }
}
function setFront(shelf: Shelf, front: Named, by: Uuid, given: Index): void {
  const index = { ...given };
  addOlder(index, shelf.index);
  shelf.isKnown = true;
  shelf.front = front;
  shelf.by = by;
  shelf.index = index;
  const newer = (of: Index): Index =>
    Object.fromEntries(
      Object.entries(of).filter(([number, is]) => (index[number]?.revision ?? 0) < is.revision),
    );
  shelf.ahead = newer(shelf.ahead);
  shelf.made = newer(shelf.made);
  shelf.doubts = newer(shelf.doubts);
  if (shelf.written !== null && shelf.written.front.revision <= front.revision) {
    shelf.written = null;
  }
}
/** The front that no older one may take the place of. */
const bindingOf = (shelf: Shelf, entries: readonly Entry[]): Named | null => {
  const isHere = shelf.by === null || devicesOf(entries).some(({ device }) => device === shelf.by);
  return isHere ? shelf.front : null;
};
type OpenedPiece = Omit<Piece, 'text' | 'seed'> &
  Named & {
    isHere: boolean;
    /** Null: not the one of this version. */
    text: string | null;
    hasNoKey: boolean;
    opens: Seed | null;
  };
/**
 * `isTurning`: whoever takes it makes the next key, which names it. Null: a device of the list signed what
 * nobody can read, and its place is taken all the same.
 */
function takeFront(
  entries: readonly Entry[],
  shelf: Shelf,
  hint: Named | null,
  piece: OpenedPiece,
  isTurning: boolean,
): string | null {
  for (const known of [bindingOf(shelf, entries), hint]) {
    if (known === null) continue;
    if (piece.revision < known.revision) return refuse('archive_older');
    if (piece.revision === known.revision && !isNamed(known, piece)) {
      return refuse('archive_damaged');
    }
  }
  const isKnown = isNamed(shelf.front, piece) || isNamed(hint, piece);
  if (!piece.isHere && !isKnown && !isTurning) return refuse('archive_damaged');
  if (piece.hasNoKey && !isTurning) return refuse('copy_key_unavailable');
  const index = piece.text === null ? shelf.index : piece.index;
  setFront(shelf, { revision: piece.revision, hash: piece.hash }, piece.by, index);
  doubt(shelf);
  return piece.text;
}
/**
 * Whether the key names another front than the one there is, and none that is older: nobody has that one any more,
 * or the server keeps it back. The one there is counts then, and the person is told. What this device saw itself of
 * a device on the list binds all the same.
 */
function isNamedMissing(
  entries: readonly Entry[],
  { shelf, key }: Copy,
  piece: OpenedPiece | null,
): boolean {
  const named = key.front;
  if (named === null) return false;
  const binding = bindingOf(shelf, entries);
  if (binding !== null && (piece?.revision ?? 0) < binding.revision) return false;
  if (piece === null) return true;
  return !isNamed(named, piece) && piece.revision <= named.revision && !piece.hasNoKey;
}
/** Of a device that has gone, and this device never saw it. It may have been written after that. */
const isStrange = ({ shelf }: Copy, piece: OpenedPiece): boolean =>
  !piece.isHere && !isNamed(shelf.front, piece);
type Doubts = { isBehind: boolean; isUnconfirmed: boolean };
/**
 * Whether something newer than this front is missing, and else whether only its writer has left. In doubt it
 * is missing: a key that is not here may name another front. `from`: the server's version.
 */
function doubtsOf(entries: readonly Entry[], copy: Copy, piece: OpenedPiece, from: number): Doubts {
  const { shelf, key } = copy;
  const isOfGone = !piece.isHere && !isNamed(shelf.front, piece) && !isNamed(key.front, piece);
  const isWhole = isOfNow(copy, 0) && from === versionOf(key);
  const isHarmless = isWhole && hasLeftAlone(entries, piece.by, key.at);
  const { front } = shelf;
  const isAhead = front !== null && front.revision >= piece.revision && !isNamed(front, piece);
  const isBehind = isAhead || (isOfGone && !isHarmless);
  return { isBehind, isUnconfirmed: isOfGone && !isBehind };
}
function takeNone(entries: readonly Entry[], shelf: Shelf, hint: Named | null): void {
  if (bindingOf(shelf, entries) !== null || hint !== null) refuse('archive_older');
  shelf.isKnown = true;
  shelf.front = null;
  shelf.by = null;
  doubt(shelf);
}
function doubt(shelf: Shelf): void {
  shelf.doubts = { ...shelf.doubts, ...shelf.made };
  shelf.made = {};
}
const without = (of: Index, piece: number): Index =>
  Object.fromEntries(Object.entries(of).filter(([number]) => Number(number) !== piece));
/** It is known what the server has under this number. What was made since the doubt has not gone there yet. */
function settle(shelf: Shelf, number: number, wasInDoubt: boolean): void {
  if (wasInDoubt) shelf.doubts = without(shelf.doubts, number);
  else shelf.made = without(shelf.made, number);
}
/** As the real one: an object that says of what kind it is. What stands in it is the client's. */
const isLine = (line: unknown): line is ArchiveLine =>
  typeof line === 'object' &&
  line !== null &&
  'a' in line &&
  typeof line.a === 'string' &&
  line.a !== '';
/** Written out, half a sign is an escape of its own. */
export const HALF_A_SIGN = /(?<!\\)(?:\\\\)*\\u[dD][89a-fA-F]/;
/** One that is no line costs nothing of what stands beside it. */
const linesIn = (text: string): ArchiveLine[] => (JSON.parse(text) as unknown[]).filter(isLine);
function takePiece(shelf: Shelf, piece: OpenedPiece) {
  const { text } = piece;
  if (text === null) return refuse(piece.hasNoKey ? 'copy_key_unavailable' : 'archive_damaged');
  const named = shelf.index[piece.number];
  if (named !== undefined && piece.revision < named.revision) return refuse('archive_older');
  const isLater = named === undefined || named.revision < piece.revision;
  if (isLater ? !piece.isHere : !isNamed(named, piece)) return refuse('archive_damaged');
  const ahead = shelf.ahead[piece.number];
  if (isLater && (ahead === undefined || ahead.revision <= piece.revision)) {
    shelf.ahead[piece.number] = { revision: piece.revision, hash: piece.hash };
  }
  // Its place is taken, by the very one or by another.
  const isPast = (own: Named | undefined) => own !== undefined && own.revision <= piece.revision;
  if (isPast(shelf.doubts[piece.number])) shelf.doubts = without(shelf.doubts, piece.number);
  if (isPast(shelf.made[piece.number])) shelf.made = without(shelf.made, piece.number);
  return { revision: piece.revision, text };
}
const frontOf = (
  shelf: Shelf,
  data: string | null,
  { isBehind = false, isUnconfirmed = false }: Partial<Doubts> = {},
): ArchiveFront => ({
  data: data ?? '',
  isDamaged: data === null,
  isBehind,
  isUnconfirmed: isUnconfirmed && !isBehind,
  revision: shelf.front?.revision ?? 0,
  pieces: Object.entries(shelf.index)
    .map(([number, { revision }]) => ({ number: Number(number), revision }))
    .toSorted((a, b) => b.number - a.number),
});

/** Whether whoever signed is on the list still. */
function isStillOn(
  entries: readonly Entry[],
  { list, by }: { list: { number: number; hash: string }; by: Uuid },
): boolean {
  const entry = entries.find(({ number }) => number === list.number);
  if (entry === undefined || entryHash(entry) !== list.hash) return refuse('list_older');
  const isDevice = ({ device, deviceClass }: { device: Uuid; deviceClass: DeviceClass }): boolean =>
    device === by && deviceClass !== 'recovery';
  if (!devicesOf(entries.slice(0, list.number)).some(isDevice)) return refuse('archive_damaged');
  return devicesOf(entries).some(isDevice);
}
/** Well made and signed. Whether it opens says `keyIn`. */
function readKey(entries: readonly Entry[], to: Uuid, account: Uuid, bytes: Uint8Array): SealedKey {
  const sealed = fromBytes<SealedKey>(bytes, 'copy_key');
  const [last] = entries;
  if (sealed.account !== account || sealed.identity !== last?.identity || sealed.to !== to) {
    return refuse('archive_damaged');
  }
  isStillOn(entries, sealed);
  return sealed;
}
function keyIn({ key, keyHash, by }: SealedKey): Key {
  const newest = key.seeds.at(-1);
  if (newest === undefined || fakeHash(newest.seed) !== keyHash) return refuse('archive_damaged');
  return { ...key, by, sure: [newest.version], told: {}, denied: [], answered: [] };
}
/** Null: it was refused with one of these. */
function unless<T>(codes: readonly string[], work: () => T): T | null {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof ProtectedError && codes.includes(error.code))) throw error;
    return null;
  }
}
/** Null: a device of the list, or the server, gave something that holds nothing. */
const readable = <T>(read: () => T): T | null => unless(['archive_damaged', 'malformed'], read);
function openPiece(
  entries: readonly Entry[],
  key: Key,
  number: number,
  bytes: Uint8Array,
): OpenedPiece {
  const piece = fromBytes<Piece>(bytes, 'piece');
  if (
    piece.identity !== entries[0]?.identity ||
    piece.copy !== key.copy ||
    piece.number !== number
  ) {
    return refuse('archive_damaged');
  }
  const hasNoKey = seedOf(key, piece.key) === undefined;
  const opens = [...key.seeds, ...key.beside].find(({ version, seed }) => {
    return version === piece.key && fakeHash(seed) === piece.seed;
  });
  // Under a key this device does not have yet it is no lie: another one is on the way.
  if (hasNoKey && entries.length < piece.list.number) return refuse('copy_key_unavailable');
  return {
    ...piece,
    hash: fakeHash(bytes.join()),
    isHere: isStillOn(entries, piece),
    text: opens === undefined ? null : piece.text,
    // The key there is may be a later one that leaves the version of a front out: then none is on the way.
    hasNoKey: opens === undefined && hasNoKey && !(number === 0 && piece.key < versionOf(key)),
    opens: opens ?? null,
  };
}

export type RecoveryHost = {
  account: Uuid;
  deviceClass: DeviceClass;
  id: () => Uuid;
  own: () => Book & { device: Uuid; signed: Entry | null; state: string; former: Book[] };
  isOnOwnList: () => boolean;
  mustBeActive: () => void;
  mustBeOneList: () => void;
  sign: (action: ListAction, device: Uuid, kind: DeviceClass, now: number) => Entry;
  /** The entry this device signed last, when it stands behind these. */
  pendingOn: (entries: readonly Entry[]) => Entry | null;
  signed: (entry: Entry) => SignedEntry;
  /** Throws when the log of keys names another list of the own account than this one. */
  mustBeAsLogged: (entries: readonly Entry[], proof: LogProof | null, now: number) => void;
  /** A device that comes back stands on this list from here on, and waits. */
  waitsOn: (entries: Entry[]) => void;
  keep: (key: string, value: unknown) => StateWrite;
  call: <T>(work: () => T) => Promise<T>;
};

/** One device's part in the recovery and in the copy of the chats. */
export function fakeRecovery(host: RecoveryHost) {
  const { account, call, own } = host;
  let kept: Stored = plain(EMPTY);
  let held: { id: Uuid; secret: string; credential: string; until: number }[] = [];
  let former: Former | null = null;

  const written = (): StateWrite => host.keep('recovery', kept);
  const list = (): Entry[] =>
    own().entries.length > 0 ? own().entries : refuse('device_not_active');
  const passkeysOf = (entries: readonly Entry[]) =>
    devicesOf(entries).filter(({ deviceClass }) => deviceClass === 'recovery');
  const copyNow = (): Copy => {
    const { copy } = kept;
    if (copy === null || !host.isOnOwnList() || !isOfNow(copy, leftAt(list()))) {
      return refuse('copy_key_unavailable');
    }
    return copy;
  };
  const leave = (...gone: (Copy | null)[]): void => {
    const now = kept.copy?.key.copy;
    const ids = gone.flatMap((copy) => (copy === null ? [] : [copy.key.copy]));
    const left = [...kept.left, ...ids].filter((one) => one !== now);
    kept.left = [...new Set(left)].slice(-32);
  };
  /** While the server has not taken the new one, the one before can come back. */
  const putCopy = (copy: Copy | null): void => {
    const was = kept.copy;
    if (copy !== null && !copy.isTaken) {
      const isSure = was !== null && was.before === null;
      kept.copy = { ...copy, before: isSure ? { copy: was } : (was?.before ?? { copy: null }) };
      leave(isSure ? null : was);
    } else {
      kept.copy = copy;
      leave(was, was?.before?.copy ?? null);
    }
  };
  /** The server never took the key made here: back to the one before. */
  const undoKey = (): void => {
    const { copy } = kept;
    if (copy?.before == null) return;
    const was = copy.before.copy;
    const { shelf, writtenAt } = copy;
    kept.copy = was?.key.copy === copy.key.copy ? { ...was, shelf, writtenAt } : was;
  };
  const confirmKey = (): void => {
    const { copy } = kept;
    if (copy === null) return;
    const was = copy.before?.copy ?? null;
    copy.before = null;
    leave(was);
  };
  const learnFrom = (copy: Copy, { opens, by }: OpenedPiece): void => {
    if (opens !== null && proved(copy.key, opens, cameAt(list(), by))) copy.isSplit = true;
  };
  /** The server's key of this version is not one this device has: with its own it writes no more. */
  const close = (copy: Copy, version: number): void => {
    if (version < versionOf(copy.key)) return;
    copy.newest = Math.max(copy.newest, version);
    copy.isSplit = true;
  };
  /** What a refused call changed is stored nowhere, so nothing of it stays in the memory either. */
  const whole = <T>(work: () => T): T => {
    const before = plain(kept);
    try {
      return work();
    } catch (error) {
      kept = before;
      throw error;
    }
  };
  /** Null: the front is not the one the key names, or an older one. */
  const readableFront = (take: () => string | null): { text: string | null } | null => {
    try {
      return { text: take() };
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : null;
      if (code !== 'archive_older' && code !== 'archive_damaged') throw error;
      return null;
    }
  };
  const read = (number: number, bytes: Uint8Array) => {
    if (number === 0) return refuse('malformed');
    const { identity } = fromBytes<Piece>(bytes, 'piece');
    const linesOf = ({ revision, text }: { revision: number; text: string }) => ({
      revision,
      lines: linesIn(text),
    });
    if (former !== null && former.entries[0]?.identity === identity) {
      const piece = openPiece(former.entries, former.key, number, bytes);
      return { writes: [], ...linesOf(takePiece(former.shelf, piece)) };
    }
    if (!host.isOnOwnList()) return refuse('device_not_active');
    const copy = kept.copy ?? refuse('copy_key_unavailable');
    const piece = openPiece(list(), copy.key, number, bytes);
    const lines = linesOf(takePiece(copy.shelf, piece));
    learnFrom(copy, piece);
    return { writes: [written()], ...lines };
  };
  const newKey = (at: number): Key => ({
    ...unknownKey(host.id()),
    at,
    seeds: [{ version: 1, seed: fakeHash(host.id()) }],
    sure: [1],
  });
  const turned = (key: Key, from: number, at: number, front: Named | null): Key => {
    if (from < versionOf(key)) return refuse('archive_older');
    if (from >= PROTECTED_LIMITS.copyVersions) return refuse('archive_full');
    return {
      ...key,
      at,
      front,
      by: null,
      seeds: [...key.seeds, { version: from + 1, seed: fakeHash(host.id()) }],
      sure: [...key.sure, from + 1],
    };
  };

  const holds = (of: Uuid, now: number) => {
    const most = now + PROTECTED_LIMITS.passkeyHeldSeconds;
    held = held.filter(({ until }) => until >= now && until <= most);
    return held.find(({ id }) => id === of) ?? refuse('passkey_cancelled');
  };

  const sealFor = (entries: readonly Entry[], key: Key, to: readonly Uuid[]): CopyKeys['keys'] => {
    const last = entries.at(-1) ?? refuse('internal');
    // With new keys of its own this device signs with those.
    const by = last.action === 'replace' && last.by === own().device ? last.device : own().device;
    const { copy, at, front, seeds } = key;
    const beside = inDoubt(key);
    const keyHash = fakeHash(seeds.at(-1)?.seed ?? refuse('internal'));
    return to.map((one) => ({
      to: one,
      sealed: toBytes({
        is: 'copy_key',
        account,
        identity: last.identity,
        to: one,
        by,
        list: { number: last.number, hash: entryHash(last) },
        keyHash,
        key: { copy, at, front, seeds, beside },
      } satisfies SealedKey),
    }));
  };
  /**
   * The keys that go with an entry of this device. Null: it has not the key of now, it goes itself, or the
   * copy ends.
   */
  const keysFor = (entry: Entry): CopyKeys | null => {
    // Nothing that is wrong with the copy keeps somebody on the list, or away who comes back.
    if (!kept.isRestoring && !isRemoval(entry)) return keysWith(entry);
    try {
      return keysWith(entry);
    } catch {
      return null;
    }
  };
  const keysWith = (entry: Entry): CopyKeys | null => {
    const hash = entryHash(entry);
    const before = list().filter((one) => entryHash(one) !== hash);
    const after = [...before, entry];
    const isLast = entry.action === 'recovery_remove' && passkeysOf(after).length === 0;
    const goes = entry.action === 'remove' && entry.device === entry.by;
    const { copy } = kept;
    if (copy === null || isLast || goes) return null;
    if (!isNewest(copy, leftAt(before)) && !kept.isRestoring) return null;
    // A device that comes back with a passkey turns a key that is due as well.
    const isTurn = isRemoval(entry) || !isOfNow(copy, leftAt(before));
    const same = copy.next?.of === hash ? copy.next.key : null;
    let { key } = copy;
    if (same !== null && (follows(same, key) || !copy.isTaken)) {
      key = same;
    } else if (isTurn && copy.isTaken) {
      key = turned(key, copy.newest, entry.number, copy.shelf.front ?? key.front);
    } else if (isTurn) {
      key = newKey(entry.number);
    }
    const from = copy.isTaken ? copy.newest : 0;
    const isForAll = isTurn || !copy.isTaken;
    const to = isForAll ? devicesOf(after).map(({ device }) => device) : [entry.device];
    copy.next = isForAll ? { of: hash, key } : null;
    return { version: versionOf(key), from, keys: sealFor(after, key, to) };
  };
  const withCopy = (made: SignedEntry): EntryWithCopy => {
    const copy = keysFor(fromBytes<Entry>(made.entry, 'entry'));
    return { ...made, writes: copy === null ? made.writes : [...made.writes, written()], copy };
  };

  const write = (number: number, revision: number, index: Index, text: string, now: number) => {
    host.mustBeActive();
    const copy = copyNow();
    if (!copy.isTaken) return refuse('copy_key_unavailable');
    const last = list().at(-1) ?? refuse('internal');
    const bytes = toBytes({
      is: 'piece',
      account,
      identity: last.identity,
      copy: copy.key.copy,
      key: versionOf(copy.key),
      seed: fakeHash(copy.key.seeds.at(-1)?.seed ?? refuse('internal')),
      number,
      revision,
      time: now,
      list: { number: last.number, hash: entryHash(last) },
      by: own().device,
      index,
      text,
    } satisfies Piece);
    const named = { revision, hash: fakeHash(bytes.join()) };
    return { named, piece: { number, revision, key: versionOf(copy.key), bytes } };
  };

  const publicOf = (secret: string): string => fakeHash(`public ${secret}`);
  const openPasskey = (bytes: Uint8Array, secret: string): SealedPasskey => {
    const sealed = fromBytes<SealedPasskey>(bytes, 'recovery');
    const isOurs = sealed.account === account && sealed.secret === secret;
    return isOurs ? sealed : refuse('archive_damaged');
  };
  const isOn = (entries: readonly Entry[], { identity, device }: SealedPasskey): boolean =>
    entries[0]?.identity === identity && passkeysOf(entries).some((one) => one.device === device);
  const openAll = (entries: readonly Entry[], sealed: SealedPasskey, given: GivenBack) => {
    if (!isOn(entries, sealed)) return refuse('archive_damaged');
    const shelf = newShelf();
    const newest = given.copies[0]?.version ?? 0;
    if (given.copies.length === 0) {
      const none = { key: null, newest, isSplit: false, shelf, front: null, writtenAt: 0 };
      return given.fronts.length === 0 ? none : refuse('malformed');
    }
    const sealedKeys = given.copies.flatMap(
      ({ sealed: bytes }) => readable(() => readKey(entries, sealed.device, account, bytes)) ?? [],
    );
    const opened = sealedKeys.flatMap((one) => {
      const key = readable(() => keyIn(one));
      return key === null ? [] : [{ key, by: one.by }];
    });
    // It is one copy, and whoever began it came before a thief.
    const oldest = opened.toSorted((a, b) => versionOf(a.key) - versionOf(b.key))[0];
    const copy = oldest?.key.copy ?? sealedKeys[0]?.key.copy ?? refuse('archive_damaged');
    const ofCopy = opened.filter(({ key }) => key.copy === copy);
    const named = sealedKeys.filter(({ key }) => key.copy === copy);
    const hashes = named.map(({ key, keyHash }) => [versionOf(key as Key), keyHash] as const);
    const hints = ofCopy.flatMap(({ key }) =>
      key.front === null ? [] : [{ front: key.front, isOfNow: key.at >= leftAt(entries) }],
    );
    const all = ofAll(entries, ofCopy, new Map(hashes));
    // Nothing opens it: then the next version begins with nothing older.
    const { key, isDue: isOther } = all ?? { key: unknownKey(copy), isDue: false };
    let isSplit = isOther;
    if (newest < versionOf(key)) return refuse('malformed');

    const isDue = newest !== versionOf(key) || key.at < leftAt(entries);
    const isHinted = (piece: OpenedPiece): boolean =>
      hints.some((hint) => hint.isOfNow && isNamed(hint.front, piece));
    const fronts = given.fronts.flatMap((bytes) => {
      const piece = readable(() => openPiece(entries, key, 0, bytes));
      return piece !== null && (piece.isHere || isDue || isHinted(piece)) ? [piece] : [];
    });
    if (fronts.length === 0 && given.fronts.length > 0) return refuse('archive_damaged');
    // The server's word is the first one, unless somebody on the list wrote a later one.
    const [first] = fronts;
    const ranked = fronts.toSorted((a, b) => b.revision - a.revision);
    const later = ranked.find((one) => one.isHere && one.revision > (first?.revision ?? 0));
    const now = later ?? first;
    let data: { of: OpenedPiece; text: string } | null = null;
    for (const piece of now === undefined ? [] : [now, ...ranked]) {
      const { opens, by } = piece;
      if (opens !== null && proved(key, opens, cameAt(entries, by))) isSplit = true;
      if (piece.text === null) continue;
      addOlder(shelf.index, piece.index);
      data ??= { of: piece, text: piece.text };
    }
    shelf.isKnown = true;
    shelf.front = now === undefined ? null : { revision: now.revision, hash: now.hash };
    shelf.by = now?.by ?? null;
    const isMissing = ({ front }: { front: Named }): boolean =>
      shelf.front === null ||
      shelf.front.revision < front.revision ||
      (shelf.front.revision === front.revision && shelf.front.hash !== front.hash);
    // Nobody who is there still stands for the front of a device that has gone.
    const isOfGone = now?.isHere === false && !isHinted(now);
    const hasLeft = now !== undefined && !isSplit && hasLeftAlone(entries, now.by, key.at);
    const isBehind =
      newest !== versionOf(key) ||
      (isOfGone && !hasLeft) ||
      data?.of !== now ||
      hints.some(isMissing);
    const doubts = { isBehind, isUnconfirmed: isOfGone };
    key.front = shelf.front;
    const front =
      now === undefined && !isBehind ? null : frontOf(shelf, data?.text ?? null, doubts);
    const writtenAt = now === undefined || now.text === null ? 0 : now.time;
    return { key, newest, isSplit, shelf, front, writtenAt };
  };
  /**
   * False: it contradicts what is sure. It is taken in all the same, so that the next one lacks nothing, and
   * this device makes that one.
   */
  const takeKey = (key: Key): boolean => {
    if (kept.left.includes(key.copy)) return refuse('archive_older');
    const entries = list();
    const left = leftAt(entries);
    const isPast = key.at < left;
    // Whoever came later may have given a passkey something else.
    const ownCame = cameAt(entries, own().device);
    const came = key.by === null ? ownCame : cameAt(entries, key.by);
    const isOfLater = came > ownCame;
    const { copy } = kept;
    if (copy?.key.copy === key.copy) {
      const isLater = versionOf(key) > versionOf(copy.key);
      // Nor is it one from before the newest there was, though that did not open.
      if (versionOf(key) < copy.newest || (isLater && isPast && isOfNow(copy, left))) {
        return refuse('archive_older');
      }
      const mine = copy.key.seeds.at(-1);
      const showsOwn = mine !== undefined && seedOf(key, mine.version) === mine.seed;
      const isWhole = copy.key.seeds.every(({ version }) => seedOf(key, version) !== undefined);
      // Its own one from before it learned better says nothing against that.
      const next = joined(key, copy.key, came === ownCame ? Infinity : came, copy.key.at < left);
      if (next === null) {
        close(copy, versionOf(key));
        return false;
      }
      const at = isLater ? next.key.at : Math.max(next.key.at, copy.key.at);
      copy.key = { ...next.key, at };
      copy.newest = versionOf(next.key);
      copy.isTaken = true;
      if (isLater) copy.isSplit = isOfLater || !isWhole;
      if (next.isFalse) copy.isSplit = true;
      copy.next = null;
      // It may open the front that nothing here could read. What that names would be left out.
      if (!next.isFalse && copy.writtenAt === 0 && copy.shelf.front !== null) {
        copy.shelf.isKnown = false;
      }
      if (showsOwn) confirmKey();
      return !next.isFalse;
    }
    if (copy?.isTaken === true && isPast) return refuse('archive_older');
    putCopy({ ...newCopy(key), isTaken: true, isSplit: isOfLater });
    return true;
  };
  /** The recovery key that a touch signs with. */
  const touched = (touch: PasskeyTouch | null | undefined, now: number): Uuid | null => {
    if (touch === null || touch === undefined) return null;
    const sealed = openPasskey(touch.passkey, holds(touch.held, now).secret);
    return isOn(list(), sealed) ? sealed.device : refuse('archive_damaged');
  };

  const recovery: ProtectedCore['recovery'] = {
    state: (now) =>
      call(() => {
        const passkeys = passkeysOf(list()).map(({ device, since, addedBy }) => ({
          device,
          since,
          addedBy: nowOf(list(), addedBy),
          isChecked: !kept.unchecked.includes(device),
        }));
        const { copy } = kept;
        const isKeyOld =
          copy?.isTaken !== true || !host.isOnOwnList() || !isOfNow(copy, leftAt(list()));
        const stateOf = () => {
          if (passkeys.length === 0) {
            return (listOf(list(), now)?.devices.length ?? 0) > 1 ? 'off' : 'only_this_device';
          }
          if (!passkeys.some(({ isChecked }) => isChecked)) return 'unfinished';
          if (isKeyOld) return 'unavailable_here';
          // Also one of a time that is far ahead, by a clock that was wrong.
          const isStale = Math.abs(now - copy.writtenAt) > PROTECTED_LIMITS.renewAfterSeconds;
          return isStale ? 'stale' : 'ready';
        };
        return {
          state: stateOf(),
          passkeys,
          copy: copy && {
            version: versionOf(copy.key),
            isKeyOld,
            front: copy.shelf.isKnown ? (copy.shelf.front?.revision ?? 0) : null,
            inDoubt: Object.keys(copy.shelf.doubts).map(Number),
          },
        };
      }),
    hold: (secret: PasskeySecret, now) =>
      call(() => {
        if (secret.type !== 'prf' || secret.output.length !== 32) {
          return refuse('passkey_unsupported');
        }
        const { credential } = secret;
        const one = {
          id: host.id(),
          secret: fakeHash(secret.output.join()),
          credential,
          until: now + PROTECTED_LIMITS.passkeyHeldSeconds,
        };
        held = [...held, one].slice(-2);
        return { held: one.id, credential };
      }),
    letGo: (of) =>
      call(() => {
        held = held.filter(({ id }) => id !== of);
      }),
    begin: () =>
      call(() => {
        host.mustBeActive();
        host.mustBeOneList();
        if (!host.isOnOwnList()) return refuse('device_not_active');
        const entries = list();
        const key = newKey(entries.at(-1)?.number ?? 0);
        putCopy(newCopy(key));
        const to = devicesOf(entries).map(({ device }) => device);
        const copy = { version: 1, from: 0, keys: sealFor(entries, key, to) };
        return { writes: [written()], copy };
      }),
    create: (of, now, touch) =>
      call(() => {
        const touchedBy = touched(touch, now);
        const { secret, credential } = holds(of, now);
        host.mustBeActive();
        host.mustBeOneList();
        // One that the server never had stands in nobody's way.
        const isOld = kept.copy !== null && !isOfNow(kept.copy, leftAt(list()));
        if (isOld && kept.copy?.isTaken === false) putCopy(null);
        if (kept.copy !== null) copyNow();
        const device = host.id();
        const made = host.signed({
          ...host.sign('recovery_add', device, 'recovery', now),
          opensFor: publicOf(secret),
          touchedBy,
        });
        if (kept.copy === null) putCopy(newCopy(newKey(list().at(-1)?.number ?? 0)));
        kept.unchecked.push(device);
        const { copy } = withCopy(made);
        const { identity } = made.view;
        const sealed = toBytes({
          is: 'recovery',
          account,
          identity,
          device,
          secret,
        } satisfies SealedPasskey);
        const writes = [...made.writes, written()];
        return { ...made, writes, copy, passkey: { device, credential, sealed } };
      }),
    sealHere: (name, key) =>
      call(() => {
        host.mustBeActive();
        if (key.length !== 32 || name.length > 256) return refuse('malformed');
        const entries = list();
        return passkeysOf(entries).flatMap(({ device }) => {
          const opensFor = entries.find((entry) => entry.device === device)?.opensFor;
          if (opensFor === undefined) return [];
          const sealed = { is: 'store key', account, name, opensFor, key: [...key] } as const;
          return [{ device, sealed: toBytes(sealed satisfies SealedStoreKey) }];
        });
      }),
    openHere: (of, name, bytes, now) =>
      call(() => {
        const sealed = fromBytes<SealedStoreKey>(bytes, 'store key');
        const { secret } = holds(of, now);
        const isOurs = sealed.account === account && sealed.name === name;
        if (!isOurs || sealed.opensFor !== publicOf(secret)) return refuse('archive_damaged');
        return Uint8Array.from(sealed.key);
      }),
    check: (of, given, now) =>
      call(() => {
        host.mustBeActive();
        const { secret } = holds(of, now);
        let device: Uuid;
        let opens: boolean;
        try {
          const sealed = openPasskey(given.passkey, secret);
          ({ device } = sealed);
          const key = keyIn(readKey(list(), device, account, given.copy));
          if (!isOn(list(), sealed)) return { writes: [], opens: false };
          opens = takeKey(key);
        } catch {
          return { writes: [], opens: false };
        }
        if (opens) kept.unchecked = kept.unchecked.filter((one) => one !== device);
        return { writes: [written()], opens };
      }),
    remove: (device, now, touch) =>
      call(() => {
        host.mustBeActive();
        const touchedBy = touched(touch, now);
        if (!passkeysOf(list()).some((one) => one.device === device)) return refuse('list_invalid');
        return withCopy(
          host.signed({ ...host.sign('recovery_remove', device, 'recovery', now), touchedBy }),
        );
      }),
    open: (sealed) =>
      call(() =>
        whole(() => {
          host.mustBeActive();
          if (!host.isOnOwnList()) return refuse('device_not_active');
          const isClosed = () => ({ writes: [written()], opens: false });
          const read = readable(() => readKey(list(), own().device, account, sealed));
          if (read === null) {
            if (kept.copy?.isTaken === true) close(kept.copy, kept.copy.newest);
            return isClosed();
          }
          const version = read.key.seeds.at(-1)?.version ?? 0;
          const mine = kept.copy?.key;
          const newest = mine?.seeds.at(-1);
          const isInstead =
            newest !== undefined &&
            (read.key.copy !== mine?.copy ||
              version < newest.version ||
              (version === newest.version && read.keyHash !== fakeHash(newest.seed)));
          if (isInstead) undoKey();
          const key = readable(() => keyIn(read));
          if (key !== null) return { opens: takeKey(key), writes: [written()] };
          const { copy } = kept;
          if (copy !== null) {
            close(copy, copy.key.copy === read.key.copy ? version : copy.newest);
          } else if (!kept.left.includes(read.key.copy)) {
            // Whoever has none at all knows now which copy it is, and makes the next key of it.
            putCopy({ ...newCopy(unknownKey(read.key.copy)), newest: version, isTaken: true });
          }
          return isClosed();
        }),
      ),
    turn: ({ from, front: bytes }) =>
      call(() =>
        whole(() => {
          host.mustBeActive();
          host.mustBeOneList();
          if (!host.isOnOwnList()) return refuse('device_not_active');
          const entries = list();
          const id = bytes === null ? null : readable(() => fromBytes<Piece>(bytes, 'piece').copy);
          const mine = kept.copy?.key;
          if (mine !== undefined && (from < versionOf(mine) || (id !== null && id !== mine.copy))) {
            undoKey();
          }
          // Nothing opens the copy here, and its front says which one it is.
          if (kept.copy === null && id !== null && bytes !== null && !kept.left.includes(id)) {
            openPiece(entries, unknownKey(id), 0, bytes);
            putCopy({ ...newCopy(unknownKey(id)), isTaken: true });
          }
          const copy = kept.copy ?? refuse('copy_key_unavailable');
          const there = bytes === null ? null : openPiece(entries, copy.key, 0, bytes);
          if (!copy.isTaken) return refuse('copy_key_unavailable');
          const isDue =
            copy.key.at < leftAt(entries) ||
            versionOf(copy.key) !== copy.newest ||
            from !== versionOf(copy.key);
          const { shelf } = copy;
          // One of a device that has gone and that nobody knows: the next key names none of it.
          const isPassed =
            !isDue &&
            isNamedMissing(entries, copy, there) &&
            there !== null &&
            isStrange(copy, there);
          const piece = isPassed ? null : there;
          let front: ArchiveFront | null = null;
          if (piece === null) {
            doubt(shelf);
          } else {
            const doubts = doubtsOf(entries, copy, piece, from);
            const take = (hint: Named | null) => takeFront(entries, shelf, hint, piece, isDue);
            // What the key says of a later one was wrong, or the server keeps that one back.
            const data = copy.key.front === null ? null : readableFront(() => take(copy.key.front));
            const isMissing = copy.key.front !== null && data === null;
            const text = data === null ? take(null) : data.text;
            const isBehind = isMissing || doubts.isBehind;
            front = frontOf(shelf, text, { ...doubts, isBehind });
            learnFrom(copy, piece);
            copy.writtenAt = text === null ? 0 : piece.time;
          }
          const at = entries.at(-1)?.number ?? 0;
          const named = piece === null ? bindingOf(shelf, entries) : shelf.front;
          const key = turned(copy.key, from, at, named);
          const to = devicesOf(entries).map(({ device }) => device);
          const keys = { version: from + 1, from, keys: sealFor(entries, key, to) };
          return { writes: [written()], copy: keys, front };
        }),
      ),
    seen: (bytes) =>
      call(() => {
        host.mustBeActive();
        const copy = copyNow();
        const there = bytes === null ? null : openPiece(list(), copy.key, 0, bytes);
        const isMissing = isNamedMissing(list(), copy, there);
        const hint = isMissing ? null : copy.key.front;
        if (there === null) {
          takeNone(list(), copy.shelf, hint);
          copy.writtenAt = 0;
          return { writes: [written()], front: null };
        }
        // Only the place of a strange one is taken, and nothing of what it says.
        const isPassed = isMissing && isStrange(copy, there);
        const piece = isPassed ? { ...there, text: null, opens: null } : there;
        const of = doubtsOf(list(), copy, piece, copy.newest);
        const doubts = { ...of, isBehind: of.isBehind || isMissing };
        const data = takeFront(list(), copy.shelf, hint, piece, isPassed);
        learnFrom(copy, piece);
        copy.writtenAt = data === null ? 0 : piece.time;
        return { writes: [written()], front: frontOf(copy.shelf, data, doubts) };
      }),
    read: (number, bytes) => call(() => read(number, bytes)),
    found: (number, bytes) =>
      call(() => {
        if (number === 0) return refuse('malformed');
        const { shelf } = kept.copy ?? refuse('copy_key_unavailable');
        // Asked before the read, for that may end the doubt itself.
        const wasInDoubt = number in shelf.doubts;
        if (!wasInDoubt && !(number in shelf.made)) return { writes: [] };
        if (bytes !== null) {
          const passed = ['archive_damaged', 'malformed', 'archive_older', 'copy_key_unavailable'];
          unless(passed, () => read(number, bytes));
        }
        settle(shelf, number, wasInDoubt);
        return { writes: [written()] };
      }),
    piece: ({ number, revision, lines }, now) =>
      call(() => {
        const text = JSON.stringify(lines);
        if (!lines.every(isLine) || HALF_A_SIGN.test(text)) return refuse('malformed');
        const isCount = Math.max(number, revision) <= PROTECTED_LIMITS.turnMax;
        if (number === 0 || !isCount || sizeOf(text) > PROTECTED_LIMITS.archivePieceBytes) {
          return refuse('malformed');
        }
        host.mustBeActive();
        const { shelf } = copyNow();
        if (revision <= (shelf.index[number]?.revision ?? 0)) return refuse('archive_older');
        const { named, piece } = write(number, revision, {}, text, now);
        shelf.made[number] = named;
        return { writes: [written()], ...piece };
      }),
    front: (data, now) =>
      call(() => {
        host.mustBeActive();
        const copy = copyNow();
        const { shelf } = copy;
        if (!shelf.isKnown) return refuse('archive_older');
        if (Object.keys(shelf.doubts).length > 0) return refuse('piece_in_doubt');
        const next = (shelf.front?.revision ?? 0) + 1;
        if (next > PROTECTED_LIMITS.turnMax) return refuse('archive_full');
        const index = { ...shelf.index };
        addOlder(index, shelf.ahead);
        addOlder(index, shelf.made);
        const { named, piece } = write(0, next, index, data, now);
        const bytes = FRONT_COSTS + PIECE_NAMED * Object.keys(index).length + sizeOf(data);
        if (bytes > PROTECTED_LIMITS.archiveFrontBytes) return refuse('archive_full');
        shelf.written = { front: named, index, at: now };
        return { writes: [written()], ...piece };
      }),
    taken: (revision) =>
      call(() => {
        const copy = kept.copy ?? refuse('copy_key_unavailable');
        const { shelf } = copy;
        if (shelf.front?.revision === revision) return { writes: [] };
        if (shelf.written?.front.revision !== revision) return refuse('archive_older');
        copy.writtenAt = shelf.written.at;
        setFront(shelf, shelf.written.front, own().device, shelf.written.index);
        confirmKey();
        return { writes: [written()] };
      }),
    restore: (of, given, now) =>
      call(() => {
        const { secret } = holds(of, now);
        const { state, device } = own();
        if (!['new', 'linking'].includes(state) && !(state === 'waiting' && kept.isRestoring)) {
          return refuse('device_not_active');
        }
        const sealed = openPasskey(given.passkey, secret);
        const entries = given.entries.map((bytes) => fromBytes<Entry>(bytes, 'entry'));
        const devices = devicesOf(entries);
        for (const one of own().entries.filter((entry) => entry.device !== device)) {
          const now_ = entries.find(({ number }) => number === one.number);
          if (now_ === undefined) return refuse('list_older');
          if (entryHash(now_) !== entryHash(one)) return refuse('list_fraud');
        }
        host.mustBeAsLogged(entries, given.proof ?? null, now);
        const { key, newest, isSplit, shelf, front, writtenAt } = openAll(entries, sealed, given);
        const next = kept.copy?.next ?? null;
        const gone = given.gone ?? null;
        const taken = entries.find((entry) => entry.device === device);
        const isTaken = devices.some((one) => one.device === device);
        let entry = isTaken ? taken : undefined;
        if (entry === undefined) {
          if (isFull(devices) && gone === null) return refuse('too_many_devices');
          const pending = host.pendingOn(entries);
          if (pending !== null && pending.gone !== gone) return refuse('entry_pending');
          entry = pending ?? undefined;
        }
        host.waitsOn(entries);
        const found = { newest, next, isSplit, isTaken: true, shelf, writtenAt };
        putCopy(key && { ...newCopy(key), ...found });
        kept.isRestoring = true;
        entry ??= {
          ...host.sign(gone === null ? 'add' : 'recovery_replace', device, host.deviceClass, now),
          by: sealed.device,
          gone,
        };
        if (isTaken) {
          return { writes: [written()], entry: toBytes(entry), copy: null, front };
        }
        const signed = withCopy(host.signed(entry));
        const writes = [...signed.writes, written()];
        return { writes, entry: signed.entry, copy: signed.copy, front };
      }),
    readFormer: (of, given, now) =>
      call(() => {
        const { secret } = holds(of, now);
        const sealed = openPasskey(given.passkey, secret);
        const entries = given.entries.map((bytes) => fromBytes<Entry>(bytes, 'entry'));
        devicesOf(entries);
        const end = own()
          .former.find((one) => identityOf(one) === entries[0]?.identity)
          ?.entries.at(-1);
        if (end !== undefined) {
          const shown = entries.find(({ number }) => number === end.number);
          if (shown === undefined) return refuse('list_older');
          if (entryHash(shown) !== entryHash(end)) return refuse('list_fraud');
        }
        const { key, shelf, front } = openAll(entries, sealed, given);
        if (key === null || front === null) return refuse('malformed');
        former = { entries, key, shelf };
        return { front };
      }),
    leaveFormer: () =>
      call(() => {
        former = null;
      }),
  };

  return {
    calls: recovery,
    withCopy,
    touched,
    written,
    read: (value: unknown): void => {
      kept = value as Stored;
      if (kept.copy !== null) doubt(kept.copy.shelf);
    },
    /** True: this entry brought the device back, and it is active. */
    cameBack: (entry: Entry): boolean => {
      if (!kept.isRestoring || entry.device !== own().device) return false;
      kept.isRestoring = false;
      held = [];
      return true;
    },
    /** The own list has moved. While the server shows a foreign one, all stays. */
    follow: (): StateWrite[] => {
      if (!host.isOnOwnList() || kept.isRestoring) return [];
      const before = JSON.stringify(kept);
      const entries = list();
      kept.unchecked = kept.unchecked.filter(
        (one) =>
          !entries.some(
            (e) => e.by === one || (e.device === one && e.action === 'recovery_remove'),
          ),
      );
      const { copy } = kept;
      const { next } = copy ?? { next: null };
      if (copy !== null && next !== null && entries.some((one) => entryHash(one) === next.of)) {
        const isSameCopy = next.key.copy === copy.key.copy;
        if (!isSameCopy) copy.shelf = newShelf();
        if (!isSameCopy || versionOf(next.key) >= versionOf(copy.key)) {
          if (isSameCopy) copy.before ??= { copy: plain({ ...copy, shelf: newShelf() }) };
          copy.key = next.key;
          copy.isSplit = false;
          copy.newest = versionOf(next.key);
        }
        copy.next = null;
        copy.isTaken = true;
        copy.shelf.isKnown ||= versionOf(copy.key) === 1;
      }
      const at = copy?.key.at ?? 0;
      const isOver = entries.some(
        ({ action, number }) =>
          action === 'recovery_remove' &&
          number > at &&
          passkeysOf(entries.slice(0, number)).length === 0,
      );
      const isOut = !devicesOf(entries).some(({ device }) => device === own().device);
      if (copy !== null && (isOver || isOut)) putCopy(null);
      return JSON.stringify(kept) === before ? [] : [written()];
    },
    /** With a new identity all of the one before is over. */
    forget: (): StateWrite[] => {
      putCopy(null);
      kept.unchecked = [];
      kept.isRestoring = false;
      return [written()];
    },
  };
}

/** What the checks of a server read of a sealed key or a piece, without opening it. */
export function sealedView(
  account: Uuid,
  entries: readonly Uint8Array[],
  bytes: Uint8Array,
): SealedView {
  const all = entries.map((entry) => fromBytes<Entry>(entry, 'entry'));
  const list = all.slice(all.findLastIndex(({ action }) => action === 'first'));
  const newest = list.at(-1);
  const sealed =
    readable(() => fromBytes<SealedKey>(bytes, 'copy_key')) ?? fromBytes<Piece>(bytes, 'piece');
  const { by } = sealed;
  if (newest === undefined || sealed.account !== account || sealed.identity !== newest.identity) {
    return refuse('malformed');
  }
  if (sealed.list.number !== newest.number || sealed.list.hash !== entryHash(newest)) {
    return refuse('list_older');
  }
  const isDevice = devicesOf(list).some(
    ({ device, deviceClass }) => device === by && deviceClass !== 'recovery',
  );
  if (!isDevice) return refuse('not_a_member');
  if (sealed.is === 'piece') {
    const { is, copy, key: version, number, revision } = sealed;
    return { is, copy, version, by, number, revision };
  }
  const { to, keyHash, key } = sealed;
  return {
    is: 'key',
    copy: key.copy,
    version: key.seeds.at(-1)?.version ?? 0,
    by,
    to,
    keyHash,
    front: key.front,
  };
}
