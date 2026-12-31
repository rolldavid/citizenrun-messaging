import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { z } from 'zod';
import { PROTECTED_BYTES_MAX } from '../../protected/types.ts';
import type { DeviceClass, Hash, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { timestamptz as at, toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { bytesOfHex, bytesParam, hexOf, secondsOf } from './bytes.ts';
import {
  beginCopy,
  canPasskeySign,
  carryOutCopy,
  goesWith,
  isKnownPasskey,
  isRightPasskey,
  judgeCopy,
  replayOnCopy,
} from './copy.ts';
import type { CopyIn, CopyKey, CopyRefusal, PasskeyIn } from './copy.ts';
import type { CheckedList, ProtectedHost } from './host.ts';
import {
  holdIdentity,
  readEntries,
  RETURN_SECONDS,
  sealedUnder,
  waitAfterReturn,
} from './identities.ts';
import type { Identity } from './identities.ts';
import { holdQueuesOf, noteAccountMoved } from './queues.ts';

// The devices of an account and its signed list. The server puts nobody on a list: it stores the next
// entry when a device of the list, or the recovery key, signed it, and does what the entry says to the
// devices, their sessions and their packages in the same transaction. Of two entries with one number
// the first counts. The row of the current identity is held through every change of a list.

/** So fresh has a sign-in to be that begins a new identity. */
const SIGN_IN_SECONDS = 600;

export type EntryRefusal =
  | CopyRefusal
  /** The list went on, or began, since this entry was made. */
  | 'list_changed'
  /** It is not signed as it has to be, or says something it may not. */
  | 'list_invalid'
  /** This identity has as many entries as it may have: devices can only be taken off now. */
  | 'list_full'
  /** It is from more than a day ahead: the clock of the device that signed it is wrong. */
  | 'list_ahead'
  /** Recovery is closed. */
  | 'protected_paused'
  /** It is signed by a device that this session does not belong to. */
  | 'device_not_active'
  /** A passkey goes only with the touch of one that is on the list. */
  | 'passkey_touch_required';
/**
 * Somebody came back with a passkey a moment ago, and it is not this device. It is no fault: the same goes
 * through after that time, and at once with the touch of a passkey.
 */
export type WaitAfterReturn = { ok: false; code: 'wait_after_return'; seconds: number };
export type EntryResult =
  { ok: true; number: number } | { ok: false; code: EntryRefusal } | WaitAfterReturn;

/** An entry as the log beside the backups has it. */
export type LostEntry = {
  accountId: Uuid;
  identity: Hash;
  number: number;
  entry: Uint8Array;
  /** When it was stored first. */
  at: Date;
};
/** `gap`: one before it is missing, and may still come. `refused`: it does not fit what is there. */
export type Replayed = 'applied' | 'unchanged' | 'gap' | 'refused' | 'account_missing';

/**
 * What of a list goes into the answers of others. A signature says who made a list, not that it makes
 * sense: an id that no answer can carry would fail every answer it stands in, for everybody who asks.
 */
const SayableListSchema = z.object({
  identity: z.string().regex(/^[0-9a-f]{96}$/),
  number: z.int32().min(1),
  hash: z.string().regex(/^[0-9a-f]{96}$/),
  newest: z.object({ device: z.uuid(), by: z.uuid(), gone: z.uuid().nullable() }),
  devices: z.array(z.object({ device: z.uuid() })),
});

export function deviceLists(
  host: Pick<ProtectedHost, 'checks' | 'emit' | 'endSessions' | 'isOpen'>,
) {
  /** What the checks say of this list, which has `number` entries. */
  function checked(
    accountId: string,
    number: number,
    check: () => CheckedList,
  ): CheckedList | 'list_invalid' | 'list_full' | 'list_ahead' | 'state_old' {
    try {
      const list = check();
      const isRight =
        list.account === accountId &&
        list.number === number &&
        SayableListSchema.safeParse(list).success;
      return isRight ? list : 'list_invalid';
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : null;
      const isSaid = code === 'list_full' || code === 'list_ahead' || code === 'state_old';
      return isSaid ? code : 'list_invalid';
    }
  }

  /**
   * The list with one more entry. Only that one is checked where the check of the one before has left what
   * it needs; else all are read, once.
   */
  async function checkedWith(
    tx: Tx,
    accountId: string,
    current: Identity | null,
    entry: Uint8Array,
    now: Date,
  ): Promise<CheckedList | 'list_invalid' | 'list_full' | 'list_ahead'> {
    if (entry.length > PROTECTED_BYTES_MAX.listEntry) {
      return 'list_invalid';
    }
    const number = (current?.listNumber ?? 0) + 1;
    const seconds = Math.floor(now.getTime() / 1_000);
    if (current !== null && current.listState !== null) {
      const { identity, listNumber, listHash, listState } = current;
      const head = { identity: hexOf(identity), number: listNumber, hash: hexOf(listHash) };
      const next = checked(accountId, number, () =>
        host.checks.checkNext(accountId, head, listState, [entry], seconds),
      );
      if (next !== 'state_old') {
        return next;
      }
    }
    const before = current === null ? [] : await readEntries(tx, accountId, current.identity);
    const list = checked(accountId, number, () =>
      host.checks.checkList(accountId, [...before, entry], seconds),
    );
    return list === 'state_old' ? 'list_invalid' : list;
  }

  async function isRecoveryOpen(tx: Tx): Promise<boolean> {
    const [row] = await tx.execute<{ open: boolean }>(
      sql`select ${host.isOpen('protected_recovery_open')} as open`,
      'objects',
    );
    return row?.open === true;
  }

  /** Makes the first list of an identity the current one. False when another one was first. */
  async function insertIdentity(tx: Tx, list: CheckedList, now: Date): Promise<boolean> {
    // index: chat_identities_pkey, chat_identities_current
    const made = await tx.execute<never>(
      sql`insert into chat_identities
            (account_id, identity, state, created_at, list_number, list_hash, list_state,
             has_recovery_key)
          values (${list.account}::uuid, ${hex(list.identity)}, 'current', ${at(now)},
                  ${list.number}, ${hex(list.hash)}, ${bytesParam(list.state)},
                  ${hasRecoveryKeyOn(list)})
          on conflict do nothing`,
    );
    return made.rowCount === 1;
  }

  async function insertEntry(
    tx: Tx,
    list: CheckedList,
    entry: Uint8Array,
    now: Date,
  ): Promise<void> {
    await tx.execute<never>(
      sql`insert into chat_device_lists (account_id, identity, number, hash, entry, created_at)
          values (${list.account}::uuid, ${hex(list.identity)}, ${list.number},
                  ${hex(list.hash)}, ${bytesParam(entry)}, ${at(now)})`,
    );
  }

  /** Takes these devices away with everything that is kept for them. `keep`: a session that goes on. */
  async function removeDevices(
    tx: Tx,
    input: {
      accountId: string;
      which: SQL;
      keep: string | null;
      now: Date;
      /** After a restore: which sessions have ended is not said by the list. */
      leavesSessions?: boolean;
    },
  ): Promise<void> {
    const { accountId, which, keep, now, leavesSessions = false } = input;
    // index: chat_devices_pkey, chat_devices_account
    const gone = await tx.execute<{ id: string; sessionId: string | null }>(
      sql`select id, session_id as "sessionId" from chat_devices
          where status = 'active' and ${which} order by id for no key update`,
      'objects',
    );
    if (gone.length === 0) {
      return;
    }
    // Whoever writes into a chat holds it before the places of devices in it.
    await holdQueuesOf(tx, accountId);
    const ids = sql`${sql.param(gone.map(({ id }) => id))}::uuid[]`;
    await tx.execute<never>(
      sql`update chat_devices
          set status = 'removed', removed_at = ${at(now)}, session_id = null
          where id = any(${ids})`,
    );
    // index: chat_key_packages_next
    await tx.execute<never>(sql`delete from chat_key_packages where device_id = any(${ids})`);
    // In a chat it stays until a change took its keys out; what it could still fetch goes now.
    // index: chat_welcomes_device, chat_cursors_device
    await tx.execute<never>(sql`delete from chat_welcomes where device_id = any(${ids})`);
    await tx.execute<never>(
      sql`delete from chat_cursors where device_id = any(${ids}) and status = 'out'`,
    );
    const sessions = gone.flatMap(({ sessionId }) =>
      sessionId === null || sessionId === keep ? [] : [sessionId],
    );
    if (sessions.length > 0 && !leavesSessions) {
      // index: chat_device_proofs_pkey, chat_pairings_session
      const ended = sql`${sql.param(sessions)}::uuid[]`;
      await tx.execute<never>(sql`delete from chat_device_proofs where session_id = any(${ended})`);
      await tx.execute<never>(sql`delete from chat_pairings where session_id = any(${ended})`);
      await host.endSessions(tx, sessions);
    }
  }

  /** The new device of an entry, with its session if that is known. False when its id is somebody's already. */
  async function insertDevice(
    tx: Tx,
    input: {
      accountId: string;
      newest: CheckedList['newest'];
      sessionId: string | null;
      now: Date;
    },
  ): Promise<boolean> {
    const { accountId, newest, sessionId, now } = input;
    if (sessionId !== null) {
      // index: chat_devices_session
      await tx.execute<never>(
        sql`update chat_devices set session_id = null where session_id = ${sessionId}::uuid`,
      );
    }
    // index: chat_devices_pkey
    const made = await tx.execute<never>(
      sql`insert into chat_devices
            (id, account_id, device_class, signature_key, session_id, last_seen_on, created_at)
          values (${newest.device}::uuid, ${accountId}::uuid, ${newest.deviceClass},
                  ${hex(newest.signatureKey)}, ${sessionId}::uuid,
                  ${now.toISOString().slice(0, 10)}::date, ${at(now)})
          on conflict do nothing`,
    );
    return made.rowCount === 1;
  }

  /** Puts a list of a new identity in the place of the old one. Every device of the account goes. */
  async function startAnew(
    tx: Tx,
    input: {
      list: CheckedList;
      entry: Uint8Array;
      sessionId: string | null;
      now: Date;
      leavesSessions?: boolean;
    },
  ): Promise<boolean> {
    const { list, entry, sessionId, now, leavesSessions = false } = input;
    const accountId = list.account;
    // index: chat_identities_current
    const [before] = await tx.execute<{ returned: PgInstant | null }>(
      sql`update chat_identities set state = 'replaced'
          where account_id = ${accountId}::uuid and state = 'current'
          returning returned_at as returned`,
      'objects',
    );
    if (!(await insertIdentity(tx, list, now))) {
      return false;
    }
    const since = before?.returned ?? null;
    const returned = since === null ? null : toDate(since);
    if (returned !== null && now.getTime() - returned.getTime() < RETURN_SECONDS * 1000) {
      // In that hour only whoever came back begins anew, and the rest of it goes on for the new list.
      // index: chat_identities_pkey
      await tx.execute<never>(
        sql`update chat_identities
            set returned_id = ${list.newest.device}::uuid, returned_at = ${at(returned)}
            where account_id = ${accountId}::uuid and identity = ${hex(list.identity)}`,
      );
    }
    await insertEntry(tx, list, entry, now);
    await removeDevices(tx, {
      accountId,
      which: sql`account_id = ${accountId}::uuid`,
      keep: sessionId,
      now,
      leavesSessions,
    });
    if (!(await insertDevice(tx, { accountId, newest: list.newest, sessionId, now }))) {
      throw new DeviceIdTakenError();
    }
    return true;
  }

  /**
   * Stores a checked entry and does what it says to the devices. `comer`: the session of the device it
   * brings; `sessionId`: the one that hands it in. False when another list was first. It throws for a
   * device id that somebody has already.
   */
  async function carryOut(
    tx: Tx,
    input: {
      list: CheckedList;
      entry: Uint8Array;
      isFirst: boolean;
      comer: string | null;
      sessionId: string | null;
      now: Date;
      leavesSessions?: boolean;
    },
  ): Promise<boolean> {
    const { list, entry, isFirst, comer, sessionId, now, leavesSessions = false } = input;
    const { account: accountId, newest } = list;
    if (isFirst) {
      if (!(await insertIdentity(tx, list, now))) {
        return false;
      }
    } else {
      // index: chat_identities_pkey
      await tx.execute<never>(
        sql`update chat_identities
            set list_number = ${list.number}, list_hash = ${hex(list.hash)},
                list_state = ${bytesParam(list.state)},
                has_recovery_key = ${hasRecoveryKeyOn(list)}${noteReturned(list, now)}
            where account_id = ${accountId}::uuid and identity = ${hex(list.identity)}`,
      );
    }
    await insertEntry(tx, list, entry, now);
    const goes = goesWith(newest);
    if (goes !== null) {
      await removeDevices(tx, {
        accountId,
        which: sql`id = ${goes}::uuid`,
        // The same device goes on with new keys.
        keep: newest.action === 'replace' ? sessionId : null,
        now,
        leavesSessions,
      });
    }
    // By what it does: whoever takes something off can name any class beside it.
    const brings = newest.action !== 'remove' && newest.action !== 'recovery_remove';
    if (brings && newest.deviceClass !== 'recovery') {
      if (!(await insertDevice(tx, { accountId, newest, sessionId: comer, now }))) {
        throw new DeviceIdTakenError();
      }
    }
    return true;
  }

  /**
   * Whether the signer of an entry is the device this session belongs to. New keys for a device may also
   * come from a session that is no device yet: that is the same device after a new sign-in, and its old
   * key has signed the entry.
   */
  async function isSignedHere(
    tx: Tx,
    input: { accountId: string; sessionId: string; by: string; isReplaced: boolean },
  ): Promise<boolean> {
    // index: chat_devices_pkey, chat_devices_session
    const [row] = await tx.execute<{ one: number }>(
      sql`select 1 as one from chat_devices
          where id = ${input.by}::uuid and account_id = ${input.accountId}::uuid
            and status = 'active'
            and (session_id = ${input.sessionId}::uuid
              or (${input.isReplaced}::boolean and not exists (
                select 1 from chat_devices d where d.session_id = ${input.sessionId}::uuid)))`,
      'objects',
    );
    return row !== undefined;
  }

  /**
   * The next entry of the list. `letIn` is set when it answers a pairing: then, and only then, it
   * brings another device in, whose session it names.
   *
   * Nothing is written before everything was looked at, but for a device id that somebody has already:
   * then this throws, for the transaction must not go on.
   */
  async function addEntry(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      entry: Uint8Array;
      /** The number of the entry before; 0 for the first list of an account. */
      expected: number;
      letIn?: { request: string; sessionId: string };
      copy?: CopyIn;
      passkey?: PasskeyIn | null;
      now: Date;
    },
  ): Promise<EntryResult> {
    const {
      accountId,
      sessionId,
      entry,
      expected,
      letIn,
      copy = null,
      passkey = null,
      now,
    } = input;
    const current = await holdIdentity(tx, accountId);
    if ((current?.listNumber ?? 0) !== expected) {
      return { ok: false, code: 'list_changed' };
    }
    const list = await checkedWith(tx, accountId, current, entry, now);
    if (typeof list === 'string') {
      return { ok: false, code: list };
    }
    if ((letIn !== undefined) !== (list.newest.request !== null)) {
      return { ok: false, code: 'list_invalid' };
    }
    const { newest } = list;
    const isComing = newest.action === 'add' || newest.action === 'swap';
    if (letIn !== undefined && !(isComing && newest.request === letIn.request)) {
      return { ok: false, code: 'list_invalid' };
    }
    const signer = list.devices.find(({ device }) => device === newest.by);
    // The recovery key belongs to no device: it brings in the one that this session is.
    const byRecovery =
      signer?.deviceClass === 'recovery' ||
      (newest.action === 'recovery_remove' && newest.by === newest.device);
    const isRecovery = byRecovery || newest.action === 'recovery_add';
    if (isRecovery && newest.action !== 'recovery_remove' && !(await isRecoveryOpen(tx))) {
      return { ok: false, code: 'protected_paused' };
    }
    // A device alone takes off no passkey but one that somebody added who came after it. Else whoever holds
    // one could shut the person out of the copy.
    const isFree = byRecovery || newest.addedLater === true || newest.touchedBy !== null;
    if (newest.action === 'recovery_remove' && !isFree) {
      return { ok: false, code: 'passkey_touch_required' };
    }
    if (!isRightPasskey(newest, passkey) || (await isKnownPasskey(tx, list))) {
      return { ok: false, code: 'list_invalid' };
    }
    if (isComing && letIn === undefined && !byRecovery) {
      return { ok: false, code: 'list_invalid' };
    }
    if (byRecovery && newest.device !== newest.by && !(await canPasskeySign(tx, list, newest.by))) {
      return { ok: false, code: 'list_invalid' };
    }
    if (current !== null && !byRecovery) {
      const isReplaced = newest.action === 'replace';
      if (!(await isSignedHere(tx, { accountId, sessionId, by: newest.by, isReplaced }))) {
        return { ok: false, code: 'device_not_active' };
      }
    }
    const seconds = current === null ? null : waitAfterReturn(current, newest.by, now);
    const isAlone = newest.action === 'remove' && newest.device === newest.by;
    const isTouched = async () =>
      newest.touchedBy !== null && (await canPasskeySign(tx, list, newest.touchedBy));
    if (seconds !== null && !byRecovery && !isAlone && !(await isTouched())) {
      return { ok: false, code: 'wait_after_return', seconds };
    }
    const isOpen = await isRecoveryOpen(tx);
    const check = sealedUnder(host.checks, list);
    const judged = await judgeCopy(tx, { list, copy, isReset: false, isOpen, check, now });
    if (!judged.ok) {
      return judged;
    }
    const comer = letIn?.sessionId ?? sessionId;
    if (!(await carryOut(tx, { list, entry, isFirst: current === null, comer, sessionId, now }))) {
      return { ok: false, code: 'list_changed' };
    }
    await carryOutCopy(tx, { list, step: judged.step, passkey, now });
    await noteAccountMoved(tx, accountId);
    await host.emit(tx, { t: 'chat_devices', u: accountId });
    return { ok: true, number: list.number };
  }

  /**
   * A new identity after all devices were lost. Every device of the account goes, with its session but
   * for this one. It needs a sign-in of the last minutes, for no device vouches for it.
   */
  async function resetIdentity(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      entry: Uint8Array;
      signedInAt: Date;
      copy?: CopyIn;
      now: Date;
    },
  ): Promise<
    | { ok: true }
    | {
        ok: false;
        code:
          | 'sign_in_again'
          | 'list_invalid'
          | 'list_ahead'
          | 'list_changed'
          | 'protected_paused'
          | CopyRefusal;
      }
    | WaitAfterReturn
  > {
    const { accountId, sessionId, entry, signedInAt, copy = null, now } = input;
    if (now.getTime() - signedInAt.getTime() > SIGN_IN_SECONDS * 1000) {
      return { ok: false, code: 'sign_in_again' };
    }
    const current = await holdIdentity(tx, accountId);
    const list = await checkedWith(tx, accountId, null, entry, now);
    if (typeof list === 'string') {
      return { ok: false, code: list === 'list_ahead' ? list : 'list_invalid' };
    }
    // index: chat_identities_pkey
    const [known] = await tx.execute<{ one: number }>(
      sql`select 1 as one from chat_identities
          where account_id = ${accountId}::uuid and identity = ${hex(list.identity)}`,
      'objects',
    );
    if (known !== undefined) {
      return { ok: false, code: 'list_changed' };
    }
    // Whoever only has a sign-in would else put the device that came back off with a new list.
    const seconds = current === null ? null : waitAfterReturn(current, null, now);
    if (seconds !== null && !(await isSessionOfReturned(tx, current, sessionId))) {
      return { ok: false, code: 'wait_after_return', seconds };
    }
    const isOpen = await isRecoveryOpen(tx);
    const check = sealedUnder(host.checks, list);
    const judged = await judgeCopy(tx, { list, copy, isReset: true, isOpen, check, now });
    if (!judged.ok) {
      return judged;
    }
    if (!(await startAnew(tx, { list, entry, sessionId, now }))) {
      return { ok: false, code: 'list_changed' };
    }
    await carryOutCopy(tx, { list, step: judged.step, passkey: null, now });
    await noteAccountMoved(tx, accountId);
    await host.emit(tx, { t: 'chat_devices', u: accountId });
    return { ok: true };
  }

  /** Keys of the copy without an entry: `beginCopy`, while recovery is open and the list stands still. */
  async function startCopy(
    tx: Tx,
    input: {
      accountId: Uuid;
      deviceId: Uuid;
      version: number;
      from: number;
      keys: readonly CopyKey[];
      now: Date;
    },
  ): Promise<
    | { ok: true }
    | {
        ok: false;
        code: CopyRefusal | 'list_changed' | 'device_not_active' | 'protected_paused';
      }
    | WaitAfterReturn
  > {
    const { accountId, deviceId, now } = input;
    const current = await holdIdentity(tx, accountId);
    if (current === null) {
      return { ok: false, code: 'device_not_active' };
    }
    if (!(await isRecoveryOpen(tx))) {
      return { ok: false, code: 'protected_paused' };
    }
    const seconds = waitAfterReturn(current, deviceId, now);
    if (seconds !== null) {
      return { ok: false, code: 'wait_after_return', seconds };
    }
    const entries = await readEntries(tx, accountId, current.identity);
    const list = host.checks.checkList(accountId, entries, secondsOf(now));
    return beginCopy(tx, { ...input, list, check: sealedUnder(host.checks, list) });
  }

  /**
   * An entry that was stored once and that a restore of the database has lost, from the log that is kept
   * beside the backups. Its signatures are checked as when it came. What is missing here is what a
   * restore cannot know: the session it came from, which has to be a device of the list and a recent
   * sign-in when it is written, and the sessions it ended, which have a log of their own. The devices it
   * brings have no session until they prove themselves in one.
   *
   * A second run finds everything there and changes nothing.
   */
  async function replayEntry(tx: Tx, input: LostEntry & { now: Date }): Promise<Replayed> {
    const { accountId, identity, number, entry, at: storedAt, now } = input;
    // index: users_pkey
    const [person] = await tx.execute<{ one: number }>(
      sql`select 1 as one from users where id = ${accountId}::uuid for key share`,
      'objects',
    );
    if (person === undefined) {
      return 'account_missing';
    }
    const current = await holdIdentity(tx, accountId);
    // index: chat_device_lists_pkey
    const [there] = await tx.execute<{ isSame: boolean }>(
      sql`select entry = ${bytesParam(entry)} as "isSame" from chat_device_lists
          where account_id = ${accountId}::uuid and identity = ${hex(identity)}
            and number = ${number}`,
      'objects',
    );
    if (there !== undefined) {
      return there.isSame ? 'unchanged' : 'refused';
    }
    const isCurrent = current !== null && hexOf(current.identity) === identity;
    if (!isCurrent) {
      // index: chat_identities_pkey
      const [replaced] = await tx.execute<{ one: number }>(
        sql`select 1 as one from chat_identities
            where account_id = ${accountId}::uuid and identity = ${hex(identity)}`,
        'objects',
      );
      if (replaced !== undefined) {
        return 'unchanged';
      }
    }
    if (number !== (isCurrent ? current.listNumber : 0) + 1) {
      return 'gap';
    }
    const list = await checkedWith(tx, accountId, isCurrent ? current : null, entry, now);
    if (typeof list === 'string' || list.identity !== identity) {
      return 'refused';
    }
    const stored = { list, entry, sessionId: null, now: storedAt, leavesSessions: true };
    const isStored =
      current === null || isCurrent
        ? await carryOut(tx, { ...stored, isFirst: current === null, comer: null })
        : await startAnew(tx, stored);
    if (!isStored) {
      return 'refused';
    }
    await replayOnCopy(tx, { list, isReset: current !== null && !isCurrent, now });
    await noteAccountMoved(tx, accountId);
    return 'applied';
  }

  return { addEntry, replayEntry, resetIdentity, startCopy };
}

