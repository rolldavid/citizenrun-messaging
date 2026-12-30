import { z } from 'zod';
import { INVITEES_PER_REQUEST } from '../rooms/limits.ts';

// Groups: people a member invited. A request names a member by `ref` and never by the account.

const InviteeIdsSchema = z.array(z.uuid()).min(1).max(INVITEES_PER_REQUEST);

export const InviteBodySchema = z
  .strictObject({ inviteeIds: InviteeIdsSchema })
  .meta({ id: 'InviteBody' });

export type InviteBody = z.infer<typeof InviteBodySchema>;

const CursorSchema = z.string().max(512);

export const ChatCursorQuerySchema = z
  .object({ cursor: CursorSchema.optional() })
  .meta({ id: 'ChatCursorQuery' });

export type ChatCursorQuery = z.infer<typeof ChatCursorQuerySchema>;

export const GroupMemberParamsSchema = z
  .object({ id: z.string(), ref: z.uuid() })
  .meta({ id: 'GroupMemberParams' });

export type GroupMemberParams = z.infer<typeof GroupMemberParamsSchema>;

export const GroupRoleBodySchema = z
  .strictObject({ role: z.enum(['admin', 'member']) })
  .meta({ id: 'GroupRoleBody' });

export type GroupRoleBody = z.infer<typeof GroupRoleBodySchema>;

export const TransferGroupBodySchema = z
  .strictObject({ toRef: z.uuid() })
  .meta({ id: 'TransferGroupBody' });

export type TransferGroupBody = z.infer<typeof TransferGroupBodySchema>;

export const InvitationParamsSchema = z.object({ id: z.uuid() }).meta({ id: 'InvitationParams' });

export type InvitationParams = z.infer<typeof InvitationParamsSchema>;
