import { sql } from 'drizzle-orm';
import type { Uuid } from '../../protected/types.ts';
import type { Db, Tx } from '../store/database.ts';
import { toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { bytesParam, secondsOf } from './bytes.ts';
import type { CheckedSealed, SignatureChecks } from './host.ts';

// The identity an account has now, and the state its list left with the checks.

export type Identity = {
  identity: Uint8Array;
  listNumber: number;
  listHash: Uint8Array;
  listState: Uint8Array | null;
  /** The newest device that came back with a passkey. */
  returned: { device: Uuid; at: Date } | null;
};

/** Holds the current identity of an account; null when it has none. */
export async function holdIdentity(tx: Tx, accountId: string): Promise<Identity | null> {
  // index: chat_identities_current
  const [row] = await tx.execute<
    Omit<Identity, 'returned'> & { returnedId: Uuid | null; returnedAt: PgInstant | null }
  >(
    sql`select identity, list_number as "listNumber", list_hash as "listHash",
               list_state as "listState", returned_id as "returnedId", returned_at as "returnedAt"
        from chat_identities
        where account_id = ${accountId}::uuid and state = 'current'
        for no key update`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  const { returnedId, returnedAt, ...identity } = row;
  const isThere = returnedId !== null && returnedAt !== null;
  return { ...identity, returned: isThere ? { device: returnedId, at: toDate(returnedAt) } : null };
}

/** After somebody came back with a passkey, so long nobody else changes the list on their own. */
export const RETURN_SECONDS = 3_600;

/**
 * How many seconds this device still has to wait, or null. Whoever stole one device could else link a second
 * one with it, and the two would take off everybody who comes back, one after the other.
 */
export function waitAfterReturn(
  { returned }: Pick<Identity, 'returned'>,
  device: Uuid | null,
  now: Date,
): number | null {
  if (returned === null || returned.device === device) {
    return null;
  }
  const left = Math.ceil(RETURN_SECONDS - (now.getTime() - returned.at.getTime()) / 1_000);
  return left > 0 ? Math.min(left, RETURN_SECONDS) : null;
}

export async function readEntries(
  db: Db | Tx,
  accountId: string,
  identity: Uint8Array,
  above = 0,
): Promise<Uint8Array[]> {
  // index: chat_device_lists_pkey
  const rows = await db.execute<{ entry: Uint8Array }>(
    sql`select entry from chat_device_lists
        where account_id = ${accountId}::uuid and identity = ${bytesParam(identity)}
          and number > ${above}
        order by number`,
    'objects',
  );
  return rows.map(({ entry }) => entry);
}

/** `list_changed`: whoever sealed it has not seen the list of now. */
export type SealedSaid = CheckedSealed | 'list_changed' | 'invalid';
export type SealedCheck = Pick<SignatureChecks, 'hashOf'> & {
  /** What the checks say of sealed bytes, each by itself, against the list as it has to stand for them. */
  read: (all: readonly Uint8Array[]) => Promise<SealedSaid[]>;
};

const codeOf = (error: unknown): unknown =>
  error instanceof Error && 'code' in error ? error.code : null;

const sayOf =
  (checks: SignatureChecks, state: Uint8Array) =>
  (bytes: Uint8Array): SealedSaid | 'state_old' => {
    try {
      return checks.checkSealed(state, bytes);
    } catch (error) {
      const code = codeOf(error);
      if (code === 'state_old') {
        return code;
      }
      return code === 'list_older' ? 'list_changed' : 'invalid';
    }
  };
const isSaid = (said: SealedSaid | 'state_old'): said is SealedSaid => said !== 'state_old';

/** Against the list that these checks have just read. */
export const sealedUnder = (
  checks: SignatureChecks,
  { state }: { state: Uint8Array },
): SealedCheck => ({
  hashOf: checks.hashOf,
  read: (all) =>
    Promise.resolve(all.map(sayOf(checks, state)).map((said) => (isSaid(said) ? said : 'invalid'))),
});

/**
 * Against the list of now, whose identity the caller holds. Where another version of the checks left the
 * state, or none did, the list is read once and its state kept.
 */
export function sealedNow(
  tx: Tx,
  given: { checks: SignatureChecks; accountId: string; current: Identity; now: Date },
): SealedCheck {
  const { checks, accountId, current, now } = given;
  const { identity, listState } = current;
  const readList = async (): Promise<SealedCheck> => {
    const entries = await readEntries(tx, accountId, identity);
    const list = checks.checkList(accountId, entries, secondsOf(now));
    // index: chat_identities_pkey
    await tx.execute<never>(
      sql`update chat_identities set list_state = ${bytesParam(list.state)}
          where account_id = ${accountId}::uuid and identity = ${bytesParam(identity)}`,
    );
    return sealedUnder(checks, list);
  };
  return {
    hashOf: checks.hashOf,
    read: async (all) => {
      const said = listState === null ? [] : all.map(sayOf(checks, listState));
      return listState !== null && said.every(isSaid) ? said : (await readList()).read(all);
    },
  };
}
