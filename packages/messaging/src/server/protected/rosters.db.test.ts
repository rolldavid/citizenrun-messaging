import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Role, Uuid } from '../../protected/types.ts';
import { DAY_MS, NOW, later, user, waiting } from '../store/testing/world.ts';
import type { Tx } from '../store/database.ts';
import type { RosterPerson } from './host.ts';
import { holdQueue, noteAccountMoved, noteRoomMoved, readPeople, readQueue } from './queues.ts';
import { bookAfter, followerByKeys, keepRoster } from './rosters.ts';
import { endEnvelopes } from './ending.ts';
import { noteFetched, readEnvelopes } from './read.ts';
import {
  change,
  changeOf,
  group,
  invitationFor,
  joinRoom,
  leavePackages,
  person,
  put,
  ref,
  rosterBytes,
  say,
  secondPhone,
  writes,
} from './testing/chats.ts';
import { deviceOf, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { ChatRefusedError, SHARE_OF_ONE, takesTooMany } from './write.ts';

// What the server makes of the roster beside a change: who it says is in the group, and as what.

const db = protectedDatabase();
const no = (code: string) => ({ ok: false, code });
const ok = { ok: true };
const refused = no('members_changed');
const HOUR_MS = 3_600_000;

const people = async (count: number): Promise<Phone[]> => {
  const all: Phone[] = [];
  for (let n = 0; n < count; n += 1) all.push(await person(db()));
  return all;
};

/** A change of `by` with these people beside it, whatever they are. */
async function claim(
  chat: string,
  by: Phone,
  roster: readonly RosterPerson[],
  who: { add?: readonly Phone[]; remove?: readonly Phone[] } = {},
) {
  const { add = [], remove = [] } = who;
  const made = await changeOf(db(), chat, by, { add, remove: remove.map(ref) });
  const invitation = await invitationFor(db(), add, roster);
  return put(db(), chat, by, {
    ...made,
    ...{ invitation, roster: invitation === null ? rosterBytes(roster) : null, isRenewal: false },
  });
}

/** What the server has of each of them: `role since`. */
async function book(chat: string, ...of: Phone[]): Promise<(string | null)[]> {
  const rows = await db().execute<{ id: string; said: string }>(
    sql`select account_id as id, role || ' ' || since as said from chat_people
        where queue_id = ${chat}::uuid and role is not null`,
    'objects',
  );
  return of.map(({ account }) => rows.find(({ id }) => id === account)?.said ?? null);
}

async function setRole(room: string, one: Phone, role: 'owner' | 'admin' | 'member') {
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`update room_members set role = ${role}, role_since = now()
          where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
    );
    await noteRoomMoved(tx, room);
  });
}

/** One leaves the group; with an heir, who has it from then on. */
async function leave(room: string, one: Phone) {
  await db().transaction(async (tx) => {
    await tx.execute(
      sql`update room_members set status = 'left', role = 'member', ended_at = now()
          where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
    );
    await noteRoomMoved(tx, room);
  });
}

async function setStatus(one: Phone, status: string) {
  await db().transaction(async (tx) => {
    await tx.execute(sql`update users set status = ${status} where id = ${one.account}::uuid`);
    await noteAccountMoved(tx, one.account);
  });
}

async function askAgain(chat: string, one: Phone) {
  const { packages } = await one.core.packages.make(1, false, Math.floor(NOW.getTime() / 1_000));
  const device = await deviceOf(db(), one);
  const [made] = packages;
  expect(
    await db().transaction((tx) =>
      writes.askAgain(tx, {
        queueId: chat,
        device,
        package: made?.package ?? new Uint8Array(),
        now: NOW,
      }),
    ),
  ).toEqual(ok);
}

const as = (one: Phone, role: Role, since = 1): RosterPerson => ({
  account: one.account,
  role,
  since,
});

/** A new period of `by` with these people beside it. */
const begin = async (
  chat: string,
  by: Phone,
  others: readonly Phone[],
  roster: readonly RosterPerson[],
) => {
  const queue = await readQueue(db(), chat);
  const next = {
    ...{ period: (queue?.period ?? 0) + 1, epoch: 1, previousPlace: queue?.head ?? 0 },
    ...{ invitation: await invitationFor(db(), others, roster), roster: null, text: null },
  };
  const device = await deviceOf(db(), by);
  return db()
    .transaction((tx) => writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }))
    .catch((error: unknown) => {
      if (error instanceof ChatRefusedError) return error.refusal;
      throw error;
    });
};

