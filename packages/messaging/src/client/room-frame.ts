import { WATCH_SEQ_MAX } from '../rooms/limits.ts';
import type { WsRoomFrame } from '../schemas/room-frames.ts';

// The frames about rooms, as WsRoomFrameSchema says them. An app loads this file with its list of
// chats, so it checks them without the library of schemas.

// A UUID as zod reads one: of versions 1 to 8, or all zeros, or all ones.
const UUID =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|0{8}-0{4}-0{4}-0{4}-0{12}|f{8}-f{4}-f{4}-f{4}-f{12})$/i;

function isId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function isCount(value: unknown, max: number): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max;
}

function isWhole(value: unknown): value is number {
  return isCount(value, Number.MAX_SAFE_INTEGER);
}

/** The frame a parsed message holds, with its own keys and no other; null for anything else. */
export function roomFrameOf(raw: unknown): WsRoomFrame | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const frame: Readonly<Record<string, unknown>> = { ...raw };
  const { type, roomId, seq, revision, spreadMs, reset } = frame;
  switch (type) {
    case 'watching':
      return isId(roomId) && isCount(seq, WATCH_SEQ_MAX) && isWhole(revision) && isWhole(spreadMs)
        ? { type, roomId, seq, revision, spreadMs }
        : null;
    case 'watch_refused':
      return isCount(seq, WATCH_SEQ_MAX) ? { type, seq } : null;
    case 'room':
      if (!isId(roomId) || !isWhole(revision) || !isWhole(spreadMs)) return null;
      if (reset === undefined) return { type, roomId, revision, spreadMs };
      return reset === true ? { type, roomId, revision, spreadMs, reset } : null;
    case 'room_out':
      return isId(roomId) ? { type, roomId } : null;
    case 'rooms_reset':
      return { type };
    default:
      return null;
  }
}
