import type { z } from 'zod';
import * as shapes from '../../schemas/protected.ts';
import { ServerRefusal } from '../client/http-post.ts';
import type { PostRequest } from '../client/http-post.ts';
import type { ProtectedRoute, UnixSeconds, Uuid } from '../types.ts';

// What a real server looks at before any rule of a chat: the shape and the size of a request, and how many
// come within a minute. Both servers of these tests ask here, so that neither takes what a real one refuses.

const SMALL = 65_536;
/** What a new chat, a new period and a change carry. */
const CHANGE = 2_000_000;
/** Keys of the copy for everybody on the list, and a few of its pieces. */
const COPY = 256 * 1_024;

type Kind = 'read' | 'send' | 'write' | 'devices' | 'packages' | 'reports';
const PER_MINUTE: Readonly<Record<Kind, number>> = {
  read: 240,
  send: 60,
  write: 240,
  devices: 30,
  packages: 40,
  reports: 10,
};

type Shape = { kind: Kind; most?: number; body?: z.ZodType; query?: z.ZodType; answer?: z.ZodType };
/** A route that is not named here is none. */
const ROUTES: Partial<Record<ProtectedRoute, Shape>> = {
  'GET /chat-devices': { kind: 'read', answer: shapes.ProtectedDevicesSchema },
  'POST /chat-devices/entries': {
    kind: 'devices',
    most: COPY,
    body: shapes.ProtectedEntryBodySchema,
    answer: shapes.ProtectedEntryTakenSchema,
  },
  'POST /chat-devices/packages': {
    kind: 'write',
    most: 256 * 1_024,
    body: shapes.ProtectedPackagesBodySchema,
    answer: shapes.ProtectedPackagesLeftSchema,
  },
  'POST /chat-devices/pairings': {
    kind: 'devices',
    body: shapes.ProtectedPairingBodySchema,
    answer: shapes.ProtectedPairingOpenSchema,
  },
  'GET /chat-devices/pairings/{id}': { kind: 'read', answer: shapes.ProtectedPairingSchema },
  'POST /chat-devices/pairings/{id}': {
    kind: 'devices',
    most: CHANGE,
    body: shapes.ProtectedPairingAnswerBodySchema,
    answer: shapes.ProtectedPlaceSchema,
  },
  'POST /chat-devices/proofs': { kind: 'devices', answer: shapes.ProtectedProofValueSchema },
  'POST /chat-devices/proofs/answer': { kind: 'devices', body: shapes.ProtectedProofBodySchema },
  'POST /chat-devices/reset': {
    kind: 'devices',
    most: COPY,
    body: shapes.ProtectedResetBodySchema,
  },
  'GET /chat-copy': { kind: 'read', answer: shapes.ProtectedCopiesSchema },
  'GET /chat-copy/keys': { kind: 'read', answer: shapes.ProtectedCopyKeysSchema },
  'GET /chat-copy/fronts': { kind: 'read', answer: shapes.ProtectedCopyFrontsSchema },
  'GET /chat-copy/pieces': { kind: 'read', answer: shapes.ProtectedCopyPiecesSchema },
  'POST /chat-copy': { kind: 'devices', most: COPY, body: shapes.ProtectedCopyBodySchema },
  'POST /chat-copy/pieces': {
    kind: 'write',
    most: COPY,
    body: shapes.ProtectedCopyPiecesBodySchema,
  },
  'POST /chat-identities': {
    kind: 'read',
    body: shapes.ProtectedIdentitiesBodySchema,
    answer: shapes.ProtectedIdentitiesSchema,
  },
  'POST /chat-packages': {
    kind: 'packages',
    body: shapes.ProtectedClaimBodySchema,
    answer: shapes.ProtectedClaimedSchema,
  },
  'POST /protected-chats': {
    kind: 'send',
    most: CHANGE,
    body: shapes.ProtectedChatBodySchema,
    answer: shapes.ProtectedQueueSchema,
  },
  'GET /chat-queues': {
    kind: 'read',
    query: shapes.ProtectedQueuesQuerySchema,
    answer: shapes.ProtectedQueuePageSchema,
  },
  'GET /chat-queues/{id}/people': {
    kind: 'read',
    query: shapes.ProtectedPeopleQuerySchema,
    answer: shapes.ProtectedPeopleSchema,
  },
  'POST /chat-queues/envelopes': {
    kind: 'read',
    body: shapes.ProtectedFetchBodySchema,
    answer: shapes.ProtectedEnvelopesSchema,
  },
  'POST /chat-queues/fetched': { kind: 'write', body: shapes.ProtectedFetchedBodySchema },
  'POST /chat-queues/{id}/texts': {
    kind: 'send',
    body: shapes.ProtectedTextBodySchema,
    answer: shapes.ProtectedTextTakenSchema,
  },
  'POST /chat-queues/{id}/changes': {
    kind: 'write',
    most: CHANGE,
    body: shapes.ProtectedChangeBodySchema,
    answer: shapes.ProtectedPlaceSchema,
  },
  'POST /chat-queues/{id}/periods': {
    kind: 'write',
    most: CHANGE,
    body: shapes.ProtectedStartBodySchema,
    answer: shapes.ProtectedQueueSchema,
  },
  'GET /chat-queues/{id}/invitation': {
    kind: 'read',
    query: shapes.ProtectedInvitationQuerySchema,
    answer: shapes.ProtectedInvitationSchema,
  },
  'POST /chat-queues/{id}/invitation/taken': {
    kind: 'write',
    body: shapes.ProtectedPlaceBodySchema,
  },
  'POST /chat-queues/{id}/read': { kind: 'write', body: shapes.ProtectedReadBodySchema },
  'POST /chat-queues/{id}/cleared': { kind: 'write', body: shapes.ProtectedPlaceBodySchema },
  'POST /chat-queues/{id}/removals': { kind: 'write', body: shapes.ProtectedRemovalBodySchema },
  'POST /protected-reports': {
    kind: 'reports',
    body: shapes.ProtectedReportBodySchema,
    answer: shapes.ProtectedReportTakenSchema,
  },
  'GET /chat-log/state': { kind: 'read' },
  'GET /chat-log/own': { kind: 'read' },
  'GET /messages/{id}/state': { kind: 'read', answer: shapes.ProtectedMessageStateSchema },
};