describe('the roster beside a change', () => {
  it('gives the group to nobody who takes everybody in again without its owner', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { chat } = await group(db(), [ann, ben, cat, dan]);
    // After rubbish nobody can follow, and the phones of Cat and Dan ask by themselves.
    await change(db(), chat, ben);
    await askAgain(chat, cat);
    await askAgain(chat, dan);
    const before = await readQueue(db(), chat);
    const again = { add: [cat, dan], remove: [cat, dan] };
    const mine = [as(ben, 'owner'), as(cat, 'member'), as(dan, 'member')];
    for (const roster of [
      mine,
      [as(ben, 'owner', 2), ...mine.slice(1)],
      // He leaves her out and calls himself what he is.
      [as(ben, 'member'), ...mine.slice(1)],
    ]) {
      expect(await claim(chat, ben, roster, again)).toEqual(refused);
      // The same without saying that they go out first, which is good for a book that is wrong.
      expect(await claim(chat, ben, roster, { add: [cat, dan] })).toEqual(refused);
    }
    expect(await readQueue(db(), chat)).toEqual(before);
    // He names her, and himself beside or above her. The devices refuse that; the book does not have it.
    const above = [as(ann, 'member', 2), as(ben, 'owner', 2), ...mine.slice(1)];
    expect(await claim(chat, ben, above, again)).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual([
      'owner 1',
      'member 1',
      'member 1',
      'member 1',
    ]);
  });

  it('names nobody from outside the room, and gives roles only as the room has them', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    const [a, b, c] = [as(ann, 'owner'), as(ben, 'member'), as(cat, 'member')];
    expect(await claim(chat, ann, [a, b, c, as(dan, 'member', 2)])).toEqual(refused);
    // The room has another role by now, or not yet: that is for the devices, and in no book.
    expect(await claim(chat, ann, [a, as(ben, 'admin', 2), c])).toMatchObject(ok);
    await joinRoom(db(), room, dan.account);
    await setRole(room, ben, 'admin');
    expect(await claim(chat, cat, [a, as(ben, 'admin', 2), as(cat, 'owner', 2)])).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(['owner 1', 'member 1', 'member 1', null]);
    // Ben leads it by now. Of what is due one part may come alone.
    const d = as(dan, 'member', 2);
    expect(await claim(chat, ben, [a, b, c, d], { add: [dan] })).toMatchObject(ok);
    const rest = [a, as(ben, 'admin', 3), c, d];
    expect(await claim(chat, ann, rest)).toMatchObject(ok);
    const now = ['owner 1', 'admin 3', 'member 1', 'member 2'];
    expect(await book(chat, ann, ben, cat, dan)).toEqual(now);
    // A change that names nobody leaves the book as it is.
    expect(await change(db(), chat, cat)).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(now);
    // One that cannot be read, that lacks its sender or names somebody twice, is none.
    const bad = { ...(await changeOf(db(), chat, ann)), isRenewal: false };
    expect(await put(db(), chat, ann, { ...bad, roster: new Uint8Array([1]) })).toEqual(refused);
    expect(await claim(chat, ann, rest.slice(1))).toEqual(refused);
    expect(await claim(chat, ann, [...rest, d])).toEqual(refused);
  });

  it('leaves out nobody who belongs into the group, or whose device stays in it', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat, dan]);
    await setRole(room, ben, 'admin');
    await change(db(), chat, ann, { add: [] });
    const [a, b, c, d] = [
      as(ann, 'owner'),
      as(ben, 'admin', 2),
      as(cat, 'member'),
      as(dan, 'member'),
    ];
    expect(await claim(chat, ann, [a, b, d])).toEqual(refused);
    expect(await claim(chat, ann, [a, b, c, d])).toMatchObject(ok);
    await setStatus(cat, 'suspended');
    // Her phone is still inside.
    expect(await claim(chat, ann, [a, b, d])).toEqual(refused);
    expect(await claim(chat, ann, [a, b, d], { remove: [cat] })).toMatchObject(ok);
    // Back again she comes in like somebody new.
    await setStatus(cat, 'active');
    expect(await claim(chat, ann, [a, b, as(cat, 'member', 3), d], { add: [cat] })).toMatchObject(
      ok,
    );
    // The owner of a group stays its owner.
    await setStatus(ann, 'suspended');
    const without = [b, as(cat, 'member', 3), d];
    expect(await claim(chat, ben, without, { remove: [ann] })).toMatchObject(ok);
    expect(await book(chat, ann)).toEqual(['owner 1']);
    // Whoever left goes with anybody's change.
    await leave(room, dan);
    const rest = [a, b, as(cat, 'member', 3)];
    expect(await claim(chat, cat, rest, { remove: [dan] })).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(['owner 1', 'admin 2', 'member 3', null]);
  });

  it('may keep an account that is gone, and take it out', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await joinRoom(db(), room, dan.account, 'admin');
    await change(db(), chat, ann, { add: [dan] });
    await db().execute(sql`delete from room_members where user_id = ${dan.account}::uuid`);
    await db().execute(sql`delete from users where id = ${dan.account}::uuid`);
    const all = [as(ann, 'owner'), as(ben, 'member'), as(cat, 'member')];
    expect(await claim(chat, ben, [...all, as(dan, 'admin', 2)])).toMatchObject(ok);
    // The number of the one who is gone still counts for whoever comes with that change.
    const eve = await person(db());
    await joinRoom(db(), room, eve.account);
    const last = [...all, as(eve, 'member', 3)];
    expect(await claim(chat, ann, last, { add: [eve], remove: [dan] })).toMatchObject(ok);
  });

  it('lets any member name the owner whom the room has', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await leave(room, ann);
    await setRole(room, ben, 'owner');
    const without = [as(ben, 'member'), as(cat, 'member')];
    // She names herself, whom the room does not have as the owner.
    const wrong = [as(ben, 'member'), as(cat, 'owner', 2)];
    expect(await claim(chat, cat, wrong, { remove: [ann] })).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat)).toEqual([null, 'member 1', 'member 1']);
    expect(await claim(chat, cat, without)).toMatchObject(ok);
    expect(await claim(chat, cat, [as(ben, 'owner', 2), as(cat, 'member')])).toMatchObject(ok);
    // Given away by hand, by whoever had it: both roles with one change.
    await setRole(room, ben, 'member');
    await setRole(room, cat, 'owner');
    expect(await claim(chat, ben, [as(ben, 'member', 3), as(cat, 'owner', 3)])).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat)).toEqual([null, 'member 3', 'owner 3']);
  });
});

it('gives the group to the longest member, and whoever was an admin in between starts anew', async () => {
  const [ann, ben, cat] = ((await people(3)) as [Phone, Phone, Phone]).toSorted((a, b) =>
    a.account < b.account ? -1 : 1,
  ) as [Phone, Phone, Phone];
  const { room, chat } = await group(db(), [ann, ben, cat]);
  const next = () =>
    db().transaction((tx) => followerByKeys(tx, { roomId: room, ownerId: ann.account }));
  // Both came with the first roster: the smaller account.
  expect(await next()).toBe(ben.account);
  await setRole(room, ben, 'admin');
  const [a, c] = [as(ann, 'owner'), as(cat, 'member')];
  expect(await claim(chat, ann, [a, as(ben, 'admin', 2), c])).toMatchObject(ok);
  await setRole(room, ben, 'member');
  // The room has his new role, and the keys do not yet: every device still names him.
  expect(await next()).toBe(ben.account);
  expect(await claim(chat, ann, [a, as(ben, 'member', 3), c])).toMatchObject(ok);
  expect(await next()).toBe(cat.account);
  await leave(room, cat);
  expect(await next()).toBe(ben.account);
});

