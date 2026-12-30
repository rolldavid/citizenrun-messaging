import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import type { Role, Uuid } from '../../protected/types.ts';
import { DAY_MS, NOW, later, user, waiting } from '../store/testing/world.ts';
import type { RosterPerson } from './host.ts';
import { readEnvelopes } from './read.ts';
import { holdQueue, noteAccountMoved, noteRoomMoved, readPeople, readQueue } from './queues.ts';
import { countApart, followerByKeys, hasGoodNumbers, keepRoster, takesRoster } from './rosters.ts';
import {
  change,
  changeOf,
  group,
  invitationFor,
  joinRoom,
  person,
  put,
  ref,
  rosterBytes,
  say,
  writes,
} from './testing/chats.ts';
import { deviceOf, protectedDatabase } from './testing/world.ts';
import type { Phone } from './testing/world.ts';
import { ChatRefusedError, SHARE_OF_ONE } from './write.ts';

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

const isOne =
  (phone: Phone) =>
  ({ account }: { account: Uuid }): boolean =>
    account === phone.account;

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
      // Or names her, and puts himself beside her.
      [as(ann, 'owner'), ...mine],
      [as(ann, 'member', 2), as(ben, 'owner', 2), ...mine.slice(1)],
    ]) {
      expect(await claim(chat, ben, roster, again)).toEqual(refused);
      // The same without saying that they go out first, which is good for a book that is wrong.
      expect(await claim(chat, ben, roster, { add: [cat, dan] })).toEqual(refused);
    }
    expect(await readQueue(db(), chat)).toEqual(before);
    // Whoever makes the change that is due says who is in the group, and it is made.
    expect(await change(db(), chat, ben, { add: again.add, remove: [ref(cat), ref(dan)] })).toEqual(
      expect.objectContaining(ok),
    );
    expect(await book(chat, ann, ben, cat, dan)).toEqual([
      'owner 1',
      'member 1',
      'member 1',
      'member 1',
    ]);
  });

  it('brings a person and a role only as the room has them, and only from those who lead it', async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat]);
    const all = [as(ann, 'owner'), as(ben, 'member'), as(cat, 'member')];
    expect(await claim(chat, ann, [...all, as(dan, 'member', 2)])).toEqual(refused);
    expect(
      await claim(chat, ann, [as(ann, 'owner'), as(ben, 'admin', 2), as(cat, 'member')]),
    ).toEqual(refused);
    await joinRoom(db(), room, dan.account);
    await setRole(room, ben, 'admin');
    expect(await claim(chat, cat, [...all, as(dan, 'member', 2)], { add: [dan] })).toEqual(refused);
    expect(await claim(chat, ann, [...all, as(dan, 'admin', 2)], { add: [dan] })).toEqual(refused);
    // Ben leads it by now. Of what is due one part may come alone.
    expect(await claim(chat, ben, [...all, as(dan, 'member', 2)], { add: [dan] })).toMatchObject(
      ok,
    );
    const rest = [as(ann, 'owner'), as(ben, 'admin', 3), as(cat, 'member'), as(dan, 'member', 2)];
    expect(await claim(chat, ann, rest)).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual([
      'owner 1',
      'admin 3',
      'member 1',
      'member 2',
    ]);
    // A change that names nobody leaves the book as it is.
    expect(await change(db(), chat, cat)).toMatchObject(ok);
    expect((await book(chat, ben))[0]).toBe('admin 3');
    // One that cannot be read, that lacks its sender or names somebody twice, is none.
    const bad = { ...(await changeOf(db(), chat, ann)), isRenewal: false };
    expect(await put(db(), chat, ann, { ...bad, roster: new Uint8Array([1]) })).toEqual(refused);
    expect(await claim(chat, ann, rest.slice(1))).toEqual(refused);
    expect(await claim(chat, ann, [...rest, as(dan, 'member', 2)])).toEqual(refused);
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
    expect(await claim(chat, ben, without, { remove: [ann] })).toEqual(refused);
    expect(await claim(chat, ben, [a, ...without], { remove: [ann] })).toMatchObject(ok);
    // Whoever left goes with anybody's change.
    await leave(room, dan);
    const rest = [a, b, as(cat, 'member', 3)];
    expect(await claim(chat, cat, rest)).toEqual(refused);
    expect(await claim(chat, cat, rest, { remove: [dan] })).toMatchObject(ok);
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
    expect(
      await claim(chat, cat, [as(ben, 'member'), as(cat, 'owner', 2)], { remove: [ann] }),
    ).toEqual(refused);
    expect(await claim(chat, cat, without, { remove: [ann] })).toMatchObject(ok);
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
      [as(ann, 'admin', 3), as(ben, 'owner', 3), c],
      [b, c],
      [a, b],
      // Longer an admin, or not as long a member, than it was.
      [a, as(ben, 'admin', 1), c],
      [a, b, as(cat, 'member', 3)],
      [a, b, c, as(dan, 'member', 3)],
    ]) {
      expect(await begin(chat, ben, [ann, cat], roster)).toEqual(refused);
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

  it('may lack somebody nobody can name, and says nothing when one device begins alone', async () => {
    const [ann, ben] = (await people(2)) as [Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben]);
    await joinRoom(db(), room, await user(db()));
    const both = [as(ann, 'owner'), as(ben, 'member')];
    expect(await begin(chat, ann, [ben], both)).toMatchObject(ok);
    // An older device says nothing of who is in it when nobody is invited.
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
    expect(await beginAlone(null)).toMatchObject(ok);
    expect(await book(chat, ann, ben)).toEqual([null, null]);
    // The next one tells it, as the room has it.
    expect(await claim(chat, ann, [as(ann, 'owner'), as(ben, 'admin')], { add: [ben] })).toEqual(
      refused,
    );
    expect(await claim(chat, ann, both, { add: [ben] })).toMatchObject(ok);
    expect(await book(chat, ann, ben)).toEqual(['owner 1', 'member 1']);
  });
});

