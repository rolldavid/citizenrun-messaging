import type { SubjectKind } from '../schemas/discussions.ts';

/** The public record a discussion is about, by its opaque id. */
export type DiscussionSubjectRef = { kind: SubjectKind; id: string };

/**
 * Whether the record is still there. `current` takes new members, `ended` keeps the members it has, and
 * of one that is `gone` nobody sees the room.
 */
export type RecordStanding = 'current' | 'ended' | 'gone';

/** `open` takes messages and members; `read_only` and `archived` take none; nobody sees a `hidden` one. */
export type RoomState = 'open' | 'read_only' | 'archived' | 'hidden';

/** The key of a subject in a map, however its id is written. */
export function subjectKey(subject: DiscussionSubjectRef): string {
  return `${subject.kind}:${subject.id.toLowerCase()}`;
}

/** The record a subject leads to, and whether it is still there. */
export type DiscussionRecord = DiscussionSubjectRef & { standing: RecordStanding };

/** A room of a record. The first one of a record stands for it, every other one is frozen. */
export type RecordRoom = {
  id: string;
  subjectId: string;
  state: RoomState;
  memberLimit: number;
  activeCount: number;
};
