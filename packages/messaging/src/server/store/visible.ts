import { sql } from 'drizzle-orm';
import type { AnyColumn, SQL } from 'drizzle-orm';
import type { Host } from './host.ts';
import type { ConversationsTable, RoomMessagesTable, UsersTable } from './tables.ts';

// Who sees whom in a room, as parts of a statement. Each is wrapped in parentheses, so `and`, `or` and
// `not` compose without changing it. A table argument is the caller's table or an alias of it.

export function visibility({ visibleTo }: Pick<Host, 'visibleTo'>) {
  /** A user another person may see: active and no block. */
  function visibleUser(viewerId: string | null, u: UsersTable): SQL {
    return sql`(${u.status} = 'active' and ${visibleTo(viewerId, u.id)})`;
  }

  /**
   * A conversation the viewer may see: the other member is active and neither blocks the other. The
   * caller also joins the viewer's own row in conversation_members. `c` is not read.
   */
  function visibleConversation(viewerId: string, c: ConversationsTable, other: UsersTable): SQL {
    return sql`(${other.status} = 'active' and ${visibleTo(viewerId, other.id)})`;
  }

  /** The author of a message is gone, or active with no block either way. `au` is left joined. */
  function roomAuthorShown(viewerId: string, senderId: AnyColumn | SQL, au: UsersTable): SQL {
    return sql`(${senderId} is null or (${au.status} = 'active' and ${visibleTo(viewerId, senderId)}))`;
  }

  /**
   * A message another member may see, or its placeholder when it was removed. The caller has checked
   * the active membership; `floor` is the place below which nothing exists for the viewer.
   */
  function visibleRoomMessage(
    viewerId: string,
    m: RoomMessagesTable,
    au: UsersTable,
    floor: number | SQL,
  ): SQL {
    return sql`(${m.position} > ${floor} and ${m.status} = 'sent' and ${roomAuthorShown(viewerId, m.senderId, au)})`;
  }

  /** The same with the viewer's own held messages. */
  function shownRoomMessage(
    viewerId: string,
    m: RoomMessagesTable,
    au: UsersTable,
    floor: number | SQL,
  ): SQL {
    return sql`(${visibleRoomMessage(viewerId, m, au, floor)} or (${m.position} > ${floor} and ${m.senderId} = ${viewerId}))`;
  }

  return {
    visibleUser,
    visibleConversation,
    roomAuthorShown,
    visibleRoomMessage,
    shownRoomMessage,
  };
}
