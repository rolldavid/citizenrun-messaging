import { describe, expect, it } from 'vitest';
import { ROOM_CHANGES_BEHIND_MAX } from '../rooms/limits.ts';
import { SendStateSchema } from '../schemas/rooms.ts';
import {
  discussionStateOf,
  isOutOfReach,
  knowsRoom,
  mayAttach,
  refusalOf,
  sendAllowed,
  slowModeEnd,
} from './standing.ts';
import type { RoomStanding, WriteRules } from './standing.ts';

const NOW = new Date('2027-03-01T12:00:00.000Z');
const later = (seconds: number) => new Date(NOW.getTime() + seconds * 1000);

const OPEN: WriteRules = {
  state: 'open',
  slowModeSeconds: 0,
  lastSentAt: null,
  restricted: null,
  accountActive: true,
  sendsOpen: true,
};
const HERE: RoomStanding = { record: { standing: 'current' }, movedTo: null };

describe('whether a member may write', () => {
  it('nothing refuses in an open room, with or without a record', () => {
    expect(refusalOf(OPEN, HERE)).toBeNull();
    expect(refusalOf(OPEN, { record: null, movedTo: null })).toBeNull();
  });

  it('gives the reason that lasts longest first, and the switch last', () => {
    const until = later(60);
    const all: WriteRules = {
      ...OPEN,
      state: 'read_only',
      restricted: { until },
      accountActive: false,
      sendsOpen: false,
    };
    const moved: RoomStanding = { record: { standing: 'ended' }, movedTo: {} };
    const reason = (facts: WriteRules, standing = HERE) => refusalOf(facts, standing)?.reason;
    expect(reason(all, moved)).toBe('moved');
    expect(reason(all, { ...moved, movedTo: null })).toBe('archived');
    expect(reason({ ...all, state: 'archived' })).toBe('archived');
    expect(reason(all)).toBe('read_only');
    expect(refusalOf({ ...all, state: 'open' }, HERE)).toEqual({
      can: false,
      reason: 'restricted',
      until: until.toISOString(),
    });
    expect(refusalOf({ ...all, state: 'open', restricted: { until: null } }, HERE)).toEqual({
      can: false,
      reason: 'restricted',
      until: null,
    });
    expect(reason({ ...OPEN, accountActive: false, sendsOpen: false })).toBe('restricted');
    expect(reason({ ...OPEN, sendsOpen: false })).toBe('paused');
  });

  it('the pause between two messages ends at its very second', () => {
    const slow = { slowModeSeconds: 30, lastSentAt: NOW };
    expect(slowModeEnd(slow, later(29))).toEqual(later(30));
    expect(slowModeEnd(slow, later(30))).toBeNull();
    expect(slowModeEnd({ ...slow, slowModeSeconds: 0 }, NOW)).toBeNull();
    expect(slowModeEnd({ ...slow, lastSentAt: null }, NOW)).toBeNull();
  });

  it('a new account sends links and files in a group and not in a discussion', () => {
    expect(mayAttach('group', true)).toBe(true);
    expect(mayAttach('discussion', true)).toBe(false);
    expect(mayAttach('discussion', false)).toBe(true);
  });

  it('what is allowed is told in the shape an app reads', () => {
    const state = sendAllowed(
      { slowModeSeconds: 30, lastSentAt: NOW },
      { links: true, attachments: ['photo'], now: later(10) },
    );
    expect(SendStateSchema.parse(state)).toEqual({
      can: true,
      attachments: ['photo'],
      links: true,
      slowModeSeconds: 30,
      nextAt: later(30).toISOString(),
    });
    expect(sendAllowed(OPEN, { links: false, attachments: [], now: NOW })).toMatchObject({
      links: false,
      nextAt: null,
    });
  });
});

type StateInput = Parameters<typeof discussionStateOf>[0];

const NOBODY: StateInput = {
  standing: 'current',
  room: { state: 'open', activeCount: 5, memberLimit: 10 },
  own: undefined,
  parted: false,
  bannedAny: false,
  waiting: false,
  joinsOpen: true,
  atLimit: false,
};

describe('the state of a discussion for one person', () => {
  const stateOf = (change: Partial<StateInput>) => discussionStateOf({ ...NOBODY, ...change });
  const active = { status: 'active' } as const;

  it('is the same whether or not somebody has made the room', () => {
    expect(stateOf({})).toBe('none');
    expect(stateOf({ room: undefined })).toBe('none');
    expect(stateOf({ own: { status: null } })).toBe('none');
  });

  it('gives no reason for what is not there for them', () => {
    const hidden = { state: 'hidden', activeCount: 5, memberLimit: 10 } as const;
    expect(stateOf({ standing: 'gone', own: active })).toBe('unavailable');
    expect(stateOf({ room: hidden, own: active })).toBe('unavailable');
    expect(stateOf({ bannedAny: true, own: { status: 'removed' } })).toBe('unavailable');
  });

  it('a member stays one while nobody new is let in', () => {
    const shut = { joinsOpen: false, atLimit: true, waiting: true } as const;
    expect(stateOf({ ...shut, own: active })).toBe('joined');
    expect(stateOf({ ...shut, own: active, standing: 'ended' })).toBe('joined');
    expect(stateOf({ ...shut, own: active, parted: true })).toBe('none');
    expect(stateOf({ ...shut, own: active, parted: true, standing: 'ended' })).toBe('closed');
  });

  it('who left can come back, and nobody enters what is over, paused or full', () => {
    const full = { state: 'open', activeCount: 10, memberLimit: 10 } as const;
    const archived = { state: 'archived', activeCount: 5, memberLimit: 10 } as const;
    expect(stateOf({ own: { status: 'left' }, joinsOpen: false })).toBe('left');
    expect(stateOf({ standing: 'ended', own: { status: 'left' } })).toBe('closed');
    expect(stateOf({ room: archived })).toBe('closed');
    expect(stateOf({ joinsOpen: false, waiting: true })).toBe('paused');
    expect(stateOf({ waiting: true, room: full })).toBe('pending');
    expect(stateOf({ room: full, atLimit: true })).toBe('full');
    expect(stateOf({ atLimit: true })).toBe('chat_limit');
  });

  it('tells the room only to who is or was in it', () => {
    expect(knowsRoom('joined', active)).toBe(true);
    expect(knowsRoom('left', { status: 'left' })).toBe(true);
    expect(knowsRoom('none', active)).toBe(false);
    expect(knowsRoom('none', undefined)).toBe(false);
    expect(knowsRoom('none', { status: null })).toBe(false);
    expect(knowsRoom('unavailable', active)).toBe(false);
  });
});

describe('a question for the changes since a revision', () => {
  const room = { revision: 1_000, resetRevision: 700 };
  const reader = { epoch: 2 };

  it('is out of reach before a reset, too far back, from the future or of another membership', () => {
    const asks = (after: number, epoch?: number) => isOutOfReach({ after, epoch }, room, reader);
    expect(asks(700)).toBe(false);
    expect(asks(699)).toBe(true);
    expect(asks(1_000, 2)).toBe(false);
    expect(asks(1_001)).toBe(true);
    expect(asks(900, 1)).toBe(true);
    const long = { revision: 1_000, resetRevision: 0 };
    expect(isOutOfReach({ after: 1_000 - ROOM_CHANGES_BEHIND_MAX }, long, reader)).toBe(false);
    expect(isOutOfReach({ after: 999 - ROOM_CHANGES_BEHIND_MAX }, long, reader)).toBe(true);
  });
});
