import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DISCUSSIONS_PER_PERSON, DISCUSSION_MEMBER_LIMIT } from '../../rooms/constants.ts';
import type { DiscussionSubjectRef } from '../subject.ts';
import type { Tx } from './database.ts';
import { roomEntry } from './enter.ts';
import { expireJoinIntents, noteJoinIntent, waitingJoins } from './intents.ts';
import { isInAnyRoom, reconcileSeats, releaseMemberships, roomExit } from './leave.ts';
import { testDatabase } from './testing/database.ts';
import {
  DAY_MS,
  MINUTE_MS,
  NOW,
  discussionOf,
  enter,
  host,
  later,
  lead,
  leave,
  limitTo,
  record,
  seats,
  toldOf,
  user,
  waiting,
} from './testing/world.ts';

const db = testDatabase();
const { enterDiscussion, previewDiscussion } = roomEntry(host);
const { leaveDiscussion } = roomExit(host);

type Member = {
  status: string;
  epoch: number;
  muted: boolean;
  read: string;
  via: string | null;
  joinedAt: string;
};

async function member(roomId: string, userId: string): Promise<Member | undefined> {
  const [row] = await db().execute<Member>(
    sql`select status, epoch, muted, last_read_position as read, via_subject_id as via,
               joined_at::text as "joinedAt"
        from room_members where room_id = ${roomId}::uuid and user_id = ${userId}::uuid`,
    'objects',
  );
  return row;
}

async function roomsOf(subject: DiscussionSubjectRef): Promise<string[]> {
  const rows = await db().execute<{ id: string }>(
    sql`select id from rooms where subject_id = ${subject.id}::uuid`,
    'objects',
  );
  return rows.map(({ id }) => id);
}

async function ban(roomId: string, userId: string): Promise<string> {
  const id = randomUUID();
  await db().execute(
    sql`insert into room_sanctions (id, room_id, user_id, kind, reason)
        values (${id}::uuid, ${roomId}::uuid, ${userId}::uuid, 'ban', 'abuse')`,
  );
  await db().execute(
    sql`update room_members set status = 'removed', ended_at = now()
        where room_id = ${roomId}::uuid and user_id = ${userId}::uuid and status = 'active'`,
  );
  await reconcileSeats(db());
  return id;
}

