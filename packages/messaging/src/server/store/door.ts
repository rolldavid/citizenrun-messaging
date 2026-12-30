import { sql } from 'drizzle-orm';
import type { DiscussionSubjectRef, RoomState } from '../subject.ts';
import type { Db, Tx } from './database.ts';

// One room as somebody comes to it.

/** One room as the door of a link needs it, with the reader's own membership. */
export type RoomAtDoor = {
  id: string;
  kind: 'discussion' | 'group';
  state: RoomState;
  subject: DiscussionSubjectRef | null;
  member: {
    status: 'active' | 'left' | 'removed';
    epoch: number;
    viaSubjectId: string | null;
  } | null;
};

/** A room by its id; null when there is none. A visitor has no membership. */
export async function readRoomAtDoor(
  db: Db | Tx,
  roomId: string,
  viewerId: string | null,
): Promise<RoomAtDoor | null> {
  // index: rooms_pkey, room_members_pkey
  const [row] = await db.execute<{
    id: string;
    kind: RoomAtDoor['kind'];
    state: RoomAtDoor['state'];
    subjectKind: 'office' | 'person' | null;
    subjectId: string | null;
    status: 'active' | 'left' | 'removed' | null;
    epoch: number | null;
    viaSubjectId: string | null;
  }>(
    sql`select r.id, r.kind, r.state, r.subject_kind as "subjectKind", r.subject_id as "subjectId",
               m.status, m.epoch, m.via_subject_id as "viaSubjectId"
        from rooms r
        left join room_members m on m.room_id = r.id and m.user_id = ${viewerId}::uuid
        where r.id = ${roomId}::uuid`,
    'objects',
  );
  if (row === undefined) {
    return null;
  }
  return {
    id: row.id,
    kind: row.kind,
    state: row.state,
    subject:
      row.subjectKind === null || row.subjectId === null
        ? null
        : { kind: row.subjectKind, id: row.subjectId },
    member:
      row.status === null || row.epoch === null
        ? null
        : { status: row.status, epoch: row.epoch, viaSubjectId: row.viaSubjectId },
  };
}

/** What a member's view of a room shows of their own membership. */
export type RoomForMember = {
  muted: boolean;
  lastReadPosition: number;
  latestPosition: number;
};

/** The own marks of one active member; null for anybody else. */
export async function readRoomForMember(
  db: Db | Tx,
  roomId: string,
  userId: string,
): Promise<RoomForMember | null> {
  // index: rooms_pkey, room_members_pkey
  const [row] = await db.execute<{
    muted: boolean;
    lastReadPosition: string;
    latestPosition: string;
  }>(
    sql`select m.muted, m.last_read_position as "lastReadPosition",
               greatest(coalesce(r.last_position, 0), m.history_floor) as "latestPosition"
        from room_members m
        join rooms r on r.id = m.room_id
        where m.room_id = ${roomId}::uuid and m.user_id = ${userId}::uuid and m.status = 'active'`,
    'objects',
  );
  return row === undefined
    ? null
    : {
        muted: row.muted,
        lastReadPosition: Number(row.lastReadPosition),
        latestPosition: Number(row.latestPosition),
      };
}
