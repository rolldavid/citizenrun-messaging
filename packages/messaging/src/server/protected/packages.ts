import { sql } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DeviceRef, Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { idArray } from '../store/sql.ts';
import { timestamptz as at } from '../store/params.ts';
import type { ActiveDevice } from './acts.ts';
import { after, bytesParam } from './bytes.ts';
import type { ProtectedHost } from './host.ts';

// The packages a device leaves here so that others can bring it into a chat while it is away. Each goes
// out once; the last resort one goes out when no other is left, as often as it is asked for.

/** The clock of the device that made a package may be ahead by this much. */
const CLOCK_AHEAD_SECONDS = 24 * 3_600;

export type NewPackage = { package: Uint8Array; lastResort: boolean; expiresAt: Date };

/** How many single ones are left. */
export async function countPackages(db: Db | Tx, deviceId: string, now: Date): Promise<number> {
  // index: chat_key_packages_next
  const [row] = await db.execute<{ n: number }>(
    sql`select count(*)::int as n from chat_key_packages
        where device_id = ${deviceId}::uuid and not last_resort and expires_at > ${at(now)}`,
    'objects',
  );
  return row?.n ?? 0;
}

export function keyPackages(host: Pick<ProtectedHost, 'checks' | 'newId'>) {
  /** Stores what the device sent. The newest `packagesPerDevice` stay, and the newest last resort one. */
  async function storePackages(
    tx: Tx,
    input: { device: ActiveDevice; packages: readonly NewPackage[]; now: Date },
  ): Promise<{ ok: true; left: number } | { ok: false; code: 'package_invalid' }> {
    const { device, packages, now } = input;
    const latest = after(now, PROTECTED_LIMITS.packageLastsSeconds + CLOCK_AHEAD_SECONDS);
    const single = packages.filter(({ lastResort }) => !lastResort);
    if (
      single.length > PROTECTED_LIMITS.packagesPerDevice ||
      packages.length - single.length > 1 ||
      packages.some(
        ({ package: bytes, expiresAt }) =>
          bytes.length > PROTECTED_BYTES_MAX.package || expiresAt <= now || expiresAt > latest,
      )
    ) {
      return { ok: false, code: 'package_invalid' };
    }
    const owner = {
      account: device.accountId,
      device: device.id,
      signatureKey: device.signatureKey,
    };
    try {
      for (const { package: bytes } of packages) {
        host.checks.checkPackage(owner, bytes);
      }
    } catch {
      return { ok: false, code: 'package_invalid' };
    }
    for (const { package: bytes, lastResort, expiresAt } of packages) {
      const again = lastResort
        ? sql`on conflict (device_id) where last_resort do update
                set id = excluded.id, package = excluded.package, expires_at = excluded.expires_at,
                    claimed_at = null`
        : sql``;
      // index: chat_key_packages_last
      await tx.execute<never>(
        sql`insert into chat_key_packages (id, device_id, package, last_resort, expires_at)
            values (${host.newId()}::uuid, ${device.id}::uuid, ${bytesParam(bytes)}, ${lastResort},
                    ${at(expiresAt)})
            ${again}`,
      );
    }
    // index: chat_key_packages_next
    await tx.execute<never>(
      sql`delete from chat_key_packages where id in (
            select id from chat_key_packages
            where device_id = ${device.id}::uuid and not last_resort
            order by expires_at desc, id offset ${PROTECTED_LIMITS.packagesPerDevice})`,
    );
    return { ok: true, left: await countPackages(tx, device.id, now) };
  }

  return { storePackages };
}

/**
 * One package for each active device of an account, or of those among them that are named. A device
 * without any is left out. Two who ask at once never get the same single one.
 */
export async function claimPackages(
  tx: Tx,
  input: {
    accountId: string;
    devices: readonly Uuid[] | null;
    /** The asking device, when it is one of the same account. */
    except: Uuid | null;
    now: Date;
  },
): Promise<(DeviceRef & { package: Uint8Array })[]> {
  const { accountId, devices, except, now } = input;
  // index: chat_devices_account
  const wanted = await tx.execute<{ id: string }>(
    sql`select id from chat_devices
        where account_id = ${accountId}::uuid and status = 'active'
          and id is distinct from ${except}::uuid
          and (${devices === null}::boolean or id = any(${idArray(devices ?? [])}))
        order by id for share`,
    'objects',
  );
  const found = new Map<string, Uint8Array>();
  for (const { id } of wanted) {
    // index: chat_key_packages_next
    const [single] = await tx.execute<{ package: Uint8Array }>(
      sql`delete from chat_key_packages where id = (
            select id from chat_key_packages
            where device_id = ${id}::uuid and not last_resort and expires_at > ${at(now)}
            order by expires_at, id limit 1 for update skip locked)
          returning package`,
      'objects',
    );
    // index: chat_key_packages_last
    const [last] =
      single === undefined
        ? await tx.execute<{ package: Uint8Array }>(
            sql`update chat_key_packages set claimed_at = coalesce(claimed_at, ${at(now)})
                where device_id = ${id}::uuid and last_resort and expires_at > ${at(now)}
                returning package`,
            'objects',
          )
        : [];
    const taken = single ?? last;
    if (taken !== undefined) {
      found.set(id, taken.package);
    }
  }
  return [...found].map(([device, bytes]) => ({ account: accountId, device, package: bytes }));
}
