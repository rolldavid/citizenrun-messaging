import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import type { CopyState, ProtectedFrame, ProtectedRoutes } from '../protected/types.ts';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../protected/types.ts';
import * as schemas from './protected.ts';

type Plain<T> = T extends readonly (infer Item)[]
  ? Plain<Item>[]
  : T extends object
    ? { -readonly [Key in keyof T]: Plain<T[Key]> }
    : T;
type Body<Route extends keyof ProtectedRoutes> = ProtectedRoutes[Route] extends { body: infer B }
  ? Plain<B>
  : never;
type Answer<Route extends keyof ProtectedRoutes> = Plain<ProtectedRoutes[Route]['answer']>;
type Of<Schema extends z.ZodType> = z.infer<Schema>;

const id = '11111111-1111-4111-8111-111111111111';
const text = {
  message: id,
  period: 1,
  epoch: 1,
  envelope: 'AQID',
  sendNumber: 1,
  lists: 1,
  removeHash: 'a'.repeat(96),
  files: [],
};
const start = { period: 1, epoch: 0, previousPlace: null, invitation: null, text: null };

describe('the shapes of protected chats', () => {
  it('are those of the routes', () => {
    expectTypeOf<Of<typeof schemas.ProtectedDevicesSchema>>().toEqualTypeOf<
      Answer<'GET /chat-devices'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedProofValueSchema>>().toEqualTypeOf<
      Answer<'POST /chat-devices/proofs'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedProofBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/proofs/answer'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedEntryBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/entries'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedStorePartBodySchema>>().toEqualTypeOf<
      Body<'POST /protected-stores/part'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedStorePartSchema>>().toEqualTypeOf<
      Answer<'POST /protected-stores/part'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedStoresAsideSchema>>().toEqualTypeOf<
      Answer<'GET /protected-stores/aside'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedStoreEndBodySchema>>().toEqualTypeOf<
      Body<'POST /protected-stores/{id}/end'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedPackagesBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/packages'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedPairingBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/pairings'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedPairingSchema>>().toEqualTypeOf<
      Answer<'GET /chat-devices/pairings/{id}'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedPairingAnswerBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/pairings/{id}'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedResetBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-devices/reset'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedIdentitiesBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-identities'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedIdentitiesSchema>>().toEqualTypeOf<
      Answer<'POST /chat-identities'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedClaimBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-packages'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedClaimedSchema>>().toEqualTypeOf<
      Answer<'POST /chat-packages'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedTreesBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-trees'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedChatBodySchema>>().toEqualTypeOf<
      Body<'POST /protected-chats'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedQueueSchema>>().toEqualTypeOf<
      Answer<'POST /protected-chats'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedQueuePageSchema>>().toEqualTypeOf<
      Answer<'GET /chat-queues'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedPeopleSchema>>().toEqualTypeOf<
      Answer<'GET /chat-queues/{id}/people'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedFetchBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/envelopes'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedEnvelopesSchema>>().toEqualTypeOf<
      Answer<'POST /chat-queues/envelopes'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedFetchedBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/fetched'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedTextBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/{id}/texts'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedTextTakenSchema>>().toEqualTypeOf<
      Answer<'POST /chat-queues/{id}/texts'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedRemovalBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/{id}/removals'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedChangeBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/{id}/changes'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedInvitationSchema>>().toEqualTypeOf<
      Answer<'GET /chat-queues/{id}/invitation'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedStartBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/{id}/periods'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedRejoinBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-queues/{id}/rejoin'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedMessageStateSchema>>().toEqualTypeOf<
      Answer<'GET /messages/{id}/state'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopiesSchema>>().toEqualTypeOf<
      Answer<'GET /chat-copy'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyKeysSchema>>().toEqualTypeOf<
      Answer<'GET /chat-copy/keys'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyFrontsSchema>>().toEqualTypeOf<
      Answer<'GET /chat-copy/fronts'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-copy'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyPiecesBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-copy/pieces'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyPiecesSchema>>().toEqualTypeOf<
      Answer<'GET /chat-copy/pieces'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyUploadBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-copy/pieces/{number}'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyArrivedBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-copy/pieces/{number}/arrived'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyRemovedBodySchema>>().toEqualTypeOf<
      Body<'POST /chat-copy/pieces/removed'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedCopyStateSchema>>().toEqualTypeOf<CopyState>();
    expectTypeOf<Of<typeof schemas.ProtectedReportBodySchema>>().toEqualTypeOf<
      Body<'POST /protected-reports'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedReportTakenSchema>>().toEqualTypeOf<
      Answer<'POST /protected-reports'>
    >();
    expectTypeOf<Of<typeof schemas.ProtectedFrameSchema>>().toEqualTypeOf<ProtectedFrame>();
  });

  it('take a text of the largest size, and none above it', () => {
    const { ProtectedTextBodySchema: body } = schemas;
    const most = Buffer.alloc(PROTECTED_BYTES_MAX.text).toString('base64url');
    expect(body.safeParse({ ...text, envelope: most }).success).toBe(true);
    expect(body.safeParse({ ...text, envelope: `${most}AA` }).success).toBe(false);
    expect(body.safeParse({ ...text, envelope: '' }).success).toBe(false);
    expect(body.safeParse({ ...text, envelope: 'AQ==' }).success).toBe(false);
    expect(body.safeParse({ ...text, body: 'a readable text' }).success).toBe(false);
  });

  it('take no epoch and period that a table or an answer could not hold', () => {
    const { ProtectedStartBodySchema: begins, ProtectedTextBodySchema: writes } = schemas;
    for (const body of [begins, writes]) {
      const whole = body === begins ? start : text;
      expect(body.safeParse({ ...whole, epoch: 2 ** 31 - 1 }).success).toBe(true);
      for (const wrong of [{ epoch: 2 ** 31 }, { epoch: Number.MAX_SAFE_INTEGER }, { epoch: -1 }]) {
        expect(body.safeParse({ ...whole, ...wrong }).success).toBe(false);
      }
      expect(body.safeParse({ ...whole, period: 2 ** 31 }).success).toBe(false);
    }
  });

  it('take pieces of the copy only with the front that names them, which may come alone', () => {
    const { ProtectedCopyPiecesBodySchema: body } = schemas;
    const piece = (number: number) => ({ number, revision: 1, key: 1, data: 'AQ' });
    const takes = (...numbers: number[]) =>
      body.safeParse({ pieces: numbers.map((number) => piece(number)) }).success;
    expect([takes(0), takes(1, 0), takes(0, 1), takes(1, 2, 3, 0)]).toEqual(Array(4).fill(true));
    expect([takes(), takes(1), takes(1, 2), takes(1, 2, 3, 4)]).toEqual(Array(4).fill(false));
    expect(takes(1, 2, 3, 4, 0)).toBe(false);
  });

  it('take ten files with a small picture each into one text', () => {
    const { ProtectedTextBodySchema: body } = schemas;
    const files = (n: number) => ({ ...text, files: Array.from({ length: n }, () => id) });
    expect(body.safeParse(files(2 * PROTECTED_LIMITS.filesPerText)).success).toBe(true);
    expect(body.safeParse(files(2 * PROTECTED_LIMITS.filesPerText + 1)).success).toBe(false);
  });

  it('take nothing of a chat into a report', () => {
    const { ProtectedReportBodySchema: body } = schemas;
    expect(body.safeParse({ id, person: id }).success).toBe(true);
    for (const more of [{ chat: id }, { message: id }, { text: 'a readable text' }, { note: '' }]) {
      expect(body.safeParse({ id, person: id, ...more }).success).toBe(false);
    }
  });

  it('take a request for keys with the id under which it is asked again, or without one', () => {
    const { ProtectedClaimBodySchema: body } = schemas;
    const devices = [{ account: id, device: id }];
    expect(body.safeParse({ chat: null, devices }).success).toBe(true);
    expect(body.safeParse({ chat: null, devices, request: id }).success).toBe(true);
    expect(body.safeParse({ chat: null, devices, request: 'again' }).success).toBe(false);
  });

  it('name what a chat is about once', () => {
    const { ProtectedChatBodySchema: body } = schemas;
    const chat = { chat: id, start };
    expect(body.safeParse({ ...chat, kind: 'dm', person: id, room: null }).success).toBe(true);
    expect(body.safeParse({ ...chat, kind: 'own', person: null, room: null }).success).toBe(true);
    for (const wrong of [
      { kind: 'dm', person: null, room: null },
      { kind: 'dm', person: id, room: id },
      { kind: 'group', person: id, room: null },
      { kind: 'own', person: id, room: null },
    ]) {
      expect(body.safeParse({ ...chat, ...wrong }).success, wrong.kind).toBe(false);
    }
  });

  it('take no more chats, people and devices at once than the limits say', () => {
    const queues = (n: number) => ({
      queues: Array.from({ length: n }, () => ({ chat: id, after: 0 })),
    });
    const { ProtectedFetchBodySchema: fetch, ProtectedIdentitiesBodySchema: identities } = schemas;
    expect(fetch.safeParse(queues(PROTECTED_LIMITS.queuesPerRequest)).success).toBe(true);
    expect(fetch.safeParse(queues(PROTECTED_LIMITS.queuesPerRequest + 1)).success).toBe(false);
    const people = Array.from({ length: PROTECTED_LIMITS.peoplePerRequest + 1 }, () => ({
      account: id,
      known: 0,
      identity: null,
    }));
    expect(identities.safeParse({ people, handles: false }).success).toBe(false);
  });
});
