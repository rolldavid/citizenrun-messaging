import { describe, expect, it } from 'vitest';
import type { ChatAttachment } from '../schemas/attachments.ts';
import type { SendState } from '../schemas/rooms.ts';
import {
  closedOf,
  edgeOf,
  keyOf,
  newestSeen,
  nextAtOf,
  pictureOf,
  picturesOf,
  replyOf,
  roomEntries,
  samePictures,
} from './room.ts';
import type { RoomEntry } from './room.ts';
import type { RoomWindow } from './room-window.ts';
import type { RoomMessage, RoomReply } from './shapes.ts';
import type { LocalAttachment, RoomSendState } from './unsent.ts';

type Person = { name: string };
type Shared = { type: string };
type Message = RoomMessage<Person, Shared>;
type SentFromHere = RoomSendState<Person, Shared, 'rate_limited'>;

const LEE: Person = { name: 'Lee' };
const AT = '2026-12-29T10:00:00.000Z';

const PHOTO: LocalAttachment = {
  kind: 'photo',
  name: null,
  contentType: 'image/jpeg',
  uri: 'blob:fixture',
  size: 2_000,
  width: 1080,
  height: 720,
  durationMs: null,
};

function message(position: number | null, more: Partial<Message> = {}): Message {
  return {
    id: `m${String(position)}`,
    position,
    sendKey: null,
    author: LEE,
    own: false,
    sentAt: AT,
    status: 'sent',
    body: `text ${String(position)}`,
    replyTo: null,
    attachment: null,
    shared: null,
    canRemove: false,
    ...more,
  };
}

function windowWith(more: Partial<RoomWindow<Person, Shared>> = {}): RoomWindow<Person, Shared> {
  return {
    messages: [message(1), message(2)],
    pending: [],
    hasBefore: false,
    hasAfter: false,
    revision: 1,
    arrived: [],
    ...more,
  };
}

function send(
  key: string,
  more: Partial<SentFromHere> = {},
  replyTo: RoomReply<Person> | null = null,
) {
  const sent: SentFromHere = {
    send: {
      roomId: 'a-room',
      input: { sendKey: key, epoch: 1, body: `from here ${key}` },
      local: { sentAt: AT, replyTo, shared: null, attachment: null },
    },
    status: 'pending',
    errorCode: null,
    isReplyRefused: false,
    ...more,
  };
  return sent;
}

function entries(
  window: RoomWindow<Person, Shared>,
  sends: readonly SentFromHere[] = [],
  more: { showsSends?: boolean; held?: ReadonlyMap<string, LocalAttachment> } = {},
): RoomEntry<Person, Shared, 'rate_limited'>[] {
  return roomEntries({
    window,
    sends,
    showsSends: more.showsSends ?? false,
    heldFileOf: (key) => (key === null ? null : (more.held?.get(key) ?? null)),
  });
}

const keys = (list: readonly { key: string }[]): string[] => list.map(({ key }) => key);

describe('the lines of a room', () => {
  it('are the messages by their places, those without one, and what is still being sent', () => {
    const waiting = message(null, { id: 'm9', own: true, sendKey: 'k9', status: 'processing' });
    const list = entries(windowWith({ pending: [waiting] }), [send('k10')]);
    expect(keys(list)).toEqual(['m1', 'm2', 'k9', 'k10']);
    expect(list.map(({ local }) => local?.status ?? null)).toEqual([null, null, null, 'pending']);
    expect(list[3]?.message).toMatchObject({ own: true, position: null, body: 'from here k10' });
  });

  it('show a message once, under the same key from the moment it is written', () => {
    const sent = message(3, { own: true, sendKey: 'k3' });
    const waiting = message(null, { id: 'm3', own: true, sendKey: 'k3' });
    const before = entries(windowWith(), [send('k3')]);
    const after = entries(
      windowWith({ messages: [message(1), message(2), sent], pending: [waiting] }),
      [send('k3')],
    );
    expect(keys(before)).toEqual(['m1', 'm2', 'k3']);
    expect(keys(after)).toEqual(keys(before));
    expect(after[2]?.local).toBeNull();
    expect(keyOf(sent)).toBe('k3');
    expect(keyOf(message(4))).toBe('m4');
  });

  it('keep what is being sent for the newest end, unless that cannot be read', () => {
    const waiting = message(null, { id: 'm9', own: true, sendKey: 'k9' });
    const window = windowWith({ hasAfter: true, pending: [waiting] });
    expect(keys(entries(window, [send('k10')]))).toEqual(['m1', 'm2']);
    expect(keys(entries(window, [send('k10')], { showsSends: true }))).toEqual(['m1', 'm2', 'k10']);
  });

  it('tell what came while the room was open, and what was not sent', () => {
    const own = message(2, { own: true, sendKey: 'k2' });
    const list = entries(
      windowWith({ messages: [message(1), own, message(3)], arrived: ['m2', 'm3'] }),
      [send('k4'), send('k5', { status: 'error', errorCode: 'rate_limited' })],
    );
    expect(list.map(({ enter }) => enter)).toEqual([null, 'sent', 'incoming', 'sent', null]);
    expect(list[4]?.local).toEqual({
      status: 'failed',
      errorCode: 'rate_limited',
      isReplyRefused: false,
    });
  });

  it('show nothing of a message that is gone in an answer that waits', () => {
    const quote: RoomReply<Person> = {
      messageId: 'm1',
      position: 1,
      author: LEE,
      text: 'text 1',
      attachment: null,
    };
    const nothing = { messageId: 'm1', position: null, author: null, text: null, attachment: null };
    const replyIn = (window: RoomWindow<Person, Shared>, isReplyRefused = false) =>
      entries(window, [send('k', { isReplyRefused }, quote)]).at(-1)?.message.replyTo;
    expect(replyIn(windowWith())).toEqual(quote);
    expect(replyIn(windowWith(), true)).toEqual(nothing);
    const gone = message(1, { status: 'removed', body: null });
    expect(replyIn(windowWith({ messages: [gone, message(2)] }))).toEqual(nothing);
    expect(replyIn(windowWith({ messages: [message(0), message(2)] }))).toEqual(nothing);
  });

  it('draw a file from the device that sent it', () => {
    const own = message(2, { own: true, sendKey: 'k2' });
    const waiting = message(null, { id: 'm3', own: true, sendKey: 'k3' });
    const held = new Map([
      ['k2', PHOTO],
      ['k3', PHOTO],
    ]);
    const list = entries(windowWith({ messages: [message(1), own], pending: [waiting] }), [], {
      held,
    });
    expect(list.map(({ localAttachment }) => localAttachment)).toEqual([null, PHOTO, PHOTO]);
  });
});