/** A device id that is taken: random ids never meet, so somebody chose it. */
export class DeviceIdTakenError extends Error {
  override readonly name = 'DeviceIdTakenError';

  constructor() {
    super('The device id is taken.');
  }
}

/** Whether this is the session of the device that came back last. The same session may begin with a new device. */
async function isSessionOfReturned(
  tx: Tx,
  current: Pick<Identity, 'returned'> | null,
  sessionId: string,
): Promise<boolean> {
  // index: chat_devices_pkey
  const rows = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_devices
        where id = ${current?.returned?.device ?? null}::uuid and session_id = ${sessionId}::uuid`,
    'objects',
  );
  return rows.length > 0;
}

/** What an entry does to who came back last. New keys for that device are the same device. */
function noteReturned({ devices, newest }: CheckedList, now: Date): SQL {
  const { action, device, by } = newest;
  const isByPasskey = devices.some((one) => one.device === by && one.deviceClass === 'recovery');
  if (isByPasskey && (action === 'add' || action === 'recovery_replace')) {
    return sql`, returned_id = ${device}::uuid, returned_at = ${at(now)}`;
  }
  return action === 'replace'
    ? sql`, returned_id = case when returned_id = ${by}::uuid then ${device}::uuid
                               else returned_id end`
    : sql``;
}

const hasRecoveryKeyOn = (list: CheckedList): boolean =>
  list.devices.some(({ deviceClass }) => deviceClass === 'recovery');

function hex(hash: Hash): SQL {
  return bytesParam(bytesOfHex(hash));
}

/** The list of an account as others and its own devices read it. */
export type StoredList = {
  account: Uuid;
  identity: Hash;
  number: number;
  /** Those above the number that was asked for, or all when it is of another identity. */
  entries: Uint8Array[];
};

/**
 * `known` is the newest entry the reader has, of `identity`. Null: this account has no protected device
 * and never had one.
 */
export async function readDeviceList(
  db: Db | Tx,
  input: { accountId: string; known?: { number: number; identity: Hash } | null },
): Promise<StoredList | null> {
  const { accountId, known } = input;
  // index: chat_identities_current
  const [row] = await db.execute<{ identity: Uint8Array; number: number }>(
    sql`select identity, list_number as number
        from chat_identities where account_id = ${accountId}::uuid and state = 'current'`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  const identity = hexOf(row.identity);
  const above = known != null && known.identity === identity ? known.number : 0;
  const entries = await readEntries(db, accountId, row.identity, above);
  return {
    account: accountId,
    identity,
    // Read after the row: an entry stored in between is in the list already.
    number: Math.max(row.number, above + entries.length),
    entries,
  };
}

export type StoredDevice = {
  device: Uuid;
  deviceClass: DeviceClass;
  /** A day. */
  lastSeenOn: string | null;
  isThis: boolean;
  createdAt: Date;
};

/** Whether a recovery key stands on the list of an account. It is for that account and nobody else. */
export async function hasRecoveryKey(db: Db | Tx, accountId: string): Promise<boolean> {
  // index: chat_identities_current
  const [row] = await db.execute<{ has: boolean }>(
    sql`select has_recovery_key as has
        from chat_identities where account_id = ${accountId}::uuid and state = 'current'`,
    'objects',
  );
  return row?.has === true;
}

/** The active devices of an account, in the order in which they came. */
export async function readDevices(
  db: Db | Tx,
  input: { accountId: string; sessionId: string },
): Promise<StoredDevice[]> {
  // index: chat_devices_account
  const rows = await db.execute<Omit<StoredDevice, 'createdAt'> & { createdAt: PgInstant }>(
    sql`select id as device, device_class as "deviceClass", last_seen_on::text as "lastSeenOn",
               session_id is not distinct from ${input.sessionId}::uuid as "isThis",
               created_at as "createdAt"
        from chat_devices where account_id = ${input.accountId}::uuid and status = 'active'
        order by chat_devices.created_at, id`,
    'objects',
  );
  return rows.map((row) => ({ ...row, createdAt: toDate(row.createdAt) }));
}
