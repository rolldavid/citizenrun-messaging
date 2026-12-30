import { describe, expect, it } from 'vitest';
import { AttachmentLinksBodySchema, ChatAttachmentSchema } from './attachments.ts';
import { ChatsUnreadSchema, ListChatsQuerySchema } from './chats.ts';
import { DiscussionStateSchema } from './discussions.ts';
import { GroupRoleBodySchema, InviteBodySchema } from './groups.ts';
import {
  ListRoomChangesQuerySchema,
  ListRoomMessagesQuerySchema,
  ReadRoomBodySchema,
  RoomMessageInputSchema,
} from './room-messages.ts';
import { RoomEpochBodySchema, RoomParamsSchema, SendStateSchema } from './rooms.ts';

const ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const OTHER_ID = '01890a5d-ac96-774b-bcce-b302099a8058';

const refusals = (value: unknown): [string, unknown][] =>
  (RoomMessageInputSchema.safeParse(value).error?.issues ?? []).map((issue) => [
    issue.path.join('.'),
    'params' in issue ? issue.params?.['code'] : issue.code,
  ]);

describe('a message to a room', () => {
  const input = { sendKey: ID, epoch: 1 };

  it('carries a text, a file or a shared record', () => {
    for (const value of [
      { ...input, body: '  hello ' },
      { ...input, uploadId: OTHER_ID, fileName: 'plan.pdf' },
      { ...input, shared: { type: 'office', id: OTHER_ID } },
      { ...input, body: 'see', replyToId: OTHER_ID, uploadId: OTHER_ID },
    ]) {
      // The text is kept as it was sent; the server tidies it.
      expect(RoomMessageInputSchema.parse(value)).toEqual(value);
    }
  });

  it('is refused with the reason a client can show', () => {
    expect(refusals(input)).toEqual([['body', 'required']]);
    expect(refusals({ ...input, body: ' \n' })).toEqual([['body', 'required']]);
    expect(refusals({ ...input, body: 'a\u0000b' })).toEqual([['body', 'invalid_format']]);
    expect(refusals({ ...input, body: 'a'.repeat(2001) })).toEqual([['body', 'too_long']]);
    const shared = { type: 'person', id: OTHER_ID };
    expect(refusals({ ...input, uploadId: OTHER_ID, shared })).toEqual([['shared', 'not_allowed']]);
  });

  it('names the membership it is written under', () => {
    expect(refusals({ sendKey: ID, body: 'hello' }).map(([path]) => path)).toEqual(['epoch']);
    expect(refusals({ sendKey: ID, epoch: 0, body: 'hello' }).map(([path]) => path)).toEqual([
      'epoch',
    ]);
  });
});

describe('questions about a room', () => {
  it('ask for one side of one position', () => {
    expect(ListRoomMessagesQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(ListRoomMessagesQuerySchema.parse({ before: '7', limit: '100' })).toEqual({
      before: 7,
      limit: 100,
    });
    expect(ListRoomMessagesQuerySchema.safeParse({ before: 1, after: 0 }).success).toBe(false);
    expect(ListRoomMessagesQuerySchema.safeParse({ limit: 101 }).success).toBe(false);
  });

  it('ask for changes after a revision', () => {
    expect(ListRoomChangesQuerySchema.parse({ after: '12' })).toEqual({ after: 12, limit: 100 });
    expect(ListRoomChangesQuerySchema.safeParse({}).success).toBe(false);
  });

  it('take any text as the id of a room, so that a wrong one tells nothing', () => {
    expect(RoomParamsSchema.parse({ id: 'nothing' })).toEqual({ id: 'nothing' });
  });
});

describe('strict bodies', () => {
  it('refuse a key they do not know', () => {
    expect(RoomEpochBodySchema.safeParse({ epoch: 2 }).success).toBe(true);
    expect(RoomEpochBodySchema.safeParse({ epoch: 2, force: true }).success).toBe(false);
    expect(ReadRoomBodySchema.safeParse({ epoch: 1, position: 0 }).success).toBe(true);
    expect(ReadRoomBodySchema.safeParse({ epoch: 1, position: 0, all: true }).success).toBe(false);
    expect(GroupRoleBodySchema.safeParse({ role: 'owner' }).success).toBe(false);
  });

  it('hold the limits of one request', () => {
    const invite = (count: number): boolean =>
      InviteBodySchema.safeParse({ inviteeIds: Array.from({ length: count }, () => ID) }).success;
    expect([0, 1, 50, 51].map(invite)).toEqual([false, true, true, false]);
    const links = (count: number): boolean =>
      AttachmentLinksBodySchema.safeParse({
        items: Array.from({ length: count }, () => ({ attachmentId: ID, variant: 'full' })),
      }).success;
    expect([0, 1, 20, 21].map(links)).toEqual([false, true, true, false]);
  });
});

describe('states and counts', () => {
  it('say whether a member may write, and why not', () => {
    const yes = {
      can: true,
      attachments: ['photo', 'video', 'file'],
      links: true,
      slowModeSeconds: 0,
      nextAt: null,
    };
    expect(SendStateSchema.parse(yes)).toEqual(yes);
    const no = { can: false, reason: 'read_only', until: null };
    expect(SendStateSchema.parse(no)).toEqual(no);
    expect(SendStateSchema.safeParse({ ...no, reason: 'blocked' }).success).toBe(false);
  });

  it('name every state of a viewer in a discussion', () => {
    expect(DiscussionStateSchema.options).toEqual([
      'none',
      'joined',
      'left',
      'pending',
      'full',
      'chat_limit',
      'paused',
      'closed',
      'unavailable',
    ]);
  });

  it('stop at 100', () => {
    const unread = {
      dms: 100,
      groups: 0,
      discussions: 0,
      requests: 0,
      invitations: 0,
      threads: 100,
      refreshSeconds: 30,
    };
    expect(ChatsUnreadSchema.parse(unread)).toEqual(unread);
    expect(ChatsUnreadSchema.safeParse({ ...unread, dms: 101 }).success).toBe(false);
    expect(ListChatsQuerySchema.parse({})).toEqual({ filter: 'all', limit: 30 });
  });

  it('tell nothing of where a file lies', () => {
    const attachment = {
      id: ID,
      kind: 'file',
      state: 'ready',
      name: 'plan.pdf',
      contentType: 'application/pdf',
      sizeBytes: 10,
      width: null,
      height: null,
      durationMs: null,
      blurhash: null,
    };
    expect(ChatAttachmentSchema.parse({ ...attachment, objectKey: 'x' })).toEqual(attachment);
  });
});