it('names who follows only once a change that is being stored has its end', async () => {
  const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
  const { room, chat } = await group(db(), [ann, ben, cat]);
  let next: Promise<string | null> | undefined;
  await db().transaction(async (tx) => {
    await holdQueue(tx, chat);
    const roster = [as(ann, 'owner'), as(ben, 'member', 3), as(cat, 'admin', 2)];
    await keepRoster(tx, chat, roster);
    next = db().transaction((other) =>
      followerByKeys(other, { roomId: room, ownerId: ann.account }),
    );
    await waiting(db());
  });
  expect(await next).toBe(cat.account);
});

describe('a roster that lies', () => {
  /** Ann owns it, Ben is an admin; Cat and Dan are members. */
  const four = async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat, dan]);
    await setRole(room, ben, 'admin');
    const all = [as(ann, 'owner'), as(ben, 'admin', 2), as(cat, 'member'), as(dan, 'member')];
    expect(await claim(chat, ann, all)).toMatchObject(ok);
    return { ann, ben, cat, dan, room, chat, all };
  };
  const next = (room: string, owner: Phone) =>
    db().transaction((tx) => followerByKeys(tx, { roomId: room, ownerId: owner.account }));

  it('gives a member no group, by taking everybody out or by a period of their own', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const mine = [as(dan, 'owner', 3)];
    const away = { remove: [ann, ben, cat] };
    expect(await claim(chat, dan, mine, away)).toEqual(refused);
    expect(await claim(chat, dan, all.slice(2), { remove: [ann, ben] })).toEqual(refused);
    expect(await begin(chat, dan, [], mine)).toEqual(refused);
    expect(await begin(chat, dan, [ann, ben, cat], all)).toEqual(refused);
    // An admin who was made a member begins none either, whatever the last roster says.
    await setRole(room, ben, 'member');
    expect(await begin(chat, ben, [ann, cat, dan], all)).toEqual(refused);
    expect(await book(chat, ann, ben, cat, dan)).toEqual([
      ...['owner 1', 'admin 2', 'member 1', 'member 1'],
    ]);
    expect(await say(db(), chat, ann)).toMatchObject(ok);
    const now = [as(ann, 'owner'), as(ben, 'member', 3), ...all.slice(2)];
    expect(await begin(chat, ann, [ben, cat, dan], now)).toMatchObject(ok);
  });

  it.each(['an admin', 'a member who was an admin'])(
    'with a false number, by %s, changes no number and stops no true roster',
    async (who) => {
      const { ann, ben, cat, dan, room, chat, all } = await four();
      const [a, b, c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
      const eve = await person(db());
      await joinRoom(db(), room, eve.account);
      const isAdmin = who === 'an admin';
      if (!isAdmin) await setRole(room, ben, 'member');
      const own = isAdmin ? b : as(ben, 'member', 3);
      const lie = isAdmin
        ? [a, as(ben, 'admin', 1), as(cat, 'member', 9), d, as(eve, 'member', 77)]
        : [a, as(ben, 'member', 77), c, d];
      expect(await claim(chat, ben, lie)).toMatchObject(ok);
      const withEve = [a, own, c, d, as(eve, 'member', 3)];
      expect(await claim(chat, ann, withEve, { add: [eve] })).toMatchObject(ok);
      expect(await book(chat, ann, ben, cat, dan, eve)).toEqual([
        ...['owner 1', isAdmin ? 'admin 2' : 'member 3', 'member 1', 'member 1', 'member 3'],
      ]);
      await leave(room, dan);
      const left = withEve.filter(({ account }) => account !== dan.account);
      expect(await claim(chat, ann, left, { remove: [dan] })).toMatchObject(ok);
      expect(await begin(chat, ann, [ben, cat, eve], left)).toMatchObject(ok);
    },
  );

  it('of an admin gives nobody an earlier place, nor takes one away', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    await setRole(room, cat, 'admin');
    const [a, b, , d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    expect(await claim(chat, ann, [a, b, as(cat, 'admin', 3), d])).toMatchObject(ok);
    // Cat has come after Ben, and says otherwise in every way she can.
    for (const lie of [
      [a, as(ben, 'admin', 9), as(cat, 'admin', 1), d],
      [a, as(ben, 'member', 4), as(cat, 'admin', 3), d],
      [as(ann, 'member', 4), b, as(cat, 'owner', 4), d],
    ]) {
      expect(await claim(chat, cat, lie)).toMatchObject(ok);
      expect(await begin(chat, cat, [ann, ben, dan], lie)).toMatchObject(ok);
      expect(await next(room, ann)).toBe(ben.account);
    }
    expect(await book(chat, ann, ben, cat, dan)).toEqual([
      ...['owner 1', 'admin 2', 'admin 3', 'member 1'],
    ]);
  });

  it('counts no role that the room took back before the change arrived, as the one difference', async () => {
    const { ann, ben, cat, dan, chat, room, all } = await four();
    const [a, b, c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    // The room made Cat an admin and a member again while Ann's change was on its way.
    expect(await claim(chat, ann, [a, b, as(cat, 'admin', 3), d])).toMatchObject(ok);
    expect(await claim(chat, ann, [a, b, as(cat, 'member', 4), d])).toMatchObject(ok);
    // The devices have her at 4 by now. The server neither refuses such a role nor believes it.
    expect(await book(chat, cat, dan)).toEqual(['member 1', 'member 1']);
    // It could matter only without an owner and an admin, and then the room's owner begins a period.
    await leave(room, ben);
    await leave(room, ann);
    await setRole(room, cat, 'owner');
    const now = [as(cat, 'owner', 5), d];
    expect(await begin(chat, cat, [dan], now)).toMatchObject(ok);
    expect(await book(chat, cat, dan)).toEqual(['owner 3', 'member 1']);
    expect(c.role).toBe('member');
  });

  it('of an admin gives no role before the owner brings it into the keys', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const eve = await person(db());
    await setRole(room, cat, 'admin');
    await setRole(room, dan, 'admin');
    await joinRoom(db(), room, eve.account, 'admin');
    const [a, b, c] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    const early = [a, b, c, as(dan, 'admin', 3), as(eve, 'admin', 3)];
    expect(await claim(chat, dan, early)).toMatchObject(ok);
    expect(await book(chat, cat, dan, eve)).toEqual(['member 1', 'member 1', null]);
    // One change of the owner brings all three: one number.
    const both = [a, b, as(cat, 'admin', 3), as(dan, 'admin', 3), as(eve, 'admin', 3)];
    expect(await claim(chat, ann, both, { add: [eve] })).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan, eve)).toEqual([
      ...['owner 1', 'admin 2', 'admin 3', 'admin 3', 'admin 3'],
    ]);
  });

  describe('and lacks another admin', () => {
    /** Ben has been an admin since 2 and Cat since 3: he follows Ann. */
    const twoAdmins = async () => {
      const all = await four();
      const { ann, cat, room, chat } = all;
      await setRole(room, cat, 'admin');
      const [a, b, , d] = all.all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
      const c = as(cat, 'admin', 3);
      expect(await claim(chat, ann, [a, b, c, d])).toMatchObject(ok);
      return { ...all, all: [a, b, c, d], without: [a, c, d] };
    };
    const takeOffList = async (one: Phone) => {
      const device = await deviceOf(db(), one);
      await db().execute(
        sql`update chat_devices set status = 'removed', removed_at = now(), session_id = null
            where id = ${device.id}::uuid`,
      );
      await db().transaction((tx) => noteAccountMoved(tx, one.account));
      return async () => {
        await db().execute(
          sql`update chat_devices set status = 'active', removed_at = null
              where id = ${device.id}::uuid`,
        );
        await db().transaction((tx) => noteAccountMoved(tx, one.account));
      };
    };

    it('whom a period left out keeps his place', async () => {
      const { ann, ben, cat, dan, room, chat, all, without } = await twoAdmins();
      expect(await begin(chat, cat, [ann, dan], all)).toMatchObject(ok);
      expect(await claim(chat, cat, without)).toMatchObject(ok);
      expect(await claim(chat, ann, all, { add: [ben] })).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual(['admin 2', 'admin 3']);
      expect(await next(room, ann)).toBe(ben.account);
    });

    it('who is changing his phone keeps his place, whatever he is said to be when he is back', async () => {
      const { ann, ben, cat, dan, room, chat, all, without } = await twoAdmins();
      const putBack = await takeOffList(ben);
      expect(await claim(chat, dan, all, { remove: [ben] })).toMatchObject(ok);
      expect(await claim(chat, cat, without)).toMatchObject(ok);
      await putBack();
      const lie = [...without, as(ben, 'member', 4)];
      expect(await claim(chat, cat, lie, { add: [ben] })).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual(['admin 2', 'admin 3']);
      expect(await next(room, ann)).toBe(ben.account);
    });

    it('who is suspended keeps his place, unless the owner takes him out', async () => {
      const { ann, ben, cat, chat, all, without } = await twoAdmins();
      await setStatus(ben, 'suspended');
      expect(await claim(chat, cat, without, { remove: [ben] })).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual(['admin 2', 'admin 3']);
      expect(await claim(chat, ann, without)).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual([null, 'admin 3']);
      await setStatus(ben, 'active');
      const again = all.map((one) => (one.account === ben.account ? as(ben, 'admin', 4) : one));
      expect(await claim(chat, ann, again, { add: [ben] })).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual(['admin 4', 'admin 3']);
    });

    it('beside a start that takes a whole step keeps the place of everybody', async () => {
      const { ann, ben, cat, room, chat, all } = await twoAdmins();
      const more = await people(PROTECTED_LIMITS.addPerChange);
      for (const one of more) await joinRoom(db(), room, one.account);
      const few = [...all.slice(2, 3), ...more.map((one) => as(one, 'member', 4))];
      expect(await begin(chat, cat, more, few)).toMatchObject(ok);
      expect(await book(chat, ann, ben, cat)).toEqual(['owner 1', 'admin 2', 'admin 3']);
      expect(await next(room, ann)).toBe(ben.account);
    }, 60_000);

    it('or has him as a member once he left and is back as one, gives him a new number', async () => {
      const { ann, ben, cat, dan, room, chat, without } = await twoAdmins();
      await leave(room, ben);
      // A changed app takes his phone out and says nothing of the people.
      const made = await changeOf(db(), chat, dan, { remove: [ref(ben)] });
      const silent = { ...made, roster: null, invitation: null, isRenewal: false };
      expect(await put(db(), chat, dan, silent)).toMatchObject(ok);
      await db().execute(
        sql`update room_members set status = 'active', ended_at = null
            where room_id = ${room}::uuid and user_id = ${ben.account}::uuid`,
      );
      await db().transaction((tx) => noteRoomMoved(tx, room));
      const back = [...without, as(ben, 'member', 4)];
      expect(await claim(chat, cat, back, { add: [ben] })).toMatchObject(ok);
      expect(await book(chat, ben, cat)).toEqual(['member 4', 'admin 3']);
      expect(await next(room, ann)).toBe(cat.account);
    });
  });

  it('about somebody who left gives them nothing', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    await setRole(room, ben, 'member');
    // Ben's only phone comes off his list, and a change takes it out. He is in the group all the same.
    const device = await deviceOf(db(), ben);
    await db().execute(
      sql`update chat_devices set status = 'removed', removed_at = now(), session_id = null where id = ${device.id}::uuid`,
    );
    await db().transaction((tx) => noteAccountMoved(tx, ben.account));
    expect(await claim(chat, dan, all, { remove: [ben] })).toMatchObject(ok);
    await leave(room, ben);
    // A member's device may not take him out as a person, so it goes on naming him.
    expect(await claim(chat, dan, all)).toMatchObject(ok);
    // A period begins without him.
    expect(await begin(chat, ann, [cat, dan], all)).toEqual(refused);
    // He does not follow the owner, though he stands before the others.
    expect(await next(room, ann)).toBe([cat, dan].map(({ account }) => account).sort()[0]);
    // Neither does his name bring a device in, nor is anything given to one or anybody told of him.
    const phone = { account: ben.account, device: ben.core.device.device };
    await db().execute(
      sql`update chat_devices set status = 'active', removed_at = null where id = ${device.id}::uuid`,
    );
    expect(await claim(chat, dan, all, { add: [ben] })).toEqual(refused);
    expect(await say(db(), chat, ann)).toMatchObject(ok);
    const got = await readEnvelopes(db(), {
      ...{ accountId: ben.account, deviceId: phone.device },
      queues: [{ chat, after: 0 }],
    });
    expect(got.queues).toEqual([]);
    const shown = (await readPeople(db(), chat, null))?.people ?? [];
    expect(shown.some(({ account }) => account === ben.account)).toBe(false);
    // Whoever leads the group takes him out, and then nobody names him any more.
    const rest = all.filter(({ account }) => account !== ben.account);
    expect(await claim(chat, ann, rest)).toMatchObject(ok);
    expect(await claim(chat, dan, all)).toEqual(refused);
  });

  it('lets the owner of the room lead a group whose keys name another one', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    await leave(room, ann);
    // The room names Ben, and the devices would name Cat. First Ben begins a period as the room has it.
    await setRole(room, ben, 'owner');
    const [, , c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    expect(await begin(chat, ben, [cat, dan], [as(ben, 'owner', 3), c, d])).toMatchObject(ok);
    expect(await book(chat, ben, cat, dan)).toEqual(['owner 3', 'member 1', 'member 1']);
    // Or he hands it to her, and a change of her own says so.
    await setRole(room, ben, 'admin');
    await setRole(room, cat, 'owner');
    const hers = [as(ben, 'admin', 4), as(cat, 'owner', 4), d];
    expect(await claim(chat, cat, hers)).toMatchObject(ok);
    expect(await book(chat, ben, cat, dan)).toEqual(['admin 4', 'owner 4', 'member 1']);
  });
});

