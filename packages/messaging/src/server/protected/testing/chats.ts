import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { fakeHash } from '../../../protected/testing/fake-core.ts';
import type { DeviceRef, Hash } from '../../../protected/types.ts';
import { uuidFloor } from '../../ids.ts';
import type { Db } from '../../store/database.ts';
import { createGroup } from '../../store/groups.ts';
import { NOW } from '../../store/testing/world.ts';
import { deviceLists } from '../devices.ts';
import { keyPackages } from '../packages.ts';
import { noteRoomMoved, readQueue } from '../queues.ts';
import { storePieces, treePieces } from '../trees.ts';
import { protectedWrites } from '../write.ts';
import type { RosterPerson } from '../host.ts';
import { makeFake } from './fake-checks.ts';
import type { ChangeIn, ChatOf, InvitationIn, StartIn, TextIn } from '../write.ts';
import { SECONDS, deviceOf, firstPhone, host, phone } from './world.ts';
import type { Phone } from './world.ts';

// Chats around the devices of tests. To the server every text and change is bytes, so these are any
// bytes; what the core makes of them has tests of its own.

export const writes = protectedWrites(host);
const { addEntry } = deviceLists(host);
const { storePackages } = keyPackages(host);

export const ref = (one: Phone): DeviceRef => ({
  account: one.account,
  device: one.core.device.device,
});

/** The id of a message made at that moment. */
export const messageId = (now = NOW): string =>
  uuidFloor(now).slice(0, 19) + randomUUID().slice(19);

/** Leaves packages of a device on the server, so that others can bring it in. */
export async function leavePackages(db: Db, one: Phone): Promise<void> {
  const device = await deviceOf(db, one);
  const made = await one.core.packages.make(2, true, SECONDS);
  const { packages } = made;
  const stored = await db.transaction((tx) => storePackages(tx, { device, packages, now: NOW }));
  if (!stored.ok) {
    throw new Error('The packages were refused.');
  }
}

/** An account with a device that others can bring into a chat. */
export async function person(db: Db): Promise<Phone> {
  const one = await firstPhone(db);
  await leavePackages(db, one);
  return one;
}

/** Stores a tree of two pieces and gives their names. */
export async function tree(db: Db, now = NOW): Promise<Hash[]> {
  const pieces = treePieces(host).namePieces([randomBytes(40), randomBytes(40)]) ?? [];
  await db.transaction((tx) =>
    storePieces(tx, { pieces: pieces.map((piece) => ({ ...piece, objectKey: null })), now }),
  );
  return pieces.map(({ hash }) => hash);
}

type Known = {
  account: string;
  role: RosterPerson['role'] | null;
  since: number | null;
  place: RosterPerson['role'] | null;
  isActive: boolean;
};

/**
 * The people of a group as the core of an honest device would have them after this. `by` leads the group,
 * or only names who follows its owner. `without`: whose devices go with it.
 */
export async function rosterFor(
  db: Db,
  room: string,
  given: { by: string; add?: readonly string[]; without?: readonly string[]; isStart?: boolean },
): Promise<RosterPerson[]> {
  const { by, add = [], without = [], isStart = false } = given;
  const known = await db.execute<Known>(
    sql`select u.id as account, said.role, said.since::float8 as since, m.role as place,
               u.status = 'active' as "isActive"
        from users u
        left join chat_people said on said.account_id = u.id and said.role is not null
          and said.queue_id = (select id from chat_queues where room_id = ${room}::uuid)
        left join room_members m on m.user_id = u.id and m.room_id = ${room}::uuid
          and m.status = 'active'
        where said.role is not null or m.role is not null order by u.id`,
    'objects',
  );
  const next = Math.max(0, ...known.map(({ since }) => since ?? 0)) + 1;
  const isLed = ['owner', 'admin'].includes(
    known.find(({ account }) => account === by)?.place ?? 'member',
  );
  return known.flatMap(({ account, role, since, place, isActive }) => {
    const belongs = place === 'owner' || (place !== null && isActive);
    if (!belongs && (role === null || isStart || without.includes(account))) {
      return [];
    }
    if (role !== null && since !== null && (place === null || place === role)) {
      return [{ account, role, since }];
    }
    const isBrought = isStart || (isLed && (role !== null || add.includes(account)));
    if (place !== null && (isBrought || (place === 'owner' && role !== null))) {
      return [{ account, role: place, since: next }];
    }
    return role === null || since === null ? [] : [{ account, role, since }];
  });
}
export const rosterBytes = (people: readonly RosterPerson[]): Uint8Array =>
  makeFake({ is: 'roster', people } as { is: string });

