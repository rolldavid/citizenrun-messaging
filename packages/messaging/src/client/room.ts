import type { AttachmentLinksBody, ChatAttachment } from '../schemas/attachments.ts';
import type { SendState } from '../schemas/rooms.ts';
import { isGone, unseen } from './room-window.ts';
import type { RoomWindow } from './room-window.ts';
import type { RoomMessage, RoomReply } from './shapes.ts';
import { sentAttachment } from './unsent.ts';
import type { LocalAttachment, RoomSendState } from './unsent.ts';

// The rules of a room on screen. No clock, no wording and no addresses.

/** What a link is asked for. */
export type AttachmentLinkInput = AttachmentLinksBody['items'][number];

/** One message of a room, or one on its way into it. */
export type RoomEntry<Person, Shared, Code extends string> = {
  /** The same from the moment a message is written, so its line is never drawn anew. */
  key: string;
  message: RoomMessage<Person, Shared>;
  /** What the device sends and the server has not answered yet. */
  local: {
    status: 'pending' | 'failed';
    errorCode: Code | null;
    /** It was refused because the message it answers is gone. */
    isReplyRefused: boolean;
  } | null;
  /** The photo, video or file as the device that sent it still holds it. */
  localAttachment: LocalAttachment | null;
  /** It came while the room was open: it rises into place once. */
  enter: 'sent' | 'incoming' | null;
};

/** One end of what is read: there is more, it is on its way, it failed, or it is all there. */
export type RoomEdge = 'more' | 'loading' | 'failed' | 'end';

/** One's own message keeps the key it was written with; the others go by their id. */
export function keyOf(message: Pick<RoomMessage<unknown, unknown>, 'id' | 'sendKey'>): string {
  return message.sendKey ?? message.id;
}

function localEntry<Person, Shared, Code extends string>(
  { send, status, errorCode, isReplyRefused }: RoomSendState<Person, Shared, Code>,
  window: RoomWindow<Person, Shared>,
): RoomEntry<Person, Shared, Code> {
  const { input, local } = send;
  const { replyTo } = local;
  // What it answers may have gone while it waits: nothing of it stays on screen.
  const isLost =
    replyTo !== null &&
    (isReplyRefused || isGone(window, { id: replyTo.messageId, position: replyTo.position }));
  return {
    key: input.sendKey,
    message: {
      id: input.sendKey,
      position: null,
      sendKey: input.sendKey,
      author: null, // one's own name stands over nothing
      own: true,
      sentAt: local.sentAt,
      status: 'sent',
      body: input.body ?? null,
      replyTo: isLost ? unseen(replyTo) : replyTo,
      attachment:
        local.attachment === null ? null : sentAttachment(input.sendKey, local.attachment),
      shared: local.shared,
      canRemove: false,
    },
    local: { status: status === 'error' ? 'failed' : 'pending', errorCode, isReplyRefused },
    localAttachment: local.attachment,
    enter: status === 'error' ? null : 'sent',
  };
}

/**
 * The messages of a room by their places, then one's own that wait for one, then what the device
 * still sends. Something that is on its way stands at the newest end alone: while the part that is
 * read ends before it, it waits there unseen, unless the newest part could not be read: then
 * `showsSends` puts it after what is held.
 */
export function roomEntries<Person, Shared, Code extends string>(input: {
  window: RoomWindow<Person, Shared>;
  sends: readonly RoomSendState<Person, Shared, Code>[];
  showsSends: boolean;
  /** What the device still holds of a message it sent, by its key. */
  heldFileOf: (key: string | null) => LocalAttachment | null;
}): RoomEntry<Person, Shared, Code>[] {
  const { window, sends, showsSends, heldFileOf } = input;
  const known = new Set<string>();
  const arrived = new Set(window.arrived);
  const entries = window.messages.map((message): RoomEntry<Person, Shared, Code> => {
    const key = keyOf(message);
    known.add(key);
    return {
      key,
      message,
      local: null,
      localAttachment: heldFileOf(message.sendKey),
      enter: arrived.has(message.id) ? (message.own ? 'sent' : 'incoming') : null,
    };
  });
  if (window.hasAfter && !showsSends) return entries;
  for (const message of window.hasAfter ? [] : window.pending) {
    const key = keyOf(message);
    if (known.has(key)) continue;
    known.add(key);
    entries.push({
      key,
      message,
      local: null,
      localAttachment: heldFileOf(message.sendKey),
      enter: null,
    });
  }
  for (const send of sends) {
    if (!known.has(send.send.input.sendKey)) entries.push(localEntry(send, window));
  }
  return entries;
}