describe('the roster of a new period', () => {
  it('has the roles and the numbers of before, and everybody', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await setRole(room, ben, 'admin');
    expect(
      await claim(chat, ann, [as(ann, 'owner'), as(ben, 'admin', 2), as(cat, 'member')]),
    ).toMatchObject(ok);
    const [a, b, c] = [as(ann, 'owner'), as(ben, 'admin', 2), as(cat, 'member')];
    for (const roster of [
      [b, c],
      [a, b],
      [a, b, c, as(dan, 'member', 3)],
    ]) {
      expect(await begin(chat, ben, [ann, cat], roster)).toEqual(refused);
    }
    // Other roles and numbers than those of before: the devices ask each person, the book stays.
    for (const roster of [
      [as(ann, 'admin', 3), as(ben, 'owner', 3), c],
      [a, as(ben, 'admin', 1), c],
      [a, b, as(cat, 'member', 3)],
    ]) {
      expect(await begin(chat, ben, [ann, cat], roster)).toMatchObject(ok);
      expect(await book(chat, ann, ben, cat)).toEqual(['owner 1', 'admin 2', 'member 1']);
    }
    await joinRoom(db(), room, dan.account);
    // Somebody who is suspended may be left out, and the owner may not.
    await setStatus(ann, 'suspended');
    await setStatus(cat, 'suspended');
    expect(await begin(chat, ben, [dan], [b, as(dan, 'member', 3)])).toEqual(refused);
    expect(await begin(chat, ben, [dan], [a, b])).toEqual(refused);
    expect(await begin(chat, ben, [dan], [a, b, as(dan, 'member', 3)])).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(['owner 1', 'admin 2', null, 'member 3']);
    // What the next one begins with is given out, and nothing where the room has another role by now.
    const since = async () =>
      Object.fromEntries(
        ((await readPeople(db(), chat, null))?.people ?? []).map((one) => [one.account, one.since]),
      );
    expect(await since()).toEqual({
      ...{ [ann.account]: 1, [ben.account]: 2, [cat.account]: null, [dan.account]: 3 },
    });
    await setRole(room, dan, 'admin');
    expect((await since())[dan.account]).toBeNull();
  });

  it('may lack somebody nobody can name, and stands beside one that a device begins alone', async () => {
    const [ann, ben] = (await people(2)) as [Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben]);
    await joinRoom(db(), room, await user(db()));
    const both = [as(ann, 'owner'), as(ben, 'member')];
    expect(await begin(chat, ann, [ben], both)).toMatchObject(ok);
    const beginAlone = async (roster: Uint8Array | null) => {
      const queue = await readQueue(db(), chat);
      const next = {
        ...{ period: (queue?.period ?? 0) + 1, epoch: 0, previousPlace: queue?.head ?? 0 },
        ...{ invitation: null, roster, text: null },
      };
      const device = await deviceOf(db(), ann);
      return db().transaction((tx) =>
        writes.startPeriod(tx, { queueId: chat, device, start: next, now: NOW }),
      );
    };
    expect(await beginAlone(rosterBytes(both))).toMatchObject(ok);
    expect(await book(chat, ann, ben)).toEqual(['owner 1', 'member 1']);
    await expect(beginAlone(rosterBytes(both.slice(0, 1)))).rejects.toThrow(ChatRefusedError);
    await expect(beginAlone(null)).rejects.toThrow(ChatRefusedError);
    // The book keeps what it had, and a role that the room does not have is not written down.
    expect(await claim(chat, ann, [as(ann, 'owner'), as(ben, 'admin')], { add: [ben] })).toEqual(
      expect.objectContaining(ok),
    );
    expect(await book(chat, ann, ben)).toEqual(['owner 1', 'member 1']);
  });
});