describe('entering a discussion', () => {
  it('makes one room for a record, and its id does not carry the time', async () => {
    const subject = await record(db());
    const a = await enter(db(), subject, await user(db()));
    const b = await enter(db(), subject, await user(db()));

    expect(a).toEqual({ state: 'joined', roomId: b.roomId, epoch: 1, entered: true });
    expect(b.state).toBe('joined');
    expect(a.roomId?.[14]).toBe('4');
    expect(await seats(db(), a.roomId ?? '')).toBe(2);
    const [row] = await db().execute<{ limit: number }>(
      sql`select member_limit as "limit" from room_seats where room_id = ${a.roomId}::uuid`,
      'objects',
    );
    expect(row?.limit).toBe(DISCUSSION_MEMBER_LIMIT);
  });

  it('two first joins at the same time meet in one room', async () => {
    const subject = await record(db(), 'person');
    const [first, second] = [await user(db()), await user(db())];
    const input = { subject, source: 'discuss', joinsOpen: true, now: NOW } as const;
    let late: ReturnType<typeof enterDiscussion> | null = null;
    const a = await db().transaction(async (tx) => {
      const result = await enterDiscussion(tx, { ...input, userIds: [first] });
      late = db().transaction((other) => enterDiscussion(other, { ...input, userIds: [second] }));
      await waiting(db());
      return result;
    });
    const b = await (late as ReturnType<typeof enterDiscussion> | null);

    expect(a?.get(first)?.state).toBe('joined');
    expect(b?.get(second)).toEqual({ ...a?.get(first), epoch: 1 });
    const made = await roomsOf(subject);
    expect(made).toHaveLength(1);
    expect(await seats(db(), made[0] ?? '')).toBe(2);
  });

  it('a hundred tries of one person make one membership, and reset nothing', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [viewer]);
    await db().execute(
      sql`update room_members set muted = true, last_read_position = 7 where user_id = ${viewer}::uuid`,
    );
    for (let round = 0; round < 20; round += 1) {
      const answers = await Promise.all(
        Array.from({ length: 5 }, (_, n) =>
          enter(db(), subject, viewer, { source: n % 2 === 0 ? 'discuss' : 'follow' }),
        ),
      );
      for (const answer of answers) {
        expect(answer).toEqual({ state: 'joined', roomId, epoch: 1, entered: false });
      }
    }
    expect(await member(roomId, viewer)).toMatchObject({ muted: true, read: '7', epoch: 1 });
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('a first join tried many times at once makes one membership too', async () => {
    const subject = await record(db());
    const viewer = await user(db());
    const answers = await Promise.all(
      Array.from({ length: 10 }, () => enter(db(), subject, viewer)),
    );
    expect(answers.filter(({ entered }) => entered)).toHaveLength(1);
    expect(answers.every(({ state, epoch }) => state === 'joined' && epoch === 1)).toBe(true);
    const [roomId = '', ...more] = await roomsOf(subject);
    expect(more).toEqual([]);
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('the last seat goes to one of two, and a member still comes in when it is full', async () => {
    const old = await user(db());
    const { roomId, subject } = await discussionOf(db(), [old]);
    await limitTo(db(), roomId, 2);
    const [first, second] = [await user(db()), await user(db())];

    const states = await Promise.all([enter(db(), subject, first), enter(db(), subject, second)]);

    expect(states.map(({ state }) => state).sort()).toEqual(['full', 'joined']);
    expect(await seats(db(), roomId)).toBe(2);
    expect((await enter(db(), subject, old)).state).toBe('joined');

    await leave(db(), roomId, old, 1);
    const third = states[0].state === 'full' ? first : second;
    expect((await enter(db(), subject, third)).state).toBe('joined');
    expect(await seats(db(), roomId)).toBe(2);
  });

  it('of a hundred thousand seats the last one goes to one of ten', async () => {
    const { roomId, subject } = await discussionOf(db(), [await user(db())]);
    await db().execute(
      sql`with made as (
            insert into users (id) select gen_random_uuid()
            from generate_series(2, ${DISCUSSION_MEMBER_LIMIT - 1}) returning id)
          insert into room_members (room_id, user_id, entry)
          select ${roomId}::uuid, id, 'follow' from made`,
    );
    expect(await reconcileSeats(db())).toBe(1);
    expect(await seats(db(), roomId)).toBe(99_999);
    const people = await Promise.all(Array.from({ length: 10 }, () => user(db())));

    // All of them have seen the free seat before one of them has it.
    const { all } = await db().transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from room_seats where room_id = ${roomId}::uuid for no key update`,
      );
      const tries = people.map((id) => enter(db(), subject, id));
      await waiting(db(), 10);
      return { all: tries };
    });
    const answers = await Promise.all(all);

    expect(answers.filter(({ state }) => state === 'joined')).toHaveLength(1);
    expect(answers.filter(({ state }) => state === 'full')).toHaveLength(9);
    expect(await seats(db(), roomId)).toBe(100_000);
    expect(await reconcileSeats(db())).toBe(0);
  });

  it('gives the seats of a batch in the order asked for', async () => {
    const { roomId, subject } = await discussionOf(db(), [await user(db())]);
    await limitTo(db(), roomId, 3);
    const batch = [
      await user(db()),
      await user(db()),
      await user(db()),
      await user(db()),
    ].reverse();
    const results = await db().transaction((tx) =>
      enterDiscussion(tx, {
        subject,
        userIds: batch,
        source: 'fill_in',
        joinsOpen: true,
        now: NOW,
      }),
    );
    expect(batch.map((id) => results?.get(id)?.state)).toEqual([
      'joined',
      'joined',
      'full',
      'full',
    ]);
    expect(await seats(db(), roomId)).toBe(3);
  });

  it('a failure after the room was made leaves no room', async () => {
    const subject = await record(db());
    const viewer = await user(db());
    await expect(
      db().transaction(async (tx: Tx) => {
        await enterDiscussion(tx, {
          subject,
          userIds: [viewer],
          source: 'discuss',
          joinsOpen: true,
          now: NOW,
        });
        throw new Error('fixture failure');
      }),
    ).rejects.toThrow('fixture failure');
    expect(await roomsOf(subject)).toEqual([]);
  });

  it('refuses new people while joining is paused, and lets members be', async () => {
    const old = await user(db());
    const { subject } = await discussionOf(db(), [old]);
    expect((await enter(db(), subject, await user(db()), { joinsOpen: false })).state).toBe(
      'paused',
    );
    expect((await enter(db(), subject, old, { joinsOpen: false })).state).toBe('joined');
  });

  it('a person in as many discussions as allowed gets no further one', async () => {
    const viewer = await user(db());
    await db().execute(
      sql`with made as (
            insert into rooms (id, kind, subject_kind, subject_id)
            select gen_random_uuid(), 'discussion', 'office', gen_random_uuid()
            from generate_series(1, ${DISCUSSIONS_PER_PERSON}) returning id)
          insert into room_members (room_id, user_id, entry) select id, ${viewer}::uuid, 'follow' from made`,
    );
    const subject = await record(db());
    expect((await enter(db(), subject, viewer)).state).toBe('chat_limit');
    expect(await roomsOf(subject)).toEqual([]);
  });

  it('an account that is not active comes into no room', async () => {
    const viewer = await user(db());
    await db().execute(sql`update users set status = 'suspended' where id = ${viewer}::uuid`);
    expect(await enter(db(), await record(db()), viewer)).toEqual({
      state: 'inactive',
      roomId: null,
      epoch: null,
      entered: false,
    });
  });

  it('a record that is over takes nobody new, and one that is gone shows nobody its room', async () => {
    const old = await user(db());
    const { subject } = await discussionOf(db(), [old]);
    const set = (standing: string) =>
      db().execute(
        sql`update test_records set standing = ${standing} where id = ${subject.id}::uuid`,
      );
    await set('ended');
    expect((await enter(db(), subject, await user(db()))).state).toBe('closed');
    expect((await enter(db(), subject, old)).state).toBe('joined');
    await set('gone');
    expect(await enter(db(), subject, old)).toMatchObject({ state: 'unavailable', roomId: null });
  });

  it('a subject that names nothing gives null, and a look writes nothing', async () => {
    const viewer = await user(db());
    const nothing: DiscussionSubjectRef = { kind: 'person', id: randomUUID() };
    const input = { userIds: [viewer], source: 'discuss', joinsOpen: true, now: NOW } as const;
    expect(
      await db().transaction((tx) => enterDiscussion(tx, { ...input, subject: nothing })),
    ).toBeNull();
    const subject = await record(db());
    const seen = await db().transaction((tx) => previewDiscussion(tx, { ...input, subject }));
    expect(seen).toEqual({ states: new Map([[viewer, 'enter']]), room: null });
    expect(await roomsOf(subject)).toEqual([]);
  });
});

describe('leaving and coming back', () => {
  it('frees the seat once, however often and by how many it is asked at once', async () => {
    const viewer = await user(db());
    const { roomId } = await discussionOf(db(), [viewer, await user(db())]);
    const answers = await Promise.all(
      Array.from({ length: 6 }, () => leave(db(), roomId, viewer, 1)),
    );
    expect(answers).toEqual(Array.from({ length: 6 }, () => ({ outcome: 'left', epoch: 1 })));
    expect(await seats(db(), roomId)).toBe(1);
    expect(await leave(db(), roomId, await user(db()), 1)).toEqual({ outcome: 'not_member' });
  });

  it('tells the own open apps of who left, once, and nobody else', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const { roomId } = await discussionOf(db(), [ann, ben]);
    expect(await leave(db(), roomId, ann, 7)).toEqual({ outcome: 'changed' });
    expect(await toldOf(db(), roomId)).toEqual([]);
    for (let n = 0; n < 3; n += 1) {
      expect(await leave(db(), roomId, ann, 1)).toEqual({ outcome: 'left', epoch: 1 });
    }
    expect(await toldOf(db(), roomId)).toEqual([{ t: 'room_out', u: ann, r: roomId }]);
  });

  it('neither a follow, the fill-in nor a plain Discuss brings back who left', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [viewer]);
    await leave(db(), roomId, viewer, 1);
    for (const source of ['follow', 'fill_in', 'discuss'] as const) {
      expect(await enter(db(), subject, viewer, { source })).toEqual({
        state: 'left',
        roomId,
        epoch: 1,
        entered: false,
      });
    }
    expect(await seats(db(), roomId)).toBe(0);
  });

  it('Rejoin takes the epoch it saw; an old Leave and an old Rejoin do nothing', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [viewer]);
    await db().execute(sql`update room_members set muted = true where user_id = ${viewer}::uuid`);
    await db().execute(
      sql`update rooms set head_position = 9, revision = 12 where id = ${roomId}::uuid`,
    );
    await leave(db(), roomId, viewer, 1);
    expect(await enter(db(), subject, viewer, { rejoinEpoch: 1, now: later(DAY_MS) })).toEqual({
      state: 'joined',
      roomId,
      epoch: 2,
      entered: true,
    });
    expect(await member(roomId, viewer)).toMatchObject({
      status: 'active',
      epoch: 2,
      muted: true,
      read: '9',
    });
    expect(await leave(db(), roomId, viewer, 1)).toEqual({ outcome: 'changed' });
    expect(await seats(db(), roomId)).toBe(1);

    await leave(db(), roomId, viewer, 2);
    expect((await enter(db(), subject, viewer, { rejoinEpoch: 1 })).state).toBe('left');
    expect(await seats(db(), roomId)).toBe(0);
  });

  it('a join that waits for the seats finds the Leave that came before it', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [await user(db())]);
    // Not a member when the follow looks; comes and goes while it waits for the seats.
    const { late } = await db().transaction(async (tx) => {
      await enterDiscussion(tx, {
        subject,
        userIds: [viewer],
        source: 'discuss',
        joinsOpen: true,
        now: NOW,
      });
      await leaveDiscussion(tx, { roomId, userId: viewer, epoch: 1, now: NOW });
      const follow = enter(db(), subject, viewer, { source: 'follow' });
      await waiting(db());
      return { late: follow };
    });
    expect((await late).state).toBe('left');
    expect(await seats(db(), roomId)).toBe(1);
  });

  it('joins and Leaves of many at one time leave the count right', async () => {
    const people = await Promise.all(Array.from({ length: 8 }, () => user(db())));
    const { roomId, subject } = await discussionOf(db(), people.slice(0, 4));
    await limitTo(db(), roomId, 5);
    for (let epoch = 1; epoch <= 5; epoch += 1) {
      await Promise.all(
        people.map(async (id) => {
          const known = await member(roomId, id);
          return known?.status === 'active'
            ? leave(db(), roomId, id, known.epoch)
            : enter(db(), subject, id, known === undefined ? {} : { rejoinEpoch: known.epoch });
        }),
      );
      expect(await seats(db(), roomId)).toBeLessThanOrEqual(5);
    }
    expect(await reconcileSeats(db())).toBe(0);
  });
});

describe('bans', () => {
  it('hold through every way in, and once lifted only Discuss leads back', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [viewer]);
    const sanction = await ban(roomId, viewer);
    for (const source of ['follow', 'fill_in', 'discuss'] as const) {
      expect(await enter(db(), subject, viewer, { source, rejoinEpoch: 1 })).toEqual({
        state: 'unavailable',
        roomId: null,
        epoch: null,
        entered: false,
      });
    }
    await db().execute(
      sql`update room_sanctions set lifted_at = now() where id = ${sanction}::uuid`,
    );
    expect((await enter(db(), subject, viewer, { source: 'follow' })).state).toBe('unavailable');
    expect(await enter(db(), subject, viewer)).toEqual({
      state: 'joined',
      roomId,
      epoch: 2,
      entered: true,
    });
  });
});

describe('records that are joined and parted', () => {
  it('a ban and an own exit hold for the joined record too', async () => {
    const [x, p] = [await record(db(), 'person'), await record(db(), 'person')];
    const [banned, gone] = [await user(db()), await user(db())];
    const roomX = (await enter(db(), x, banned)).roomId ?? '';
    await enter(db(), x, gone);
    await enter(db(), p, await user(db()));
    await ban(roomX, banned);
    await leave(db(), roomX, gone, 1);
    await lead(db(), x.id, p.id);

    expect((await enter(db(), p, banned)).state).toBe('unavailable');
    expect((await enter(db(), p, gone, { source: 'follow' })).state).toBe('left');
    expect((await enter(db(), p, gone)).state).toBe('joined');
  });

  it('once parted, an exit holds for the record the person came for', async () => {
    const [x, p] = [await record(db(), 'person'), await record(db(), 'person')];
    const roomX = (await enter(db(), x, await user(db()))).roomId ?? '';
    await lead(db(), x.id, p.id);
    const ann = await user(db());
    expect((await enter(db(), p, ann, { source: 'follow' })).roomId).toBe(roomX);
    expect((await leave(db(), roomX, ann, 1)).outcome).toBe('left');
    await lead(db(), x.id, null);
    for (const source of ['follow', 'fill_in'] as const) {
      expect((await enter(db(), p, ann, { source })).state).toBe('left');
      expect((await enter(db(), x, ann, { source })).state).toBe('left');
    }
    const own = await enter(db(), p, ann);
    expect(own).toMatchObject({ state: 'joined', epoch: 1 });
    expect(own.roomId).not.toBe(roomX);
  });

  it('a batch with a parted member waits for the seats before it touches a member', async () => {
    const [x, p] = [await record(db(), 'person'), await record(db(), 'person')];
    const roomX = (await enter(db(), x, await user(db()))).roomId ?? '';
    await lead(db(), x.id, p.id);
    const [ann, ben] = [await user(db()), await user(db())];
    await enter(db(), p, ann);
    await lead(db(), x.id, null);
    // As a Leave does: the seats first, then the member.
    const { batch } = await db().transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from room_seats where room_id = ${roomX}::uuid for no key update`,
      );
      const both = db().transaction((other) =>
        enterDiscussion(other, {
          subject: x,
          userIds: [ann, ben],
          source: 'follow',
          joinsOpen: true,
          now: NOW,
        }),
      );
      await waiting(db());
      await leaveDiscussion(tx, { roomId: roomX, userId: ann, epoch: 1, now: NOW });
      return { batch: both };
    });
    await batch;
    expect((await member(roomX, ann))?.status).toBe('left');
    expect((await member(roomX, ben))?.status).toBe('active');
    expect(await seats(db(), roomX)).toBe(2);
  });

  it('Discuss makes the parted record the one its member came for', async () => {
    const [x, p] = [await record(db(), 'person'), await record(db(), 'person')];
    const roomX = (await enter(db(), x, await user(db()))).roomId ?? '';
    await lead(db(), x.id, p.id);
    const ann = await user(db());
    await enter(db(), p, ann);
    expect((await member(roomX, ann))?.via).toBe(p.id);
    await lead(db(), x.id, null);
    expect(await enter(db(), x, ann)).toMatchObject({ state: 'joined', roomId: roomX, epoch: 1 });
    expect((await member(roomX, ann))?.via).toBe(x.id);
  });
});

