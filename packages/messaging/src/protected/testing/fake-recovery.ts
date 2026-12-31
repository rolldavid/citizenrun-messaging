import {
  PROTECTED_LIMITS,
  type ArchiveFront,
  type CopyKeys,
  type DeviceClass,
  type EntryWithCopy,
  type GivenBack,
  type ListAction,
  type PasskeySecret,
  type PasskeyTouch,
  type ProtectedCore,
  type SignedEntry,
  type StateWrite,
  type Uuid,
} from '../types.ts';
import {
  devicesOf,
  entryHash,
  fakeHash,
  fromBytes,
  identityOf,
  isFull,
  listOf,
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
/** The key of the copy with the older ones, the oldest first. One that did not open is missing. */
type Key = {
  copy: Uuid;
  at: number;
  front: Named | null;
  seeds: { version: number; seed: string }[];
};
type Shelf = {
  /** Whether this device knows which front the server has, or that it has none. */
  isKnown: boolean;
  front: Named | null;
  index: Index;
  /** Pieces newer than what the front names. */
  ahead: Index;
  /** The front this device wrote last, until the server has taken it. */
  written: { front: Named; index: Index } | null;
};
type Copy = {
  key: Key;
  isTaken: boolean;
  /** The version the server has: another one than that of `key` when it does not open here. */
  newest: number;
  /** The key as it is once the entry with this hash stands. */
  next: { of: string; key: Key } | null;
  shelf: Shelf;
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

type SealedKey = {
  is: 'copy_key';
  account: Uuid;
  identity: string | null;
  to: Uuid;
  by: Uuid;
  list: { number: number; hash: string };
  key: Key;
};
type Piece = {
  is: 'piece';
  account: Uuid;
  identity: string | null;
  copy: Uuid;
  key: number;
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
type Former = { entries: Entry[]; key: Key; shelf: Shelf };

const EMPTY: Stored = { copy: null, unchecked: [], left: [], isRestoring: false };
const newShelf = (): Shelf => ({
  isKnown: false,
  front: null,
  index: {},
  ahead: {},
  written: null,
});
const versionOf = (key: Key): number => key.seeds.at(-1)?.version ?? 0;
const newCopy = (key: Key, now: number): Copy => ({
  key,
  isTaken: false,
  newest: versionOf(key),
  next: null,
  shelf: newShelf(),
  writtenAt: now,
});
const isRemoval = ({ action }: Entry): boolean =>
  ['remove', 'replace', 'swap', 'recovery_replace', 'recovery_remove'].includes(action);
const leftAt = (entries: readonly Entry[]): number => entries.findLast(isRemoval)?.number ?? 0;
const isNamed = (one: Named | null | undefined, other: Named): boolean =>
  one?.revision === other.revision && one.hash === other.hash;
const isOfNow = ({ key, newest }: Copy, left: number): boolean =>
  key.at >= left && versionOf(key) === newest;
/** With the older versions that only the other one has. Null when the two do not go together. */
function joined(key: Key, other: Key): Key | null {
  const seedOf = (of: number) => key.seeds.find(({ version }) => version === of)?.seed;
  const both = other.seeds.filter(({ version }) => seedOf(version) !== undefined);
  if (
    key.copy !== other.copy ||
    versionOf(key) < versionOf(other) ||
    both.length === 0 ||
    both.some(({ version, seed }) => seedOf(version) !== seed)
  ) {
    return null;
  }
  const missing = other.seeds.filter(({ version }) => seedOf(version) === undefined);
  return {
    ...key,
    seeds: [...key.seeds, ...missing].toSorted((a, b) => a.version - b.version),
  };
}

/** What a front costs beside the client's own words: a key, a signature, and each piece it names. */
const [FRONT_COSTS, PIECE_NAMED] = [3_736, 56];
const sizeOf = (text: string): number => new TextEncoder().encode(text).length;

function setFront(shelf: Shelf, front: Named, index: Index): void {
  shelf.isKnown = true;
  shelf.front = front;
  shelf.index = index;
  shelf.ahead = Object.fromEntries(
    Object.entries(shelf.ahead).filter(
      ([number, is]) => (index[number]?.revision ?? 0) < is.revision,
    ),
  );
  if (shelf.written !== null && shelf.written.front.revision <= front.revision) {
    shelf.written = null;
  }
}
type OpenedPiece = Omit<Piece, 'text'> & Named & { isHere: boolean; text: string | null };
/**
 * `isTurning`: whoever takes it makes the next key, which names it. Null: a device of the list signed what
 * nobody can read, and its place is taken all the same.
 */
function takeFront(shelf: Shelf, key: Key, piece: OpenedPiece, isTurning: boolean): string | null {
  for (const known of [shelf.front, key.front]) {
    if (known === null) continue;
    if (piece.revision < known.revision) return refuse('archive_older');
    if (piece.revision === known.revision && !isNamed(known, piece)) {
      return refuse('archive_damaged');
    }
  }
  const isKnown = isNamed(shelf.front, piece) || isNamed(key.front, piece);
  if (!piece.isHere && !isKnown && !isTurning) return refuse('archive_damaged');
  if (piece.text === null && !isTurning) return refuse('copy_key_unavailable');
  const index = piece.text === null ? shelf.index : piece.index;
  setFront(shelf, { revision: piece.revision, hash: piece.hash }, index);
  return piece.text;
}
function takeNone(shelf: Shelf, key: Key): void {
  if (shelf.front !== null || key.front !== null) refuse('archive_older');
  shelf.isKnown = true;
}
function takePiece(shelf: Shelf, piece: OpenedPiece) {
  const { text } = piece;
  if (text === null) return refuse('copy_key_unavailable');
  const named = shelf.index[piece.number];
  if (named !== undefined && piece.revision < named.revision) return refuse('archive_older');
  const isLater = named === undefined || named.revision < piece.revision;
  if (isLater ? !piece.isHere : !isNamed(named, piece)) return refuse('archive_damaged');
  const ahead = shelf.ahead[piece.number];
  if (isLater && (ahead === undefined || ahead.revision <= piece.revision)) {
    shelf.ahead[piece.number] = { revision: piece.revision, hash: piece.hash };
  }
  return { revision: piece.revision, text };
}
const frontOf = (shelf: Shelf, data: string | null): ArchiveFront => ({
  data: data ?? '',
  isDamaged: data === null,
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
function openKey(entries: readonly Entry[], to: Uuid, account: Uuid, bytes: Uint8Array): Key {
  const sealed = fromBytes<SealedKey>(bytes, 'copy_key');
  const [last] = entries;
  if (sealed.account !== account || sealed.identity !== last?.identity || sealed.to !== to) {
    return refuse('archive_damaged');
  }
  isStillOn(entries, sealed);
  return sealed.key;
}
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
  const opens = key.seeds.some(({ version }) => version === piece.key);
  // Under a key this device does not have yet it is no lie: another one is on the way.
  if (!opens && entries.length < piece.list.number) return refuse('copy_key_unavailable');
  return {
    ...piece,
    hash: fakeHash(bytes.join()),
    isHere: isStillOn(entries, piece),
    text: opens ? piece.text : null,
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
  const putCopy = (copy: Copy | null): void => {
    const before = kept.copy?.key.copy;
    kept.copy = copy;
    kept.left = kept.left.filter((one) => one !== copy?.key.copy);
    if (before !== undefined && before !== copy?.key.copy) {
      kept.left = [...kept.left, before].slice(-32);
    }
  };
  const newKey = (at: number): Key => ({
    copy: host.id(),
    at,
    front: null,
    seeds: [{ version: 1, seed: fakeHash(host.id()) }],
  });
  const turned = (key: Key, from: number, at: number, front: Named | null): Key =>
    from < versionOf(key)
      ? refuse('archive_older')
      : {
          ...key,
          at,
          front,
          seeds: [...key.seeds, { version: from + 1, seed: fakeHash(host.id()) }],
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
    return to.map((one) => ({
      to: one,
      sealed: toBytes({
        is: 'copy_key',
        account,
        identity: last.identity,
        to: one,
        by,
        list: { number: last.number, hash: entryHash(last) },
        key,
      } satisfies SealedKey),
    }));
  };
  /**
   * The keys that go with an entry of this device. Null: it has not the key of now, it goes itself, or the
   * copy ends.
   */
  const keysFor = (entry: Entry): CopyKeys | null => {
    const hash = entryHash(entry);
    const before = list().filter((one) => entryHash(one) !== hash);
    const after = [...before, entry];
    const isLast = entry.action === 'recovery_remove' && passkeysOf(after).length === 0;
    const goes = entry.action === 'remove' && entry.device === entry.by;
    const { copy } = kept;
    if (copy === null || isLast || goes) return null;
    const isNow = isOfNow(copy, leftAt(before));
    if (!isNow && !kept.isRestoring) return null;
    // A device that comes back with a passkey turns a key that is due as well.
    const isTurn = isRemoval(entry) || !isNow;
    const same = copy.next?.of === hash ? copy.next.key : null;
    let { key } = copy;
    if (same !== null && (joined(same, key) !== null || !copy.isTaken)) {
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
      const none = { key: null, newest, shelf, front: null };
      return given.fronts.length === 0 ? none : refuse('malformed');
    }
    // One that nobody opens does not hide the one before.
    const key = firstOf(given.copies, (one) =>
      openKey(entries, sealed.device, account, one.sealed),
    );
    if (newest < versionOf(key)) return refuse('malformed');
    if (given.fronts.length === 0) {
      takeNone(shelf, key);
      return { key, newest, shelf, front: null };
    }
    const isDue = newest !== versionOf(key) || key.at < leftAt(entries);
    const [front, ...before] = given.fronts;
    let data = takeFront(
      shelf,
      key,
      openPiece(entries, key, 0, front ?? refuse('internal')),
      isDue,
    );
    for (const bytes of before) {
      if (data !== null) break;
      const piece = openPiece(entries, key, 0, bytes);
      if (piece.text !== null) shelf.index = piece.index;
      data = piece.text;
    }
    return { key, newest, shelf, front: frontOf(shelf, data) };
  };
  const firstOf = <T, R>(all: readonly T[], open: (one: T) => R): R => {
    for (const [at, one] of all.entries()) {
      try {
        return open(one);
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : null;
        const isLast = at === all.length - 1;
        if (isLast || (code !== 'archive_damaged' && code !== 'malformed')) throw error;
      }
    }
    return refuse('archive_damaged');
  };
  const takeKey = (key: Key, now: number): void => {
    if (kept.left.includes(key.copy)) return refuse('archive_older');
    const left = leftAt(list());
    const isPast = key.at < left;
    const { copy } = kept;
    if (copy?.key.copy === key.copy) {
      const isLater = versionOf(key) > versionOf(copy.key);
      if (versionOf(key) < versionOf(copy.key) || (isLater && isPast && isOfNow(copy, left))) {
        return refuse('archive_older');
      }
      const next = joined(key, copy.key) ?? refuse('copy_key_unavailable');
      const at = isLater ? next.at : Math.max(next.at, copy.key.at);
      copy.key = { ...next, at };
      copy.newest = versionOf(next);
      copy.isTaken = true;
      copy.next = null;
      return;
    }
    if (copy?.isTaken === true && isPast) return refuse('archive_older');
    putCopy({ ...newCopy(key, now), isTaken: true });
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
        const passkeys = passkeysOf(list()).map(({ device, since }) => ({
          device,
          since,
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
          return now - copy.writtenAt > PROTECTED_LIMITS.renewAfterSeconds ? 'stale' : 'ready';
        };
        return {
          state: stateOf(),
          passkeys,
          copy: copy && {
            version: versionOf(copy.key),
            isKeyOld,
            front: copy.shelf.isKnown ? (copy.shelf.front?.revision ?? 0) : null,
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
    begin: (now) =>
      call(() => {
        host.mustBeActive();
        host.mustBeOneList();
        if (!host.isOnOwnList()) return refuse('device_not_active');
        const entries = list();
        const key = newKey(entries.at(-1)?.number ?? 0);
        putCopy(newCopy(key, now));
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
          touchedBy,
        });
        if (kept.copy === null) putCopy(newCopy(newKey(list().at(-1)?.number ?? 0), now));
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
    check: (of, given, now) =>
      call(() => {
        host.mustBeActive();
        const { secret } = holds(of, now);
        let device: Uuid;
        try {
          const sealed = openPasskey(given.passkey, secret);
          ({ device } = sealed);
          const key = openKey(list(), device, account, given.copy);
          if (!isOn(list(), sealed)) return { writes: [], opens: false };
          takeKey(key, now);
        } catch {
          return { writes: [], opens: false };
        }
        kept.unchecked = kept.unchecked.filter((one) => one !== device);
        return { writes: [written()], opens: true };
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
    open: (sealed, now) =>
      call(() => {
        host.mustBeActive();
        if (!host.isOnOwnList()) return refuse('device_not_active');
        let key: Key;
        try {
          key = openKey(list(), own().device, account, sealed);
        } catch (error) {
          const code = error instanceof Error && 'code' in error ? error.code : null;
          if (code !== 'archive_damaged' && code !== 'malformed') throw error;
          return refuse('copy_key_unavailable');
        }
        takeKey(key, now);
        return { writes: [written()] };
      }),
    turn: ({ from, front: bytes }) =>
      call(() => {
        host.mustBeActive();
        host.mustBeOneList();
        if (!host.isOnOwnList()) return refuse('device_not_active');
        const { copy } = kept;
        const entries = list();
        const piece =
          bytes === null
            ? null
            : openPiece(entries, copy?.key ?? refuse('copy_key_unavailable'), 0, bytes);
        if (copy?.isTaken !== true) return refuse('copy_key_unavailable');
        const isDue = !isOfNow(copy, leftAt(entries)) || from !== versionOf(copy.key);
        const { shelf } = copy;
        let front: ArchiveFront | null = null;
        if (piece !== null) {
          front = frontOf(shelf, takeFront(shelf, copy.key, piece, isDue));
          copy.writtenAt = piece.time;
        }
        const at = entries.at(-1)?.number ?? 0;
        const key = turned(copy.key, from, at, shelf.front ?? copy.key.front);
        const to = devicesOf(entries).map(({ device }) => device);
        const keys = { version: from + 1, from, keys: sealFor(entries, key, to) };
        return { writes: [written()], copy: keys, front };
      }),
    seen: (bytes) =>
      call(() => {
        host.mustBeActive();
        const copy = copyNow();
        if (bytes === null) {
          takeNone(copy.shelf, copy.key);
          return { writes: [written()], front: null };
        }
        const piece = openPiece(list(), copy.key, 0, bytes);
        const data = takeFront(copy.shelf, copy.key, piece, false);
        copy.writtenAt = piece.time;
        return { writes: [written()], front: frontOf(copy.shelf, data) };
      }),
    read: (number, bytes) =>
      call(() => {
        if (number === 0) return refuse('malformed');
        const { identity } = fromBytes<Piece>(bytes, 'piece');
        const linesOf = ({ revision, text }: { revision: number; text: string }) => ({
          revision,
          lines: JSON.parse(text) as [],
        });
        if (former !== null && former.entries[0]?.identity === identity) {
          const piece = openPiece(former.entries, former.key, number, bytes);
          return { writes: [], ...linesOf(takePiece(former.shelf, piece)) };
        }
        if (!host.isOnOwnList()) return refuse('device_not_active');
        const { key, shelf } = kept.copy ?? refuse('copy_key_unavailable');
        const read = linesOf(takePiece(shelf, openPiece(list(), key, number, bytes)));
        return { writes: [written()], ...read };
      }),
    piece: ({ number, revision, lines }, now) =>
      call(() => {
        const text = JSON.stringify(lines);
        if (number === 0 || sizeOf(text) > PROTECTED_LIMITS.archivePieceBytes) {
          return refuse('malformed');
        }
        host.mustBeActive();
        const { shelf } = copyNow();
        if (revision <= (shelf.index[number]?.revision ?? 0)) return refuse('archive_older');
        const { named, piece } = write(number, revision, {}, text, now);
        shelf.ahead[number] = named;
        return { writes: [written()], ...piece };
      }),
    front: (data, now) =>
      call(() => {
        host.mustBeActive();
        const copy = copyNow();
        const { shelf } = copy;
        if (!shelf.isKnown) return refuse('archive_older');
        const index = { ...shelf.index, ...shelf.ahead };
        const { named, piece } = write(0, (shelf.front?.revision ?? 0) + 1, index, data, now);
        const bytes = FRONT_COSTS + PIECE_NAMED * Object.keys(index).length + sizeOf(data);
        if (bytes > PROTECTED_LIMITS.archiveFrontBytes) return refuse('archive_full');
        shelf.written = { front: named, index };
        copy.writtenAt = now;
        return { writes: [written()], ...piece };
      }),
    taken: (revision) =>
      call(() => {
        const { shelf } = kept.copy ?? refuse('copy_key_unavailable');
        if (shelf.front?.revision === revision) return { writes: [] };
        if (shelf.written?.front.revision !== revision) return refuse('archive_older');
        setFront(shelf, shelf.written.front, shelf.written.index);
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
        const { key, newest, shelf, front } = openAll(entries, sealed, given);
        const next = kept.copy?.next ?? null;
        const gone = given.gone ?? null;
        const taken = entries.find((entry) => entry.device === device);
        const isTaken = devices.some((one) => one.device === device);
        let entry = isTaken ? taken : undefined;
        if (entry === undefined) {
          if (isFull(devices) !== (gone !== null)) {
            return refuse(gone === null ? 'too_many_devices' : 'list_invalid');
          }
          const pending = host.pendingOn(entries);
          if (pending !== null && pending.gone !== gone) return refuse('entry_pending');
          entry = pending ?? undefined;
        }
        host.waitsOn(entries);
        putCopy(key && { ...newCopy(key, now), newest, next, isTaken: true, shelf });
        kept.isRestoring = true;
        entry ??= {
          ...host.sign(gone === null ? 'add' : 'recovery_replace', device, host.deviceClass, now),
          by: sealed.device,
          gone,
        };
        if (isTaken) {
          return { writes: [written()], entry: toBytes(entry), copy: null, front };
        }
        const made = withCopy(host.signed(entry));
        return { writes: [...made.writes, written()], entry: made.entry, copy: made.copy, front };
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
        const isSame = next.key.copy === copy.key.copy;
        if (!isSame) copy.shelf = newShelf();
        if (!isSame || versionOf(next.key) >= versionOf(copy.key)) {
          copy.key = next.key;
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
