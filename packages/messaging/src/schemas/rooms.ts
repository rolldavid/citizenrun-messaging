import { z } from 'zod';
import { SubjectKindSchema } from './discussions.ts';

// Rooms are private groups and discussions: how one is named, entered and left, and who may write.

/** One membership of one person: it counts up with every entry. */
const EpochSchema = z.number().int().min(1);

export const DiscussionParamsSchema = z
  .object({ kind: SubjectKindSchema, id: z.uuid() })
  .meta({ id: 'DiscussionParams' });

export type DiscussionParams = z.infer<typeof DiscussionParamsSchema>;

/** Any text: an id that is none answers like a room nobody may see. */
export const RoomParamsSchema = z.object({ id: z.string() }).meta({ id: 'RoomParams' });

export type RoomParams = z.infer<typeof RoomParamsSchema>;

/** The membership the person saw when they pressed Leave or Rejoin. */
export const RoomEpochBodySchema = z
  .strictObject({ epoch: EpochSchema })
  .meta({ id: 'RoomEpochBody' });

export type RoomEpochBody = z.infer<typeof RoomEpochBodySchema>;

export const LeftRoomSchema = z
  .object({ state: z.literal('left'), epoch: EpochSchema })
  .meta({ id: 'LeftRoom' });

export type LeftRoom = z.infer<typeof LeftRoomSchema>;

/** Whether the viewer may write now, and with what. */
export const SendStateSchema = z
  .discriminatedUnion('can', [
    z.object({
      can: z.literal(true),
      attachments: z.array(z.enum(['photo', 'video', 'file'])),
      links: z.boolean(),
      slowModeSeconds: z.number().int().min(0),
      nextAt: z.iso.datetime().nullable(),
    }),
    z.object({
      can: z.literal(false),
      reason: z.enum(['read_only', 'archived', 'moved', 'paused', 'restricted']),
      until: z.iso.datetime().nullable(),
    }),
  ])
  .meta({ id: 'SendState' });

export type SendState = z.infer<typeof SendStateSchema>;
