import type { ChatAttachment } from '../schemas/attachments.ts';
import type { ConversationState, MessageStatus, StartMode } from '../schemas/messages.ts';
import { sentAttachment } from './unsent.ts';
import type { LocalAttachment, LocalSend, LocalSendState } from './unsent.ts';

// The rules of a conversation between two people on screen. No clock, no wording and no addresses.

/** What the rules here rely on of a conversation, as its answer says it. */
export type ConversationFacts = {
  state: ConversationState;
  lastReadId: string | null;
  otherLastReadId: string | null;
  canSend: boolean;
  linksClickable: boolean;
};

/** A message between two people as the viewer sees it. `Photo`: how the application shows a picture. */
export type DirectMessage<Shared, Photo> = {
  id: string;
  conversationId: string;
  senderId: string;
  isOwn: boolean;
  status: MessageStatus;
  collapsed: boolean;
  removed: boolean;
  body: string | null;
  photo: Photo | null;
  /** A video or a file; a photo is in `photo`. */
  attachment?: ChatAttachment | null | undefined;
  shared: Shared | null;
  createdAt: string;
};

/** The ISO instant held in a UUID version 7's first 48 bits. */
export function messageIdTime(id: string): string {
  const ms = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
  return new Date(ms).toISOString();
}

export type ComposerState = {
  /** `request`: an incoming request, answered with Accept and Decline. */
  mode: 'open' | 'request' | 'closed';
  closedReason: 'awaiting_reply' | 'not_allowed' | 'dms_paused' | 'suspended' | null;
  /** A photo, a video or a file; not in a request. */
  canAttach: boolean;
  linksAllowed: boolean;
  /** What the application says while messages are paused. */
  pausedMessage: string | null;
};

/** The viewer's own request, or a new pair whose first message makes one: text only. */
function isRequest(conversation: ConversationFacts | null, startMode: StartMode | null): boolean {
  return (
    conversation?.state === 'request_outgoing' || (conversation === null && startMode === 'request')
  );
}

function modeAndReason(input: {
  suspended: boolean;
  dmsOpen: { enabled: boolean };
  conversation: ConversationFacts | null;
  startMode: StartMode | null;
  refusal: 'not_allowed' | 'awaiting_reply' | null;
}): Pick<ComposerState, 'mode' | 'closedReason'> {
  const { suspended, dmsOpen, conversation, startMode, refusal } = input;
  if (suspended) return { mode: 'closed', closedReason: 'suspended' };
  if (conversation?.state === 'request_incoming') return { mode: 'request', closedReason: null };
  if (!dmsOpen.enabled) return { mode: 'closed', closedReason: 'dms_paused' };
  if (refusal !== null) return { mode: 'closed', closedReason: refusal };
  if (conversation === null) {
    return startMode === 'not_allowed'
      ? { mode: 'closed', closedReason: 'not_allowed' }
      : { mode: 'open', closedReason: null };
  }
  if (!conversation.canSend) return { mode: 'closed', closedReason: 'awaiting_reply' };
  return { mode: 'open', closedReason: null };
}

/**
 * What the composer offers; the first matching row wins. An active conversation whose canSend is
 * false waits for the other one or was declined: closed, awaiting_reply.
 */
export function composerState(input: {
  suspended: boolean;
  dmsOpen: { enabled: boolean; message: string | null };
  uploadsOpen: boolean;
  conversation: ConversationFacts | null;
  startMode: StartMode | null;
  refusal: 'not_allowed' | 'awaiting_reply' | null;
}): ComposerState {
  const { mode, closedReason } = modeAndReason(input);
  const { conversation, startMode } = input;
  return {
    mode,
    closedReason,
    canAttach: mode === 'open' && input.uploadsOpen && !isRequest(conversation, startMode),
    linksAllowed: conversation ? conversation.linksClickable : startMode === 'active',
    pausedMessage: input.dmsOpen.message,
  };
}

/** The refusal the newest failed send carries, which closes the composer. */
export function refusalFrom<Shared, Code extends string>(
  local: readonly LocalSendState<Shared, Code>[],
): 'not_allowed' | 'awaiting_reply' | null {
  let newest: LocalSendState<Shared, Code> | null = null;
  for (const send of local) {
    if (send.status !== 'error') continue;
    if (newest === null || send.submittedAt > newest.submittedAt) newest = send;
  }
  const code: string | null = newest?.errorCode ?? null;
  if (code === 'messages_not_allowed') return 'not_allowed';
  if (code === 'awaiting_reply') return 'awaiting_reply';
  return null;
}