describe('waiting joins', () => {
  const { sweepJoinIntents } = waitingJoins(host);
  const note = (userId: string, subject: DiscussionSubjectRef): Promise<void> =>
    db().transaction((tx) => noteJoinIntent(tx, { userId, subject, source: 'follow', now: NOW }));

  async function intentsOf(userId: string): Promise<{ next: string }[]> {
    const rows = await db().execute<{ next: string }>(
      sql`select to_char(next_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as next
          from room_join_intents where user_id = ${userId}::uuid`,
      'objects',
    );
    return [...rows];
  }

  async function sweepAll(now: Date) {
    const total = { joined: 0, settled: 0, waiting: 0 };
    for (;;) {
      const counts = await sweepJoinIntents(db(), now);
      if (counts === null) {
        return total;
      }
      total.joined += counts.joined;
      total.settled += counts.settled;
      total.waiting += counts.waiting;
    }
  }

  it('are joined by the sweep, also after an unfollow, and are noted once', async () => {
    const subject = await record(db());
    const viewer = await user(db());
    const follow = db().transaction(async (tx) => {
      await tx.execute(
        sql`insert into follows (follower_id, target_type, target_id) values (${viewer}::uuid, 'office', ${subject.id}::uuid)`,
      );
      await noteJoinIntent(tx, { userId: viewer, subject, source: 'follow', now: NOW });
    });
    await follow;
    await note(viewer, subject);
    expect(await intentsOf(viewer)).toHaveLength(1);
    await db().execute(sql`delete from follows where follower_id = ${viewer}::uuid`);

    expect(await sweepAll(NOW)).toEqual({ joined: 1, settled: 0, waiting: 0 });
    expect((await enter(db(), subject, viewer)).entered).toBe(false);
    expect(await intentsOf(viewer)).toEqual([]);
  });

  it('an unfollow that is not committed yet neither holds the join up nor undoes it', async () => {
    const viewer = await user(db());
    const { roomId, subject } = await discussionOf(db(), [await user(db())]);
    await db().execute(
      sql`insert into follows (follower_id, target_type, target_id) values (${viewer}::uuid, 'office', ${subject.id}::uuid)`,
    );
    await note(viewer, subject);
    await db().transaction(async (tx) => {
      await tx.execute(sql`delete from follows where follower_id = ${viewer}::uuid`);
      expect(await sweepAll(NOW)).toEqual({ joined: 1, settled: 0, waiting: 0 });
    });
    expect((await member(roomId, viewer))?.status).toBe('active');
    expect(await seats(db(), roomId)).toBe(2);
  });

  it('two sweeps at one time join each person once', async () => {
    const { roomId, subject } = await discussionOf(db(), [await user(db())]);
    const people = await Promise.all(Array.from({ length: 12 }, () => user(db())));
    for (const id of people) {
      await note(id, subject);
    }
    const counts = await Promise.all([sweepAll(NOW), sweepAll(NOW), sweepAll(NOW)]);
    expect(counts.reduce((sum, { joined }) => sum + joined, 0)).toBe(12);
    expect(await seats(db(), roomId)).toBe(13);
  });

  it('a sweep passes over what another one is at', async () => {
    const [held, free] = [await record(db()), await record(db())];
    const [ann, ben] = [await user(db()), await user(db())];
    await note(ann, held);
    await note(ben, free);
    await db().transaction(async (tx) => {
      await tx.execute(
        sql`select 1 from room_join_intents where subject_id = ${held.id}::uuid for update`,
      );
      expect(await sweepAll(NOW)).toEqual({ joined: 1, settled: 0, waiting: 0 });
      expect(await intentsOf(ben)).toEqual([]);
    });
    expect(await sweepAll(NOW)).toEqual({ joined: 1, settled: 0, waiting: 0 });
  });

  it('are not noted for who is or was in the room', async () => {
    const [present, gone] = [await user(db()), await user(db())];
    const { roomId, subject } = await discussionOf(db(), [present, gone]);
    await leave(db(), roomId, gone, 1);
    await note(present, subject);
    await note(gone, subject);
    expect(await intentsOf(present)).toEqual([]);
    expect(await intentsOf(gone)).toEqual([]);
  });

  it('of a suspended account come round again, later each time, and end after a week', async () => {
    const subject = await record(db());
    const viewer = await user(db());
    await note(viewer, subject);
    await db().execute(sql`update users set status = 'suspended' where id = ${viewer}::uuid`);

    expect(await sweepAll(NOW)).toEqual({ joined: 0, settled: 0, waiting: 1 });
    expect(await intentsOf(viewer)).toEqual([{ next: later(MINUTE_MS).toISOString() }]);
    expect(await sweepAll(later(MINUTE_MS))).toEqual({ joined: 0, settled: 0, waiting: 1 });
    expect(await intentsOf(viewer)).toEqual([{ next: later(3 * MINUTE_MS).toISOString() }]);

    expect(await expireJoinIntents(db(), later(7 * DAY_MS))).toBe(0);
    expect(await expireJoinIntents(db(), later(7 * DAY_MS + 1))).toBe(1);
  });
});