export async function invitationFor(
  db: Db,
  others: readonly Phone[],
  roster: readonly RosterPerson[] = [],
): Promise<InvitationIn | null> {
  return others.length === 0
    ? null
    : {
        welcome: randomBytes(20),
        roster: rosterBytes(roster),
        tree: await tree(db),
        devices: others.map((one) => ({ ...ref(one), secrets: randomBytes(20) })),
      };
}

export const TOKEN = new Uint8Array([7, 7, 7]);
const textWith = (): Pick<TextIn, 'message' | 'envelope' | 'removeHash' | 'files'> => ({
  message: messageId(),
  envelope: randomBytes(60),
  removeHash: fakeHash(TOKEN.join()),
  files: [],
});

/** The text that goes with a start. */
export const firstText = (change: Partial<TextIn> = {}): TextIn => ({
  ...textWith(),
  period: 1,
  epoch: 1,
  lists: 0,
  sendNumber: 1,
  ...change,
});

/** What the app says of somebody who may write to everybody. */
export const toPerson = (one: Phone, status: 'active' | 'request' = 'active'): ChatOf => ({
  kind: 'dm',
  person: one.account,
  mode: status,
  inTurn: () => Promise.resolve(),
  mayStart: () => Promise.resolve(status),
});

export async function start(
  db: Db,
  one: Phone,
  of: ChatOf,
  others: readonly Phone[],
  change: Partial<StartIn> & { chat?: string } = {},
) {
  const { chat = randomUUID(), ...rest } = change;
  const people =
    of.kind === 'group' ? await rosterFor(db, of.room, { by: one.account, isStart: true }) : [];
  const invitation = await invitationFor(db, others, people);
  const from: StartIn = {
    period: 1,
    epoch: others.length === 0 ? 0 : 1,
    previousPlace: null,
    invitation,
    roster: null,
    text: null,
    ...rest,
  };
  const device = await deviceOf(db, one);
  return db.transaction((tx) => writes.startChat(tx, { chat, of, device, start: from, now: NOW }));
}

/** Two people with an active chat. */
export async function two(db: Db, status: 'active' | 'request' = 'active') {
  const [ann, ben] = [await person(db), await person(db)];
  const begun = await start(db, ann, toPerson(ben, status), [ben], {
    text: status === 'request' ? firstText() : null,
  });
  if (!begun.ok) {
    throw new Error(`The chat was refused: ${begun.code}`);
  }
  return { ann, ben, chat: begun.queue.id, conversationId: begun.queue.conversationId ?? '' };
}

async function sentBy(db: Db, chat: string, one: Phone): Promise<number> {
  const [row] = await db.execute<{ sent: string }>(
    sql`select send_number as sent from chat_cursors
        where queue_id = ${chat}::uuid and device_id = ${one.core.device.device}::uuid`,
    'objects',
  );
  return Number(row?.sent ?? 0);
}

/** A text as this device sends it now, when it has missed nothing. */
export async function textOf(
  db: Db,
  chat: string,
  one: Phone,
  change: Partial<TextIn> = {},
): Promise<TextIn> {
  const queue = await readQueue(db, chat);
  return {
    ...textWith(),
    period: queue?.period ?? 1,
    epoch: queue?.epoch ?? 1,
    lists: queue?.lists ?? 1,
    sendNumber: (await sentBy(db, chat, one)) + 1,
    ...change,
  };
}