/** The loaded messages, each once, oldest first (pages come newest first). */
export function confirmedMessages<Message extends { id: string }>(
  pages: readonly { items: readonly Message[] }[] | undefined,
): Message[] {
  if (pages === undefined) return [];
  const seen = new Set<string>();
  const newestFirst: Message[] = [];
  for (const message of pages.flatMap((page) => page.items)) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    newestFirst.push(message);
  }
  return newestFirst.reverse();
}

type Seen = Pick<DirectMessage<never, never>, 'id' | 'isOwn' | 'status'>;

/** "Seen": the newest own sent message at or before the other member's read marker, unless they wrote after it. */
export function seenMessageIdFor(
  conversation: ConversationFacts | null,
  confirmed: readonly Seen[],
): string | null {
  if (conversation?.state !== 'active' || conversation.otherLastReadId === null) return null;
  const readId = conversation.otherLastReadId.toLowerCase();
  let seen: Seen | null = null;
  for (const message of confirmed) {
    const id = message.id.toLowerCase();
    if (!message.isOwn || message.status !== 'sent' || id > readId) continue;
    if (seen === null || id > seen.id.toLowerCase()) seen = message;
  }
  if (seen === null) return null;
  const seenId = seen.id.toLowerCase();
  const answeredAfter = confirmed.some(
    (message) => !message.isOwn && message.id.toLowerCase() > seenId,
  );
  return answeredAfter ? null : seen.id;
}

/** How the application shows the photo of a message that the device still holds. */
export type PhotoOf<Photo> = (id: string, held: LocalAttachment) => Photo;

/** A pending or failed send drawn as a message. */
export function localMessageView<Shared, Photo>(
  send: LocalSend<Shared>,
  viewerId: string,
  conversationId: string,
  photoOf: PhotoOf<Photo>,
): DirectMessage<Shared, Photo> {
  const { input, local } = send;
  const { attachment } = local;
  return {
    id: input.id,
    conversationId,
    senderId: viewerId,
    isOwn: true,
    status: 'sent',
    collapsed: false,
    removed: false,
    body: input.body ?? null,
    photo: attachment?.kind === 'photo' ? photoOf(input.id, attachment) : null,
    attachment:
      attachment === null || attachment.kind === 'photo'
        ? null
        : sentAttachment(input.id, attachment),
    shared: local.sharing,
    createdAt: messageIdTime(input.id),
  };
}

/** A message on screen. `Link`: where the application's card of a shared record leads. */
export type ThreadMessage<Shared, Photo, Link, Code extends string> = {
  message: DirectMessage<Shared, Photo>;
  /** The photo, video or file as the device that sent it still holds it. */
  localAttachment: LocalAttachment | null;
  /** One that the server has not confirmed yet, or that was not sent. */
  local: 'pending' | 'failed' | null;
  failureCode: Code | null;
  /** A covered message the viewer chose to see, on this visit only. */
  revealed: boolean;
  /** It came while the conversation was open: it rises into place once. */
  enter: 'sent' | 'incoming' | null;
  sharedHref: Link | null;
  onRetry: (() => void) | null;
  onDiscard: (() => void) | null;
  onReveal: (() => void) | null;
  onRemove: (() => void) | null;
  onReport: (() => void) | null;
  onCopy: (() => void) | null;
};

/** What the application adds to the messages on screen. */
export type ThreadParts<Shared, Photo, Link> = {
  photoOf: PhotoOf<Photo>;
  /** What the device still holds of a message it sent. */
  heldFileOf: (id: string) => LocalAttachment | null;
  linkOf: (shared: Shared | null) => Link | null;
};

export type ThreadBinders = {
  retry: (id: string) => void;
  discard: (id: string) => void;
  reveal: (id: string) => void;
  remove: (id: string) => void;
  report: (id: string) => void;
};

/**
 * An own message with the photo as the device that sent it still holds it: the server has none until
 * its check is over, and nothing is loaded again after it.
 */
function withHeldPhoto<Shared, Photo>(
  message: DirectMessage<Shared, Photo>,
  held: LocalAttachment | null,
  photoOf: PhotoOf<Photo>,
): DirectMessage<Shared, Photo> {
  if (held?.kind !== 'photo' || message.removed || message.status === 'blocked') return message;
  return { ...message, photo: photoOf(message.id, held) };
}