describe('the end of an account and the count', () => {
  it('frees every seat in batches and leaves other people alone', async () => {
    const [viewer, other] = [await user(db()), await user(db())];
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      ids.push((await discussionOf(db(), [viewer, other])).roomId);
    }
    await leave(db(), ids[0] ?? '', viewer, 1);
    const counts: number[] = [];
    for (let gone = -1; gone !== 0;) {
      gone = await db().transaction((tx) => releaseMemberships(tx, viewer, 2));
      counts.push(gone);
    }
    expect(counts).toEqual([2, 1, 0]);
    expect(await isInAnyRoom(db(), viewer)).toBe(false);
    for (const id of ids) {
      expect(await seats(db(), id)).toBe(1);
    }
  });

  it('two accounts that end at one time take the seats in one order, so neither waits for ever', async () => {
    const [ann, ben] = [await user(db()), await user(db())];
    const ids: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      ids.push((await discussionOf(db(), n % 2 === 0 ? [ann, ben] : [ben, ann])).roomId);
    }
    const release = (id: string) => db().transaction((tx) => releaseMemberships(tx, id, 10));
    const { both } = await db().transaction(async (tx) => {
      const [first = '', ...rest] = [...ids].sort();
      await tx.execute(
        sql`select 1 from room_seats where room_id = ${first}::uuid for no key update`,
      );
      const ends = [release(ann), release(ben)];
      await waiting(db(), 2);
      // Both stand at the first room and hold nothing the other one needs.
      const free = await tx.execute(
        sql`select 1 from room_seats where room_id = any(${sql.param(rest)}::uuid[])
            for no key update skip locked`,
        'objects',
      );
      expect(free).toHaveLength(5);
      return { both: ends };
    });
    expect(await Promise.all(both)).toEqual([6, 6]);
    for (const id of ids) {
      expect(await seats(db(), id)).toBe(0);
    }
  });

  it('is set right again from the rows', async () => {
    const viewer = await user(db());
    const { roomId } = await discussionOf(db(), [viewer, await user(db())]);
    await db().execute(sql`delete from users where id = ${viewer}::uuid`);
    expect(await reconcileSeats(db())).toBe(1);
    expect(await reconcileSeats(db())).toBe(0);
    expect(await seats(db(), roomId)).toBe(1);
  });
});