const byAccount = (a: { account: Uuid }, b: { account: Uuid }): number =>
  a.account < b.account ? -1 : 1;

// The same cases as those of the core and of the core of tests.
type Told = { account: Uuid; role: Role; since: number };
const cases = JSON.parse(
  readFileSync(new URL('../../../../protected-core/check/heirs.json', import.meta.url), 'utf8'),
) as {
  numbers: { title: string; before: Told[]; after: Told[] }[];
  heirs: {
    title: string;
    roster: Told[];
    gone: Uuid[];
    suspended: Uuid[];
    heir: Uuid | null;
  }[];
};

const { histories } = JSON.parse(
  readFileSync(new URL('../../../../protected-core/check/histories.json', import.meta.url), 'utf8'),
) as {
  histories: {
    title: string;
    /** `left`: who had gone out of the room before. */
    steps: { by: Uuid; left: Uuid[]; people: Told[] }[];
    gone: Uuid[];
    heir: Uuid;
  }[];
};

/** The people of a case with accounts of their own, in the same order of ids, and a chat for them. */
async function placed(told: readonly Told[]) {
  const ids = [...new Set(told.map(({ account }) => account))].sort();
  const own = new Map<Uuid, Uuid>();
  for (const id of ids) {
    const fresh = randomUUID();
    own.set(id, id.slice(0, 8) + fresh.slice(8));
  }
  const as = (one: Uuid): Uuid => own.get(one) ?? randomUUID();
  for (const id of own.values()) {
    await db().execute(sql`delete from users where id = ${id}::uuid`);
    await db().execute(sql`insert into users (id) values (${id}::uuid)`);
  }
  const [room, chat] = [randomUUID(), randomUUID()];
  await db().execute(
    sql`insert into rooms (id, kind, name) values (${room}::uuid, 'group', 'Fixture group')`,
  );
  await db().execute(
    sql`insert into chat_queues (id, kind, room_id) values (${chat}::uuid, 'group', ${room}::uuid)`,
  );
  return { as, room, chat, ids };
}