const refuse = (status: number, code: string, afterSeconds: number | null = null): never => {
  throw new ServerRefusal(status, code, afterSeconds);
};

export class Gate {
  readonly #counts = new Map<string, number>();

  /** Refuses what no rule has to look at. */
  take(account: Uuid, route: ProtectedRoute, sent: PostRequest, now: UnixSeconds): void {
    const shape = ROUTES[route] ?? refuse(404, 'not_found');
    const minute = Math.floor(now / 60);
    const key = `${account} ${shape.kind} ${minute}`;
    const count = (this.#counts.get(key) ?? 0) + 1;
    this.#counts.set(key, count);
    if (count > PER_MINUTE[shape.kind]) refuse(429, 'rate_limited', 60 - (now % 60));
    const size = sent.body === null ? 0 : JSON.stringify(sent.body).length;
    if (size > (shape.most ?? SMALL)) refuse(413, 'payload_too_large');
    const isBody = shape.body?.safeParse(sent.body).success ?? sent.body === null;
    if (!isBody || shape.query?.safeParse(sent.query).success === false) {
      refuse(400, 'invalid_request');
    }
  }
  /** What a real server would say: nothing beside the shape of the answer. */
  say(route: ProtectedRoute, answer: unknown): unknown {
    const said: unknown = JSON.parse(JSON.stringify(answer ?? null));
    // The package has no shape for the routes of the log: they belong to the application.
    if (route.startsWith('GET /chat-log/')) return said;
    return ROUTES[route]?.answer?.parse(said) ?? null;
  }
}
