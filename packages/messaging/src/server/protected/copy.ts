import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { CopyState, Hash, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { timestamptz as at, toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { bytesOfHex, bytesParam, hexOf } from './bytes.ts';
import type { CheckedList, SignatureChecks } from './host.ts';
import { holdIdentity, sealedNow } from './identities.ts';
import type { SealedCheck } from './identities.ts';

// The sealed copy of a person's chats. It has a key of its own, sealed once for each device and each
// passkey on the list, and another one as soon as somebody goes from there. Its pieces are sealed on a
// device. Nothing here can read one, or say more of it than its number, its size and when it came.
//
// Whoever starts over or gives up the last passkey does not lose it at once: it is set aside for some
// weeks, and whoever has the passkey still gets it. So nobody deletes it for good with a sign-in alone.
// Nor does a device on the list by handing in keys that open nothing, for the server cannot see that: the
// keys of a passkey that others have taken the place of stay as long, for that passkey alone.

/** A piece in the row itself. A larger one is an object the device uploads. */
export const COPY_SMALL_BYTES = PROTECTED_BYTES_MAX.copyPiece;
export const COPY_PIECES_PER_WRITE = 4;
/**
 * What the pieces of one write weigh together. A piece goes only with the front that names it, so the largest of
 * both have to fit, with room to spare: a write refused for its size would come again just as large, and
 * nothing more would get into that copy. A client plans with the plain lines, and sealing adds 4 KB to each.
 */
export const COPY_WRITE_BYTES = 160 * 1024;
/** A whole copy. */
export const COPY_PIECES_MAX = 32_768;
export const COPY_BYTES_MAX = 1024 * 1024 * 1024;
/** So long a copy that was set aside can still be opened. */
export const COPY_ASIDE_DAYS = 30;
/** Versions of the key of one copy that come at once, the newest first. */
export const COPY_KEYS_AT_ONCE = 5;
/** As many versions as the core gives a key. */
export const COPY_VERSIONS_MAX = 256;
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
 * less than `version` for a new key, and `version` itself when only a key for the newcomer is added. Null:
 * no key came.
 */
export type CopyIn = { version: number; from: number; keys: readonly CopyKey[] } | null;

export type CopyRefusal =
  /** Another device was faster. */
  | 'copy_moved'
  /** Not a key for everybody on the list, one too many, or one that is not what it is said to be. */
  | 'copy_invalid'
  | 'copy_full';

type Current = {
  id: Uuid;
  version: number;
  keyHash: Hash;
  highest: number;
  bytes: number;
  /** Somebody left who knows its key, and nobody has made another one yet. */
  isDue: boolean;
};
type KeysDo = 'begin' | 'turn' | 'add';
/**
 * Keys that were looked at. `id`: of the copy they are for, which whoever begins one has chosen. `keyHash`: of
 * the public key that all of them name.
 */
type NewKeys = {
  id: Uuid;
  version: number;
  keyHash: Hash;
  keys: readonly CopyKey[];
  /** The newest front piece that whoever made them goes by. */
  front: { revision: number; hash: Hash } | null;
};
export type CopyStep = {
  current: Current | null;
  isAside: boolean;
  keys: ({ do: KeysDo } & NewKeys) | null;
  /** Keys came that do not fit, and the entry is taken without them. */
  isDue: boolean;
};

/** Who goes from the list with an entry: the device itself, or the one whose place is taken. */
export function goesWith({ action, device, by, gone }: CheckedList['newest']): Uuid | null {
  if (action === 'remove' || action === 'recovery_remove') {
    return device;
  }
  return action === 'replace' ? by : gone;
}

/** Whoever takes themselves off may not make the key of those who stay: they would know it. */
const leavesAlone = (newest: CheckedList['newest']): boolean =>
  newest.action !== 'replace' && goesWith(newest) === newest.by;

const hasPasskey = ({ devices }: CheckedList): boolean =>
  devices.some(({ deviceClass }) => deviceClass === 'recovery');
const isByPasskey = ({ devices, newest }: CheckedList): boolean =>
  devices.some(({ device, deviceClass }) => device === newest.by && deviceClass === 'recovery');
/** The last passkey goes: nobody could bring a device back with the copy any more. */
const losesPasskeys = (list: CheckedList): boolean =>
  list.newest.action === 'recovery_remove' && !hasPasskey(list);

/** Holds the copy that counts, after the identity of the account. */
async function holdCopy(tx: Tx, accountId: Uuid): Promise<Current | null> {
  // index: chat_copies_current
  const [row] = await tx.execute<
    Omit<Current, 'bytes' | 'keyHash'> & { bytes: string | number; keyHash: Uint8Array }
  >(
    sql`select id, version, key_hash as "keyHash", highest, bytes, turn_due as "isDue" from chat_copies
        where account_id = ${accountId}::uuid and state = 'current' for no key update`,
    'objects',
  );
  return row === undefined
    ? null
    : { ...row, bytes: Number(row.bytes), keyHash: hexOf(row.keyHash) };
}

const isSound = ({ sealed }: CopyKey): boolean =>
  sealed.length > 0 && sealed.length <= PROTECTED_BYTES_MAX.copyKey;

/** One key for everybody on the list, the passkeys among them, and for nobody else. */
export function isForAll(keys: readonly CopyKey[], devices: readonly Uuid[]): boolean {
  const left = new Set(devices);
  return keys.length === left.size && keys.every((key) => left.delete(key.to) && isSound(key));
}
const idsOf = ({ devices }: CheckedList): Uuid[] => devices.map(({ device }) => device);
/** Those the key can be sealed for. */
const idsWithKey = ({ devices }: CheckedList): Uuid[] =>
  devices.filter(({ hasCopyKey }) => hasCopyKey !== false).map(({ device }) => device);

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

/** The id of a signing key is used once: what is sealed for it is never replaced. */
export async function isKnownPasskey(
  tx: Tx,
  { account, identity, newest }: CheckedList,
): Promise<boolean> {
  if (newest.action !== 'recovery_add') {
    return false;
  }
  // index: chat_passkey_keys_pkey
  const rows = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_passkey_keys
        where account_id = ${account}::uuid and identity = ${bytesParam(bytesOfHex(identity))}
          and key_id = ${newest.device}::uuid`,
    'objects',
  );
  return rows.length > 0;
}

/** Whether the passkey that signed this may still do so: not once it has left the account. */
export async function canPasskeySign(
  tx: Tx,
  { account, identity }: CheckedList,
  keyId: Uuid,
): Promise<boolean> {
  // index: chat_passkey_keys_pkey
  const rows = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_passkey_keys
        where account_id = ${account}::uuid and identity = ${bytesParam(bytesOfHex(identity))}
          and key_id = ${keyId}::uuid and gone_at is null`,
    'objects',
  );
  return rows.length > 0;
}

/** Whether no other copy can begin, with the one there is set aside. */
async function isAsideFull(
  tx: Tx,
  { accountId, current, now }: { accountId: Uuid; current: Current | null; now: Date },
): Promise<boolean> {
  const count = await countAside(tx, accountId, now);
  return count + (current !== null && current.bytes > 0 ? 1 : 0) >= COPIES_ASIDE_MAX;
}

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
 * Whether these keys are what is said of them: a device of the list signed each one, for this version of
 * this very copy, of one public key, and after a front that is there. What is in them only the devices can
 * tell.
 */
async function judgeKeys(
  tx: Tx,
  input: {
    /** Null for the first key of a new copy. */
    current: Current | null;
    version: number;
    keys: readonly CopyKey[];
    check: SealedCheck;
    /** Who has to have signed them, when that is known. */
    by?: Uuid;
  },
): Promise<{ ok: true; new: NewKeys } | { ok: false; code: CopyRefusal | 'list_changed' }> {
  const { current, version, keys, check, by } = input;
  const all = await check.read(keys.map(({ sealed }) => sealed));
  if (all.includes('list_changed')) {
    return { ok: false, code: 'list_changed' };
  }
  const front = current === null ? null : await frontOf(tx, current.id);
  let named: NewKeys['front'] = null;
  let id = current?.id ?? null;
  // Of the version there is already, its hash is known.
  let keyHash = current?.version === version ? current.keyHash : null;
  for (const [n, said] of all.entries()) {
    if (typeof said === 'string' || said.is !== 'key') {
      return { ok: false, code: 'copy_invalid' };
    }
    id ??= said.copy;
    keyHash ??= said.keyHash;
    if (said.copy !== id) {
      return { ok: false, code: current === null ? 'copy_invalid' : 'copy_moved' };
    }
    const isKnown =
      said.front === null ||
      (front !== null &&
        (said.front.revision < front.revision ||
          (said.front.revision === front.revision &&
            said.front.hash === check.hashOf(front.data))));
    const isSaid = said.version === version && said.to === keys[n]?.to && said.keyHash === keyHash;
    if (!isSaid || !isKnown || (by !== undefined && said.by !== by)) {
      return { ok: false, code: 'copy_invalid' };
    }
    named = named === null || (said.front?.revision ?? 0) > named.revision ? said.front : named;
  }
  if (id === null || keyHash === null || (current === null && (await isTaken(tx, id)))) {
    return { ok: false, code: 'copy_invalid' };
  }
  return { ok: true, new: { id, version, keyHash, keys, front: named } };
}

async function frontOf(
  tx: Tx,
  copyId: Uuid,
): Promise<{ revision: number; data: Uint8Array } | null> {
  // index: chat_copy_pieces_number
  const [row] = await tx.execute<{ revision: number; data: Uint8Array }>(
    sql`select revision, data from chat_copy_pieces
        where copy_id = ${copyId}::uuid and state = 'stored' and number = 0`,
    'objects',
  );
  return row ?? null;
}

/** Ids are random, so nobody meets one by chance. */
async function isTaken(tx: Tx, id: Uuid): Promise<boolean> {
  // index: chat_copies_pkey
  const rows = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_copies where id = ${id}::uuid`,
    'objects',
  );
  return rows.length > 0;
}

type Judged = { ok: false; code: CopyRefusal | 'protected_paused' };

/**
 * What an entry does to the copy, before anything of it is stored. `list` is the list with the entry;
 * `isReset`: it begins a new identity. An entry is never held up for want of a key: without one the copy is
 * due for it. Nor is one that takes somebody off, or brings somebody back with a passkey, for keys that do
 * not fit: whoever is to go could see to it that they never do. While recovery is closed no copy begins, but
 * one that is there follows the list all the same.
 */
export async function judgeCopy(
  tx: Tx,
  input: {
    list: CheckedList;
    copy: CopyIn;
    isReset: boolean;
    isOpen: boolean;
    /** Against the list with the entry. */
    check: SealedCheck;
    now: Date;
  },
): Promise<{ ok: true; step: CopyStep } | Judged> {
  const { list, copy, isReset, check } = input;
  const current = await holdCopy(tx, list.account);
  const isAside = current !== null && (isReset || losesPasskeys(list));
  if (copy === null) {
    // Whoever comes without one would never get one: nobody else knows that it is missing.
    const isDue = idsWithKey(list).includes(list.newest.device);
    return { ok: true, step: { current, isAside, keys: null, isDue } };
  }
  const refuse = (judged: Judged): { ok: true; step: CopyStep } | Judged =>
    isReset || goesWith(list.newest) !== null || isByPasskey(list)
      ? { ok: true, step: { current, isAside, keys: null, isDue: true } }
      : judged;
  const does = await whatKeysDo(tx, { ...input, copy, current, isAside });
  if (typeof does !== 'string') {
    return refuse(does);
  }
  const { version, keys } = copy;
  const before = does === 'begin' ? null : current;
  const judged = await judgeKeys(tx, { current: before, version, keys, check });
  if (!judged.ok) {
    // They come with the entry, so they are sealed under the list as it makes it.
    return refuse({
      ok: false,
      code: judged.code === 'list_changed' ? 'copy_invalid' : judged.code,
    });
  }
  return {
    ok: true,
    step: { current, isAside, keys: { do: does, ...judged.new }, isDue: false },
  };
}

async function whatKeysDo(
  tx: Tx,
  input: {
    list: CheckedList;
    copy: NonNullable<CopyIn>;
    current: Current | null;
    isAside: boolean;
    isReset: boolean;
    isOpen: boolean;
    now: Date;
  },
): Promise<KeysDo | Judged> {
  const { list, copy, current, isAside, isReset, isOpen, now } = input;
  const { newest } = list;
  if (!isReset && leavesAlone(newest)) {
    return { ok: false, code: 'copy_invalid' };
  }
  if (current === null || isAside) {
    if (!isOpen) {
      return { ok: false, code: 'protected_paused' };
    }
    if (copy.version !== 1 || copy.from !== 0) {
      return { ok: false, code: 'copy_moved' };
    }
    if (!isForAll(copy.keys, idsWithKey(list))) {
      return { ok: false, code: 'copy_invalid' };
    }
    const isFull = await isAsideFull(tx, { accountId: list.account, current, now });
    return isFull ? { ok: false, code: 'copy_full' } : 'begin';
  }
  if (copy.from !== current.version) {
    return { ok: false, code: 'copy_moved' };
  }
  // The next version is for everybody on the list, the same one for whoever comes.
  const all = idsWithKey(list);
  if (copy.version === current.version + 1) {
    if (copy.version > COPY_VERSIONS_MAX) {
      return { ok: false, code: 'copy_full' };
    }
    return isForAll(copy.keys, all) ? 'turn' : { ok: false, code: 'copy_invalid' };
  }
  const comer = all.filter((one) => one === newest.device);
  return copy.version === current.version && isForAll(copy.keys, comer)
    ? 'add'
    : { ok: false, code: 'copy_invalid' };
}

/** Does it, once the entry is stored. */
export async function carryOutCopy(
  tx: Tx,
  input: { list: CheckedList; step: CopyStep; passkey: PasskeyIn | null; now: Date },
): Promise<void> {
  const { list, step, passkey, now } = input;
  const { current, isAside, keys, isDue } = step;
  if (current !== null && isAside) {
    await setAside(tx, current, now);
  }
  await movePasskeys(tx, { list, passkey, now });
  if (current !== null && !isAside && keys?.do !== 'turn') {
    await takeKeys(tx, { copyId: current.id, stay: idsOf(list), now });
  }
  if (keys === null) {
    if (isDue && current !== null && !isAside) {
      await noteDue(tx, current.id);
    }
    return;
  }
  if (keys.do === 'begin') {
    const { account: accountId, identity } = list;
    await insertCopy(tx, { ...keys, accountId, identity, now });
    return;
  }
  await (keys.do === 'turn' ? turnKey(tx, { ...keys, list, now }) : putKeys(tx, keys));
}

async function turnKey(tx: Tx, input: NewKeys & { list: CheckedList; now: Date }): Promise<void> {
  const { id: copyId, version, keyHash, now } = input;
  await leaveFrontOfGone(tx, input);
  await takeKeys(tx, { copyId, stay: [], now });
  // index: chat_copies_pkey
  await tx.execute<never>(
    sql`update chat_copies set version = ${version}, key_hash = ${bytesParam(bytesOfHex(keyHash))},
                               turn_due = false, updated_at = ${at(now)}
        where id = ${copyId}::uuid`,
  );
  await putKeys(tx, input);
}

/**
 * Ends the keys of all but those who stay. A device's goes at once. A passkey's stays for some weeks, for
 * whoever proves that passkey: nobody but the one who made the new keys knows whether they open anything.
 * Somebody who goes without a new key leaves the copy due for one.
 */
async function takeKeys(
  tx: Tx,
  { copyId, stay, now }: { copyId: Uuid; stay: readonly Uuid[]; now: Date },
): Promise<void> {
  const ended = sql`k.copy_id = ${copyId}::uuid and k.gone_at is null
                    and k.to_id <> all(${sql.param([...stay])}::uuid[])`;
  // index: chat_copy_keys_pkey, chat_passkey_keys_pkey
  const kept = await tx.execute<{ id: Uuid }>(
    sql`update chat_copy_keys k set gone_at = ${at(now)}
        from chat_copies c join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity
        where ${ended} and c.id = k.copy_id and p.key_id = k.to_id returning k.to_id as id`,
    'objects',
  );
  const gone = await tx.execute<{ id: Uuid }>(
    sql`delete from chat_copy_keys k where ${ended} returning k.to_id as id`,
    'objects',
  );
  if (kept.length + gone.length > 0) {
    await noteDue(tx, copyId);
  }
}

async function noteDue(tx: Tx, copyId: Uuid): Promise<void> {
  // index: chat_copies_pkey
  await tx.execute<never>(sql`update chat_copies set turn_due = true where id = ${copyId}::uuid`);
}

/**
 * Whoever went from the list can have written a last front piece that nobody goes by: then the new keys name
 * an older one, and nothing could be written over it. It is kept like any that was replaced, and the newest
 * one that is no later than the named one, or of somebody on the list, stands in its place again.
 */
async function leaveFrontOfGone(
  tx: Tx,
  input: Pick<NewKeys, 'id' | 'front'> & { list: CheckedList; now: Date },
): Promise<void> {
  const { id: copyId, front: named, list, now } = input;
  const there = sql`${sql.param(idsOf(list))}::uuid[]`;
  // index: chat_copy_pieces_number
  const [front] = await tx.execute<{ bytes: number }>(
    sql`select bytes from chat_copy_pieces
        where copy_id = ${copyId}::uuid and state = 'stored' and number = 0
          and device_id <> all(${there}) and revision > ${named?.revision ?? 0}`,
    'objects',
  );
  if (front === undefined) {
    return;
  }
  await keepFront(tx, copyId, now);
  // index: chat_copy_pieces_former
  const [back] = await tx.execute<{ bytes: number }>(
    sql`update chat_copy_pieces set state = 'stored', replaced_at = null
        where id = (
          select id from chat_copy_pieces
          where copy_id = ${copyId}::uuid and state = 'former'
            and (device_id = any(${there}) or revision <= ${named?.revision ?? 0})
          order by key_version desc, revision desc limit 1)
        returning bytes`,
    'objects',
  );
  // index: chat_copies_pkey
  await tx.execute<never>(
    sql`update chat_copies set bytes = bytes - ${front.bytes} + ${back?.bytes ?? 0}
        where id = ${copyId}::uuid`,
  );
}

async function insertCopy(
  tx: Tx,
  input: NewKeys & { accountId: Uuid; identity: Hash; now: Date },
): Promise<void> {
  const { id, version, keyHash, accountId, identity, now } = input;
  await tx.execute<never>(
    sql`insert into chat_copies (id, account_id, identity, version, key_hash, created_at, updated_at)
        values (${id}::uuid, ${accountId}::uuid, ${bytesParam(bytesOfHex(identity))}, ${version},
                ${bytesParam(bytesOfHex(keyHash))}, ${at(now)}, ${at(now)})`,
  );
  await putKeys(tx, input);
}

async function putKeys(
  tx: Tx,
  { id: copyId, version, keys }: Pick<NewKeys, 'id' | 'version' | 'keys'>,
): Promise<void> {
  for (const { to, sealed } of keys) {
    // index: chat_copy_keys_pkey
    await tx.execute<never>(
      sql`insert into chat_copy_keys (copy_id, to_id, version, sealed)
          values (${copyId}::uuid, ${to}::uuid, ${version}, ${bytesParam(sealed)})
          on conflict (copy_id, to_id, version)
          do update set sealed = excluded.sealed, gone_at = null`,
    );
  }
}

/**
 * Keeps the sealed signing keys in step with the list. What was given up, by itself or with a list that was
 * begun anew, stays as long as the keys of the copy that it opens.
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
    await tx.execute<never>(
      sql`update chat_passkey_keys set gone_at = ${at(now)}
          where account_id = ${accountId}::uuid and identity = ${identity}
            and key_id = ${newest.device}::uuid`,
    );
  }
  if (passkey !== null) {
    await tx.execute<never>(
      sql`insert into chat_passkey_keys (account_id, identity, key_id, credential, sealed, created_at)
          values (${accountId}::uuid, ${identity}, ${newest.device}::uuid,
                  ${bytesParam(passkey.credential)}, ${bytesParam(passkey.sealed)}, ${at(now)})
          on conflict do nothing`,
    );
  }
}

/**
 * Keys without an entry, from a device on the list: for a new copy, while there is none or the one there has
 * had all its versions, or for the next version: of one that is due for it, or whose key opens nothing for
 * this device. The caller holds the
 * identity, so the list stands still.
 */
export async function beginCopy(
  tx: Tx,
  input: {
    deviceId: Uuid;
    /** The list of now, and the check against it. */
    list: CheckedList;
    check: SealedCheck;
    version: number;
    from: number;
    keys: readonly CopyKey[];
    now: Date;
  },
): Promise<{ ok: true } | { ok: false; code: CopyRefusal | 'list_changed' | 'device_not_active' }> {
  const { deviceId, list, version, from, keys, check, now } = input;
  const { account: accountId, identity } = list;
  const before = await holdCopy(tx, accountId);
  // The key of a full copy goes no further, so another one begins, and that one is set aside.
  const isFull = before !== null && before.version >= COPY_VERSIONS_MAX;
  const current = isFull ? null : before;
  if (version !== from + 1 || from !== (current?.version ?? 0)) {
    return { ok: false, code: 'copy_moved' };
  }
  if (!list.devices.some(({ device }) => device === deviceId)) {
    return { ok: false, code: 'device_not_active' };
  }
  if (!isForAll(keys, idsWithKey(list))) {
    return { ok: false, code: 'copy_invalid' };
  }
  const judged = await judgeKeys(tx, { current, version, keys, check, by: deviceId });
  if (!judged.ok) {
    return judged;
  }
  if (current !== null) {
    await turnKey(tx, { ...judged.new, list, now });
    return { ok: true };
  }
  if (await isAsideFull(tx, { accountId, current: before, now })) {
    return { ok: false, code: 'copy_full' };
  }
  if (before !== null) {
    await setAside(tx, before, now);
  }
  await insertCopy(tx, { ...judged.new, accountId, identity, now });
  return { ok: true };
}

/**
 * After a passkey left the account in another way than with an entry of the list. Its key
 * is ended here like that of one that went from the list: it opens what is there now for some weeks, and
 * nothing that is written after that, for the copy is due for a new key.
 */
export async function endPasskey(
  tx: Tx,
  { accountId, credential, now }: { accountId: Uuid; credential: Uint8Array; now: Date },
): Promise<void> {
  await holdIdentity(tx, accountId);
  const current = await holdCopy(tx, accountId);
  // It stands on the list still, and brings nobody onto it any more.
  // index: chat_passkey_keys_pkey
  await tx.execute<never>(
    sql`update chat_passkey_keys set gone_at = ${at(now)}
        where account_id = ${accountId}::uuid and credential = ${bytesParam(credential)}
          and gone_at is null`,
  );
  if (current === null) {
    return;
  }
  // index: chat_copy_keys_pkey, chat_copies_pkey, chat_passkey_keys_pkey
  const others = await tx.execute<{ id: Uuid; isIt: boolean }>(
    sql`select k.to_id as id, p.credential is not distinct from ${bytesParam(credential)} as "isIt"
        from chat_copies c join chat_copy_keys k on k.copy_id = c.id and k.gone_at is null
        left join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
        where c.id = ${current.id}::uuid`,
    'objects',
  );
  const stay = others.filter(({ isIt }) => !isIt).map(({ id }) => id);
  await takeKeys(tx, { copyId: current.id, stay, now });
}

/** One without a piece holds nothing, and one without a passkey's key opens for nobody: they go. */
async function setAside(tx: Tx, { id, bytes }: Current, now: Date): Promise<void> {
  // index: chat_copies_pkey, chat_copy_keys_pkey, chat_passkey_keys_pkey
  const [passkey] = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_copies c join chat_copy_keys k on k.copy_id = c.id
        join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
        where c.id = ${id}::uuid limit 1`,
    'objects',
  );
  // index: chat_copy_pieces_held
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'gone', copy_id = null, device_id = null
        where copy_id = ${id}::uuid and state = 'held'`,
  );
  // index: chat_copies_pkey
  await tx.execute<never>(
    bytes === 0 || passkey === undefined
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
  await takeKeys(tx, { copyId: current.id, stay: idsOf(list), now });
}

/**
 * After a restore of the database, once: every copy that counts is as old as the backup, so it is set aside
 * and says so. The devices find none and write another one from what they have. `next`: null after the last.
 */
export async function leaveCopiesBehind(
  tx: Tx,
  { now, after, copies }: { now: Date; after: Uuid | null; copies: number },
): Promise<{ next: Uuid | null; left: number }> {
  // index: chat_copies_pkey
  const rows = await tx.execute<{ id: Uuid; accountId: Uuid }>(
    sql`select id, account_id as "accountId" from chat_copies
        where state = 'current' and (${after}::uuid is null or id > ${after}::uuid)
        order by id limit ${copies}`,
    'objects',
  );
  for (const { accountId } of rows) {
    await holdIdentity(tx, accountId);
    const current = await holdCopy(tx, accountId);
    if (current !== null) {
      await setAside(tx, current, now);
    }
  }
  return { next: rows.length < copies ? null : (rows.at(-1)?.id ?? null), left: rows.length };
}

export type PieceIn = { number: number; revision: number; key: number };
/** How a write counts: the front piece, the newest one and new ones are how a copy grows. */
export type Written = { ok: true; added: number; replaced: number; bytes: number };
export type NotWritten = {
  ok: false;
  /** `copy_missing`: a new key has to come first. `device_not_active`: the device is on the list no more. */
  /**
   * `copy_invalid`: it is not signed by this device, or says something else than the request does.
   * `list_changed`: it was sealed before the list went on.
   */
  code:
    | 'copy_moved'
    | 'copy_missing'
    | 'copy_full'
    | 'copy_invalid'
    | 'list_changed'
    | 'device_not_active';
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
  if (current?.isDue === true) {
    return { ...(await movedTo(tx, current)), code: 'copy_missing' };
  }
  return current ?? movedTo(tx, null);
}

/** The checks and who writes. */
type WrittenBy = { checks: SignatureChecks; accountId: Uuid; deviceId: Uuid; now: Date };
type Writing = { current: Current; check: SealedCheck };

/** As `holdFor`, with the identity held before it: what is written is checked against the list of now. */
async function holdToWrite(tx: Tx, input: WrittenBy): Promise<Writing | NotWritten> {
  const identity = await holdIdentity(tx, input.accountId);
  const current = await holdFor(tx, input);
  if ('ok' in current) {
    return current;
  }
  if (identity === null) {
    return { ok: false, code: 'device_not_active', state: null };
  }
  return { current, check: sealedNow(tx, { ...input, current: identity }) };
}

/** Whether this device sealed these pieces for the copy as they say, under the list of now. */
async function judgePieces(
  tx: Tx,
  { current, check }: Writing,
  { deviceId, pieces }: { deviceId: Uuid; pieces: readonly PieceWithData[] },
): Promise<NotWritten | null> {
  const all = await check.read(pieces.map(({ data }) => data));
  for (const [n, said] of all.entries()) {
    const piece = pieces[n];
    if (typeof said === 'string') {
      const code = said === 'invalid' ? 'copy_invalid' : said;
      return { ok: false, code, state: null };
    }
    if (said.copy !== current.id) {
      return movedTo(tx, current);
    }
    const isSaid =
      said.is === 'piece' &&
      said.by === deviceId &&
      said.version === piece?.key &&
      said.number === piece.number &&
      said.revision === piece.revision;
    if (!isSaid) {
      return { ok: false, code: 'copy_invalid', state: null };
    }
  }
  return null;
}

async function movedTo(tx: Tx, current: Current | null): Promise<NotWritten> {
  if (current === null) {
    return { ok: false, code: 'copy_moved', state: null };
  }
  const { id, version, highest, isDue } = current;
  const stored = await storedOf(tx, id, [0, highest]);
  const revisions = {
    front: stored.get(0)?.revision ?? null,
    highest: highest === 0 ? null : (stored.get(highest)?.revision ?? null),
  };
  return { ok: false, code: 'copy_moved', state: { version, highest, isDue, revisions } };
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
  input: WrittenBy & { pieces: readonly PieceWithData[] },
): Promise<Written | NotWritten> {
  const { now } = input;
  const pieces = [...input.pieces].sort((one, two) => one.number - two.number);
  if (pieces[0]?.number !== 0) {
    // Without its front nobody finds a piece again once the device that wrote it is lost.
    return { ok: false, code: 'copy_invalid', state: null };
  }
  const writing = await holdToWrite(tx, input);
  if ('ok' in writing) {
    return writing;
  }
  const { current } = writing;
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
  const wrong = await judgePieces(tx, writing, { ...input, pieces });
  if (wrong !== null) {
    return wrong;
  }
  for (const piece of pieces) {
    await putSmall(tx, { ...input, copyId: current.id }, piece);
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
  { copyId, deviceId, now }: { copyId: Uuid; deviceId: Uuid; now: Date },
  { number, revision, key, data }: PieceWithData,
): Promise<void> {
  if (number === 0) {
    await keepFront(tx, copyId, now);
    // index: chat_copy_pieces_former
    await tx.execute<never>(
      sql`delete from chat_copy_pieces
          where copy_id = ${copyId}::uuid and state = 'former' and key_version = ${key}
            and device_id = ${deviceId}::uuid`,
    );
  }
  await takeAway(tx, copyId, number);
  await tx.execute<never>(
    sql`insert into chat_copy_pieces
          (id, copy_id, number, revision, key_version, state, device_id, bytes, data, created_at)
        values (gen_random_uuid(), ${copyId}::uuid, ${number}, ${revision}, ${key}, 'stored',
                ${number === 0 ? deviceId : null}::uuid, ${data.length}, ${bytesParam(data)},
                ${at(now)})`,
  );
}

/**
 * The last front of each device under a key stays as long as that key: it says which pieces there were. So
 * none takes away the one of another, which may be the only one that is true. One of the same device under
 * the same key is not kept.
 */
async function keepFront(tx: Tx, copyId: Uuid, now: Date): Promise<void> {
  // index: chat_copy_pieces_former, chat_copy_pieces_number
  await tx.execute<never>(
    sql`delete from chat_copy_pieces f using chat_copy_pieces s
        where s.copy_id = ${copyId}::uuid and s.state = 'stored' and s.number = 0
          and f.copy_id = s.copy_id and f.state = 'former' and f.key_version = s.key_version
          and f.device_id = s.device_id`,
  );
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'former', replaced_at = ${at(now)}
        where copy_id = ${copyId}::uuid and state = 'stored' and number = 0`,
  );
}