describe('the cases of the core', () => {
  it.each(cases.numbers)('numbers: $title', async ({ before, after }) => {
    const { as, room, chat } = await placed([...before, ...after]);
    const own = (told: readonly Told[]) =>
      told.map((one) => ({ ...one, account: as(one.account) }));
    const [first] = after;
    const account = as(first?.account ?? '');
    for (const { account: id, role } of own(after)) {
      if (role !== 'invited') {
        await db().execute(
          sql`insert into room_members (room_id, user_id, entry, role)
              values (${room}::uuid, ${id}::uuid, 'invite', ${role})`,
        );
      }
    }
    const kept = await db().transaction(async (tx) => {
      await keepRoster(tx, chat, own(before));
      const given = { queue: { id: chat, roomId: room }, account, sender: 'owner' as const };
      // Whatever the numbers beside it say, the server counts by itself.
      const wrong = own(after).map((one) => ({ ...one, since: one.since + 7 }));
      const rest = { isStart: false, added: [], removed: [], now: NOW, people: wrong };
      return bookAfter(tx, { ...given, ...rest });
    });
    expect(kept?.toSorted(byAccount)).toEqual(own(after).toSorted(byAccount));
  });

  it.each(histories)('a history: $title', async ({ steps, gone, heir }) => {
    const everybody = steps.flatMap(({ people: told }) => told);
    const { as, room, chat } = await placed(everybody);
    /** The room is as the change beside it says, before the change is there. */
    const settle = async (tx: Tx, told: readonly Told[]) => {
      await tx.execute(sql`delete from room_members where room_id = ${room}::uuid`);
      await tx.execute(sql`delete from room_invitations where room_id = ${room}::uuid`);
      const [owner] = told;
      for (const { account, role } of told) {
        await tx.execute(
          role === 'invited'
            ? sql`insert into room_invitations
                    (id, room_id, group_name, inviter_id, invitee_id, silent, expires_at)
                  values (gen_random_uuid(), ${room}::uuid, 'Fixture group',
                          ${as(owner?.account ?? '')}::uuid, ${as(account)}::uuid, false,
                          ${NOW.toISOString()}::timestamptz + interval '1 day')`
            : sql`insert into room_members (room_id, user_id, entry, role)
                  values (${room}::uuid, ${as(account)}::uuid, 'invite', ${role})`,
        );
      }
    };
    await db().transaction(async (tx) => {
      const queue = { id: chat, roomId: room };
      for (const [n, { by, people: told }] of steps.entries()) {
        await settle(tx, told);
        const sender = told.find(({ account }) => account === by)?.role;
        const book = await bookAfter(tx, {
          ...{ queue, account: as(by), added: [], removed: [], now: NOW, isStart: n === 0 },
          sender: sender === 'invited' || sender === undefined ? null : sender,
          // The numbers beside it are wrong, for the server reads none.
          people: told.map((one) => ({ ...one, account: as(one.account), since: 99 })),
        });
        const right = told.map((one) => ({ ...one, account: as(one.account) }));
        expect(book?.toSorted(byAccount), String(n)).toEqual(right.toSorted(byAccount));
        await keepRoster(tx, chat, book ?? []);
      }
      const last = steps.at(-1)?.people ?? [];
      await settle(
        tx,
        last.filter(({ account }) => !gone.includes(account)),
      );
      const owner = last.find(({ role }) => role === 'owner');
      const next = await followerByKeys(tx, { roomId: room, ownerId: as(owner?.account ?? '') });
      expect(next).toBe(as(heir));
    });
  });

  it.each(cases.heirs)('who follows: $title', async ({ roster, gone, suspended, heir }) => {
    const { as, room, chat } = await placed(roster);
    await db().transaction((tx) =>
      keepRoster(
        tx,
        chat,
        roster.map((one) => ({ ...one, account: as(one.account) })),
      ),
    );
    for (const { account, role } of roster) {
      if (role !== 'invited' && !gone.includes(account)) {
        // Whatever the room says of roles: the keys decide.
        await db().execute(
          sql`insert into room_members (room_id, user_id, entry, role)
              values (${room}::uuid, ${as(account)}::uuid, 'invite', 'member')`,
        );
      }
      if (suspended.includes(account)) {
        await db().execute(
          sql`update users set status = 'suspended' where id = ${as(account)}::uuid`,
        );
      }
    }
    const owner = roster.find(({ role }) => role === 'owner');
    const next = await db().transaction((tx) =>
      followerByKeys(tx, { roomId: room, ownerId: as(owner?.account ?? '') }),
    );
    const isOwnerLeft = roster.some(
      ({ account, role }) => role === 'owner' && !gone.includes(account),
    );
    // While an owner is left nobody follows, and the server does not ask.
    if (!isOwnerLeft) expect(next).toBe(heir === null ? null : as(heir));
  });
});

