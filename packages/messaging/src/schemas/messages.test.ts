import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { DmPolicySchema } from './dm-policy.ts';
import {
  AcceptConversationParamsSchema,
  ConversationLastMessageSchema,
  ConversationStateSchema,
  DeclineConversationParamsSchema,
  DeleteConversationParamsSchema,
  GetConversationParamsSchema,
  ListConversationsQuerySchema,
  ListMessagesParamsSchema,
  ListMessagesQuerySchema,
  LookupConversationParamsSchema,
  MarkConversationReadBodySchema,
  MarkConversationReadParamsSchema,
  MessageIdSchema,
  MessageInputSchema,
  MessageStatusSchema,
  RemoveMessageParamsSchema,
  SendMessageBodySchema,
  SendMessageParamsSchema,
  SharedTypeSchema,
  StartConversationBodySchema,
  StartModeSchema,
  UnreadMessageCountsSchema,
  UpdateConversationBodySchema,
  UpdateConversationParamsSchema,
} from './messages.ts';

const ID = '01890a5d-ac96-774b-bcce-b302099a8057';
const OTHER_ID = '01890a5d-ac96-774b-bcce-b302099a8058';
const V4_ID = '9b2c3f4e-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const UPLOAD_KEY = `incoming/${OTHER_ID}/${ID}.jpg`;

type Issue = { path: PropertyKey[]; code: string; params?: Record<string, unknown> | undefined };

function issues(schema: z.ZodType, value: unknown): Issue[] {
  const result = schema.safeParse(value);
  return result.success ? [] : result.error.issues;
}

function summary(found: Issue[]): { path: string; code: string; field: unknown }[] {
  return found.map((issue) => ({
    path: issue.path.join('.'),
    code: issue.code,
    field: issue.params?.['code'] ?? null,
  }));
}

describe('MessageInput', () => {
  it('a text message parses', () => {
    expect(MessageInputSchema.parse({ id: ID, body: 'hello' })).toEqual({ id: ID, body: 'hello' });
  });

  it('a photo message parses', () => {
    expect(MessageInputSchema.parse({ id: ID, uploadKey: UPLOAD_KEY })).toEqual({
      id: ID,
      uploadKey: UPLOAD_KEY,
    });
  });

  it('a shared item parses', () => {
    const value = { id: ID, shared: { type: 'office', id: OTHER_ID } };
    expect(MessageInputSchema.parse(value)).toEqual(value);
  });

  it('a photo with text parses', () => {
    const value = { id: ID, body: 'look', uploadKey: UPLOAD_KEY };
    expect(MessageInputSchema.parse(value)).toEqual(value);
  });

  it('a shared item with text parses', () => {
    const value = { id: ID, body: 'look', shared: { type: 'post', id: OTHER_ID } };
    expect(MessageInputSchema.parse(value)).toEqual(value);
  });

  it('nothing to send is body required', () => {
    const expected = [{ path: 'body', code: 'custom', field: 'required' }];
    expect(summary(issues(MessageInputSchema, { id: ID }))).toEqual(expected);
    expect(summary(issues(MessageInputSchema, { id: ID, body: '  ' }))).toEqual(expected);
  });

  it('photo and shared together is shared not_allowed', () => {
    const value = { id: ID, uploadKey: UPLOAD_KEY, shared: { type: 'user', id: OTHER_ID } };
    expect(summary(issues(MessageInputSchema, value))).toEqual([
      { path: 'shared', code: 'custom', field: 'not_allowed' },
    ]);
  });

  it('a NUL in the body is invalid_format', () => {
    expect(summary(issues(MessageInputSchema, { id: ID, body: 'a\u0000b' }))).toEqual([
      { path: 'body', code: 'custom', field: 'invalid_format' },
    ]);
  });

  it('2,001 code points is too_long', () => {
    expect(summary(issues(MessageInputSchema, { id: ID, body: 'a'.repeat(2001) }))).toEqual([
      { path: 'body', code: 'custom', field: 'too_long' },
    ]);
  });

  it('a body over 8,000 units fails before normalising', () => {
    expect(summary(issues(MessageInputSchema, { id: ID, body: 'a'.repeat(8001) }))).toEqual([
      { path: 'body', code: 'too_big', field: null },
    ]);
  });

  it('the id must be a lower-case version 7 uuid', () => {
    for (const id of [V4_ID, ID.toUpperCase(), 'not-a-uuid']) {
      expect(summary(issues(MessageInputSchema, { id, body: 'hi' })), id).toEqual([
        { path: 'id', code: 'invalid_format', field: null },
      ]);
    }
    expect(MessageIdSchema.safeParse(ID).success).toBe(true);
  });

  it('an invalid id with no body reports only the id', () => {
    expect(summary(issues(MessageInputSchema, { id: V4_ID }))).toEqual([
      { path: 'id', code: 'invalid_format', field: null },
    ]);
  });

  it('the upload key must be an incoming key', () => {
    for (const uploadKey of [
      `posts/${OTHER_ID}/${ID}/1080.jpg`,
      `incoming/${OTHER_ID}/${ID}.gif`,
    ]) {
      const found = issues(MessageInputSchema, { id: ID, uploadKey });
      expect(
        found.map((issue) => issue.path.join('.')),
        uploadKey,
      ).toEqual(['uploadKey']);
    }
  });

  it('unknown keys are dropped', () => {
    expect(MessageInputSchema.parse({ id: ID, body: 'hi', extra: 1 })).toEqual({
      id: ID,
      body: 'hi',
    });
  });

  it('the schema keeps the body as sent', () => {
    expect(MessageInputSchema.parse({ id: ID, body: '  hi  ' }).body).toBe('  hi  ');
  });

  it('a send body is a message input', () => {
    expect(summary(issues(SendMessageBodySchema, { id: ID }))).toEqual([
      { path: 'body', code: 'custom', field: 'required' },
    ]);
  });

  it('a start body reports nested paths', () => {
    expect(
      summary(issues(StartConversationBodySchema, { userId: OTHER_ID, message: { id: ID } })),
    ).toEqual([{ path: 'message.body', code: 'custom', field: 'required' }]);
    const both = { id: ID, uploadKey: UPLOAD_KEY, shared: { type: 'post', id: OTHER_ID } };
    expect(
      summary(issues(StartConversationBodySchema, { userId: OTHER_ID, message: both })),
    ).toEqual([{ path: 'message.shared', code: 'custom', field: 'not_allowed' }]);
  });
});

