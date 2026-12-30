import type { ChatAttachment } from '../schemas/attachments.ts';
import type { MessageInput } from '../schemas/messages.ts';
import type { RoomMessageInput } from '../schemas/room-messages.ts';
import type { RoomReply } from './shapes.ts';

// What a person wrote and the server has not answered yet. It is drawn from here, and its words reach
// no log.

/** What goes with a message, as the device that sent it holds it. */
export type LocalAttachment = {
  kind: ChatAttachment['kind'];
  /** Of a file alone. */
  name: string | null;
  contentType: string;
  uri: string;
  size: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
};

/** A message between two people on its way. `input.id` stays the same for every try. */
export type LocalSend<Shared> = {
  /** Null for a first message to a pair without a conversation. */
  conversationId: string | null;
  recipientId: string | null;
  input: MessageInput;
  local: { attachment: LocalAttachment | null; sharing: Shared | null };
};

/** `Code`: the refusals the application knows. */
export type LocalSendState<Shared, Code extends string> = {
  variables: LocalSend<Shared>;
  status: 'pending' | 'error';
  /** Null where no answer came. */
  errorCode: Code | null;
  submittedAt: number;
};

/** A message of a room on its way. `input.sendKey` stays the same for every try, so it is stored once. */
export type RoomSend<Person, Shared> = {
  roomId: string;
  input: RoomMessageInput;
  local: {
    sentAt: string;
    replyTo: RoomReply<Person> | null;
    shared: Shared | null;
    attachment: LocalAttachment | null;
  };
};

export type RoomSendState<Person, Shared, Code extends string> = {
  send: RoomSend<Person, Shared>;
  status: 'pending' | 'error';
  /** Null where no answer came. */
  errorCode: Code | null;
  /** Refused because what it answers is gone: the next try is no answer any more. */
  isReplyRefused: boolean;
};

/** What the device sends, as the server will say it; `id` is the message's, and reaches no server. */
export function sentAttachment(id: string, local: LocalAttachment): ChatAttachment {
  return {
    id,
    kind: local.kind,
    // The server has not seen it yet: nobody can ask it for this one.
    state: 'processing',
    name: local.name,
    contentType: local.contentType,
    sizeBytes: local.size,
    width: local.width,
    height: local.height,
    durationMs: local.durationMs,
    blurhash: null,
  };
}
