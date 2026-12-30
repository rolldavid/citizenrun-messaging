import { z } from 'zod';
import { WATCH_SEQ_MAX } from '../rooms/limits.ts';

// What a server and an app tell each other about rooms over an open socket. An application may send
// other frames over the same one.

/** What the server tells about rooms. Only an app that has sent `watch` gets any of them. */
export const WS_ROOM_FRAME_TYPES = [
  'watching',
  'watch_refused',
  'room',
  'room_out',
  'rooms_reset',
] as const;
const room = z.enum(WS_ROOM_FRAME_TYPES).enum;
const watchSeq = z.number().int().min(0).max(WATCH_SEQ_MAX);
const revision = z.number().int().min(0);
/** The time over which readers spread their next question. */
const spreadMs = z.number().int().min(0);

const WsWatchingSchema = z.object({
  type: z.literal(room.watching),
  roomId: z.uuid(),
  seq: watchSeq,
  revision,
  spreadMs,
});
const WsWatchRefusedSchema = z.object({ type: z.literal(room.watch_refused), seq: watchSeq });
const WsRoomSchema = z.object({
  type: z.literal(room.room),
  roomId: z.uuid(),
  revision,
  spreadMs,
  /** What was read before is out of date: the newest page is read again. */
  reset: z.literal(true).optional(),
});
const WsRoomOutSchema = z.object({ type: z.literal(room.room_out), roomId: z.uuid() });
const WsRoomsResetSchema = z.object({ type: z.literal(room.rooms_reset) });

/** A frame about rooms. */
export const WsRoomFrameSchema = z
  .discriminatedUnion('type', [
    WsWatchingSchema,
    WsWatchRefusedSchema,
    WsRoomSchema,
    WsRoomOutSchema,
    WsRoomsResetSchema,
  ])
  .meta({ id: 'WsRoomFrame' });

export type WsRoomFrame = z.infer<typeof WsRoomFrameSchema>;

/** The app shows this room now, or none; the newest `seq` counts. */
export const WsWatchSchema = z
  .object({ type: z.literal('watch'), roomId: z.uuid().nullable(), seq: watchSeq })
  .meta({ id: 'WsWatch' });

export type WsWatch = z.infer<typeof WsWatchSchema>;