export async function send(db: Db, chat: string, one: Phone, text: TextIn, now = NOW) {
  const device = await deviceOf(db, one);
  return db.transaction((tx) => writes.storeText(tx, { queueId: chat, device, text, now }));
}

export const say = async (db: Db, chat: string, one: Phone, change: Partial<TextIn> = {}) =>
  send(db, chat, one, await textOf(db, chat, one, change));

export async function changeOf(
  db: Db,
  chat: string,
  one: Phone,
  who: { add?: readonly Phone[]; remove?: readonly DeviceRef[] } = {},
  change: Partial<ChangeIn> = {},
): Promise<ChangeIn> {
  const { period, epoch, lists, sendNumber } = await textOf(db, chat, one);
  const { add = [], remove = [] } = who;
  const room = (await readQueue(db, chat))?.roomId ?? null;
  const people =
    room === null
      ? []
      : await rosterFor(db, room, {
          by: one.account,
          add: add.map(({ account }) => account),
          without: remove.map(({ account }) => account),
        });
  return {
    period,
    epoch,
    lists,
    sendNumber,
    change: randomBytes(50),
    invitation: await invitationFor(db, add, people),
    roster: room === null || add.length > 0 || remove.length === 0 ? null : rosterBytes(people),
    removed: remove,
    isRenewal: who.add === undefined && who.remove === undefined,
    ...change,
  };
}

export async function put(db: Db, chat: string, one: Phone, change: ChangeIn, now = NOW) {
  const device = await deviceOf(db, one);
  return db.transaction((tx) => writes.storeChange(tx, { queueId: chat, device, change, now }));
}

export const change = async (
  db: Db,
  chat: string,
  one: Phone,
  who: { add?: readonly Phone[]; remove?: readonly DeviceRef[] } = {},
  now = NOW,
) => put(db, chat, one, await changeOf(db, chat, one, who), now);

/** Brings somebody into a group, as the application does it. */
export async function joinRoom(
  db: Db,
  room: string,
  account: string,
  role: 'admin' | 'member' = 'member',
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`insert into room_members (room_id, user_id, entry, role)
          values (${room}::uuid, ${account}::uuid, 'invite', ${role})`,
    );
    await noteRoomMoved(tx, room, [account]);
  });
}

/** A group of these people, the first of whom owns it, with the chat they write in. */
export async function group(db: Db, people: readonly Phone[]) {
  const [owner, ...others] = people;
  if (owner === undefined) {
    throw new Error('A group has an owner.');
  }
  const room = randomUUID();
  await db.transaction((tx) =>
    createGroup(tx, { roomId: room, ownerId: owner.account, name: 'Fixture group', now: NOW }),
  );
  for (const other of others) {
    await joinRoom(db, room, other.account);
  }
  const begun = await start(db, owner, { kind: 'group', room }, others);
  if (!begun.ok) {
    throw new Error(`The group was refused: ${begun.code}`);
  }
  return { room, chat: begun.queue.id };
}

/** The same account with a second device. How it comes onto the list has tests of its own. */
export async function secondPhone(db: Db, one: Phone): Promise<Phone> {
  const other = await phone(one.account, 'web');
  const code = await other.core.link.show(SECONDS, await one.core.lists.ownFrom(0));
  await one.core.link.read(code.text, code.offer, SECONDS);
  await one.core.chats.start({
    chat: randomUUID(),
    kind: 'own',
    period: 1,
    roster: [{ account: one.account, role: 'owner' }],
    packages: [],
    previousPlace: null,
    now: SECONDS,
  });
  const { entry } = await one.core.link.approve(code.request, SECONDS);
  const added = await db.transaction((tx) =>
    addEntry(tx, {
      accountId: one.account,
      sessionId: one.session,
      entry,
      expected: 1,
      letIn: { request: code.request, sessionId: other.session },
      now: NOW,
    }),
  );
  if (!added.ok) {
    throw new Error('The second phone was refused.');
  }
  await one.core.lists.accepted(entry);
  return other;
}