export function edgeOf(more: boolean, state: 'idle' | 'loading' | 'error'): RoomEdge {
  if (!more) return 'end';
  return state === 'loading' ? 'loading' : state === 'error' ? 'failed' : 'more';
}

export type RoomClosed = 'suspended' | 'read_only' | 'archived' | 'moved' | 'paused' | 'restricted';

/** Why nothing can be written, or null. The account's own state is said before the room's. */
export function closedOf(
  room: { send: SendState },
  suspended: boolean,
): { reason: RoomClosed; until: string | null } | null {
  if (suspended) return { reason: 'suspended', until: null };
  if (room.send.can) return null;
  const { reason, until } = room.send;
  return { reason, until };
}

/**
 * When the next message may go in a room with a pause between two: what the server says, or the pause
 * after what was sent from here since.
 */
export function nextAtOf(room: { send: SendState }, lastSentAt: number | null): string | null {
  if (!room.send.can || room.send.slowModeSeconds === 0) return null;
  const { nextAt, slowModeSeconds } = room.send;
  const told = nextAt === null ? 0 : Date.parse(nextAt);
  const own = lastSentAt === null ? 0 : lastSentAt + slowModeSeconds * 1_000;
  const at = Math.max(told, own);
  return at === 0 ? null : new Date(at).toISOString();
}

/** What an answer shows of the message it answers, until the server says it. */
export function replyOf<Person>(message: RoomMessage<Person, unknown>): RoomReply<Person> {
  return {
    messageId: message.id,
    position: message.position,
    author: message.author,
    text: message.body,
    attachment: message.attachment?.kind ?? null,
  };
}

/** The newest place among the messages on screen; null where none has one. */
export function newestSeen(
  entries: readonly RoomEntry<unknown, unknown, string>[],
  visible: ReadonlySet<string>,
): number | null {
  for (let at = entries.length - 1; at >= 0; at -= 1) {
    const entry = entries[at];
    if (entry !== undefined && entry.message.position !== null && visible.has(entry.key)) {
      return entry.message.position;
    }
  }
  return null;
}

/** Pictures this many messages over and under the screen are made ready too. */
const PICTURES_AHEAD = 8;

/** What the device itself does not hold: a photo, or the still of a video, once the server has it. */
export function pictureOf(
  attachment: ChatAttachment | null,
  local: LocalAttachment | null,
): AttachmentLinkInput | null {
  if (attachment === null || attachment.kind === 'file' || attachment.state !== 'ready')
    return null;
  if (attachment.kind === 'photo' && local !== null) return null;
  return { attachmentId: attachment.id, variant: attachment.kind === 'photo' ? 'full' : 'poster' };
}

/** The pictures on screen and close to it, whose addresses are needed. */
export function picturesOf(
  entries: readonly { key: string; picture: AttachmentLinkInput | null }[],
  visible: ReadonlySet<string>,
): AttachmentLinkInput[] {
  const first = entries.findIndex(({ key }) => visible.has(key));
  if (first === -1) return [];
  return entries
    .slice(Math.max(0, first - PICTURES_AHEAD), first + visible.size + PICTURES_AHEAD)
    .flatMap(({ picture }) => (picture === null ? [] : [picture]));
}

/** The list as it was where it names the same pictures. */
export function samePictures(
  held: readonly AttachmentLinkInput[],
  next: readonly AttachmentLinkInput[],
): readonly AttachmentLinkInput[] {
  return held.length === next.length &&
    held.every(({ attachmentId }, at) => attachmentId === next[at]?.attachmentId)
    ? held
    : next;
}
