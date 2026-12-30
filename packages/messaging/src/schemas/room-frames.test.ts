import { describe, expect, it } from 'vitest';
import { WsRoomFrameSchema, WsWatchSchema } from './room-frames.ts';

const C = '01890a5d-ac96-774b-bcce-b302099a8058';

const roomFrames = [
  { type: 'watching', roomId: C, seq: 3, revision: 12, spreadMs: 250 },
  { type: 'watch_refused', seq: 3 },
  { type: 'room', roomId: C, revision: 13, spreadMs: 250 },
  { type: 'room', roomId: C, revision: 13, spreadMs: 250, reset: true },
  { type: 'room_out', roomId: C },
  { type: 'rooms_reset' },
];

describe('the frames of rooms', () => {
  it('every frame about a room parses', () => {
    expect(roomFrames).toHaveLength(6);
    for (const frame of roomFrames) {
      expect(WsRoomFrameSchema.parse(frame), frame.type).toEqual(frame);
    }
    expect(WsRoomFrameSchema.safeParse({ type: 'typing', roomId: C }).success).toBe(false);
  });

  it('an app opens one room or none, with a number that grows', () => {
    for (const frame of [
      { type: 'watch', roomId: C, seq: 0 },
      { type: 'watch', roomId: null, seq: 1 },
    ]) {
      expect(WsWatchSchema.parse(frame)).toEqual(frame);
    }
    for (const frame of [
      { type: 'watch', roomId: 'x', seq: 0 },
      { type: 'watch', seq: 0 },
      { type: 'watch', roomId: C, seq: -1 },
      { type: 'watching', roomId: C, seq: 0 },
    ]) {
      expect(WsWatchSchema.safeParse(frame).success, JSON.stringify(frame)).toBe(false);
    }
  });

  it('the schemas carry their ids', () => {
    expect(WsRoomFrameSchema.meta()?.id).toBe('WsRoomFrame');
    expect(WsWatchSchema.meta()?.id).toBe('WsWatch');
  });
});
