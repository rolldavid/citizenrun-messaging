import { fromBase64Url } from '../client/bytes.ts';
import { ServerRefusal } from '../client/http-post.ts';
import { ProtectedError } from '../types.ts';
import type {
  Base64Url,
  CopyAnswer,
  CopyBody,
  CopyPieceAnswer,
  CopyPieceRef,
  CopyState,
  Hash,
  ProtectedRoutes,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { kit } from './kit.ts';
import type { EntryView } from './kit.ts';

// The sealed copy in the server of the client's tests: the same rules as the real one, in memory. It reads
// no key and no piece, and looks only at what is signed around them.

const KEYS_AT_ONCE = 5;
const VERSIONS_MAX = 256;
const ASIDE_SECONDS = 30 * 86_400;
const PIECES_AT_ONCE = 512 * 1_024;
const FRONTS_AT_ONCE = 128 * 1_024;

type Key = { version: number; to: Uuid; sealed: Base64Url; goneAt: UnixSeconds | null };
type Piece = CopyPieceRef & { data: Base64Url; by: Uuid };
type Copy = {
  id: Uuid;
  identity: Hash;
  version: number;
  keyHash: Hash;
  isDue: boolean;
  highest: number;
  keys: Key[];
  pieces: Map<number, Piece>;
  /** Fronts another one has taken the place of, the newest first. */
  former: Piece[];
  updatedAt: UnixSeconds;
  asideAt: UnixSeconds | null;
  /** The list it was written under. */
  entries: readonly Base64Url[];
};
type Passkey = {
  id: Uuid;
  identity: Hash;
  credential: Base64Url;
  sealed: Base64Url;
  goneAt: UnixSeconds | null;
};
/** Who asks: a device on the list, or somebody who has just proved a passkey. */
export type CopyReader = { device: Uuid } | { credential: Base64Url };
type Listed = { device: Uuid; isPasskey: boolean };

const refuse = (status: number, code: string): never => {
  throw new ServerRefusal(status, code);
};
const bytesOf = (text: string): Uint8Array => fromBase64Url(text) ?? new Uint8Array();
const isoOf = (at: UnixSeconds): string => new Date(at * 1_000).toISOString();

/** Who is on a list, the passkeys among them. */
export function listedIn(views: readonly EntryView[]): Listed[] {
  let all: Listed[] = [];
  for (const { action, device, by, gone, deviceClass } of views) {
    if (action === 'first') all = [];
    const goes =
      action === 'remove' || action === 'recovery_remove'
        ? device
        : action === 'replace'
          ? by
          : gone;
    all = all.filter((one) => one.device !== goes);
    if (action === 'remove' || action === 'recovery_remove') continue;
    all.push({ device, isPasskey: deviceClass === 'recovery' });
  }
  return all;
}
const goesWith = ({ action, device, by, gone }: EntryView): Uuid | null =>
  action === 'remove' || action === 'recovery_remove' ? device : action === 'replace' ? by : gone;

export class OfficeCopies {
  readonly #copies = new Map<Uuid, Copy[]>();
  readonly #passkeys = new Map<Uuid, Passkey[]>();
  readonly #now: () => UnixSeconds;
  readonly #entriesOf: (account: Uuid) => { entries: Base64Url[]; views: EntryView[] };
  /** An entry that is taken comes without the keys that were with it. */
  losesKeys: (account: Uuid) => boolean = () => false;
  constructor(
    now: () => UnixSeconds,
    entriesOf: (account: Uuid) => { entries: Base64Url[]; views: EntryView[] },
  ) {
    this.#now = now;
    this.#entriesOf = entriesOf;
  }

  /** The one that counts, for tests that look at it or change it. */
  current(account: Uuid): Copy | null {
    return this.#copies.get(account)?.find(({ asideAt }) => asideAt === null) ?? null;
  }
  passkeysOf(account: Uuid): Passkey[] {
    return this.#passkeys.get(account) ?? [];
  }
  /** As after a restore of the database: what counted is as old as the backup. */
  setAside(account: Uuid): void {
    const copy = this.current(account);
    if (copy === null) return;
    if (copy.pieces.size === 0 || !copy.keys.some(({ to }) => this.#isPasskey(account, to))) {
      this.#copies.set(
        account,
        (this.#copies.get(account) ?? []).filter((one) => one !== copy),
      );
    } else copy.asideAt = this.#now();
  }
  #isPasskey(account: Uuid, id: Uuid): boolean {
    return this.passkeysOf(account).some((one) => one.id === id);
  }

  /** What an entry does to the copy. `views`: the list with the entry at its end. Throws before it changes anything. */
  take(
    account: Uuid,
    entries: readonly Base64Url[],
    body: {
      copy?: CopyBody | undefined;
      passkey?: { credential: string; sealed: string } | undefined;
    },
    isReset: boolean,
  ): void {
    const views = kit().read(account, entries.map(bytesOf));
    const newest = views.at(-1);
    if (newest === undefined) return;
    const list = listedIn(views);
    const isAdded = newest.action === 'recovery_add';
    if (isAdded !== (body.passkey !== undefined)) refuse(400, 'list_invalid');
    const current = this.current(account);
    const gone = isReset ? null : goesWith(newest);
    const losesPasskeys =
      newest.action === 'recovery_remove' && !list.some(({ isPasskey }) => isPasskey);
    const isAside = current !== null && (isReset || losesPasskeys);
    const given = this.losesKeys(account) ? undefined : body.copy;
    type Keys = { is: 'begin' | 'turn' | 'add'; copy: CopyBody; id: Uuid };
    let keys: (Keys & { keyHash: Hash; named: number }) | null = null;
    let isDue = false;
    if (given !== undefined) {
      try {
        const isAlone = gone !== null && gone === newest.by && newest.action !== 'replace';
        if (isAlone) refuse(400, 'copy_invalid');
        const before = isAside ? null : current;
        const is =
          before === null ? 'begin' : given.version === before.version ? ('add' as const) : 'turn';
        if (given.from !== (before?.version ?? 0)) refuse(409, 'copy_moved');
        const wanted = is === 'add' ? list.filter(({ device }) => device === newest.device) : list;
        keys = { is, copy: given, ...this.#judge(account, entries, before, given, wanted) };
      } catch (error) {
        const isKept =
          isReset ||
          gone !== null ||
          list.some(({ device, isPasskey }) => isPasskey && device === newest.by);
        if (!isKept) throw error;
        isDue = true;
      }
    } else {
      // Whoever comes without a key gets one with the next version.
      isDue = list.some(({ device }) => device === newest.device);
    }

    const now = this.#now();
    if (isAside) this.setAside(account);
    const passkeys = this.passkeysOf(account);
    for (const one of passkeys) {
      if (one.goneAt === null && !list.some(({ device }) => device === one.id)) one.goneAt = now;
    }
    if (body.passkey !== undefined) {
      const { identity, device: id } = newest;
      this.#passkeys.set(account, [...passkeys, { id, identity, ...body.passkey, goneAt: null }]);
    }
    if (current !== null && !isAside && keys?.is !== 'turn') {
      this.#takeKeys(
        account,
        current,
        list.map(({ device }) => device),
      );
    }
    if (isDue && current !== null && !isAside) current.isDue = true;
    if (keys === null) return;
    if (keys.is === 'begin') this.#begin(account, keys.id, newest.identity, entries, keys);
    else if (current !== null) this.#put(account, current, keys, entries);
  }

  /** Keys without an entry. */
  turn(account: Uuid, device: Uuid, body: CopyBody): void {
    const { entries, views } = this.#entriesOf(account);
    const list = listedIn(views);
    const current = this.current(account);
    if (body.version !== body.from + 1 || body.from !== (current?.version ?? 0)) {
      refuse(409, 'copy_moved');
    }
    if (body.version > VERSIONS_MAX) refuse(409, 'copy_full');
    if (!list.some((one) => one.device === device)) refuse(403, 'device_not_active');
    const judged = this.#judge(account, entries, current, body, list);
    const [newest] = views.slice(-1);
    if (current !== null) this.#put(account, current, { copy: body, ...judged }, entries);
    else
      this.#begin(account, judged.id, newest?.identity ?? '', entries, { copy: body, ...judged });
  }
  #judge(
    account: Uuid,
    entries: readonly Base64Url[],
    current: Copy | null,
    { version, keys }: CopyBody,
    list: readonly Listed[],
  ): { id: Uuid; keyHash: Hash; named: number } {
    const left = new Set(list.map(({ device }) => device));
    if (keys.length !== left.size || !keys.every(({ to }) => left.delete(to))) {
      refuse(400, 'copy_invalid');
    }
    let id = current?.id ?? null;
    let keyHash = current?.version === version ? current.keyHash : null;
    let named = 0;
    for (const { to, sealed } of keys) {
      const said = this.#read(account, entries, sealed);
      if (said.is !== 'key') return refuse(400, 'copy_invalid');
      id ??= said.copy;
      keyHash ??= said.keyHash;
      if (said.copy !== id) refuse(409, 'copy_moved');
      if (said.version !== version || said.to !== to || said.keyHash !== keyHash) {
        refuse(400, 'copy_invalid');
      }
      const front = current?.pieces.get(0);
      if (said.front !== null && said.front.revision > (front?.revision ?? 0)) {
        refuse(400, 'copy_invalid');
      }
      named = said.front?.revision ?? 0;
    }
    if (id === null || keyHash === null) return refuse(400, 'copy_invalid');
    return { id, keyHash, named };
  }
  #read(account: Uuid, entries: readonly Base64Url[], sealed: Base64Url) {
    try {
      return kit().sealed(account, entries.map(bytesOf), bytesOf(sealed));
    } catch (error) {
      const isOlder = error instanceof Error && 'code' in error && error.code === 'list_older';
      if (error instanceof ProtectedError || isOlder) {
        return isOlder ? refuse(409, 'list_changed') : refuse(400, 'copy_invalid');
      }
      return refuse(400, 'copy_invalid');
    }
  }
  #begin(
    account: Uuid,
    id: Uuid,
    identity: Hash,
    entries: readonly Base64Url[],
    { copy, keyHash }: { copy: CopyBody; keyHash: Hash },
  ): void {
    const made: Copy = {
      ...{ id, identity, version: copy.version, keyHash, isDue: false, highest: 0 },
      ...{
        keys: [],
        pieces: new Map(),
        former: [],
        updatedAt: this.#now(),
        asideAt: null,
        entries,
      },
    };
    this.#copies.set(account, [made, ...(this.#copies.get(account) ?? [])]);
    this.#put(account, made, { copy, keyHash }, entries);
  }
  #put(
    account: Uuid,
    current: Copy,
    { copy, keyHash, named = 0 }: { copy: CopyBody; keyHash: Hash; named?: number },
    entries: readonly Base64Url[],
  ): void {
    if (copy.version !== current.version) {
      this.#leaveFrontOfGone(account, current, named, entries);
      this.#takeKeys(account, current, []);
    }
    const { version } = copy;
    Object.assign(current, { version, keyHash, entries, updatedAt: this.#now() });
    if (copy.version !== copy.from) current.isDue = false;
    for (const { to, sealed } of copy.keys) {
      current.keys = current.keys.filter((one) => one.to !== to || one.version !== version);
      current.keys.unshift({ version, to, sealed, goneAt: null });
    }
  }
  /** A last front of somebody who has gone, and that the new keys do not name: the one before it counts again. */
  #leaveFrontOfGone(account: Uuid, copy: Copy, named: number, entries: readonly Base64Url[]): void {
    const list = listedIn(kit().read(account, entries.map(bytesOf)));
    const isThere = (by: Uuid): boolean => list.some(({ device }) => device === by);
    const { pieces } = copy;
    const front = pieces.get(0);
    if (front === undefined || isThere(front.by) || front.revision <= named) return;
    const [back] = copy.former
      .filter((one) => !isOfSame(one, front) && (isThere(one.by) || one.revision <= named))
      .toSorted((one, two) => two.key - one.key || two.revision - one.revision);
    pieces.delete(0);
    keepFront(copy, front);
    if (back === undefined) return;
    copy.former = copy.former.filter((one) => one !== back);
    pieces.set(0, back);
  }
  #takeKeys(account: Uuid, copy: Copy, stay: readonly Uuid[]): void {
    const goes = copy.keys.filter(({ to, goneAt }) => goneAt === null && !stay.includes(to));
    if (goes.length === 0) return;
    copy.isDue = true;
    for (const one of goes) {
      if (this.#isPasskey(account, one.to)) one.goneAt = this.#now();
      else copy.keys = copy.keys.filter((other) => other !== one);
    }
  }

  stateOf(copy: Copy | null): CopyState | null {
    if (copy === null) return null;
    const { version, highest, isDue, pieces } = copy;
    const [front, last] = [pieces.get(0), highest === 0 ? undefined : pieces.get(highest)];
    const revisions = { front: front?.revision ?? null, highest: last?.revision ?? null };
    return { version, highest, isDue, revisions };
  }
  #keysFor(account: Uuid, copy: Copy, reader: CopyReader): Key[] {
    const isAside = copy.asideAt !== null;
    if ('device' in reader) {
      return copy.keys.filter((one) => !isAside && one.goneAt === null && one.to === reader.device);
    }
    const mine = this.passkeysOf(account).filter(
      ({ credential }) => credential === reader.credential,
    );
    const isTheirs = ({ to, goneAt }: Key): boolean => {
      const passkey = mine.find(({ id }) => id === to);
      if (passkey === undefined) return false;
      if (goneAt === null || passkey.goneAt === null) return true;
      return passkey.goneAt > this.#now() - ASIDE_SECONDS && (goneAt <= passkey.goneAt || isAside);
    };
    return copy.keys.filter(isTheirs).toSorted((one, two) => two.version - one.version);
  }
  #found(account: Uuid, reader: CopyReader, id: Uuid): { copy: Copy; keys: Key[] } {
    const copy = this.#copies.get(account)?.find((one) => one.id === id);
    const keys = copy === undefined ? [] : this.#keysFor(account, copy, reader);
    return copy === undefined || keys.length === 0 ? refuse(404, 'not_found') : { copy, keys };
  }
  #keyAnswer(account: Uuid, { version, to, sealed, goneAt }: Key) {
    const passkey = this.passkeysOf(account).find(({ id }) => id === to);
    const until = goneAt === null ? null : isoOf((passkey?.goneAt ?? goneAt) + ASIDE_SECONDS);
    return { version, to, sealed, until };
  }
  #frontsOf({ pieces, former }: Copy, upTo: number, before: number | null): Piece[] {
    const now = before === null ? pieces.get(0) : undefined;
    const others = former
      .filter(({ key }) => key <= upTo && (before === null || key < before))
      .toSorted((one, two) => two.key - one.key || two.revision - one.revision);
    return [...(now === undefined || now.key > upTo ? [] : [now]), ...others];
  }

  readonly routes = {
    read: (account: Uuid, readers: readonly CopyReader[]) => {
      const answers: CopyAnswer[] = [];
      for (const copy of this.#copies.get(account) ?? []) {
        const all = readers.map((reader) => this.#keysFor(account, copy, reader));
        const keys = all.find((one) => one.length > 0);
        const state = this.stateOf(copy);
        if (keys === undefined || state === null) continue;
        const versions = [...new Set(keys.map(({ version }) => version))].slice(0, KEYS_AT_ONCE);
        const first = keys.filter(({ version }) => versions.includes(version));
        const fronts = this.#frontsOf(copy, keys[0]?.version ?? 0, null);
        const atOnce = givenAtOnce(fronts, copy.pieces.get(0), FRONTS_AT_ONCE);
        answers.push({
          ...state,
          copy: copy.id,
          keys: first.map((one) => this.#keyAnswer(account, one)),
          moreKeys: first.length < keys.length,
          fronts: atOnce.map(answerOf),
          moreFronts: atOnce.length < fronts.length,
          updatedAt: isoOf(copy.updatedAt),
          asideUntil: copy.asideAt === null ? null : isoOf(copy.asideAt + ASIDE_SECONDS),
          entries: copy.asideAt === null ? null : copy.entries,
        });
      }
      const proved = readers.flatMap((one) => ('credential' in one ? [one.credential] : []));
      return {
        signingKeys: this.passkeysOf(account)
          .filter(({ credential }) => proved.includes(credential))
          .map(({ id, sealed, goneAt }) => ({
            ...{ id, sealed },
            until: goneAt === null ? null : isoOf(goneAt + ASIDE_SECONDS),
          })),
        copies: answers.toSorted(
          (one, two) => Number(one.asideUntil !== null) - Number(two.asideUntil !== null),
        ),
      };
    },
    keys: (account: Uuid, reader: CopyReader, id: Uuid, before: number) => {
      const { keys } = this.#found(account, reader, id);
      const left = keys.filter(({ version }) => version < before);
      const some = left.slice(0, KEYS_AT_ONCE);
      return {
        keys: some.map((one) => this.#keyAnswer(account, one)),
        more: some.length < left.length,
      };
    },
    fronts: (account: Uuid, reader: CopyReader, id: Uuid, before: number) => {
      const { copy, keys } = this.#found(account, reader, id);
      const fronts = this.#frontsOf(copy, keys[0]?.version ?? 0, before);
      const atOnce = givenAtOnce(fronts, undefined, PIECES_AT_ONCE);
      return { fronts: atOnce.map(answerOf), more: atOnce.length < fronts.length };
    },
    pieces: (account: Uuid, reader: CopyReader, id: Uuid, before: number, limit: number) => {
      const { copy, keys } = this.#found(account, reader, id);
      const all = [...copy.pieces.values()]
        .filter(
          ({ number, key }) => number > 0 && number < before && key <= (keys[0]?.version ?? 0),
        )
        .toSorted((one, two) => two.number - one.number);
      const some: Piece[] = [];
      for (let size = 0; some.length < Math.min(limit, all.length);) {
        const next = all[some.length];
        size += next?.data.length ?? 0;
        if (next === undefined || (some.length > 0 && size > PIECES_AT_ONCE)) break;
        some.push(next);
      }
      return { pieces: some.map(answerOf), more: (some.at(-1)?.number ?? 1) > 1 };
    },
    write: (
      account: Uuid,
      device: Uuid,
      given: ProtectedRoutes['POST /chat-copy/pieces']['body']['pieces'],
    ): void => {
      const copy = this.current(account) ?? refuse(409, 'copy_moved');
      if (copy.isDue) refuse(409, 'copy_missing');
      // A piece that no front names is lost to everybody once its writer has gone.
      if (!given.some(({ number }) => number === 0)) refuse(400, 'copy_invalid');
      const pieces = given.toSorted((one, two) => one.number - two.number);
      const isThere = pieces.every(({ number, data }) => copy.pieces.get(number)?.data === data);
      if (isThere) return;
      let { highest } = copy;
      const { entries } = this.#entriesOf(account);
      for (const { number, revision, key, data } of pieces) {
        const before = copy.pieces.get(number);
        const isNext = before !== undefined || number === 0 || number === highest + 1;
        if (key !== copy.version || revision !== (before?.revision ?? 0) + 1 || !isNext) {
          refuse(409, 'copy_moved');
        }
        highest = Math.max(highest, number);
        const said = this.#read(account, entries, data);
        if (said.copy !== copy.id) refuse(409, 'copy_moved');
        const isSaid =
          said.is === 'piece' &&
          said.by === device &&
          said.version === key &&
          said.number === number &&
          said.revision === revision;
        if (!isSaid) refuse(400, 'copy_invalid');
      }
      for (const { number, revision, key, data } of pieces) {
        const before = copy.pieces.get(number);
        if (number === 0 && before !== undefined) {
          keepFront(copy, before);
          copy.former = copy.former.filter((one) => !isOfSame(one, { key, by: device }));
        }
        copy.pieces.set(number, { number, revision, key, data, by: device });
      }
      copy.highest = highest;
      copy.updatedAt = this.#now();
    },
  };
}
/** Of one device under one key the last front alone is kept, as the real server does it. */
const isOfSame = (one: Piece, { key, by }: Pick<Piece, 'key' | 'by'>): boolean =>
  one.key === key && one.by === by;
/** The one that counts and the kept ones of the newest key, and those of further keys while there is room for all. */
function givenAtOnce(all: readonly Piece[], now: Piece | undefined, most: number): Piece[] {
  const kept = all.filter((one) => one !== now);
  const isFirst = (one: Piece): boolean => one === now || one.key === kept[0]?.key;
  const upTo = ({ key }: Piece): number =>
    all
      .filter((one) => one === now || one.key >= key)
      .reduce((sum, { data }) => sum + bytesOf(data).length, 0);
  return all.filter((one) => isFirst(one) || upTo(one) <= most);
}
function keepFront(copy: Copy, front: Piece): void {
  copy.former = [front, ...copy.former.filter((one) => !isOfSame(one, front))];
}
const answerOf = ({ number, revision, key, data }: Piece): CopyPieceAnswer => ({
  ...{ number, revision, key, data },
  bytes: bytesOf(data).length,
  url: null,
});