describe('list queries and bodies', () => {
  it('list queries take their defaults', () => {
    expect(ListConversationsQuerySchema.parse({})).toEqual({ box: 'inbox', limit: 20 });
    expect(ListMessagesQuerySchema.parse({})).toEqual({ limit: 30 });
    expect(ListConversationsQuerySchema.parse({ box: 'requests', limit: '50' })).toEqual({
      box: 'requests',
      limit: 50,
    });
    for (const schema of [ListConversationsQuerySchema, ListMessagesQuerySchema]) {
      expect(schema.safeParse({ limit: '0' }).success).toBe(false);
      expect(schema.safeParse({ limit: '51' }).success).toBe(false);
      expect(schema.safeParse({ cursor: 'c'.repeat(513) }).success).toBe(false);
      expect(schema.safeParse({ cursor: 'c'.repeat(512) }).success).toBe(true);
    }
    expect(ListConversationsQuerySchema.safeParse({ box: 'all' }).success).toBe(false);
  });

  it('read and mute bodies', () => {
    expect(MarkConversationReadBodySchema.parse({ messageId: ID })).toEqual({ messageId: ID });
    expect(MarkConversationReadBodySchema.safeParse({ messageId: 'x' }).success).toBe(false);
    expect(UpdateConversationBodySchema.parse({ muted: true })).toEqual({ muted: true });
    expect(UpdateConversationBodySchema.safeParse({}).success).toBe(false);
  });
});

describe('counts', () => {
  it('unread counts are capped at 100', () => {
    expect(UnreadMessageCountsSchema.parse({ messages: 100, requests: 0 })).toEqual({
      messages: 100,
      requests: 0,
    });
    expect(UnreadMessageCountsSchema.safeParse({ messages: 101, requests: 0 }).success).toBe(false);
    expect(UnreadMessageCountsSchema.safeParse({ messages: 0, requests: -1 }).success).toBe(false);
    expect(UnreadMessageCountsSchema.safeParse({ messages: 0, requests: 101 }).success).toBe(false);
  });
});

describe('component ids', () => {
  it('every shape carries its id', () => {
    const shapes: [string, z.ZodType][] = [
      ['ConversationState', ConversationStateSchema],
      ['MessageStatus', MessageStatusSchema],
      ['SharedType', SharedTypeSchema],
      ['DmPolicy', DmPolicySchema],
      ['StartMode', StartModeSchema],
      ['ConversationLastMessage', ConversationLastMessageSchema],
      ['MessageInput', MessageInputSchema],
      ['SendMessageBody', SendMessageBodySchema],
      ['StartConversationBody', StartConversationBodySchema],
      ['ListConversationsQuery', ListConversationsQuerySchema],
      ['ListMessagesQuery', ListMessagesQuerySchema],
      ['MarkConversationReadBody', MarkConversationReadBodySchema],
      ['UpdateConversationBody', UpdateConversationBodySchema],
      ['UnreadMessageCounts', UnreadMessageCountsSchema],
    ];
    expect(shapes).toHaveLength(14);
    for (const [name, schema] of shapes) {
      expect(z.globalRegistry.get(schema)?.id, name).toBe(name);
    }
    expect(z.globalRegistry.get(MessageIdSchema)?.id).toBeUndefined();
  });

  it('the policy enums hold their values', () => {
    expect(DmPolicySchema.options).toEqual(['everyone', 'following', 'none']);
    expect(StartModeSchema.options).toEqual(['active', 'request', 'not_allowed']);
  });
});

describe('params', () => {
  it('a non-uuid path id is refused', () => {
    const idParams: [string, z.ZodType][] = [
      ['GetConversationParams', GetConversationParamsSchema],
      ['ListMessagesParams', ListMessagesParamsSchema],
      ['SendMessageParams', SendMessageParamsSchema],
      ['AcceptConversationParams', AcceptConversationParamsSchema],
      ['DeclineConversationParams', DeclineConversationParamsSchema],
      ['MarkConversationReadParams', MarkConversationReadParamsSchema],
      ['UpdateConversationParams', UpdateConversationParamsSchema],
      ['DeleteConversationParams', DeleteConversationParamsSchema],
      ['RemoveMessageParams', RemoveMessageParamsSchema],
    ];
    for (const [name, schema] of idParams) {
      expect(schema.safeParse({ id: ID }).success, name).toBe(true);
      expect(schema.safeParse({ id: 'not-a-uuid' }).success, name).toBe(false);
      expect(schema.safeParse({ id: `${ID}0` }).success, name).toBe(false);
      expect(schema.safeParse({}).success, name).toBe(false);
      expect(z.globalRegistry.get(schema)?.id, name).toBe(name);
    }
    expect(LookupConversationParamsSchema.safeParse({ userId: ID }).success).toBe(true);
    expect(LookupConversationParamsSchema.safeParse({ userId: 'me' }).success).toBe(false);
    expect(LookupConversationParamsSchema.safeParse({ id: ID }).success).toBe(false);
  });
});
