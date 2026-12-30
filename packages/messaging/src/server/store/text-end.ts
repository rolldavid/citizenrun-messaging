import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Db, Tx } from './database.ts';
import type { Host } from './host.ts';
import { roomLive } from './live.ts';
import { idList as uuids, timestamptz as at } from './params.ts';
import { lockRoom, refreshLastMessage } from './send.ts';

// How the text of rooms ends: with the account that wrote it, some days after it was taken away, and
// with a group that nobody is in. Nothing here reads a word. The objects of an attachment go before the
// row that names them. What a report or a court still needs, the application says.

/** A message whose content is to go, with the objects of its attachment. */
export type EndingRoomMessage = {
  id: string;
  /** The objects of the attachment, and its original while that is still there. */
  objectKeys: string[];
  /** The upload of that original. */
  uploadIds: string[];
};

type EndingRow = {
  id: string;
  roomId: string;
  objectKey: string | null;
  thumbKey: string | null;
  posterKey: string | null;
  uploadId: string | null;
  uploadKey: string | null;
};

const ATTACHED = sql`a.object_key as "objectKey", a.thumb_key as "thumbKey", a.poster_key as "posterKey",
  up.id as "uploadId", up.key as "uploadKey"`;

// index: chat_attachments_room_message_id_key, uploads_pkey
const WITH_ATTACHMENT = sql`left join chat_attachments a on a.room_message_id = m.id
  left join uploads up on up.id = a.upload_id and up.object_deleted_at is null`;

function endingOf(row: EndingRow): EndingRoomMessage {
  return {
    id: row.id,
    objectKeys: [row.objectKey, row.thumbKey, row.posterKey, row.uploadKey].filter(
      (key) => key !== null,
    ),
    uploadIds: row.uploadId === null ? [] : [row.uploadId],
  };
}

async function deleteAttachmentRows(tx: Tx, ids: readonly string[]): Promise<void> {
  // index: chat_attachments_room_message_id_key
  await tx.execute<never>(
    sql`delete from chat_attachments where room_message_id = any(${uuids(ids)})`,
  );
}

/** The next messages of an account, all of one room, but those a report keeps; null when none is left. */
export async function selectOwnRoomMessages(
  db: Db,
  input: { userId: string; keep: readonly string[]; limit: number },
): Promise<{ roomId: string; messages: EndingRoomMessage[] } | null> {
  const mine = sql`m.sender_id = ${input.userId}::uuid and m.id <> all(${uuids(input.keep)})`;
  // index: room_messages_sender, chat_attachments_room_message_id_key
  const rows = await db.execute<EndingRow>(
    sql`select m.id, m.room_id as "roomId", ${ATTACHED}
        from room_messages m ${WITH_ATTACHMENT}
        where ${mine}
          and m.room_id = (select m.room_id from room_messages m where ${mine}
                           order by m.room_id limit 1)
        order by m.id limit ${input.limit}`,
    'objects',
  );
  const [first] = rows;
  return first === undefined ? null : { roomId: first.roomId, messages: rows.map(endingOf) };
}

type PurgeInput = {
  removedBefore: Date;
  now: Date;
  /** Messages and rooms of which a copy is being made. */
  held: readonly string[];
};

type EndGroupInput = { closedBefore: Date; now: Date; held: readonly string[] };