function confirmedEntry<Shared, Photo, Link, Code extends string>(
  message: DirectMessage<Shared, Photo>,
  input: {
    initialNewestId: string;
    revealed: ReadonlySet<string>;
    bind: ThreadBinders;
    parts: ThreadParts<Shared, Photo, Link>;
  },
): ThreadMessage<Shared, Photo, Link, Code> {
  const { initialNewestId, revealed, bind, parts } = input;
  const id = message.id;
  const isRevealed = revealed.has(id);
  const arrivedNow = id > initialNewestId;
  const held = message.isOwn ? parts.heldFileOf(id) : null;
  return {
    message: withHeldPhoto(message, held, parts.photoOf),
    localAttachment: held,
    local: null,
    failureCode: null,
    revealed: isRevealed,
    enter: arrivedNow ? (message.isOwn ? 'sent' : 'incoming') : null,
    sharedHref: parts.linkOf(message.shared),
    onRetry: null,
    onDiscard: null,
    onReveal:
      message.collapsed && !isRevealed
        ? () => {
            bind.reveal(id);
          }
        : null,
    onRemove:
      message.isOwn && !message.removed
        ? () => {
            bind.remove(id);
          }
        : null,
    onReport: message.isOwn
      ? null
      : () => {
          bind.report(id);
        },
    onCopy: null,
  };
}

function localEntry<Shared, Photo, Link, Code extends string>(
  send: LocalSendState<Shared, Code>,
  input: {
    viewerId: string;
    conversationId: string;
    revealed: ReadonlySet<string>;
    bind: ThreadBinders;
    parts: ThreadParts<Shared, Photo, Link>;
  },
): ThreadMessage<Shared, Photo, Link, Code> {
  const { viewerId, conversationId, revealed, bind, parts } = input;
  const message = localMessageView(send.variables, viewerId, conversationId, parts.photoOf);
  const id = message.id;
  const failed = send.status === 'error';
  return {
    message,
    localAttachment: send.variables.local.attachment,
    local: failed ? 'failed' : 'pending',
    failureCode: send.errorCode,
    revealed: revealed.has(id),
    enter: failed ? null : 'sent',
    sharedHref: parts.linkOf(message.shared),
    onRetry: failed
      ? () => {
          bind.retry(id);
        }
      : null,
    onDiscard: failed
      ? () => {
          bind.discard(id);
        }
      : null,
    onReveal: null,
    onRemove: null,
    onReport: null,
    onCopy: null,
  };
}

/** The confirmed messages oldest first, then the sends the server has not confirmed, in id order. */
export function threadMessages<Shared, Photo, Link, Code extends string>(input: {
  confirmed: readonly DirectMessage<Shared, Photo>[];
  local: readonly LocalSendState<Shared, Code>[];
  initialNewestId: string;
  revealed: ReadonlySet<string>;
  viewerId: string;
  conversationId: string;
  bind: ThreadBinders;
  parts: ThreadParts<Shared, Photo, Link>;
}): ThreadMessage<Shared, Photo, Link, Code>[] {
  type Entry = ThreadMessage<Shared, Photo, Link, Code>;
  const confirmedIds = new Set(input.confirmed.map((message) => message.id));
  const local = input.local
    .filter((send) => !confirmedIds.has(send.variables.input.id))
    .sort((a, b) => (a.variables.input.id < b.variables.input.id ? -1 : 1));
  return [
    ...input.confirmed.map((message): Entry => confirmedEntry(message, input)),
    ...local.map((send): Entry => localEntry(send, input)),
  ];
}

/** The newest confirmed message when it is the other member's, on screen and past the read marker. */
export function readCandidate(
  conversation: ConversationFacts | null,
  confirmed: readonly Pick<Seen, 'id' | 'isOwn'>[],
  visible: ReadonlySet<string>,
): string | null {
  if (conversation === null) return null;
  const newest = confirmed[confirmed.length - 1];
  if (newest === undefined || newest.isOwn || !visible.has(newest.id)) return null;
  if (conversation.lastReadId !== null && newest.id <= conversation.lastReadId) return null;
  return newest.id;
}

/** Whether an item chosen elsewhere stays in the composer, and the toast when it is dropped. */
export function shareDecision<Shared>(
  item: Shared | null,
  input: {
    conversation: ConversationFacts | null;
    startMode: StartMode | null;
    mode: ComposerState['mode'];
  },
): { keep: Shared | null; toastCode: 'request_text_only' | null } {
  if (item === null) return { keep: null, toastCode: null };
  // The closed line or the request footer already says why.
  if (input.mode !== 'open') return { keep: null, toastCode: null };
  if (isRequest(input.conversation, input.startMode)) {
    return { keep: null, toastCode: 'request_text_only' };
  }
  return { keep: item, toastCode: null };
}
