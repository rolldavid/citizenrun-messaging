import { sql } from 'drizzle-orm';
import { subjectKey } from '../subject.ts';
import type { DiscussionSubjectRef } from '../subject.ts';
import type { Db } from './database.ts';
import type { RoomAtDoor } from './door.ts';
import type { Host } from './host.ts';
import { idArray as uuidArray } from './sql.ts';

// Many members read one room at the same moment. What a room is, and what is each reader's own, is
// asked here for all of them in one statement each, however many they are.

export type RoomReaderFacts = {
  role: 'owner' | 'admin' | 'member';
  epoch: number;
  /** Nothing at or below this place exists for them. */
  floor: number;
  viaSubjectId: string | null;
};

export type RoomWithReaders = Pick<RoomAtDoor, 'id' | 'kind' | 'state' | 'subject'> & {
  revision: number;
  /** What was read at an earlier revision than this one is out of date. */
  resetRevision: number;
  /** The active members among those who ask; nobody else is in it. */
  readers: ReadonlyMap<string, RoomReaderFacts>;
};

type RoomReaderRow = {
  kind: RoomAtDoor['kind'];
  state: RoomAtDoor['state'];
  subjectKind: DiscussionSubjectRef['kind'] | null;
  subjectId: string | null;
  revision: string;
  resetRevision: string;
  userId: string | null;
  role: RoomReaderFacts['role'] | null;
  epoch: number | null;
  floor: string | null;
  viaSubjectId: string | null;
};

/** A room and those of these people who are in it now; null when there is no such room. */
export async function readRoomReaders(
  db: Db,
  roomId: string,
  userIds: readonly string[],
): Promise<RoomWithReaders | null> {
  // index: rooms_pkey, room_members_pkey
  const rows = await db.execute<RoomReaderRow>(
    sql`select r.kind, r.state, r.subject_kind as "subjectKind", r.subject_id as "subjectId",
               r.revision, r.reset_revision as "resetRevision", me.user_id as "userId", me.role,
               me.epoch, me.history_floor as floor, me.via_subject_id as "viaSubjectId"
        from rooms r
        left join room_members me on me.room_id = r.id and me.status = 'active'
          and me.user_id = any(${uuidArray(userIds)})
        where r.id = ${roomId}::uuid`,
    'objects',
  );
  const room = rows[0];
  if (room === undefined) {
    return null;
  }
  const readers = new Map<string, RoomReaderFacts>();
  for (const { userId, role, epoch, floor, viaSubjectId } of rows) {
    if (userId !== null && role !== null && epoch !== null) {
      readers.set(userId, { role, epoch, floor: Number(floor), viaSubjectId });
    }
  }
  const { kind, state, subjectKind, subjectId } = room;
  return {
    id: roomId,
    kind,
    state,
    subject:
      subjectKind === null || subjectId === null ? null : { kind: subjectKind, id: subjectId },
    revision: Number(room.revision),
    resetRevision: Number(room.resetRevision),
    readers,
  };
}

export type ReadMark = { userId: string; epoch: number; position: number };

export function roomReaders({
  records,
  settleReplies: settleRoomReplies,
}: Pick<Host, 'records' | 'settleReplies'>) {
  const { readDiscussionRecords } = records;

  /**
   * Those of the readers for whom the record behind the room is there. A group has none; a discussion of
   * somebody who was taken down opens for nobody.
   */
  async function readersOfRecord(
    db: Db,
    room: RoomWithReaders,
    now: Date,
  ): Promise<ReadonlyMap<string, RoomReaderFacts>> {
    const { kind, subject, readers } = room;
    if (kind === 'group' || readers.size === 0) {
      return readers;
    }
    if (subject === null) {
      return new Map();
    }
    const cameFor = (reader: RoomReaderFacts) => ({
      kind: subject.kind,
      id: reader.viaSubjectId ?? subject.id,
    });
    const subjects = new Map(
      [subject, ...[...readers.values()].map(cameFor)].map((ref) => [ref.id, ref]),
    );
    const records = await readDiscussionRecords(db, [...subjects.values()], now);
    const record = records.get(subjectKey(subject));
    if (record === undefined || record.standing === 'gone') {
      return new Map();
    }
    return new Map([...readers].filter(([, reader]) => records.has(subjectKey(cameFor(reader)))));
  }

  /**
   * Moves the read marks of many members of one room, none of them back, settles the rows in Activity
   * about what was read, and returns where each stands.
   * Who is no active member of that membership is not in the answer. Rows are held in one order, so two
   * of these never wait for each other.
   */
  async function moveReadMarks(
    db: Db,
    roomId: string,
    marks: readonly ReadMark[],
  ): Promise<ReadonlyMap<string, { epoch: number; position: number }>> {
    // index: room_members_pkey, rooms_pkey
    const rows = await db.execute<{ userId: string; epoch: number; position: string }>(
      sql`with wanted as (
            select w.user_id, w.epoch, max(w.position) as position
            from unnest(${sql.param(marks.map(({ userId }) => userId))}::uuid[],
                        ${sql.param(marks.map(({ epoch }) => String(epoch)))}::bigint[],
                        ${sql.param(marks.map(({ position }) => String(position)))}::bigint[])
              as w (user_id, epoch, position)
            group by w.user_id, w.epoch
          ), held as (
            select me.user_id, w.position, coalesce(r.last_position, 0) as latest
            from room_members me
            join wanted w on w.user_id = me.user_id and w.epoch = me.epoch
            join rooms r on r.id = me.room_id
            where me.room_id = ${roomId}::uuid and me.status = 'active'
            order by me.user_id for no key update of me
          )
          update room_members me
          set last_read_position = greatest(me.last_read_position, least(h.position, h.latest))
          from held h
          where me.room_id = ${roomId}::uuid and me.user_id = h.user_id
          returning me.user_id as "userId", me.epoch, me.last_read_position as position`,
      'objects',
    );
    const moved = new Map(
      rows.map(({ userId, epoch, position }) => [userId, { epoch, position: Number(position) }]),
    );
    await settleRoomReplies(db, roomId, moved);
    return moved;
  }

  return { readersOfRecord, moveReadMarks };
}
