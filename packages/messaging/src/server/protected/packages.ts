import { sql } from 'drizzle-orm';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DeviceRef } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { idArray } from '../store/sql.ts';
import { timestamptz as at } from '../store/params.ts';
import type { ActiveDevice } from './sessions.ts';
import { after, bytesParam } from './bytes.ts';
import type { ProtectedHost } from './host.ts';
import { noteAccountMoved, tellOthersOfDevice } from './queues.ts';

// The packages a device leaves here so that others can bring it into a chat while it is away. Each goes
// out once; the last resort one goes out when no other is left, as often as it is asked for.

/** The clock of the device that made a package may be ahead by this much. */
const CLOCK_AHEAD_SECONDS = 24 * 3_600;

/** How long it is good stands in the package, and is read there. */
export type NewPackage = { package: Uint8Array; lastResort: boolean };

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

async function hasPackage(tx: Tx, deviceId: string, now: Date): Promise<boolean> {
  // index: chat_key_packages_next
  const [row] = await tx.execute<{ one: number }>(
    sql`select 1 as one from chat_key_packages
        where device_id = ${deviceId}::uuid and expires_at > ${at(now)} limit 1`,
    'objects',
  );
  return row !== undefined;
}

/** `clock_wrong`: good, but its time has not begun or is over, so the clock of its maker is wrong. */
export type PackageRefusal = 'package_invalid' | 'clock_wrong';

/** Until when a package is good, as it says itself. Whatever else is thrown is a no, a failure of the module too. */
export function checkedPackage(
  checks: ProtectedHost['checks'],
  owner: Parameters<ProtectedHost['checks']['checkPackage']>[0],
  bytes: Uint8Array,
  now: Date,
): { ok: true; expiresAt: Date } | { ok: false; code: PackageRefusal } {
  try {
    const { expiresAt } = checks.checkPackage(owner, bytes, Math.floor(now.getTime() / 1_000));
    return { ok: true, expiresAt: new Date(expiresAt * 1_000) };
  } catch (error) {
    const isClock = error instanceof Error && 'code' in error && error.code === 'clock_wrong';
    return { ok: false, code: isClock ? 'clock_wrong' : 'package_invalid' };
  }
}

export function keyPackages(host: Pick<ProtectedHost, 'checks' | 'emit' | 'newId' | 'store'>) {
  /** Stores what the device sent. The newest `packagesPerDevice` stay, and the newest last resort one. */
  async function storePackages(
    tx: Tx,
    input: { device: ActiveDevice; packages: readonly NewPackage[]; now: Date },
  ): Promise<{ ok: true; left: number } | { ok: false; code: PackageRefusal }> {
    const { device, packages, now } = input;
    const latest = after(now, PROTECTED_LIMITS.packageLastsSeconds + CLOCK_AHEAD_SECONDS);
    const soonest = after(now, PROTECTED_LIMITS.packageLastsAtLeastSeconds);
    const single = packages.filter(({ lastResort }) => !lastResort);
    if (
      single.length > PROTECTED_LIMITS.packagesPerDevice ||
      packages.length - single.length > 1 ||
      packages.some(({ package: bytes }) => bytes.length > PROTECTED_BYTES_MAX.package)
    ) {
      return { ok: false, code: 'package_invalid' };
    }
    const owner = {
      account: device.accountId,
      device: device.id,
      signatureKey: device.signatureKey,
    };
    const checked: (NewPackage & { expiresAt: Date })[] = [];
    for (const one of packages) {
      const good = checkedPackage(host.checks, owner, one.package, now);
      if (!good.ok) return good;
      const { expiresAt } = good;
      if (expiresAt < soonest || expiresAt > latest) return { ok: false, code: 'clock_wrong' };
      checked.push({ ...one, expiresAt });
    }
    const before = await hasPackage(tx, device.id, now);
    for (const { package: bytes, lastResort, expiresAt } of checked) {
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
    if (!before && packages.length > 0) {
      // Nobody could bring it into a chat until now. The others were told of its entry, and may have
      // looked before this.
      await noteAccountMoved(tx, device.accountId);
      await host.emit(tx, { t: 'chat_devices', u: device.accountId });
      await tellOthersOfDevice(tx, host, device, now);
    }
    return { ok: true, left: await countPackages(tx, device.id, now) };
  }

  return { storePackages };
}

/**
 * One package for each of these devices, if it is active and of the account named with it. A device
 * without any is left out. Two who ask at once never get the same single one.
 */
export async function claimPackages(
  tx: Tx,
  input: {
    devices: readonly DeviceRef[];
    now: Date;
  },
): Promise<(DeviceRef & { package: Uint8Array })[]> {
  const { devices, now } = input;
  // An account stands there once for each of its devices.
  const pairs = (of: (ref: DeviceRef) => string) => sql`${sql.param(devices.map(of))}::uuid[]`;
  // index: chat_devices_pkey
  const wanted = await tx.execute<{ id: string; accountId: string }>(
    sql`select d.id, d.account_id as "accountId" from chat_devices d
        where d.status = 'active' and exists (
          select 1 from unnest(${pairs(({ account }) => account)}, ${pairs(({ device }) => device)}) named (account, id)
          where named.id = d.id and named.account = d.account_id)
          and d.id = any(${idArray(devices.map(({ device }) => device))})
        order by d.id for share`,
    'objects',
  );
  const found: (DeviceRef & { package: Uint8Array })[] = [];
  for (const { id, accountId } of wanted) {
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
      found.push({ account: accountId, device: id, package: taken.package });
    }
  }
  return found;
}
