import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { fakeCores, fakeHash, fakeLogKeys } from '../../../protected/testing/fake-core.ts';
import type { DeviceClass, ProtectedCore, UnixSeconds, Uuid } from '../../../protected/types.ts';
import type { Db } from '../../store/database.ts';
import { testDatabase } from '../../store/testing/database.ts';
import { NOW, host as storeHost, user } from '../../store/testing/world.ts';
import { holdDeviceOfSession } from '../sessions.ts';
import type { ActiveDevice } from '../sessions.ts';
import { secondsOf } from '../bytes.ts';
import { deviceLists } from '../devices.ts';
import type { ProtectedHost } from '../host.ts';
import { fakeChecks } from './fake-checks.ts';

// People with devices, whose keys are those of the core of tests, and a small application around them.

export const SECONDS: UnixSeconds = secondsOf(NOW);

/** The database of a file of tests, with the tables of protected chats. */
export function protectedDatabase(): () => Db {
  return testDatabase({ also: [new URL('./schema.sql', import.meta.url)] });
}

export const host: ProtectedHost = {
  checks: fakeChecks,
  newId: () => randomUUID(),
  isOpen: (part) =>
    sql`coalesce((select t.enabled from test_switches t where t.key = ${part}), true)`,
  emit: async (tx, note) => {
    await tx.execute(sql`insert into test_told (note) values (${JSON.stringify(note)}::jsonb)`);
  },
  wake: async (tx, { from, ...notice }) => {
    const woken = JSON.stringify({ woken: notice, but: from });
    await tx.execute(sql`insert into test_told (note) values (${woken}::jsonb)`);
  },
  store: storeHost,
  endSessions: async (tx, sessions) => {
    for (const session of sessions) {
      await tx.execute(
        sql`insert into test_told (note) values (${JSON.stringify({ ended: session })}::jsonb)`,
      );
    }
  },
};

export type Phone = { account: Uuid; session: Uuid; core: ProtectedCore };

const open = fakeCores();

/** A device with keys, on no list yet, in a session of its own. */
export async function phone(
  account: Uuid,
  deviceClass: Exclude<DeviceClass, 'recovery'> = 'ios',
): Promise<Phone> {
  const log = fakeLogKeys({ epoch: 0, root: fakeHash('root 0') });
  const core = await open({ account, deviceClass, keep: 'trusted', records: [], log });
  return { account, session: randomUUID(), core };
}

const lists = deviceLists(host);

/** A new account with one device on its list. */
export async function firstPhone(db: Db): Promise<Phone> {
  const one = await phone(await user(db));
  const { entry } = await one.core.lists.first(SECONDS);
  const added = await db.transaction((tx) =>
    lists.addEntry(tx, {
      accountId: one.account,
      sessionId: one.session,
      entry,
      expected: 0,
      now: NOW,
    }),
  );
  if (!added.ok) {
    throw new Error(`The first entry was refused: ${added.code}`);
  }
  await one.core.lists.accepted(entry);
  return one;
}

/** The device as the rules take it: that of the session. */
export async function deviceOf(db: Db, one: Phone): Promise<ActiveDevice> {
  const device = await db.transaction((tx) =>
    holdDeviceOfSession(tx, { accountId: one.account, sessionId: one.session }),
  );
  if (device === null) {
    throw new Error('This session is no device.');
  }
  return device;
}