describe('what one person may do', () => {
  it('leaves the changes and the renewals of the group to the others', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { chat } = await group(db(), [ann, ben, cat]);
    // Again and again he says that he brings in a phone that is inside already.
    for (let n = 0; n < SHARE_OF_ONE.changes; n += 1) {
      expect(await change(db(), chat, ben, { add: [cat] })).toMatchObject(ok);
    }
    expect(await change(db(), chat, ben, { add: [cat] })).toEqual(no('too_many_changes'));
    for (let n = 0; n < SHARE_OF_ONE.renewals; n += 1) {
      expect(await change(db(), chat, ben)).toMatchObject(ok);
    }
    expect(await change(db(), chat, ben)).toEqual(no('later'));
    const [counted] = await db().execute(
      sql`select renewals_first as renewals, changes from chat_queues where id = ${chat}::uuid`,
      'objects',
    );
    expect(counted).toEqual({ renewals: SHARE_OF_ONE.renewals, changes: 0 });
    for (const one of [ann, cat]) {
      expect(await change(db(), chat, one, { add: one === ann ? [cat] : [ben] })).toMatchObject(ok);
      expect(await change(db(), chat, one)).toMatchObject(ok);
    }
    // His share is there again with the next hour, and with the next day.
    expect(await change(db(), chat, ben, { add: [cat] }, later(HOUR_MS))).toMatchObject(ok);
    expect(await change(db(), chat, ben, {}, later(HOUR_MS))).toEqual(no('later'));
    expect(await change(db(), chat, ben, {}, later(DAY_MS))).toMatchObject(ok);
  });
});

describe('what one person may do of what moves devices', () => {
  it('counts taking a device in again for whoever does it, and nobody newly brought in', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    const again = async (by: Phone, now = NOW) => {
      await askAgain(chat, cat);
      return change(db(), chat, by, { add: [cat], remove: [ref(cat)] }, now);
    };
    for (let n = 0; n < SHARE_OF_ONE.changes; n += 1) expect(await again(ben)).toMatchObject(ok);
    expect(await again(ben)).toEqual(no('too_many_changes'));
    // Without saying that it goes out first it is the same.
    expect(await change(db(), chat, ben, { add: [cat] })).toEqual(no('too_many_changes'));
    // The others are not kept from it, nor is he from what is due.
    expect(await again(ann)).toMatchObject(ok);
    await joinRoom(db(), room, dan.account, 'admin');
    await setRole(room, ben, 'admin');
    expect(await change(db(), chat, ben, { add: [dan] })).toMatchObject(ok);
    await leave(room, dan);
    expect(await change(db(), chat, ben, { remove: [ref(dan)] })).toMatchObject(ok);
    expect(await again(ben, later(HOUR_MS))).toMatchObject(ok);
  });

  it('counts the periods somebody begins, and names who began them', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await setRole(room, ben, 'admin');
    const roster = [as(ann, 'owner'), as(ben, 'member'), as(cat, 'member')];
    for (let n = 0; n < SHARE_OF_ONE.changes; n += 1) {
      expect(await begin(chat, ben, [ann, cat], roster)).toMatchObject(ok);
    }
    expect(await begin(chat, ben, [ann, cat], roster)).toEqual(no('too_many_changes'));
    expect(await begin(chat, ann, [ben, cat], roster)).toMatchObject(ok);
    const got = await readsFrom(chat, cat, 0);
    expect(got.map(({ sender }) => sender)).toEqual([
      ...[ann, ...Array.from({ length: SHARE_OF_ONE.changes }, () => ben), ann].map(ref),
    ]);
  });
});

const readsFrom = async (chat: string, one: Phone, after: number) => {
  const { id: deviceId } = await deviceOf(db(), one);
  const asked = { accountId: one.account, deviceId, queues: [{ chat, after }] };
  return (await readEnvelopes(db(), asked)).queues[0]?.envelopes ?? [];
};

describe('what a device is given of the time it was not in the group', () => {
  const comesBack = (room: string, one: Phone) =>
    db().transaction(async (tx) => {
      await tx.execute(
        sql`update room_members set status = 'active', ended_at = null
            where room_id = ${room}::uuid and user_id = ${one.account}::uuid`,
      );
      await noteRoomMoved(tx, room);
    });
  const text = async (chat: string, by: Phone) => {
    expect(await say(db(), chat, by)).toMatchObject(ok);
  };
  const given = async (chat: string, one: Phone, after = 0) =>
    (await readsFrom(chat, one, after)).map(
      ({ place, kind, bytes }) => `${String(place)} ${kind}${bytes === null ? ' empty' : ''}`,
    );

  it('names nothing of before to a newcomer', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben]);
    await text(chat, ann);
    await change(db(), chat, ben);
    await joinRoom(db(), room, cat.account);
    expect(await given(chat, cat)).toEqual([]);
    expect(await change(db(), chat, ann, { add: [cat] })).toMatchObject(ok);
    await text(chat, ben);
    expect(await given(chat, cat)).toEqual(['4 change', '5 text']);
    // Whoever is only taken in again still gets what came until then.
    await askAgain(chat, ben);
    await change(db(), chat, ann, { add: [ben], remove: [ref(ben)] });
    expect((await given(chat, ben)).length).toBe(6);
  });

  it('gives nothing from between to somebody who left and came back', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await text(chat, ann);
    await leave(room, cat);
    // Her keys are in the group still, and the texts of the other members are sealed for them.
    await text(chat, ben);
    expect(await given(chat, cat)).toEqual([]);
    // Back before a change took her out: she goes on, without the text from between.
    await comesBack(room, cat);
    await text(chat, ben);
    expect(await given(chat, cat)).toEqual(['1 start empty', '2 text', '3 text empty', '4 text']);
    // Out once more, and this time out of the keys as well.
    await leave(room, cat);
    expect(await change(db(), chat, ann, { remove: [ref(cat)] })).toMatchObject(ok);
    await text(chat, ann);
    await comesBack(room, cat);
    expect(await given(chat, cat)).toEqual([]);
    expect(await change(db(), chat, ann, { add: [cat] })).toMatchObject(ok);
    await text(chat, ann);
    expect(await given(chat, cat)).toEqual(['7 change', '8 text']);
  });

  it('keeps somebody out who is let back in by one of two, and waits for nobody who left', async () => {
    const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    await setStatus(ben, 'suspended');
    await leave(room, ben);
    await text(chat, cat);
    await setStatus(ben, 'active');
    await text(chat, cat);
    expect(await given(chat, ben)).toEqual([]);
    // The others have fetched it all. Ben, out of the room, does not keep it on the server.
    for (const one of [ann, cat]) {
      const { id: deviceId } = await deviceOf(db(), one);
      const queues = [{ chat, place: 3 }];
      await db().transaction((tx) => noteFetched(tx, { deviceId, queues }));
    }
    const swept = await db().transaction((tx) =>
      endEnvelopes(tx, { now: NOW, after: null, chats: 1_000 }),
    );
    expect(swept.ended).toBeGreaterThan(0);
    expect(await db().$count(sql`chat_envelopes where queue_id = ${chat}::uuid`)).toBe(0);
    await comesBack(room, ben);
    await text(chat, ann);
    expect(await given(chat, ben)).toEqual(['4 text']);
  });
});