export function roomEndings(host: Pick<Host, 'dropFlags' | 'emit' | 'keeps'>) {
  const { dropFlags: deleteFlags, keeps } = host;
  const { emitRoomChange } = roomLive(host);

  /**
   * Leaves an empty place without an author of each of these messages of an account that is going, each at
   * a revision of its own, and deletes what the checks said of them. The second time changes nothing.
   */
  async function endOwnRoomMessages(
    tx: Tx,
    input: { userId: string; roomId: string; messageIds: readonly string[]; now: Date },
  ): Promise<number> {
    const { userId, roomId, messageIds, now } = input;
    await lockRoom(tx, roomId);
    await deleteAttachmentRows(tx, messageIds);
    await deleteFlags(tx, messageIds);
    // The age of a closed group is not touched. index: room_messages_pkey, rooms_pkey
    const [ended] = await tx.execute<{ n: number }>(
      sql`with mine as (
            select m.id, row_number() over (order by m.id) as step from room_messages m
            where m.id = any(${uuids(messageIds)}) and m.room_id = ${roomId}::uuid
              and m.sender_id = ${userId}::uuid
          ), ended as (
            update room_messages m
            set body = null, reply_to_id = null, shared_type = null, shared_id = null,
                sender_id = null, revision = r.revision + mine.step,
                deleted_at = coalesce(m.deleted_at, ${at(now)}),
                removed_by = coalesce(m.removed_by, 'author'),
                purged_at = coalesce(m.purged_at, ${at(now)})
            from mine, rooms r
            where m.id = mine.id and r.id = m.room_id
            returning m.id
          ), counted as (
            select count(*)::int as n from ended
          ), raised as (
            update rooms r set revision = r.revision + counted.n
            from counted where r.id = ${roomId}::uuid and counted.n > 0
          )
          select n from counted`,
      'objects',
    );
    const count = ended?.n ?? 0;
    if (count > 0) {
      await refreshLastMessage(tx, roomId);
      await emitRoomChange(tx, roomId);
    }
    return count;
  }

  /**
   * Takes the messages a report keeps from everybody in their rooms, for good: neither a decision nor an
   * admin brings back what somebody wrote who has left. Their author is hidden already, so whoever has
   * read them is told to read the room anew. Returns how many were still there to be taken.
   */
  async function withdrawKeptRoomMessages(
    db: Db,
    input: { messageIds: readonly string[]; now: Date },
  ): Promise<number> {
    // index: room_messages_pkey
    const rooms = await db.execute<{ roomId: string }>(
      sql`select distinct room_id as "roomId" from room_messages
          where id = any(${uuids(input.messageIds)}) and removed_by is distinct from 'author'
          order by room_id`,
      'objects',
    );
    let withdrawn = 0;
    for (const { roomId } of rooms) {
      withdrawn += await db.transaction(async (tx) => {
        await lockRoom(tx, roomId);
        // index: room_messages_pkey, rooms_pkey
        const taken = await tx.execute<never>(
          sql`with taken as (
                update room_messages m
                set deleted_at = coalesce(m.deleted_at, ${at(input.now)}), removed_by = 'author',
                    revision = r.revision + 1
                from rooms r
                where r.id = m.room_id and m.room_id = ${roomId}::uuid
                  and m.id = any(${uuids(input.messageIds)}) and m.removed_by is distinct from 'author'
                returning m.id
              ), raised as (
                update rooms r set revision = r.revision + 1, reset_revision = r.revision + 1
                where r.id = ${roomId}::uuid and exists (select 1 from taken)
              )
              select 1 from taken`,
        );
        if ((taken.rowCount ?? 0) > 0) {
          await refreshLastMessage(tx, roomId);
          await emitRoomChange(tx, roomId, { reset: true });
        }
        return taken.rowCount ?? 0;
      });
    }
    return withdrawn;
  }

  /** SQL: message `m` was taken away before `removedBefore`, and nothing keeps its content. */
  function purgeable(input: { removedBefore: Date; now: Date; held: readonly string[] }): SQL {
    const held = uuids(input.held);
    return sql`m.deleted_at is not null and m.purged_at is null
      and m.deleted_at < ${at(input.removedBefore)}
      and m.id <> all(${held}) and m.room_id <> all(${held})
      and not ${keeps.reportOnMessage(sql`m`, input.now)} and not ${keeps.holdOnMessage(sql`m`)}`;
  }

  /** Removed messages whose content may go now, by room, the one removed first at the front. */
  async function selectPurgeableRoomMessages(
    db: Db,
    input: PurgeInput & { limit: number },
  ): Promise<{ roomId: string; messages: EndingRoomMessage[] }[]> {
    // index: room_messages_purge, chat_attachments_room_message_id_key
    const rows = await db.execute<EndingRow>(
      sql`select m.id, m.room_id as "roomId", ${ATTACHED}
          from room_messages m ${WITH_ATTACHMENT}
          where ${purgeable(input)}
          order by m.deleted_at limit ${input.limit}`,
      'objects',
    );
    const byRoom = new Map<string, EndingRoomMessage[]>();
    for (const row of rows) {
      byRoom.set(row.roomId, [...(byRoom.get(row.roomId) ?? []), endingOf(row)]);
    }
    return [...byRoom].map(([roomId, messages]) => ({ roomId, messages }));
  }

  /** Of these messages of one room those whose content may still go, asked right before it does. */
  async function selectStillPurgeable(
    db: Db,
    input: PurgeInput & { messageIds: readonly string[] },
  ): Promise<Set<string>> {
    // index: room_messages_pkey
    const rows = await db.execute<{ id: string }>(
      sql`select m.id from room_messages m
          where m.id = any(${uuids(input.messageIds)}) and ${purgeable(input)}`,
      'objects',
    );
    return new Set(rows.map(({ id }) => id));
  }

  /**
   * Clears the content of removed messages of one room, but of one that a report has come to keep since
   * they were read. Nobody sees a difference, so the room does not change.
   */
  async function purgeRoomMessages(
    tx: Tx,
    input: PurgeInput & { roomId: string; messageIds: readonly string[] },
  ): Promise<number> {
    // A report is stored under the same lock.
    await lockRoom(tx, input.roomId);
    // index: room_messages_pkey
    const purged = await tx.execute<{ id: string }>(
      sql`update room_messages m
          set body = null, reply_to_id = null, shared_type = null, shared_id = null,
              purged_at = ${at(input.now)}
          where m.id = any(${uuids(input.messageIds)}) and m.room_id = ${input.roomId}::uuid
            and ${purgeable(input)}
          returning m.id`,
      'objects',
    );
    await deleteAttachmentRows(
      tx,
      purged.map(({ id }) => id),
    );
    return purged.length;
  }

  /** SQL: nobody has been in the closed group `r` since `closedBefore`, and nothing keeps it. */
  function endedGroup(input: { closedBefore: Date; now: Date; held: readonly string[] }): SQL {
    const held = uuids(input.held);
    // index: room_members_room, room_messages_position
    return sql`r.kind = 'group' and r.state = 'archived' and r.updated_at < ${at(input.closedBefore)}
      and r.id <> all(${held})
      and not exists (select 1 from room_members x where x.room_id = r.id and x.status = 'active')
      and not ${keeps.holdOnRoom(sql`r`)}
      and not ${keeps.reportOnRoom(sql`r`, input.now)}
      and not exists (select 1 from room_messages m
        where m.room_id = r.id
          and (m.id = any(${held}) or ${keeps.reportOnMessage(sql`m`, input.now)}
               or ${keeps.holdOnMessage(sql`m`)}))`;
  }

  /** The closed groups after one id whose messages go now, and the group with them. */
  async function selectEndedGroups(
    db: Db,
    input: EndGroupInput & { after: string; limit: number },
  ): Promise<string[]> {
    // Read once a night over the closed groups alone. index: rooms_pkey
    const rows = await db.execute<{ id: string }>(
      sql`select r.id from rooms r
          where r.id > ${input.after}::uuid and ${endedGroup(input)}
          order by r.id limit ${input.limit}`,
      'objects',
    );
    return rows.map(({ id }) => id);
  }

  /** The next messages of a group that is to go; null when something has come to keep it. */
  async function selectGroupMessages(
    db: Db,
    input: EndGroupInput & { roomId: string; limit: number },
  ): Promise<EndingRoomMessage[] | null> {
    const { roomId, limit } = input;
    // index: rooms_pkey
    const [group] = await db.execute<{ ended: boolean }>(
      sql`select ${endedGroup(input)} as ended from rooms r where r.id = ${roomId}::uuid`,
      'objects',
    );
    if (group?.ended !== true) {
      return null;
    }
    // index: room_messages_revision, chat_attachments_room_message_id_key
    const rows = await db.execute<EndingRow>(
      sql`select m.id, m.room_id as "roomId", ${ATTACHED}
          from room_messages m ${WITH_ATTACHMENT}
          where m.room_id = ${roomId}::uuid
          order by m.revision limit ${limit}`,
      'objects',
    );
    return rows.map(endingOf);
  }

  /**
   * Deletes these messages of a closed group, and the group with the last of them. `kept`: it is no
   * longer one that goes, and nothing changed.
   */
  async function endGroupMessages(
    tx: Tx,
    input: EndGroupInput & { roomId: string; messageIds: readonly string[] },
  ): Promise<'kept' | 'more' | 'gone'> {
    const { roomId, messageIds } = input;
    await lockRoom(tx, roomId);
    // index: rooms_pkey
    const [group] = await tx.execute<{ ended: boolean }>(
      sql`select ${endedGroup(input)} as ended from rooms r where r.id = ${roomId}::uuid`,
      'objects',
    );
    if (group?.ended !== true) {
      return 'kept';
    }
    await deleteFlags(tx, messageIds);
    // The attachments go with their message. index: room_messages_pkey
    await tx.execute<never>(
      sql`delete from room_messages where id = any(${uuids(messageIds)}) and room_id = ${roomId}::uuid`,
    );
    // index: rooms_pkey, room_messages_revision
    const gone = await tx.execute<never>(
      sql`delete from rooms r where r.id = ${roomId}::uuid
            and not exists (select 1 from room_messages m where m.room_id = r.id)`,
    );
    return (gone.rowCount ?? 0) > 0 ? 'gone' : 'more';
  }

  return {
    endOwnRoomMessages,
    withdrawKeptRoomMessages,
    selectPurgeableRoomMessages,
    selectStillPurgeable,
    purgeRoomMessages,
    selectEndedGroups,
    selectGroupMessages,
    endGroupMessages,
  };
}