/** The bytes of a small piece go now, the object of a large one with the next clean-up. */
async function takeAway(tx: Tx, copyId: Uuid, number: number): Promise<void> {
  // index: chat_copy_pieces_number, chat_copy_pieces_held
  await tx.execute<never>(
    sql`delete from chat_copy_pieces
        where copy_id = ${copyId}::uuid and number = ${number} and object_key is null
          and state = 'stored'`,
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
  input: WrittenBy & { numbers: readonly number[]; front: Omit<PieceWithData, 'number'> },
): Promise<{ ok: true } | NotWritten> {
  const { now } = input;
  const front: PieceWithData = { ...input.front, number: 0 };
  const writing = await holdToWrite(tx, input);
  if ('ok' in writing) {
    return writing;
  }
  const { current } = writing;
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
  const wrong = await judgePieces(tx, writing, { ...input, pieces: [front] });
  if (wrong !== null) {
    return wrong;
  }
  let bytes = current.bytes + front.data.length;
  for (const { number, bytes: size } of stored.values()) {
    bytes -= size;
    // `putSmall` sees to the front of before.
    if (number > 0) {
      await takeAway(tx, current.id, number);
    }
  }
  await putSmall(tx, { ...input, copyId: current.id }, front);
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
  input: HeldBy &
    WrittenBy & {
      /** What the object holds. Nothing of it is kept here. */
      data: Uint8Array;
      front: Omit<PieceWithData, 'number'>;
    },
): Promise<Written | NotWritten> {
  const { deviceId, number, revision, data, now } = input;
  const front: PieceWithData = { ...input.front, number: 0 };
  const writing = await holdToWrite(tx, input);
  if ('ok' in writing) {
    return writing;
  }
  const { current } = writing;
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
  if (data.length !== held.bytes) {
    return { ok: false, code: 'copy_invalid', state: null };
  }
  const wrong = await judgePieces(tx, writing, { deviceId, pieces: [{ ...held, data }, front] });
  if (wrong !== null) {
    return wrong;
  }
  await takeAway(tx, current.id, number);
  // Which device wrote it is not known any more.
  // index: chat_copy_pieces_pkey
  await tx.execute<never>(
    sql`update chat_copy_pieces set state = 'stored', device_id = null
        where id = ${held.id}::uuid`,
  );
  await putSmall(tx, { ...input, copyId: current.id }, front);
  await noteSize(tx, current.id, { highest: Math.max(current.highest, number), bytes, now });
  // The large one was counted when its place was held.
  return { ok: true, added: 1, replaced: 0, bytes: front.data.length };
}

/**
 * Who asks: a device on the list, or a session that has just proved a passkey. `isRemoved`: the person took
 * that passkey off their account, so it opens what was set aside and never the copy that counts.
 */
export type CopyReader = { device: Uuid } | { credential: Uint8Array; isRemoved: boolean };
/** The key of one version, as whoever asks can open it, and for whom it was sealed. */
export type StoredCopyKey = {
  version: number;
  to: Uuid;
  sealed: Uint8Array;
  /** Its passkey went, and until when it is given. Null while that one is on the list. */
  until: Date | null;
};
export type StoredCopy = CopyState & {
  id: Uuid;
  identity: Hash;
  /**
   * The newest first, those of `COPY_KEYS_AT_ONCE` versions; `readKeysOfCopy` gives the others. Nobody but a
   * device can tell which of them were made for nobody, so whoever comes back asks for all.
   */
  keys: StoredCopyKey[];
  moreKeys: boolean;
  updatedAt: Date;
  /** Set aside, and until when it can be opened. Null for the one that counts. */
  asideUntil: Date | null;
};

/**
 * The keys whoever asks may have: `c` the copy, `k` the key, `p` the passkey it was sealed to. A device gets
 * the key of now. A passkey also gets those of before, as long as it is on the list and some weeks more, and
 * those of a copy that was set aside. One that went gets none that came after that while the copy counts,
 * though it may be sealed to it.
 */
function isTheirs(reader: CopyReader, now: Date): SQL {
  if ('device' in reader) {
    return sql`(k.to_id = ${reader.device}::uuid and k.gone_at is null and c.state = 'current')`;
  }
  const since = sql`${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})`;
  return sql`(p.credential = ${bytesParam(reader.credential)}
    and (c.state = 'current' or c.aside_at > ${since})
    and case when k.gone_at is null then c.state = 'aside' or ${!reader.isRemoved}::boolean
             else p.gone_at is null
               or (p.gone_at > ${since} and (k.gone_at <= p.gone_at or c.state = 'aside')) end)`;
}

/** Whether somebody still has the key of this front piece of before. A device has none but that of now. */
const hasKey = (piece: SQL): SQL =>
  // index: chat_copy_keys_pkey
  sql`exists (select 1 from chat_copy_keys k
              where k.copy_id = ${piece}.copy_id and k.version = ${piece}.key_version)`;

type KeyRow = Omit<StoredCopyKey, 'until'> & { until: PgInstant | null };
const keyOf = ({ version, to, sealed, until }: KeyRow): StoredCopyKey => ({
  ...{ version, to, sealed },
  until: until === null ? null : toDate(until),
});

/**
 * The copies whoever asks can open: the one that counts, then those set aside, the newest first. One that is
 * set aside is given for the passkey alone.
 */
export async function readCopies(
  db: Db | Tx,
  input: { accountId: Uuid; reader: CopyReader; now: Date },
): Promise<StoredCopy[]> {
  const { accountId, reader, now } = input;
  // index: chat_copies_current, chat_copies_aside, chat_copy_keys_pkey, chat_passkey_keys_pkey,
  // chat_copy_pieces_number
  const rows = await db.execute<
    Omit<
      StoredCopy,
      'identity' | 'revisions' | 'updatedAt' | 'asideUntil' | 'keys' | 'moreKeys'
    > & {
      identity: Uint8Array;
      front: number | null;
      last: number | null;
      updatedAt: PgInstant;
      asideUntil: PgInstant | null;
    }
  >(
    sql`select c.id, c.identity, c.version, c.highest, c.turn_due as "isDue",
               c.updated_at as "updatedAt",
               c.aside_at + make_interval(days => ${COPY_ASIDE_DAYS}) as "asideUntil",
               (select o.revision from chat_copy_pieces o
                where o.copy_id = c.id and o.state = 'stored' and o.number = 0) as front,
               (select o.revision from chat_copy_pieces o
                where o.copy_id = c.id and o.state = 'stored' and o.number = c.highest
                  and o.number > 0) as last
        from chat_copies c
        where c.account_id = ${accountId}::uuid
          and exists (
            select 1 from chat_copy_keys k left join chat_passkey_keys p
              on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
            where k.copy_id = c.id and ${isTheirs(reader, now)})
        order by c.aside_at desc nulls first`,
    'objects',
  );
  const copies: StoredCopy[] = [];
  for (const { identity, front, last, updatedAt, asideUntil, ...row } of rows) {
    const { keys, more } = await readKeysOfCopy(db, { ...input, copyId: row.id, before: null });
    copies.push({
      ...row,
      identity: hexOf(identity),
      keys,
      moreKeys: more,
      revisions: { front, highest: last },
      updatedAt: toDate(updatedAt),
      asideUntil: asideUntil === null ? null : toDate(asideUntil),
    });
  }
  return copies;
}

/** The keys of one copy that whoever asks may have, those below the version `before`, the newest first. */
export async function readKeysOfCopy(
  db: Db | Tx,
  input: { accountId: Uuid; reader: CopyReader; copyId: Uuid; before: number | null; now: Date },
): Promise<{ keys: StoredCopyKey[]; more: boolean }> {
  const { accountId, reader, copyId, before, now } = input;
  // index: chat_copies_pkey, chat_copy_keys_pkey, chat_passkey_keys_pkey
  const rows = await db.execute<KeyRow & { place: number }>(
    sql`select version, "to", sealed, until, place from (
        select k.version, k.to_id as "to", k.sealed,
               case when k.gone_at is not null
                 then p.gone_at + make_interval(days => ${COPY_ASIDE_DAYS}) end as until,
               dense_rank() over (order by k.version desc)::int as place
        from chat_copies c join chat_copy_keys k on k.copy_id = c.id
        left join chat_passkey_keys p
          on p.account_id = c.account_id and p.identity = c.identity and p.key_id = k.to_id
        where c.id = ${copyId}::uuid and c.account_id = ${accountId}::uuid
          and ${isTheirs(reader, now)} and (${before}::int is null or k.version < ${before}::int)) all_keys
        where place <= ${COPY_KEYS_AT_ONCE + 1} order by version desc, "to"`,
    'objects',
  );
  // One passkey can have two keys of one version: they come together.
  const first = rows.filter(({ place }) => place <= COPY_KEYS_AT_ONCE);
  return { keys: first.map(keyOf), more: rows.length > first.length };
}

export type StoredSigningKey = { id: Uuid; sealed: Uint8Array; until: Date | null };

/**
 * What signs for a passkey on the lists of its account, sealed with it, those of the list of now first. It is
 * given also where there is no copy: it is what brings a device back. A device of the list can put a second
 * one there for the same passkey, so all come, and the one that opens counts.
 */
export async function readSigningKeys(
  db: Db | Tx,
  { accountId, credential, now }: { accountId: Uuid; credential: Uint8Array; now: Date },
): Promise<StoredSigningKey[]> {
  // index: chat_passkey_keys_pkey
  const rows = await db.execute<Omit<StoredSigningKey, 'until'> & { until: PgInstant | null }>(
    sql`select key_id as id, sealed, gone_at + make_interval(days => ${COPY_ASIDE_DAYS}) as until
        from chat_passkey_keys
        where account_id = ${accountId}::uuid and credential = ${bytesParam(credential)}
          and (gone_at is null
            or gone_at > ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS}))
        order by gone_at desc nulls first, created_at, key_id`,
    'objects',
  );
  return rows.map(({ until, ...key }) => ({
    ...key,
    until: until === null ? null : toDate(until),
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
 * more than `bytes` of small ones come at once, but always one. `upTo`: the newest version of the key that
 * whoever asks was given; what was sealed after that is not for them.
 */
export async function readCopyPieces(
  db: Db | Tx,
  input: { copyId: Uuid; upTo: number; before: number; limit: number; bytes: number },
): Promise<{ pieces: StoredCopyPiece[]; more: boolean }> {
  const { copyId, upTo, before, limit, bytes } = input;
  // index: chat_copy_pieces_number
  const rows = await db.execute<StoredCopyPiece & { isMore: boolean }>(
    sql`select number, revision, key, bytes, object_key as "objectKey", data
        from (select number, revision, key_version as key, bytes, object_key, data,
                     sum(octet_length(coalesce(data, ''))) over (order by number desc) as sum,
                     row_number() over (order by number desc) as place
              from (select * from chat_copy_pieces
                    where copy_id = ${copyId}::uuid and state = 'stored'
                      and number > 0 and number < ${before} and key_version <= ${upTo}
                    order by number desc limit ${limit}) newest) p
        where place = 1 or sum <= ${bytes}
        order by number desc`,
    'objects',
  );
  const last = rows.at(-1);
  return { pieces: rows, more: last !== undefined && last.number > 1 };
}

/**
 * The front pieces whoever asks can open: first the one that counts, if it is sealed with a key they have.
 * Then the last one of each device under each key, the newest key first, those below the version `before`.
 * No more than `bytes` come at once, but always those of one key. `upTo`: as for `readCopyPieces`.
 */
export async function readCopyFronts(
  db: Db | Tx,
  input: { copyId: Uuid; upTo: number; before: number | null; bytes: number; now: Date },
): Promise<{ fronts: StoredCopyPiece[]; more: boolean }> {
  const { copyId, upTo, before, bytes, now } = input;
  // index: chat_copy_pieces_number, chat_copy_pieces_former
  const rows = await db.execute<StoredCopyPiece & { left: number }>(
    sql`select number, revision, key, bytes, object_key as "objectKey", data, "left"
        from (select *, sum(bytes) over (order by place) as sum, max(place) over () - place as "left"
              from (select number, revision, key_version as key, bytes, object_key, data, state,
                           (case when state = 'stored' then 0
                                 else dense_rank() over (order by state = 'stored', key_version desc)
                            end)::int as place
                    from chat_copy_pieces
                    where copy_id = ${copyId}::uuid and number = 0 and key_version <= ${upTo}
                      and ((state = 'stored' and ${before}::int is null) or (state = 'former'
                        and (${before}::int is null or key_version < ${before}::int)
                        and (replaced_at > ${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})
                          or ${hasKey(sql`chat_copy_pieces`)})))) p
             ) q
        where place <= 1 or sum <= ${bytes}
        order by place, revision desc`,
    'objects',
  );
  return {
    fronts: rows,
    more: (rows.at(-1)?.left ?? 0) > 0,
  };
}

/**
 * Ends copies whose time aside is over and places nobody uploaded to, and gives the objects to delete. A
 * piece without a copy, of a closed account too, is one to delete. Called again until it finds no `rows`.
 */
export async function dropCopies(
  tx: Tx,
  { now, limit }: { now: Date; limit: number },
): Promise<{ rows: number; objectKeys: string[] }> {
  const over = sql`${at(now)} - make_interval(days => ${COPY_ASIDE_DAYS})`;
  const rows = async (what: SQL): Promise<number> =>
    (await tx.execute<{ one: number }>(sql`${what} returning 1 as one`, 'objects')).length;
  // index: chat_copies_aside_at
  const copies = await rows(
    sql`delete from chat_copies where id in (
          select id from chat_copies where state = 'aside' and aside_at <= ${over}
          order by aside_at limit ${limit} for update skip locked)`,
  );
  // The keys of before go with the passkey they were sealed to.
  // index: chat_passkey_keys_gone, chat_copies_current, chat_copies_aside, chat_copy_keys_pkey
  const passkeys = await rows(
    sql`with over as (
          select account_id, identity, key_id from chat_passkey_keys where gone_at <= ${over}
          order by gone_at limit ${limit} for update skip locked
        ), keys as (
          delete from chat_copy_keys k using over o, chat_copies c
          where c.account_id = o.account_id and c.identity = o.identity
            and c.state in ('current', 'aside')
            and k.copy_id = c.id and k.to_id = o.key_id and k.gone_at is not null
        )
        delete from chat_passkey_keys p using over o
        where p.account_id = o.account_id and p.identity = o.identity and p.key_id = o.key_id`,
  );
  // index: chat_copy_pieces_replaced
  const fronts = await rows(
    sql`delete from chat_copy_pieces where id in (
          select id from chat_copy_pieces f where state = 'former' and replaced_at <= ${over}
            and not ${hasKey(sql`f`)}
          order by replaced_at limit ${limit} for update skip locked)`,
  );
  // index: chat_copy_pieces_age
  const held = await rows(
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
  return {
    rows: copies + passkeys + fronts + held + gone.length,
    objectKeys: gone.flatMap(({ objectKey }) => (objectKey === null ? [] : [objectKey])),
  };
}

/** All devices, and as many passkeys. */
export const COPY_KEYS_MAX = 2 * PROTECTED_LIMITS.devicesPerAccount;
