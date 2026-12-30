import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DeviceActName, Uuid } from '../../protected/types.ts';
import type { Tx } from '../store/database.ts';
import { timestamptz as at } from '../store/params.ts';
import { after, bytesParam, hashOfText } from './bytes.ts';
import type { ProtectedHost } from './host.ts';

// What a device does beside sending texts is signed with its own key over a fresh value, so a stolen
// session can do none of it. The locks are always taken in this order: the current identity of the
// account, its devices by id, the challenge of the session, and only then anything else.

export type ActiveDevice = { id: Uuid; accountId: Uuid; signatureKey: Uint8Array };

/** A new value for the acts of this session. The one before is worth nothing from now on. */
export async function issueChallenge(
  tx: Tx,
  input: { sessionId: string; now: Date },
): Promise<{ challenge: Uint8Array; expiresAt: Date }> {
  const challenge = randomBytes(32);
  const expiresAt = after(input.now, PROTECTED_LIMITS.challengeSeconds);
  // index: chat_challenges_pkey
  await tx.execute<never>(
    sql`insert into chat_challenges (session_id, challenge, count, expires_at)
        values (${input.sessionId}::uuid, ${bytesParam(challenge)}, 0, ${at(expiresAt)})
        on conflict (session_id) do update
          set challenge = excluded.challenge, count = 0, expires_at = excluded.expires_at`,
  );
  return { challenge, expiresAt };
}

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

export function signedActs(host: Pick<ProtectedHost, 'checks'>) {
  /**
   * Whether a device of this account signed this body under the challenge of this session. The device
   * is held to the end of the transaction. A device that comes back with another session, after a new
   * sign-in, belongs to that one from its first act on.
   */
  async function takeAct(
    tx: Tx,
    input: {
      accountId: string;
      sessionId: string;
      act: DeviceActName;
      chat: string | null;
      device: string;
      challenge: Uint8Array;
      count: number;
      signature: Uint8Array;
      body: string;
      now: Date;
    },
  ): Promise<{ ok: true; device: ActiveDevice } | { ok: false; code: Refused }> {
    const { accountId, sessionId, act, chat, challenge, count, signature, body, now } = input;
    const wanted = sql`id = ${input.device}::uuid and account_id = ${accountId}::uuid
                       and status = 'active'`;
    // index: chat_devices_pkey
    const [seen] = await tx.execute<{ isHere: boolean }>(
      sql`select session_id is not distinct from ${sessionId}::uuid as "isHere"
          from chat_devices where ${wanted}`,
      'objects',
    );
    if (seen === undefined) {
      return { ok: false, code: 'device_not_active' };
    }
    // One that is about to change is held as strongly at once: two that share it would wait for ever.
    const [device] = await tx.execute<ActiveDevice>(
      sql`select id, account_id as "accountId", signature_key as "signatureKey"
          from chat_devices where ${wanted} ${seen.isHere ? sql`for share` : sql`for no key update`}`,
      'objects',
    );
    if (device === undefined) {
      return { ok: false, code: 'device_not_active' };
    }
    // index: chat_challenges_pkey
    const used = await tx.execute<never>(
      sql`update chat_challenges set count = ${count}
          where session_id = ${sessionId}::uuid and challenge = ${bytesParam(challenge)}
            and count < ${count} and expires_at > ${at(now)}`,
    );
    if (used.rowCount !== 1) {
      return { ok: false, code: 'act_invalid' };
    }
    try {
      const what = { act, chat, challenge, count, bodyHash: hashOfText(body) };
      host.checks.checkAct(device.signatureKey, what, signature);
    } catch {
      return { ok: false, code: 'act_invalid' };
    }
    if (!seen.isHere) {
      // Whatever device this session belonged to before has lost it. index: chat_devices_session
      await tx.execute<never>(
        sql`update chat_devices set session_id = null where session_id = ${sessionId}::uuid`,
      );
      await tx.execute<never>(
        sql`update chat_devices set session_id = ${sessionId}::uuid where id = ${device.id}::uuid`,
      );
    }
    return { ok: true, device };
  }

  return { takeAct };
}

type Refused = 'act_invalid' | 'device_not_active';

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
