import { sql } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { CopyState, Hash, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { timestamptz as at, toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { bytesOfHex, bytesParam, hexOf } from './bytes.ts';
import type { CheckedList } from './host.ts';

// The sealed copy of a person's chats. It has a key of its own, sealed once for each device and each
// passkey on the list, and another one as soon as somebody goes from there. Its pieces are sealed on a
// device. Nothing here can read one, or say more of it than its number, its size and when it came.
//
// Whoever starts over or gives up the last passkey does not lose it at once: it is set aside for some
// weeks, and whoever has the passkey still gets it. So nobody deletes it for good with a sign-in alone.

/** A piece in the row itself. A larger one is an object the device uploads. */
export const COPY_SMALL_BYTES = PROTECTED_BYTES_MAX.copyPiece;
export const COPY_PIECES_PER_WRITE = 4;
export const COPY_WRITE_BYTES = 128 * 1024;
/** A whole copy. */
export const COPY_PIECES_MAX = 32_768;
export const COPY_BYTES_MAX = 1024 * 1024 * 1024;
/** So long a copy that was set aside can still be opened. */
export const COPY_ASIDE_DAYS = 30;
/** With so many set aside no new one begins. So nobody pushes one out by starting over again and again. */
export const COPIES_ASIDE_MAX = 5;
/** So long a place is held for an upload. The leave to upload has to end well before. */
export const COPY_HOLD_SECONDS = 600;
/** So many new pieces may be uploaded beside each other. */
export const COPY_PIECES_AHEAD = 8;
/** WebAuthn lets the id of a passkey have so many. */
export const CREDENTIAL_BYTES = 1_023;

/** `to`: a device or a passkey's key on the list. */
export type CopyKey = { to: Uuid; sealed: Uint8Array };
/**
 * What comes with the entry that puts a passkey's key on the list: which passkey it is, and that signing key,
 * sealed with it. No device keeps it, and nobody can make it again.
 */
export type PasskeyIn = { credential: Uint8Array; sealed: Uint8Array };
/**
 * What comes with an entry of the list. `from` is the version of the key it follows: 0 for a new copy, one
 * less than `version` for a new key, and `version` itself when only a key for the newcomer is added.
 * `aside`: the copy is set aside, for a device that cannot open its key. Null: nothing was said.
 */
export type CopyIn = { version: number; from: number; keys: readonly CopyKey[] } | 'aside' | null;

export type CopyRefusal =
  /** Somebody goes from the list, so the copy needs another key. */
  | 'copy_missing'
  /** Another device was faster. */
  | 'copy_moved'
  /** Not a key for everybody on the list, or one too many. */
  | 'copy_invalid'
  | 'copy_full';

type Current = { id: Uuid; version: number; highest: number; bytes: number };
export type CopyStep = {
  current: Current | null;
  isAside: boolean;
  keys: { do: 'begin' | 'turn' | 'add'; version: number; keys: readonly CopyKey[] } | null;
};

/** Who goes from the list with an entry: the device itself, or the one whose place is taken. */
export function goesWith({ action, device, by, gone }: CheckedList['newest']): Uuid | null {
  if (action === 'remove' || action === 'recovery_remove') {
    return device;
  }
  return action === 'replace' ? by : gone;
}

const hasPasskey = ({ devices }: CheckedList): boolean =>
  devices.some(({ deviceClass }) => deviceClass === 'recovery');
/** The last passkey goes: nobody could bring a device back with the copy any more. */
const losesPasskeys = (list: CheckedList): boolean =>
  list.newest.action === 'recovery_remove' && !hasPasskey(list);

/** Holds the copy that counts, after the identity of the account. */
async function holdCopy(tx: Tx, accountId: Uuid): Promise<Current | null> {
  // index: chat_copies_current
  const [row] = await tx.execute<Omit<Current, 'bytes'> & { bytes: string | number }>(
    sql`select id, version, highest, bytes from chat_copies
        where account_id = ${accountId}::uuid and state = 'current' for no key update`,
    'objects',
  );
  return row === undefined ? null : { ...row, bytes: Number(row.bytes) };
}

const isSound = ({ sealed }: CopyKey): boolean =>
  sealed.length > 0 && sealed.length <= PROTECTED_BYTES_MAX.copyKey;

/** One key for everybody on the list, the passkeys among them, and for nobody else. */
export function isForAll(keys: readonly CopyKey[], devices: readonly Uuid[]): boolean {
  const left = new Set(devices);
  return keys.length === left.size && keys.every((key) => left.delete(key.to) && isSound(key));
}
const idsOf = ({ devices }: CheckedList): Uuid[] => devices.map(({ device }) => device);

/** Whether a passkey comes with the entry that needs one, and with no other. */
export const isRightPasskey = (
  { action }: CheckedList['newest'],
  passkey: PasskeyIn | null,
): boolean =>
  passkey === null
    ? action !== 'recovery_add'
    : action === 'recovery_add' &&
      passkey.credential.length > 0 &&
      passkey.credential.length <= CREDENTIAL_BYTES &&
      passkey.sealed.length > 0 &&
      passkey.sealed.length <= PROTECTED_BYTES_MAX.recoveryKey;

async function countAside(tx: Tx, accountId: Uuid, now: Date): Promise<number> {
  // index: chat_copies_aside
  const [row] = await tx.execute<{ n: number }>(
    sql`select count(*)::int as n from chat_copies
        where account_id = ${accountId}::uuid and state = 'aside'
          and aside_at > ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})`,
    'objects',
  );
  return row?.n ?? 0;
}

/**
 * What an entry does to the copy, before anything of it is stored. `list` is the list with the entry;
 * `isReset`: it begins a new identity. While recovery is closed no copy begins, but one that is there
 * follows the list all the same: nobody may be kept from taking a device off.
 */
export async function judgeCopy(
  tx: Tx,
  input: { list: CheckedList; copy: CopyIn; isReset: boolean; isOpen: boolean; now: Date },
): Promise<{ ok: true; step: CopyStep } | { ok: false; code: CopyRefusal | 'protected_paused' }> {
  const { list, copy, isReset, isOpen, now } = input;
  const { account: accountId, newest } = list;
  const current = await holdCopy(tx, accountId);
  const isAside = current !== null && (isReset || losesPasskeys(list) || copy === 'aside');
  const given = copy === 'aside' ? null : copy;
  if (current === null || isAside) {
    if (given === null) {
      return { ok: true, step: { current, isAside, keys: null } };
    }
    if (!isOpen) {
      return { ok: false, code: 'protected_paused' };
    }
    if (given.version !== 1 || given.from !== 0) {
      return { ok: false, code: 'copy_moved' };
    }
    if (!isForAll(given.keys, idsOf(list))) {
      return { ok: false, code: 'copy_invalid' };
    }
    const count = await countAside(tx, accountId, now);
    if (count + (isAside && current.bytes > 0 ? 1 : 0) >= COPIES_ASIDE_MAX) {
      return { ok: false, code: 'copy_full' };
    }
    return { ok: true, step: { current, isAside, keys: { do: 'begin', ...given } } };
  }
  if (given === null) {
    return goesWith(newest) !== null
      ? { ok: false, code: 'copy_missing' }
      : { ok: true, step: { current, isAside, keys: null } };
  }
  if (given.from !== current.version) {
    return { ok: false, code: 'copy_moved' };
  }
  if (given.version === current.version + 1) {
    return isForAll(given.keys, idsOf(list))
      ? { ok: true, step: { current, isAside, keys: { do: 'turn', ...given } } }
      : { ok: false, code: 'copy_invalid' };
  }
  const [key, ...more] = given.keys;
  const isAdded =
    given.version === current.version &&
    goesWith(newest) === null &&
    key !== undefined &&
    more.length === 0 &&
    key.to === newest.device &&
    isSound(key);
  return isAdded
    ? { ok: true, step: { current, isAside, keys: { do: 'add', ...given } } }
    : { ok: false, code: 'copy_invalid' };
}

/** Does it, once the entry is stored. */
export async function carryOutCopy(
  tx: Tx,
  input: { list: CheckedList; step: CopyStep; passkey: PasskeyIn | null; now: Date },
): Promise<void> {
  const { list, step, passkey, now } = input;
  const { current, isAside, keys } = step;
  if (current !== null && isAside) {
    await setAside(tx, current, now);
  }
  await movePasskeys(tx, { list, passkey, now });
  if (keys === null) {
    return;
  }
  if (keys.do === 'begin' || current === null) {
    await insertCopy(tx, {
      accountId: list.account,
      identity: list.identity,
      keys: keys.keys,
      now,
    });
    return;
  }
  if (keys.do === 'turn') {
    // index: chat_copies_pkey, chat_copy_keys_pkey
    await tx.execute<never>(
      sql`update chat_copies set version = ${keys.version}, updated_at = ${at(now)}
          where id = ${current.id}::uuid`,
    );
    await tx.execute<never>(sql`delete from chat_copy_keys where copy_id = ${current.id}::uuid`);
  }
  await putKeys(tx, current.id, keys.keys);
}

async function insertCopy(
  tx: Tx,
  input: { accountId: Uuid; identity: Hash; keys: readonly CopyKey[]; now: Date },
): Promise<void> {
  const { accountId, identity, keys, now } = input;
  const [made] = await tx.execute<{ id: Uuid }>(
    sql`insert into chat_copies (id, account_id, identity, version, created_at, updated_at)
        values (gen_random_uuid(), ${accountId}::uuid, ${bytesParam(bytesOfHex(identity))}, 1,
                ${at(now)}, ${at(now)})
        returning id`,
    'objects',
  );
  if (made === undefined) {
    throw new Error('A new copy has no id.');
  }
  await putKeys(tx, made.id, keys);
}

async function putKeys(tx: Tx, copyId: Uuid, keys: readonly CopyKey[]): Promise<void> {
  for (const { to, sealed } of keys) {
    // index: chat_copy_keys_pkey
    await tx.execute<never>(
      sql`insert into chat_copy_keys (copy_id, to_id, sealed)
          values (${copyId}::uuid, ${to}::uuid, ${bytesParam(sealed)})
          on conflict (copy_id, to_id) do update set sealed = excluded.sealed`,
    );
  }
}

/**
 * Keeps the sealed signing keys in step with the list. What was given up as the last one, or with a list that
 * was begun anew, stays as long as the copy that was set aside; one of several goes at once.
 */
async function movePasskeys(
  tx: Tx,
  { list, passkey, now }: { list: CheckedList; passkey: PasskeyIn | null; now: Date },
): Promise<void> {
  const { account: accountId, newest } = list;
  const identity = bytesParam(bytesOfHex(list.identity));
  if (list.number === 1) {
    // index: chat_passkey_keys_pkey
    await tx.execute<never>(
      sql`update chat_passkey_keys set gone_at = ${at(now)}
          where account_id = ${accountId}::uuid and identity <> ${identity} and gone_at is null`,
    );
  }
  if (newest.action === 'recovery_remove') {
    // index: chat_passkey_keys_pkey
    const one = sql`account_id = ${accountId}::uuid and identity = ${identity}
                    and key_id = ${newest.device}::uuid`;
    await tx.execute<never>(
      losesPasskeys(list)
        ? sql`update chat_passkey_keys set gone_at = ${at(now)} where ${one}`
        : sql`delete from chat_passkey_keys where ${one}`,
    );
  }
  if (passkey !== null) {
    await tx.execute<never>(
      sql`insert into chat_passkey_keys (account_id, identity, key_id, credential, sealed, created_at)
          values (${accountId}::uuid, ${identity}, ${newest.device}::uuid,
                  ${bytesParam(passkey.credential)}, ${bytesParam(passkey.sealed)}, ${at(now)})
          on conflict (account_id, identity, key_id)
          do update set credential = excluded.credential, sealed = excluded.sealed, gone_at = null`,
    );
  }
}

/**
 * Begins a copy without an entry, for a device on the list: after one was set aside because nobody could
 * open its key. The caller holds the identity, so the list stands still.
 */
export async function beginCopy(
  tx: Tx,
  input: {
    accountId: Uuid;
    deviceId: Uuid;
    identity: Hash;
    keys: readonly CopyKey[];
    now: Date;
  },
): Promise<{ ok: true } | { ok: false; code: CopyRefusal | 'device_not_active' }> {
  const { accountId, deviceId, identity, keys, now } = input;
  if ((await holdCopy(tx, accountId)) !== null) {
    return { ok: false, code: 'copy_moved' };
  }
  // index: chat_devices_account, chat_passkey_keys_pkey
  const rows = await tx.execute<{ id: Uuid }>(
    sql`select id from chat_devices where account_id = ${accountId}::uuid and status = 'active'
        union all
        select key_id from chat_passkey_keys
        where account_id = ${accountId}::uuid and identity = ${bytesParam(bytesOfHex(identity))}
          and gone_at is null`,
    'objects',
  );
  const listed = rows.map(({ id }) => id);
  if (!listed.includes(deviceId)) {
    return { ok: false, code: 'device_not_active' };
  }
  if (!isForAll(keys, listed)) {
    return { ok: false, code: 'copy_invalid' };
  }
  if ((await countAside(tx, accountId, now)) >= COPIES_ASIDE_MAX) {
    return { ok: false, code: 'copy_full' };
  }
  await insertCopy(tx, { accountId, identity, keys, now });
  return { ok: true };
}

/**
 * After a person took a passkey off their account, for which a sign-in is enough and no device signs: when
 * none is left that opens the copy that counts, it is set aside, so that the removed one still brings it back.
 * `removed`: the credentials of all that were taken off. Whether the copy was set aside.
 */
export async function setAsideWithoutPasskey(
  tx: Tx,
  { accountId, removed, now }: { accountId: Uuid; removed: readonly Uint8Array[]; now: Date },
): Promise<boolean> {
  const current = await holdCopy(tx, accountId);
  if (current === null) {
    return false;
  }
  // index: chat_copies_pkey, chat_copy_keys_pkey, chat_passkey_keys_pkey
  const rows = await tx.execute<{ credential: Uint8Array }>(
    sql`select p.credential from chat_copies c join chat_copy_keys k on k.copy_id = c.id
        join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
        where c.id = ${current.id}::uuid`,
    'objects',
  );
  const gone = new Set(removed.map(hexOf));
  if (rows.length === 0 || rows.some(({ credential }) => !gone.has(hexOf(credential)))) {
    return false;
  }
  await setAside(tx, current, now);
  return true;
}

/** One without a piece holds nothing: it goes. */
async function setAside(tx: Tx, { id, bytes }: Current, now: Date): Promise<void> {
  // index: chat_copy_pieces_held
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'gone', copy_id = null, device_id = null
        where copy_id = ${id}::uuid and state = 'held'`,
  );
  // index: chat_copies_pkey
  await tx.execute<never>(
    bytes === 0
      ? sql`delete from chat_copies where id = ${id}::uuid`
      : sql`update chat_copies set state = 'aside', aside_at = ${at(now)} where id = ${id}::uuid`,
  );
}

/**
 * What an entry does to the copy that a restore of the database brings back: nobody gives new keys then. Who
 * is not on the list any more gets none, and the next entry that takes somebody off turns the key.
 */
export async function replayOnCopy(
  tx: Tx,
  { list, isReset, now }: { list: CheckedList; isReset: boolean; now: Date },
): Promise<void> {
  const current = await holdCopy(tx, list.account);
  await movePasskeys(tx, { list, passkey: null, now });
  if (current === null) {
    return;
  }
  if (isReset || losesPasskeys(list)) {
    return setAside(tx, current, now);
  }
  // index: chat_copy_keys_pkey
  await tx.execute<never>(
    sql`delete from chat_copy_keys
        where copy_id = ${current.id}::uuid
          and to_id <> all(${sql.param(idsOf(list))}::uuid[])`,
  );
}

export type PieceIn = { number: number; revision: number; key: number };
/** How a write counts: the front piece, the newest one and new ones are how a copy grows. */
export type Written = { ok: true; added: number; replaced: number; bytes: number };
export type NotWritten = {
  ok: false;
  /** `device_not_active`: the device is on the list no more. */
  code: 'copy_moved' | 'copy_full' | 'device_not_active';
  state: CopyState | null;
};
export type PieceWithData = PieceIn & { data: Uint8Array };

type Stored = { number: number; revision: number; bytes: number };

async function storedOf(
  tx: Tx,
  copyId: Uuid,
  numbers: readonly number[],
): Promise<Map<number, Stored>> {
  // index: chat_copy_pieces_number
  const rows = await tx.execute<Stored>(
    sql`select number, revision, bytes from chat_copy_pieces
        where copy_id = ${copyId}::uuid and state = 'stored'
          and number = any(${sql.param([...numbers])}::int[])`,
    'objects',
  );
  return new Map(rows.map((row) => [row.number, row]));
}

/**
 * Holds the copy for a device that writes to it. Whoever takes a device off holds the copy too, so one that
 * is gone writes nothing after that.
 */
async function holdFor(
  tx: Tx,
  { accountId, deviceId }: { accountId: Uuid; deviceId: Uuid },
): Promise<Current | NotWritten> {
  const current = await holdCopy(tx, accountId);
  // index: chat_devices_pkey
  const [device] = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_devices
        where id = ${deviceId}::uuid and account_id = ${accountId}::uuid and status = 'active'`,
    'objects',
  );
  if (device === undefined) {
    return { ok: false, code: 'device_not_active', state: null };
  }
  return current ?? movedTo(tx, null);
}

async function movedTo(tx: Tx, current: Current | null): Promise<NotWritten> {
  if (current === null) {
    return { ok: false, code: 'copy_moved', state: null };
  }
  const { id, version, highest } = current;
  const stored = await storedOf(tx, id, [0, highest]);
  const revisions = {
    front: stored.get(0)?.revision ?? null,
    highest: highest === 0 ? null : (stored.get(highest)?.revision ?? null),
  };
  return { ok: false, code: 'copy_moved', state: { version, highest, revisions } };
}

/**
 * Whether a piece follows what is there: under the key of now, and one revision on. A number whose piece was
 * taken away is not written again, so that nobody can show an old one in its place. `ahead`: so many numbers
 * after the last one may a new piece have.
 */
const follows = (
  { number, revision, key }: PieceIn,
  { version, highest }: Current,
  before: Stored | undefined,
  ahead = 1,
): boolean =>
  key === version &&
  revision === (before?.revision ?? 0) + 1 &&
  (before !== undefined || number === 0 || (number > highest && number <= highest + ahead));

const kindOf = ({ number }: PieceIn, { highest }: Current): 'added' | 'replaced' =>
  number === 0 || number >= highest ? 'added' : 'replaced';

/**
 * Stores small pieces, all of them or none. The same ones again are a request whose answer was lost: they
 * are taken and counted as nothing. The bytes before them are gone then.
 */
export async function writeCopyPieces(
  tx: Tx,
  input: { accountId: Uuid; deviceId: Uuid; pieces: readonly PieceWithData[]; now: Date },
): Promise<Written | NotWritten> {
  const { now } = input;
  const pieces = [...input.pieces].sort((one, two) => one.number - two.number);
  const current = await holdFor(tx, input);
  if ('ok' in current) {
    return current;
  }
  const numbers = pieces.map(({ number }) => number);
  const stored = await storedOf(tx, current.id, numbers);
  if (await isThereAlready(tx, current.id, pieces)) {
    return { ok: true, added: 0, replaced: 0, bytes: 0 };
  }
  const said: Written = { ok: true, added: 0, replaced: 0, bytes: 0 };
  let { highest, bytes } = current;
  for (const piece of pieces) {
    const before = stored.get(piece.number);
    if (!follows(piece, { ...current, highest }, before)) {
      return movedTo(tx, current);
    }
    said[kindOf(piece, current)] += 1;
    said.bytes += piece.data.length;
    bytes += piece.data.length - (before?.bytes ?? 0);
    highest = Math.max(highest, piece.number);
  }
  if (new Set(numbers).size < numbers.length) {
    return movedTo(tx, current);
  }
  if (highest > COPY_PIECES_MAX || bytes > COPY_BYTES_MAX) {
    return { ok: false, code: 'copy_full', state: null };
  }
  for (const piece of pieces) {
    await putSmall(tx, current.id, piece, now);
  }
  await noteSize(tx, current.id, { highest, bytes, now });
  return said;
}

async function isThereAlready(
  tx: Tx,
  copyId: Uuid,
  pieces: readonly PieceWithData[],
): Promise<boolean> {
  for (const { number, revision, key, data } of pieces) {
    // index: chat_copy_pieces_number
    const [same] = await tx.execute<{ one: number }>(
      sql`select 1 as one from chat_copy_pieces
          where copy_id = ${copyId}::uuid and state = 'stored' and number = ${number}
            and revision = ${revision} and key_version = ${key} and data = ${bytesParam(data)}`,
      'objects',
    );
    if (same === undefined) {
      return false;
    }
  }
  return true;
}

async function putSmall(
  tx: Tx,
  copyId: Uuid,
  { number, revision, key, data }: PieceWithData,
  now: Date,
): Promise<void> {
  await takeAway(tx, copyId, number);
  await tx.execute<never>(
    sql`insert into chat_copy_pieces
          (id, copy_id, number, revision, key_version, state, bytes, data, created_at)
        values (gen_random_uuid(), ${copyId}::uuid, ${number}, ${revision}, ${key}, 'stored',
                ${data.length}, ${bytesParam(data)}, ${at(now)})`,
  );
}

/** The bytes of a small piece go now, the object of a large one with the next clean-up. */
async function takeAway(tx: Tx, copyId: Uuid, number: number): Promise<void> {
  // index: chat_copy_pieces_number, chat_copy_pieces_held
  await tx.execute<never>(
    sql`delete from chat_copy_pieces
        where copy_id = ${copyId}::uuid and number = ${number} and object_key is null`,
  );
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'gone', copy_id = null
        where copy_id = ${copyId}::uuid and number = ${number} and state = 'stored'`,
  );
}

async function noteSize(
  tx: Tx,
  id: Uuid,
  { highest, bytes, now }: { highest: number; bytes: number; now: Date },
): Promise<void> {
  // index: chat_copies_pkey
  await tx.execute<never>(
    sql`update chat_copies set highest = ${highest}, bytes = ${bytes}, updated_at = ${at(now)}
        where id = ${id}::uuid`,
  );
}

/**
 * Holds the place of a large piece for a device that uploads it under `objectKey`. The piece before it counts
 * until `settleCopyPiece`. A device that asks again gets the place again, for another object; two devices may
 * hold the same place, and the first whose piece is settled has it.
 */
export async function holdCopyPiece(
  tx: Tx,
  input: PieceIn & {
    accountId: Uuid;
    deviceId: Uuid;
    bytes: number;
    id: Uuid;
    objectKey: string;
    now: Date;
  },
): Promise<Written | NotWritten> {
  const { deviceId, bytes, id, objectKey, now, number, revision, key } = input;
  const current = await holdFor(tx, input);
  if ('ok' in current) {
    return current;
  }
  const before = (await storedOf(tx, current.id, [number])).get(number);
  // A first copy is many new pieces: some are uploaded beside each other and settled in their order.
  if (number === 0 || !follows(input, current, before, COPY_PIECES_AHEAD)) {
    return movedTo(tx, current);
  }
  if (number > COPY_PIECES_MAX || current.bytes + bytes > COPY_BYTES_MAX) {
    return { ok: false, code: 'copy_full', state: null };
  }
  // index: chat_copy_pieces_held
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'gone', copy_id = null, device_id = null
        where copy_id = ${current.id}::uuid and number = ${number} and device_id = ${deviceId}::uuid
          and state = 'held'`,
  );
  await tx.execute<never>(
    sql`insert into chat_copy_pieces
          (id, copy_id, number, revision, key_version, state, device_id, bytes, object_key, created_at)
        values (${id}::uuid, ${current.id}::uuid, ${number}, ${revision}, ${key}, 'held',
                ${deviceId}::uuid, ${bytes}, ${objectKey}, ${at(now)})`,
  );
  return { ok: true, added: 0, replaced: 0, bytes, [kindOf(input, current)]: 1 };
}

