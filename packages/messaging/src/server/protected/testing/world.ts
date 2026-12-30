import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { fakeCores } from '../../../protected/testing/fake-core.ts';
import type {
  DeviceActName,
  DeviceClass,
  ProtectedCore,
  UnixSeconds,
  Uuid,
} from '../../../protected/types.ts';
import type { Db } from '../../store/database.ts';
import { testDatabase } from '../../store/testing/database.ts';
import { NOW, user } from '../../store/testing/world.ts';
import { issueChallenge, signedActs } from '../acts.ts';
import type { ActiveDevice } from '../acts.ts';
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
  const core = await open({ account, deviceClass, keep: 'trusted', records: [], log: null });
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

/** What a device signs for a route, over a challenge of its session. */
export async function sign(
  db: Db,
  { session, core }: Phone,
  input: { act: DeviceActName; chat?: Uuid | null; body: string; count?: number; now?: Date },
) {
  const { act, chat = null, body, count = 1, now = NOW } = input;
  const { challenge } = await db.transaction((tx) =>
    issueChallenge(tx, { sessionId: session, now }),
  );
  const { signature } = await core.signAct({
    act,
    chat,
    challenge: Buffer.from(challenge).toString('base64url'),
    count,
    body,
  });
  return { act, chat, device: core.device.device, challenge, count, signature, body };
}

/** The device as the rules take it after a signed act. */
export async function actOf(db: Db, one: Phone, now = NOW): Promise<ActiveDevice> {
  const signed = await sign(db, one, { act: 'packages', body: '{}', now });
  const taken = await db.transaction((tx) =>
    signedActs(host).takeAct(tx, {
      accountId: one.account,
      sessionId: one.session,
      ...signed,
      now,
    }),
  );
  if (!taken.ok) {
    throw new Error(`The act was refused: ${taken.code}`);
  }
  return taken.device;
}
