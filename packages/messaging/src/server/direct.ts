import { assertNever } from '../assert-never.ts';
import {
  MESSAGE_ID_MAX_AGE_HOURS,
  MESSAGE_ID_MAX_FUTURE_MINUTES,
  NEW_CONVERSATIONS_PER_DAY,
  NEW_CONVERSATIONS_PER_DAY_NEW_ACCOUNT,
  SPAM_HITS_PER_DAY,
} from '../messages/constants.ts';
import { normalizeMessageBody } from '../messages/content.ts';
import type { ExistingResult } from '../messages/policy.ts';
import type { MessageInput, SharedType } from '../schemas/messages.ts';

// What a server works out about a direct message before and after it asks its database.

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// A lower-case version 7 uuid.
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A MessageInput with its body normalised once; absent parts are null. */
export type NormalisedMessage = {
  id: string;
  body: string | null;
  uploadKey: string | null;
  /** A video or a file, instead of `uploadKey`. */
  attachment?: { uploadId: string; fileName: string | undefined } | null;
  shared: { type: SharedType; id: string } | null;
};

/** The validated MessageInput with its body normalised once: its schema outputs the raw body. */
export function normaliseMessageInput(input: MessageInput): NormalisedMessage {
  return {
    id: input.id,
    // The schema refused a body that fails normalisation; a throw here is a fault (500).
    body: input.body === undefined ? null : normalizeMessageBody(input.body),
    uploadKey: input.uploadKey ?? null,
    attachment:
      input.attachmentUploadId === undefined
        ? null
        : { uploadId: input.attachmentUploadId, fileName: input.fileName },
    shared: input.shared === undefined ? null : { type: input.shared.type, id: input.shared.id },
  };
}

export type MessageIdProblem = 'invalid_format' | 'id_out_of_window';

/** The first 48 bits of a version 7 uuid are the Unix time in milliseconds. */
const timeOfId = (id: string): number => parseInt(id.replaceAll('-', '').slice(0, 12), 16);

/** An id that a message may have by now, however old it is. */
export function isIdUntilNow(id: string, now: Date): boolean {
  const last = now.getTime() + MESSAGE_ID_MAX_FUTURE_MINUTES * MINUTE_MS;
  return MESSAGE_ID.test(id) && timeOfId(id) <= last;
}

/**
 * Why a client's id is refused, or null: it is a lower-case version 7 uuid, and its time is from 24
 * hours before to 5 minutes after now, both bounds inclusive.
 */
export function messageIdProblem(id: string, now: Date): MessageIdProblem | null {
  if (!MESSAGE_ID.test(id)) {
    return 'invalid_format';
  }
  const at = timeOfId(id);
  const nowMs = now.getTime();
  return at < nowMs - MESSAGE_ID_MAX_AGE_HOURS * HOUR_MS ||
    at > nowMs + MESSAGE_ID_MAX_FUTURE_MINUTES * MINUTE_MS
    ? 'id_out_of_window'
    : null;
}

/** Thrown inside the send transaction when the id exists after all (a concurrent repeat); the caller rolls back and answers the repeat. */
export class ConcurrentRepeatError extends Error {
  override readonly name = 'ConcurrentRepeatError';

  constructor() {
    super('The message id was written by a concurrent request.');
  }
}

/** The resulting conversation status and the state change a send makes. */
export type SendPlan = {
  resulting: 'active' | 'request';
  /** The conversation was made for this message. */
  created: boolean;
  stateChange: null | { status: 'active' | 'request'; requestedBy: string; clearMemberId: string };
};

/** The effect of an accepted send into an existing conversation. */
export type ExistingEffect = Extract<ExistingResult, { ok: true }>['effect'];

/** Maps a decideExisting effect to the plan; the member who declined is the one whose history is cleared. */
export function planFromExisting(
  effect: ExistingEffect,
  viewerId: string,
  otherId: string,
): SendPlan {
  switch (effect) {
    case 'append_active':
      return { resulting: 'active', created: false, stateChange: null };
    case 'append_request':
      return { resulting: 'request', created: false, stateChange: null };
    case 'reset_to_request':
      // The recipient declined.
      return {
        resulting: 'request',
        created: false,
        stateChange: { status: 'request', requestedBy: viewerId, clearMemberId: otherId },
      };
    case 'restart_active':
      // The viewer declined.
      return {
        resulting: 'active',
        created: false,
        stateChange: { status: 'active', requestedBy: viewerId, clearMemberId: viewerId },
      };
    case 'restart_request':
      // The viewer declined.
      return {
        resulting: 'request',
        created: false,
        stateChange: { status: 'request', requestedBy: viewerId, clearMemberId: viewerId },
      };
    default:
      return assertNever(effect);
  }
}

/** The counts behind the daily limits, over the last 24 hours. */
export type StartCounts = {
  conversationsStartedLast24h: number;
  oldestStartedAt: Date | null;
  hiddenOrBlockedLast24h: number;
  thirdNewestHiddenOrBlockedAt: Date | null;
};

/** Whole seconds until the daily limits of starting a conversation clear; the larger when several hold, at least 1. */
export function startLimitRetryAfter(counts: StartCounts, senderIsNew: boolean, now: Date): number {
  const limit = senderIsNew ? NEW_CONVERSATIONS_PER_DAY_NEW_ACCOUNT : NEW_CONVERSATIONS_PER_DAY;
  const waits: number[] = [];
  if (counts.conversationsStartedLast24h >= limit && counts.oldestStartedAt !== null) {
    waits.push(Math.ceil((counts.oldestStartedAt.getTime() + DAY_MS - now.getTime()) / SECOND_MS));
  }
  if (
    counts.hiddenOrBlockedLast24h >= SPAM_HITS_PER_DAY &&
    counts.thirdNewestHiddenOrBlockedAt !== null
  ) {
    waits.push(
      Math.ceil(
        (counts.thirdNewestHiddenOrBlockedAt.getTime() + DAY_MS - now.getTime()) / SECOND_MS,
      ),
    );
  }
  return Math.max(1, ...waits);
}

/** Seconds until the first of a day's first contacts is a day old, at least 1. */
export function firstContactWait(oldest: readonly (Date | null)[], now: Date): number {
  const times = oldest.flatMap((date) => (date === null ? [] : [date.getTime()]));
  const first = times.length === 0 ? now.getTime() : Math.min(...times);
  return Math.max(1, Math.ceil((first + DAY_MS - now.getTime()) / SECOND_MS));
}

/** The viewer's help gate: an offer towards the other member and no delivered reply yet; false unless the conversation is active. */
export function helpGateOf(
  status: 'active' | 'request' | 'declined',
  facts: { viewerOffered: boolean; otherReplied: boolean } | undefined,
): boolean {
  return status === 'active' && facts !== undefined && facts.viewerOffered && !facts.otherReplied;
}
