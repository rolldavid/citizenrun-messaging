import { z } from 'zod';
import { MESSAGE_BODY_MAX_INPUT_UNITS } from '../messages/constants.ts';
import { MessageBodyError, normalizeMessageBody } from '../messages/content.ts';
import { FILE_NAME_MAX_INPUT_UNITS } from '../rooms/file-name.ts';
import {
  ROOM_CHANGES_PAGE_MAX,
  ROOM_MESSAGES_PAGE_DEFAULT,
  ROOM_MESSAGES_PAGE_MAX,
} from '../rooms/limits.ts';
import { SubjectKindSchema } from './discussions.ts';

// What sends, reads and removes the messages of a room. A position is a message's place in the room.

const PositionSchema = z.number().int().min(0);

/** A message to send. The same `sendKey` with the same content is the same message. */
export const RoomMessageInputSchema = z
  .object({
    sendKey: z.uuid(),
    /** The membership the person writes under. */
    epoch: z.number().int().min(1),
    body: z.string().max(MESSAGE_BODY_MAX_INPUT_UNITS).optional(),
    replyToId: z.uuid().optional(),
    uploadId: z.uuid().optional(),
    /** What the sender's device calls the file; of a file only, and tidied before it is stored. */
    fileName: z.string().max(FILE_NAME_MAX_INPUT_UNITS).optional(),
    shared: z.object({ type: SubjectKindSchema, id: z.uuid() }).optional(),
  })
  .check((ctx) => {
    if (ctx.issues.length > 0) {
      return;
    }
    const input = ctx.value;
    const refuse = (path: 'body' | 'shared', code: string): void => {
      ctx.issues.push({ code: 'custom', input, path: [path], message: code, params: { code } });
    };
    let body: string | null = null;
    try {
      body = input.body === undefined ? null : normalizeMessageBody(input.body);
    } catch (error) {
      if (!(error instanceof MessageBodyError)) {
        throw error;
      }
      refuse('body', error.code);
      return;
    }
    if (body === null && input.uploadId === undefined && input.shared === undefined) {
      refuse('body', 'required');
    }
    if (input.uploadId !== undefined && input.shared !== undefined) {
      refuse('shared', 'not_allowed');
    }
  })
  .meta({ id: 'RoomMessageInput' });

export type RoomMessageInput = z.infer<typeof RoomMessageInputSchema>;

const positionParam = z.coerce.number().int().min(0).optional();

/** One of `before`, `after` and `around`, or none for the newest messages. */
export const ListRoomMessagesQuerySchema = z
  .object({
    before: positionParam,
    after: positionParam,
    around: positionParam,
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(ROOM_MESSAGES_PAGE_MAX)
      .default(ROOM_MESSAGES_PAGE_DEFAULT),
  })
  .check((ctx) => {
    const { before, after, around } = ctx.value;
    if ([before, after, around].filter((position) => position !== undefined).length > 1) {
      ctx.issues.push({
        code: 'custom',
        input: ctx.value,
        path: ['after'],
        message: 'not_allowed',
        params: { code: 'not_allowed' },
      });
    }
  })
  .meta({ id: 'ListRoomMessagesQuery' });

export type ListRoomMessagesQuery = z.infer<typeof ListRoomMessagesQuerySchema>;

export const ListRoomChangesQuerySchema = z
  .object({
    after: z.coerce.number().int().min(0),
    /** The membership the pages were read under: another one now means they are read again. */
    epoch: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(ROOM_CHANGES_PAGE_MAX).default(ROOM_CHANGES_PAGE_MAX),
  })
  .meta({ id: 'ListRoomChangesQuery' });

export type ListRoomChangesQuery = z.infer<typeof ListRoomChangesQuerySchema>;

export const RoomMessageParamsSchema = z.object({ id: z.uuid() }).meta({ id: 'RoomMessageParams' });

export type RoomMessageParams = z.infer<typeof RoomMessageParamsSchema>;

export const ReadRoomBodySchema = z
  .strictObject({ epoch: z.number().int().min(1), position: PositionSchema })
  .meta({ id: 'ReadRoomBody' });

export type ReadRoomBody = z.infer<typeof ReadRoomBodySchema>;

export const ReadRoomResponseSchema = z
  .object({ position: PositionSchema })
  .meta({ id: 'ReadRoomResponse' });

export type ReadRoomResponse = z.infer<typeof ReadRoomResponseSchema>;

export const UpdateRoomMemberBodySchema = z
  .strictObject({ muted: z.boolean() })
  .meta({ id: 'UpdateRoomMemberBody' });

export type UpdateRoomMemberBody = z.infer<typeof UpdateRoomMemberBodySchema>;