describe('the ends of what is read', () => {
  it('say whether there is more, and how asking for it goes', () => {
    expect(edgeOf(false, 'loading')).toBe('end');
    expect(edgeOf(true, 'idle')).toBe('more');
    expect(edgeOf(true, 'loading')).toBe('loading');
    expect(edgeOf(true, 'error')).toBe('failed');
  });

  it('the newest message on screen is found by its place', () => {
    const list = entries(windowWith(), [send('k')]);
    expect(newestSeen(list, new Set(['m1', 'm2', 'k']))).toBe(2);
    expect(newestSeen(list, new Set(['m1']))).toBe(1);
    expect(newestSeen(list, new Set(['k']))).toBeNull();
  });
});

describe('writing in a room', () => {
  const open = (slowModeSeconds: number, nextAt: string | null = null): { send: SendState } => ({
    send: { can: true, attachments: ['photo'], links: true, slowModeSeconds, nextAt },
  });

  it('is closed for the account before the room', () => {
    const closed: { send: SendState } = { send: { can: false, reason: 'restricted', until: AT } };
    expect(closedOf(open(0), false)).toBeNull();
    expect(closedOf(closed, false)).toEqual({ reason: 'restricted', until: AT });
    expect(closedOf(closed, true)).toEqual({ reason: 'suspended', until: null });
    expect(closedOf(open(0), true)).toEqual({ reason: 'suspended', until: null });
  });

  it('waits for the later of what the server says and the pause after the last message', () => {
    const later = '2026-12-29T10:00:30.000Z';
    expect(nextAtOf(open(0, AT), Date.parse(AT))).toBeNull();
    expect(nextAtOf(open(30), null)).toBeNull();
    expect(nextAtOf(open(30, AT), null)).toBe(AT);
    expect(nextAtOf(open(30, AT), Date.parse(AT))).toBe(later);
    expect(nextAtOf(open(10, later), Date.parse(AT))).toBe(later);
    expect(nextAtOf({ send: { can: false, reason: 'paused', until: null } }, 1)).toBeNull();
  });

  it('an answer shows what it answers until the server says it', () => {
    expect(replyOf(message(2))).toEqual({
      messageId: 'm2',
      position: 2,
      author: LEE,
      text: 'text 2',
      attachment: null,
    });
  });
});

describe('the pictures of a room', () => {
  const stored = (more: Partial<ChatAttachment>): ChatAttachment => ({
    id: 'an-attachment',
    kind: 'photo',
    state: 'ready',
    name: null,
    contentType: 'image/jpeg',
    sizeBytes: 2_000,
    width: 1080,
    height: 720,
    durationMs: null,
    blurhash: null,
    ...more,
  });

  it('are asked for once the server has them, and never for a file or a photo that is here', () => {
    const attachmentId = 'an-attachment';
    expect(pictureOf(stored({}), null)).toEqual({ attachmentId, variant: 'full' });
    expect(pictureOf(stored({ kind: 'video' }), PHOTO)).toEqual({
      attachmentId,
      variant: 'poster',
    });
    expect(pictureOf(stored({}), PHOTO)).toBeNull();
    expect(pictureOf(stored({ kind: 'file' }), null)).toBeNull();
    expect(pictureOf(stored({ state: 'processing' }), null)).toBeNull();
    expect(pictureOf(null, null)).toBeNull();
  });

  it('are those on screen and close to it', () => {
    const list = Array.from({ length: 40 }, (_, at) => ({
      key: String(at),
      picture: at % 2 === 0 ? ({ attachmentId: String(at), variant: 'full' } as const) : null,
    }));
    const near = picturesOf(list, new Set(['20', '21']));
    expect(near.map(({ attachmentId }) => attachmentId)).toEqual([
      '12',
      '14',
      '16',
      '18',
      '20',
      '22',
      '24',
      '26',
      '28',
    ]);
    expect(picturesOf(list, new Set())).toEqual([]);
    // The same pictures are the same list, so nothing is asked for again.
    expect(
      samePictures(
        near,
        near.map((each) => ({ ...each })),
      ),
    ).toBe(near);
    const fewer = near.slice(1);
    expect(samePictures(near, fewer)).toBe(fewer);
  });
});
