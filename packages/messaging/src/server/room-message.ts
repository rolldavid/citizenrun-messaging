import type { SubjectKind } from '../schemas/discussions.ts';

export type RoomMessageStatus = 'processing' | 'sent' | 'held' | 'blocked';

/** A message as one viewer may see it: a removed one has neither text nor sender. */
export type ShownRoomMessage = {
  id: string;
  position: number | null;
  revision: number;
  senderId: string | null;
  own: boolean;
  /** Of the viewer's own only. */
  sendKey: string | null;
  body: string | null;
  replyToId: string | null;
  sharedType: SubjectKind | null;
  sharedId: string | null;
  status: RoomMessageStatus;
  removed: boolean;
  at: string;
};

/** A message as it is stored, for nobody in particular; changesInLog says what a reader sees of it. */
export type StoredRoomMessage = Omit<ShownRoomMessage, 'own'> & {
  /** When it was first told to the others. */
  sentRevision: number | null;
  authorActive: boolean;
};