it('a period may leave a device of somebody out, and it comes in when there is room', async () => {
  const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
  const { chat } = await group(db(), [ann, ben, cat]);
  const tablet = await secondPhone(db(), cat);
  await leavePackages(db(), tablet);
  const roster = [as(ann, 'owner'), as(ben, 'member'), as(cat, 'member')];
  expect(await begin(chat, ann, [ben, cat], roster)).toMatchObject(ok);
  // It holds up nobody, and who asks sees that it is not inside.
  expect(await say(db(), chat, ben)).toMatchObject(ok);
  const inside = async () =>
    (await readPeople(db(), chat, null))?.people.find(({ account }) => account === cat.account)
      ?.devices;
  expect(await inside()).toEqual([ref(cat).device]);
  expect(await change(db(), chat, ben, { add: [tablet] })).toMatchObject(ok);
  expect((await inside())?.length).toBe(2);
});

it('a second device leaves a place free for everybody who can still come', async () => {
  const [ann, ben, cat] = (await people(3)) as [Phone, Phone, Phone];
  const { room, chat } = await group(db(), [ann, ben]);
  const { groupDevices, groupPeople } = PROTECTED_LIMITS;
  // Two are in it, so 998 can still come: with these no place is left but theirs.
  const others = groupDevices - (groupPeople - 2) - 2;
  await db().execute(
    sql`insert into chat_cursors (queue_id, device_id)
        select ${chat}::uuid, gen_random_uuid() from generate_series(1, ${others})`,
  );
  const second = await secondPhone(db(), ann);
  expect(await change(db(), chat, ann, { add: [second] })).toEqual(no('too_large'));
  // Somebody new takes their own place, and no more than that one.
  await joinRoom(db(), room, cat.account);
  expect(await change(db(), chat, ann, { add: [cat] })).toMatchObject({ ok: true });
  expect(await change(db(), chat, ann, { add: [second] })).toEqual(no('too_large'));
  // One place more, and the second device is in.
  await db().execute(
    sql`delete from chat_cursors where queue_id = ${chat}::uuid and device_id = (
          select device_id from chat_cursors c where c.queue_id = ${chat}::uuid
            and not exists (select 1 from chat_devices d where d.id = c.device_id) limit 1)`,
  );
  expect(await change(db(), chat, ann, { add: [second] })).toMatchObject({ ok: true });
});

it('a start leaves the same places free, whatever number of devices each person has', () => {
  const of = (people: number, each: number) =>
    Array.from({ length: people * each }, (_, n) => ({ account: `person ${n % people}` }));
  const first = { stays: 1, people: new Set(['person 0']) };
  // As the core picks them: of 600 people with five devices each 2,600 begin.
  const comers = of(600, 5).slice(1);
  expect(takesTooMany({ ...first, comers: comers.slice(0, 2_599) })).toBe(false);
  expect(takesTooMany({ ...first, comers: comers.slice(0, 2_600) })).toBe(true);
  // Everybody is there: nothing has to stay free.
  expect(takesTooMany({ ...first, comers: of(1_000, 3).slice(1) })).toBe(false);
  expect(takesTooMany({ ...first, comers: of(1_000, 4).slice(1, 3_001) })).toBe(true);
});

it('a group with one place left takes one of two devices that come at once', async () => {
  const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
  const { room, chat } = await group(db(), [ann, ben]);
  const { groupDevices } = PROTECTED_LIMITS;
  await db().execute(
    sql`insert into chat_cursors (queue_id, device_id)
        select ${chat}::uuid, gen_random_uuid() from generate_series(1, ${groupDevices - 3})`,
  );
  await setRole(room, ben, 'admin');
  await change(db(), chat, ann, { add: [] });
  await joinRoom(db(), room, cat.account);
  await joinRoom(db(), room, dan.account);
  const [one, two] = [
    await changeOf(db(), chat, ann, { add: [cat] }),
    await changeOf(db(), chat, ben, { add: [dan] }),
  ];
  const answers = await Promise.all([put(db(), chat, ann, one), put(db(), chat, ben, two)]);
  expect(answers.map((answer) => (answer.ok ? 'ok' : answer.code)).sort()).toEqual([
    'epoch_over',
    'ok',
  ]);
  const inside = async () =>
    db().$count(sql`chat_cursors where queue_id = ${chat}::uuid and status = 'active'`);
  expect(await inside()).toBe(groupDevices);
  // The other one looks again, and there is no place.
  const isAnnFirst = answers[0].ok;
  const late = isAnnFirst ? { by: ben, add: [dan] } : { by: ann, add: [cat] };
  expect(await change(db(), chat, late.by, { add: late.add })).toEqual(no('too_large'));
  expect(await inside()).toBe(groupDevices);
});