/**
 * Takes pieces away whole, with a front piece that names them no more. It makes the copy smaller, so no limit
 * of a day holds up what somebody deleted: the client writes what is left of them under new numbers later.
 */
export async function removeCopyPieces(
  tx: Tx,
  input: {
    accountId: Uuid;
    deviceId: Uuid;
    numbers: readonly number[];
    front: Omit<PieceWithData, 'number'>;
    now: Date;
  },
): Promise<{ ok: true } | NotWritten> {
  const { now } = input;
  const front: PieceWithData = { ...input.front, number: 0 };
  const current = await holdFor(tx, input);
  if ('ok' in current) {
    return current;
  }
  const numbers = [...new Set(input.numbers)].filter((number) => number > 0);
  const stored = await storedOf(tx, current.id, [0, ...numbers]);
  const oldFront = stored.get(0);
  if (!follows(front, current, oldFront)) {
    // The same again, because its answer was lost.
    const isDone =
      stored.size === (oldFront === undefined ? 0 : 1) &&
      (await isThereAlready(tx, current.id, [front]));
    return isDone ? { ok: true } : movedTo(tx, current);
  }
  let bytes = current.bytes + front.data.length;
  for (const { number, bytes: size } of stored.values()) {
    bytes -= size;
    await takeAway(tx, current.id, number);
  }
  await putSmall(tx, current.id, front, now);
  await noteSize(tx, current.id, { highest: current.highest, bytes, now });
  return { ok: true };
}

