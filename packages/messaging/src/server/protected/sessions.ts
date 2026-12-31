import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { after, bytesParam } from './bytes.ts';
import { holdIdentity } from './identities.ts';
import type { ProtectedHost } from './host.ts';

// Which device a session is. Every route of protected chats begins here: the device is the one tied to
// the session, whatever a request says, and one that was taken off the list has none from that moment.
// Locks are always taken in this order: the current identity of the account, its devices by id, and
// only then anything else.
//
// A session gets its device when the device comes onto the list. After a new sign-in the device proves
// once, with its key, that it is the one: a session cannot just name a device.

export type ActiveDevice = { id: Uuid; accountId: Uuid; signatureKey: Uint8Array };

/** The active device of a session, held so that it cannot be taken off the list meanwhile. */
export async function holdDeviceOfSession(
  tx: Tx,
  input: { accountId: string; sessionId: string },
): Promise<ActiveDevice | null> {
  // index: chat_devices_session
  const [row] = await tx.execute<ActiveDevice>(
    sql`select id, account_id as "accountId", signature_key as "signatureKey" from chat_devices
        where session_id = ${input.sessionId}::uuid and account_id = ${input.accountId}::uuid
          and status = 'active'
        for share`,
    'objects',
  );
  return row ?? null;
}

/** A new value for the sign-in of a device. The one before is worth nothing from now on. */
export async function issueProofValue(
  tx: Tx,
  input: { accountId: string; sessionId: string; now: Date },
): Promise<{ value: Uint8Array; expiresAt: Date }> {
  const { accountId, sessionId, now } = input;
  const value = randomBytes(32);
  const expiresAt = after(now, PROTECTED_LIMITS.deviceProofSeconds);
  // index: chat_device_proofs_pkey
  await tx.execute<never>(
    sql`insert into chat_device_proofs (session_id, account_id, value, expires_at)
        values (${sessionId}::uuid, ${accountId}::uuid, ${bytesParam(value)}, ${at(expiresAt)})
        on conflict (session_id) do update
          set account_id = excluded.account_id, value = excluded.value,
              expires_at = excluded.expires_at`,
  );
  return { value, expiresAt };
}

export function deviceSignIns(host: Pick<ProtectedHost, 'checks'>) {
  /**
   * Ties the session to a device of the list that signed the value of this session. The value is used
   * up by the first try, whatever comes of it, so the transaction must be committed after a no as well.
   */
  async function signInDevice(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      device: string;
      signature: Uint8Array;
      now: Date;
    },
  ): Promise<
    { ok: true; device: ActiveDevice } | { ok: false; code: 'proof_invalid' | 'device_not_active' }
  > {
    const { accountId, sessionId, signature, now } = input;
    await holdIdentity(tx, accountId);
    // index: chat_devices_pkey
    const [device] = await tx.execute<ActiveDevice>(
      sql`select id, account_id as "accountId", signature_key as "signatureKey" from chat_devices
          where id = ${input.device}::uuid and account_id = ${accountId}::uuid
            and status = 'active'
          for no key update`,
      'objects',
    );
    // index: chat_device_proofs_pkey
    const [given] = await tx.execute<{ value: Uint8Array; isGood: boolean }>(
      sql`delete from chat_device_proofs where session_id = ${sessionId}::uuid
          returning value,
                    account_id = ${accountId}::uuid and expires_at > ${at(now)} as "isGood"`,
      'objects',
    );
    if (device === undefined) {
      return { ok: false, code: 'device_not_active' };
    }
    if (given?.isGood !== true) {
      return { ok: false, code: 'proof_invalid' };
    }
    const { signatureKey } = device;
    try {
      const named = { account: accountId, device: device.id, signatureKey };
      host.checks.checkProof(named, sessionId, given.value, signature);
    } catch {
      return { ok: false, code: 'proof_invalid' };
    }
    // Whatever device this session was before is another one's now. index: chat_devices_session
    await tx.execute<never>(
      sql`update chat_devices set session_id = null
          where session_id = ${sessionId}::uuid and id <> ${device.id}::uuid`,
    );
    await tx.execute<never>(
      sql`update chat_devices set session_id = ${sessionId}::uuid where id = ${device.id}::uuid`,
    );
    // index: chat_pairings_session
    await tx.execute<never>(
      sql`delete from chat_pairings where session_id = ${sessionId}::uuid and used_at is null`,
    );
    return { ok: true, device };
  }

  return { signInDevice };
}

/** Notes the day on which a device was last there, and never the hour. Before anything holds its row. */
export async function noteDeviceSeen(tx: Tx, deviceId: string, now: Date): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  // index: chat_devices_pkey
  await tx.execute<never>(
    sql`update chat_devices set last_seen_on = ${day}::date
        where id = ${deviceId}::uuid and status = 'active'
          and (last_seen_on is null or last_seen_on < ${day}::date)`,
  );
}
