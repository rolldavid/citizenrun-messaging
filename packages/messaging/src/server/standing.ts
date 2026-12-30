import { ROOM_CHANGES_BEHIND_MAX } from '../rooms/limits.ts';
import type { DiscussionState } from '../schemas/discussions.ts';
import type { SendState } from '../schemas/rooms.ts';
import type { RecordStanding, RoomState } from './subject.ts';

// What a person may do in a room, out of facts that were read before. Who is no active member of a
// room that is there gets none of these answers: for them there is no such room.

/** Where a discussion stands beside its own state; a group is always `current` and never `moved`. */
export type RoomStanding = {
  /** The public record behind the room; null for a group. */
  record: { standing: RecordStanding } | null;
  /** The record this member came for, whose discussion goes on elsewhere; null unless it does. */
  movedTo: object | null;
};

/** The room and the sender as they stand. */
export type WriteRules = {
  state: RoomState;
  slowModeSeconds: number;
  lastSentAt: Date | null;
  /** A sanction in force, with its end if it has one. */
  restricted: { until: Date | null } | null;
  accountActive: boolean;
  /** The switch for sending, as it stands now and not as a server remembers it. */
  sendsOpen: boolean;
};

export type SendRefusal = Extract<SendState, { can: false }>;
export type SendAllowed = Extract<SendState, { can: true }>;

/** Why nothing can be written, or null. The switch is asked last, so a closed room says it is closed. */
export function refusalOf(
  facts: Pick<WriteRules, 'state' | 'restricted' | 'accountActive' | 'sendsOpen'>,
  standing: RoomStanding,
): SendRefusal | null {
  const cannot = (reason: SendRefusal['reason'], until: Date | null = null): SendRefusal => ({
    can: false,
    reason,
    until: until?.toISOString() ?? null,
  });
  if (standing.movedTo !== null) {
    return cannot('moved');
  }
  if (standing.record?.standing === 'ended' || facts.state === 'archived') {
    return cannot('archived');
  }
  if (facts.state === 'read_only') {
    return cannot('read_only');
  }
  if (facts.restricted !== null) {
    return cannot('restricted', facts.restricted.until);
  }
  if (!facts.accountActive) {
    return cannot('restricted');
  }
  return facts.sendsOpen ? null : cannot('paused');
}

/** When the pause between two messages is over; null when there is none now. */
export function slowModeEnd(
  facts: Pick<WriteRules, 'slowModeSeconds' | 'lastSentAt'>,
  now: Date,
): Date | null {
  if (facts.slowModeSeconds === 0 || facts.lastSentAt === null) {
    return null;
  }
  const end = new Date(facts.lastSentAt.getTime() + facts.slowModeSeconds * 1000);
  return end > now ? end : null;
}

/** Links and files are for everybody in a group, and in a discussion not for a new account. */
export function mayAttach(kind: 'discussion' | 'group', senderIsNew: boolean): boolean {
  return kind === 'group' || !senderIsNew;
}

/** What somebody may write with whom nothing refuses. `attachments`: the kinds that are open to them. */
export function sendAllowed(
  facts: Pick<WriteRules, 'slowModeSeconds' | 'lastSentAt'>,
  input: { links: boolean; attachments: SendAllowed['attachments']; now: Date },
): SendAllowed {
  return {
    can: true,
    attachments: input.attachments,
    links: input.links,
    slowModeSeconds: facts.slowModeSeconds,
    nextAt: slowModeEnd(facts, input.now)?.toISOString() ?? null,
  };
}

/** The viewer's own membership of the room that stands for a record. */
export type OwnMembership = { status: 'active' | 'left' | 'removed' | null };

/** The viewer's state in one discussion. It never says whether there is a room yet. */
export function discussionStateOf(input: {
  standing: RecordStanding;
  /** Undefined when nobody has joined yet. */
  room: { state: RoomState; activeCount: number; memberLimit: number } | undefined;
  own: OwnMembership | undefined;
  /** The viewer came for a record that has been parted from this one: for them the room is frozen. */
  parted: boolean;
  bannedAny: boolean;
  waiting: boolean;
  joinsOpen: boolean;
  atLimit: boolean;
}): DiscussionState {
  const { standing, room, own } = input;
  if (standing === 'gone' || room?.state === 'hidden' || input.bannedAny) {
    return 'unavailable';
  }
  if (own?.status === 'active' && !input.parted) {
    return 'joined';
  }
  if (standing === 'ended' || room?.state === 'archived') {
    return 'closed';
  }
  if (own?.status === 'active') {
    // Discuss makes this record the one they came for.
    return 'none';
  }
  if (own?.status === 'left') {
    return 'left';
  }
  if (!input.joinsOpen) {
    return 'paused';
  }
  if (input.waiting) {
    return 'pending';
  }
  if (room !== undefined && room.activeCount >= room.memberLimit) {
    return 'full';
  }
  return input.atLimit ? 'chat_limit' : 'none';
}

/** Whether the viewer is told the id of the room: only of a membership of their own, present or ended. */
export function knowsRoom(state: DiscussionState, own: OwnMembership | undefined): boolean {
  return (
    state !== 'unavailable' &&
    own !== undefined &&
    own.status !== null &&
    !(own.status === 'active' && state !== 'joined')
  );
}

/** Nothing can be told since that revision, only that the newest page is to be read again. */
export function isOutOfReach(
  asked: { after: number; epoch?: number | undefined },
  room: { revision: number; resetRevision: number },
  reader: { epoch: number },
): boolean {
  const { after, epoch } = asked;
  return (
    after > room.revision ||
    after < room.resetRevision ||
    room.revision - after > ROOM_CHANGES_BEHIND_MAX ||
    (epoch !== undefined && epoch !== reader.epoch)
  );
}