type Held = PieceIn & { id: Uuid; bytes: number };
/** Which piece a device has uploaded. */
export type HeldBy = { accountId: Uuid; deviceId: Uuid; number: number; revision: number };

/** Where the object of a held piece lies. The store of objects is asked for it before `settleCopyPiece`. */
export async function readHeldCopyPiece(
  db: Db | Tx,
  { accountId, deviceId, number, revision }: HeldBy,
): Promise<{ objectKey: string; bytes: number } | null> {
  // index: chat_copies_current, chat_copy_pieces_held
  const [row] = await db.execute<{ objectKey: string; bytes: number }>(
    sql`select p.object_key as "objectKey", p.bytes
        from chat_copies c join chat_copy_pieces p on p.copy_id = c.id and p.state = 'held'
        where c.account_id = ${accountId}::uuid and c.state = 'current'
          and p.number = ${number} and p.revision = ${revision}
          and p.device_id = ${deviceId}::uuid`,
    'objects',
  );
  return row ?? null;
}

/**
 * Its object is there: it counts from now on, together with the front piece that names it, or neither does.
 * The same again is taken once more: the answer to the first was lost.
 */
export async function settleCopyPiece(
  tx: Tx,
  input: HeldBy & { front: Omit<PieceWithData, 'number'>; now: Date },
): Promise<Written | NotWritten> {
  const { deviceId, number, revision, now } = input;
  const front: PieceWithData = { ...input.front, number: 0 };
  const current = await holdFor(tx, input);
  if ('ok' in current) {
    return current;
  }
  const stored = await storedOf(tx, current.id, [0, number]);
  const [oldFront, before] = [stored.get(0), stored.get(number)];
  // index: chat_copy_pieces_held
  const [held] = await tx.execute<Held>(
    sql`select id, number, revision, key_version as key, bytes from chat_copy_pieces
        where copy_id = ${current.id}::uuid and number = ${number} and state = 'held'
          and device_id = ${deviceId}::uuid and revision = ${revision}`,
    'objects',
  );
  if (held === undefined) {
    const isDone = before?.revision === revision && (await isThereAlready(tx, current.id, [front]));
    return isDone ? { ok: true, added: 0, replaced: 0, bytes: 0 } : movedTo(tx, current);
  }
  if (!follows(held, current, before) || !follows(front, current, oldFront)) {
    return movedTo(tx, current);
  }
  const bytes =
    current.bytes + held.bytes - (before?.bytes ?? 0) + front.data.length - (oldFront?.bytes ?? 0);
  if (bytes > COPY_BYTES_MAX) {
    return { ok: false, code: 'copy_full', state: null };
  }
  await takeAway(tx, current.id, number);
  // Which device wrote it is not known any more.
  // index: chat_copy_pieces_pkey
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'stored', device_id = null
        where id = ${held.id}::uuid`,
  );
  await putSmall(tx, current.id, front, now);
  await noteSize(tx, current.id, { highest: Math.max(current.highest, number), bytes, now });
  // The large one was counted when its place was held.
  return { ok: true, added: 1, replaced: 0, bytes: front.data.length };
}

/**
 * Who asks: a device on the list, or a session that has just proved a passkey. `isRemoved`: the person took
 * that passkey off their account, so it opens what was set aside and never the copy that counts.
 */
export type CopyReader = { device: Uuid } | { credential: Uint8Array; isRemoved: boolean };
export type StoredCopy = CopyState & {
  id: Uuid;
  identity: Hash;
  /** The key as whoever asks can open it, and for whom it was sealed. */
  sealed: Uint8Array;
  to: Uuid;
  /** The signing key of the passkey, sealed with it. Null for a device, which has its own. */
  signingKey: Uint8Array | null;
  updatedAt: Date;
  /** Set aside, and until when it can be opened. Null for the one that counts. */
  asideUntil: Date | null;
};

/**
 * The copies whoever asks can open: the one that counts, then those set aside, the newest first. One that is
 * set aside is given for the passkey alone.
 */
export async function readCopies(
  db: Db | Tx,
  input: { accountId: Uuid; reader: CopyReader; now: Date },
): Promise<StoredCopy[]> {
  const { accountId, reader, now } = input;
  const isAside = sql`(c.state = 'aside'
    and c.aside_at > ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS}))`;
  const isTheirs =
    'device' in reader
      ? sql`k.to_id = ${reader.device}::uuid and c.state = 'current'`
      : sql`p.credential = ${bytesParam(reader.credential)}
            and ${reader.isRemoved ? isAside : sql`(c.state = 'current' or ${isAside})`}`;
  // index: chat_copies_current, chat_copies_aside, chat_copy_keys_pkey, chat_passkey_keys_pkey,
  // chat_copy_pieces_number
  const rows = await db.execute<
    Omit<StoredCopy, 'identity' | 'revisions' | 'updatedAt' | 'asideUntil'> & {
      identity: Uint8Array;
      front: number | null;
      last: number | null;
      updatedAt: PgInstant;
      asideUntil: PgInstant | null;
    }
  >(
    sql`select c.id, c.identity, c.version, c.highest, k.sealed, k.to_id as "to",
               p.sealed as "signingKey",
               c.updated_at as "updatedAt",
               c.aside_at + make_interval(days => ${COPY_ASIDE_DAYS}) as "asideUntil",
               (select o.revision from chat_copy_pieces o
                where o.copy_id = c.id and o.state = 'stored' and o.number = 0) as front,
               (select o.revision from chat_copy_pieces o
                where o.copy_id = c.id and o.state = 'stored' and o.number = c.highest
                  and o.number > 0) as last
        from chat_copies c join chat_copy_keys k on k.copy_id = c.id
        left join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
        where ${isTheirs} and c.account_id = ${accountId}::uuid
        order by c.aside_at desc nulls first`,
    'objects',
  );
  return rows.map(({ identity, front, last, updatedAt, asideUntil, ...row }) => ({
    ...row,
    identity: hexOf(identity),
    revisions: { front, highest: last },
    updatedAt: toDate(updatedAt),
    asideUntil: asideUntil === null ? null : toDate(asideUntil),
  }));
}

/**
 * The entries of the list a copy was written under, for whoever got it from `readCopies`: after a fresh start
 * the list of before is given out nowhere else.
 */
export async function readListOfCopy(db: Db | Tx, copyId: Uuid): Promise<Uint8Array[]> {
  // index: chat_copies_pkey, chat_device_lists_pkey
  const rows = await db.execute<{ entry: Uint8Array }>(
    sql`select l.entry from chat_copies c
        join chat_device_lists l on l.account_id = c.account_id and l.identity = c.identity
        where c.id = ${copyId}::uuid order by l.number`,
    'objects',
  );
  return rows.map(({ entry }) => entry);
}

export type StoredCopyPiece = PieceIn & { bytes: number } & (
    { data: Uint8Array; objectKey: null } | { data: null; objectKey: string }
  );

/**
 * Pieces of a copy that `readCopies` gave, the newest first: those below `before`, the front one apart. No
 * more than `bytes` of small ones come at once, but always one.
 */
export async function readCopyPieces(
  db: Db | Tx,
  input: { copyId: Uuid; before: number; limit: number; bytes: number },
): Promise<{ pieces: StoredCopyPiece[]; more: boolean }> {
  const { copyId, before, limit, bytes } = input;
  // index: chat_copy_pieces_number
  const rows = await db.execute<StoredCopyPiece & { isMore: boolean }>(
    sql`select number, revision, key, bytes, object_key as "objectKey", data
        from (select number, revision, key_version as key, bytes, object_key, data,
                     sum(octet_length(coalesce(data, ''))) over (order by number desc) as sum,
                     row_number() over (order by number desc) as place
              from (select * from chat_copy_pieces
                    where copy_id = ${copyId}::uuid and state = 'stored'
                      and number > 0 and number < ${before}
                    order by number desc limit ${limit}) newest) p
        where place = 1 or sum <= ${bytes}
        order by number desc`,
    'objects',
  );
  const last = rows.at(-1);
  return { pieces: rows, more: last !== undefined && last.number > 1 };
}

/** One piece: the front one has the number 0. */
export async function readCopyPiece(
  db: Db | Tx,
  { copyId, number }: { copyId: Uuid; number: number },
): Promise<StoredCopyPiece | null> {
  // index: chat_copy_pieces_number
  const [row] = await db.execute<StoredCopyPiece>(
    sql`select number, revision, key_version as key, bytes, object_key as "objectKey", data
        from chat_copy_pieces
        where copy_id = ${copyId}::uuid and state = 'stored' and number = ${number}`,
    'objects',
  );
  return row ?? null;
}

/**
 * Ends copies whose time aside is over and places nobody uploaded to, and gives the objects to delete. A
 * piece without a copy, of a closed account too, is one to delete. Called again until it gives none.
 */
export async function dropCopies(
  tx: Tx,
  { now, limit }: { now: Date; limit: number },
): Promise<string[]> {
  // index: chat_copies_aside
  await tx.execute<never>(
    sql`delete from chat_copies where id in (
          select id from chat_copies
          where state = 'aside' and aside_at <= ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})
          order by aside_at limit ${limit} for update skip locked)`,
  );
  // index: chat_passkey_keys_gone
  await tx.execute<never>(
    sql`delete from chat_passkey_keys where (account_id, identity, key_id) in (
          select account_id, identity, key_id from chat_passkey_keys
          where gone_at <= ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})
          order by gone_at limit ${limit} for update skip locked)`,
  );
  // index: chat_copy_pieces_age
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'gone', copy_id = null, device_id = null
        where id in (
          select id from chat_copy_pieces
          where state = 'held'
            and created_at <= ${at(now)} - make_interval(secs => ${2 * COPY_HOLD_SECONDS})
          order by created_at limit ${limit} for update skip locked)`,
  );
  // index: chat_copy_pieces_gone
  const gone = await tx.execute<{ objectKey: string | null }>(
    sql`delete from chat_copy_pieces where id in (
          select id from chat_copy_pieces where copy_id is null
          order by id limit ${limit} for update skip locked)
        returning object_key as "objectKey"`,
    'objects',
  );
  return gone.flatMap(({ objectKey }) => (objectKey === null ? [] : [objectKey]));
}

/** All devices, and as many passkeys. */
export const COPY_KEYS_MAX = 2 * PROTECTED_LIMITS.devicesPerAccount;