describe('a change that takes out somebody the room still names', () => {
  const four = async () => {
    const [ann, ben, cat, dan] = (await people(4)) as [Phone, Phone, Phone, Phone];
    const { room, chat } = await group(db(), [ann, ben, cat, dan]);
    await setRole(room, ben, 'admin');
    const all = [as(ann, 'owner'), as(ben, 'admin', 2), as(cat, 'member'), as(dan, 'member')];
    expect(await claim(chat, ann, all)).toMatchObject(ok);
    return { ann, ben, cat, dan, room, chat, all };
  };
  /** The devices of a person that get what comes, and those inside by the book. */
  const waitsFor = async (chat: string, one: Phone) => {
    const device = await deviceOf(db(), one);
    const asked = [{ chat, after: 0 }];
    const given = { accountId: one.account, deviceId: device.id, queues: asked };
    return (await readEnvelopes(db(), given)).queues[0]?.envelopes.at(-1)?.place;
  };
  const since = async (chat: string) =>
    ((await readPeople(db(), chat, null))?.people ?? []).map((one) => [one.account, one.since]);

  it('is taken from anybody, and what comes still goes to them until they left the room', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const [a, b, , d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    // Not without saying so in the roster, and not while a device of theirs stays.
    const silent = await changeOf(db(), chat, dan, { remove: [ref(cat)] }, { roster: null });
    expect(await put(db(), chat, dan, silent)).toEqual(refused);
    expect(await claim(chat, dan, [a, b, d])).toEqual(refused);
    expect(await claim(chat, dan, [a, b, d], { remove: [cat] })).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(['owner 1', 'admin 2', null, 'member 1']);
    const queue = await readQueue(db(), chat);
    expect(await waitsFor(chat, cat)).toBe(queue?.head);
    // Nobody waits for her, and she holds up nothing.
    expect(queue?.changeDue).toBe('no');
    const wrote = await say(db(), chat, ben);
    expect(wrote).toMatchObject(ok);
    expect(await waitsFor(chat, cat)).toBe((await readQueue(db(), chat))?.head);
    expect(await say(db(), chat, cat)).toMatchObject({ ok: false });
    expect((await readPeople(db(), chat, null))?.people.find(isOne(cat))).toMatchObject({
      ...{ role: 'member', devices: [], since: null },
    });
    await leave(room, cat);
    expect(await waitsFor(chat, cat)).toBeUndefined();
    expect((await readQueue(db(), chat))?.changeDue).toBe('no');
  });

  it('names the one who follows when it is the owner, and nobody else', async () => {
    const { ann, ben, cat, dan, chat, all } = await four();
    const [, b, c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    for (const roster of [
      [b, c, d],
      [b, c, as(dan, 'owner', 3)],
      [as(ben, 'member', 3), c, as(dan, 'owner', 3)],
    ]) {
      expect(await claim(chat, dan, roster, { remove: [ann] })).toEqual(refused);
    }
    const said = [as(ben, 'owner', 3), c, d];
    expect(await claim(chat, dan, said, { remove: [ann] })).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual([null, 'owner 3', 'member 1', 'member 1']);
    // No device can be asked which is true: where the two differ no number is given out.
    expect(Object.fromEntries(await since(chat))).toEqual({
      ...{ [ann.account]: null, [ben.account]: null, [cat.account]: 1, [dan.account]: 1 },
    });
  });

  it('leaves the group to its true owner, who begins the next period as it was before', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const [a, b, c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    expect(await claim(chat, dan, [as(ben, 'owner', 3), c, d], { remove: [ann] })).toMatchObject(
      ok,
    );
    // What comes after moves the newer one alone.
    expect(await claim(chat, dan, [as(ben, 'owner', 3), d], { remove: [cat] })).toMatchObject(ok);
    expect(await begin(chat, dan, [ann, ben, cat], all)).toEqual(refused);
    for (const roster of [
      [a, b, d],
      [a, as(ben, 'owner', 3), c, d],
      [as(ann, 'owner', 4), b, c, d],
    ]) {
      expect(await begin(chat, ann, [ben, cat, dan], roster)).toEqual(refused);
    }
    // Who left the room since goes, as in any new period.
    await leave(room, cat);
    expect(await begin(chat, ann, [ben, dan], [a, b, d])).toMatchObject(ok);
    expect(await book(chat, ann, ben, cat, dan)).toEqual(['owner 1', 'admin 2', null, 'member 1']);
    expect(Object.fromEntries(await since(chat))).toEqual({
      ...{ [ann.account]: 1, [ben.account]: 2, [dan.account]: 1 },
    });
    // It is one again: from now on leaving somebody out in a period is refused as ever.
    expect(await begin(chat, ann, [ben], [a, b])).toEqual(refused);
  });

  it('lets the one who leads by the keys begin a period too, with whoever left or without', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const [, , c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    await setRole(room, ben, 'member');
    const said = [as(ben, 'owner', 3), c, d];
    expect(await claim(chat, dan, said, { remove: [ann] })).toMatchObject(ok);
    // By the room he is a member by now, and by the newest keys he has the group.
    expect(await begin(chat, dan, [ben, cat], said)).toEqual(refused);
    expect(await begin(chat, ben, [ann, cat, dan], [as(ann, 'owner', 1), ...said])).toEqual(
      refused,
    );
    expect(await begin(chat, ben, [cat, dan], said)).toMatchObject(ok);
    expect(await book(chat, ann, ben)).toEqual([null, 'owner 3']);
  });

  it('does not decide who has the group next', async () => {
    const { ann, ben, cat, dan, room, chat, all } = await four();
    const [a, , c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    expect(await claim(chat, dan, [a, c, d], { remove: [ben] })).toMatchObject(ok);
    const next = await db().transaction((tx) =>
      followerByKeys(tx, { roomId: room, ownerId: ann.account }),
    );
    expect(next).toBe(ben.account);
    expect(cat.account).not.toBe(next);
  });

  it('is counted for whoever sends it, and one too many holds up no text', async () => {
    const { ann, ben, cat, dan, chat, all } = await four();
    const [a, b, c, d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    await db().execute(
      sql`update chat_people set changes = ${SHARE_OF_ONE.changes},
                                 changes_since = ${NOW.toISOString()}::timestamptz
          where queue_id = ${chat}::uuid and account_id = ${dan.account}::uuid`,
    );
    const out = { remove: [cat] };
    expect(await claim(chat, dan, [a, b, d], out)).toEqual(no('too_many_changes'));
    expect(await book(chat, cat)).toEqual(['member 1']);
    expect(await say(db(), chat, dan)).toMatchObject(ok);
    expect(await claim(chat, ben, [a, b, d], out)).toMatchObject(ok);
    // Somebody who leads can take her in again.
    const back = [a, b, as(cat, 'member', 3), d];
    expect(await claim(chat, dan, back, { add: [cat] })).toEqual(refused);
    expect(await claim(chat, ann, back, { add: [cat] })).toMatchObject(ok);
    expect(c.since).toBe(1);
  });

  it('is counted, without a name, when keys and room stay apart for long', async () => {
    const { cat, dan, room, chat, all } = await four();
    const [a, b, , d] = all as [RosterPerson, RosterPerson, RosterPerson, RosterPerson];
    const before = await countApart(db(), later(DAY_MS));
    expect(await claim(chat, dan, [a, b, d], { remove: [cat] })).toMatchObject(ok);
    // Not yet, while it is new.
    expect(await countApart(db(), later(-DAY_MS))).toBe(0);
    expect(await countApart(db(), later(DAY_MS))).toBe(before + 1);
    await leave(room, cat);
    expect(await countApart(db(), later(DAY_MS))).toBe(before);
  });
});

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
    const took = await db().transaction(async (tx) => {
      await keepRoster(tx, chat, own(before));
      const given = { queue: { id: chat, roomId: room }, account, isLed: true, isStart: false };
      const rest = { added: [], removed: [], now: NOW };
      const good = await takesRoster(tx, { ...given, ...rest, people: own(after) });
      const late = own(after).map((one) => ({ ...one, since: one.since + 1 }));
      return [good, await takesRoster(tx, { ...given, ...rest, people: late })];
    });
    expect(took).toEqual(['follows', 'no']);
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

  it('a number is good up to one above the highest', () => {
    expect(hasGoodNumbers({ kept: [1, 4], fresh: [5, 5], top: 4 })).toBe(true);
    expect(hasGoodNumbers({ kept: [1], fresh: [5], top: 4 })).toBe(true);
    // A change before said that this number was given already.
    expect(hasGoodNumbers({ kept: [1, 4], fresh: [4], top: 4 })).toBe(true);
    expect(hasGoodNumbers({ kept: [1, 4], fresh: [3], top: 4 })).toBe(false);
    expect(hasGoodNumbers({ kept: [1, 4], fresh: [6], top: 4 })).toBe(false);
    expect(hasGoodNumbers({ kept: [1, 4], fresh: [5, 6], top: 4 })).toBe(false);
    expect(hasGoodNumbers({ kept: [1, 5], fresh: [], top: 4 })).toBe(false);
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
