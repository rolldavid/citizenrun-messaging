import { WATCH_SEQ_MAX } from '../rooms/limits.ts';
import type { WsRoomFrame, WsWatch } from '../schemas/room-frames.ts';
import type { SessionMark } from './host.ts';
import { roomFrameOf } from './room-frame.ts';

// What the app's one socket says about rooms while chats are on screen. A frame carries no message: it
// says that something is new, and the room then asks for it. The server is told of one room, the one in
// front.

const SECOND_MS = 1_000;
const MINUTE_MS = 60 * SECOND_MS;
/** Of the thirty the server takes in a minute. */
const WATCHES_A_MINUTE = 20;
/** How long a room that was left is still watched: the next one often follows at once. */
const LEAVE_MS = SECOND_MS;
/** The lists are read again at most this often for what happens in rooms that are not open. */
const LISTS_EVERY_MS = 5 * SECOND_MS;
/** A server that does not know `watch` ends the socket. It is asked again after a pause that grows. */
const HOLD_MS = 5 * MINUTE_MS;
const HOLD_MOST_MS = 60 * MINUTE_MS;

export type WatchedRoom = {
  id: string;
  /** How far its changes are known; null before its first page. */
  revision: () => number | null;
  ask: () => void;
  /** What was read is out of date: the part around the reader is read anew. */
  renew: () => void;
};

/** The chats' share of the application's one socket. */
export type RoomsReader = {
  /** The socket is open anew, or the server says that it may have missed something. */
  opened(): void;
  closed(code: number): void;
  /** A parsed message of a kind the connection does not know. */
  frame(raw: unknown): void;
};

/** `Cache`: where the application keeps what it has read. Nothing here looks into it. */
export type RoomWatchHost<Cache> = {
  socket: {
    isOpen: () => boolean;
    /** False where no socket is open. */
    send: (text: string) => boolean;
    /** Who hears of rooms from now on; null for nobody. */
    read: (reader: RoomsReader | null) => void;
    /** The code a server ends the socket with when it does not know a message. */
    badFrame: number;
  };
  now: () => number;
  /** Whether the person looks at the application. */
  isInFront: () => boolean;
  session: Pick<SessionMark, 'onEnd'>;
  /** Reads the lists of chats and their counts again. */
  readLists: (cache: Cache) => void;
  /** They are out of date, and are read on the way back to the application. */
  markLists: (cache: Cache) => void;
  /** Asks whether the person is still in this room. */
  askAccess: (cache: Cache, roomId: string) => void;
  /** The room is closed to this person: nothing of it stays. */
  loseRoom: (cache: Cache, roomId: string) => void;
  /** Lets go of the messages of every room but this one. */
  forgetOthers: (cache: Cache, roomId: string | null) => void;
};

export type RoomWatch<Cache> = {
  /** While a list of chats is on screen it hears of what is new in rooms that are not open. */
  watchChats: (cache: Cache) => () => void;
  /** While `room` is in front it hears at once that it has changed. Answers how to let go of it. */
  watchRoom: (cache: Cache, room: WatchedRoom) => () => void;
  /** Whether the socket tells of this room now. Where it does not, the room asks by itself. */
  isWatched: (roomId: string) => boolean;
};

type Claim = { room: WatchedRoom | null };
type Timer = ReturnType<typeof setTimeout>;

/** Half of a pause is certain and half is chance, so that apps that wait together do not come together. */
function withChance(ms: number): number {
  return ms * (0.5 + 0.5 * Math.random());
}

/** One for the whole application, as it has one socket. */
export function createRoomWatch<Cache>(host: RoomWatchHost<Cache>): RoomWatch<Cache> {
  const { socket, now: clock } = host;
  const claims: Claim[] = [];
  let client: { cache: Cache } | null = null;
  let stopHearingEnd: (() => void) | null = null;
  let seq = 0;
  /** What the server was told on this socket: a room, or none; undefined for nothing yet. */
  let told: string | null | undefined;
  let confirmed: string | null = null;
  /** The socket is not the first one since the room was opened: many come back with it. */
  let isBack = false;
  let sentAt: number[] = [];
  let sending: { timer: Timer; due: number } | null = null;
  let coming: { timer: Timer; due: number; reset: boolean } | null = null;
  let lists: { timer: Timer; due: number } | null = null;
  let listsAt = -Infinity;
  let holds = 0;
  let heldUntil = 0;

  function roomInFront(): WatchedRoom | null {
    for (let at = claims.length - 1; at >= 0; at -= 1) {
      const room = claims[at]?.room ?? null;
      if (room !== null) return room;
    }
    return null;
  }

  function forgetComing(): void {
    if (coming !== null) clearTimeout(coming.timer);
    coming = null;
  }

  function finish(): void {
    if (sending !== null) clearTimeout(sending.timer);
    if (lists !== null) clearTimeout(lists.timer);
    sending = null;
    lists = null;
    forgetComing();
    claims.length = 0;
    told = undefined;
    confirmed = null;
    isBack = false;
    client = null;
    socket.read(null);
    stopHearingEnd?.();
    stopHearingEnd = null;
  }

  function tellIn(ms: number): void {
    const due = clock() + ms;
    if (sending !== null) {
      if (sending.due <= due) return;
      clearTimeout(sending.timer);
    }
    sending = {
      due,
      timer: setTimeout(() => {
        sending = null;
        tell();
      }, ms),
    };
  }

  function tell(): void {
    const now = clock();
    const roomId = roomInFront()?.id ?? null;
    const isKnown = told === roomId || (told === undefined && claims.length === 0);
    if (!isKnown && socket.isOpen()) {
      if (now < heldUntil) {
        if (claims.length > 0) tellIn(heldUntil - now);
      } else {
        sentAt = sentAt.filter((at) => now - at < MINUTE_MS);
        const [first] = sentAt;
        if (first !== undefined && sentAt.length >= WATCHES_A_MINUTE) {
          tellIn(first + MINUTE_MS - now);
          return;
        }
        seq = seq >= WATCH_SEQ_MAX ? 0 : seq + 1;
        const frame: WsWatch = { type: 'watch', roomId, seq };
        confirmed = null;
        if (socket.send(JSON.stringify(frame))) {
          told = roomId;
          sentAt.push(now);
        }
      }
    }
    if (claims.length === 0) finish();
  }

  /**
   * The room in front asks, or is read anew, once for all that is said meanwhile, at the earliest time of
   * them: an answer to the person does not wait for the notice of a crowd.
   */
  function heard(roomId: string, wait: number, reset: boolean): void {
    const due = clock() + wait;
    const isOld = reset || coming?.reset === true;
    if (coming !== null && coming.due <= due) {
      coming.reset = isOld;
      return;
    }
    forgetComing();
    const mine = {
      due,
      reset: isOld,
      timer: setTimeout(() => {
        coming = null;
        const room = roomInFront();
        if (room?.id !== roomId) return;
        if (mine.reset) room.renew();
        else room.ask();
      }, wait),
    };
    coming = mine;
  }

  function readListsIn(wait: number): void {
    const due = Math.max(clock() + wait, listsAt + LISTS_EVERY_MS);
    if (lists !== null) {
      if (lists.due <= due) return;
      clearTimeout(lists.timer);
    }
    lists = {
      due,
      timer: setTimeout(() => {
        lists = null;
        listsAt = clock();
        if (client === null) return;
        if (host.isInFront()) host.readLists(client.cache);
        else host.markLists(client.cache);
      }, due - clock()),
    };
  }

  function take(frame: WsRoomFrame, held: Cache): void {
    const room = roomInFront();
    switch (frame.type) {
      case 'watching': {
        holds = 0;
        if (frame.seq !== seq || room?.id !== frame.roomId) return;
        confirmed = frame.roomId;
        const known = room.revision();
        const wait = isBack ? Math.random() * frame.spreadMs : 0;
        isBack = false;
        if (known !== null && frame.revision > known) heard(room.id, wait, false);
        return;
      }
      case 'watch_refused':
        holds = 0;
        if (frame.seq !== seq || room === null) return;
        // The room says itself whether the person is still in it; until then it asks by itself.
        host.askAccess(held, room.id);
        told = undefined;
        tellIn(withChance(2 * MINUTE_MS));
        return;
      case 'room': {
        const wait = Math.random() * frame.spreadMs;
        if (room?.id !== frame.roomId) {
          readListsIn(wait);
          return;
        }
        const known = room.revision();
        if (frame.reset === true) heard(room.id, wait, true);
        else if (known !== null && frame.revision > known) heard(room.id, wait, false);
        return;
      }
      case 'room_out':
        if (confirmed === frame.roomId) confirmed = null;
        host.loseRoom(held, frame.roomId);
        return;
      case 'rooms_reset':
        // A block of this person's own: nobody else asks at this moment.
        host.forgetOthers(held, room?.id ?? null);
        host.readLists(held);
        room?.renew();
    }
  }

  const reader: RoomsReader = {
    opened: (): void => {
      told = undefined;
      confirmed = null;
      isBack = true;
      // Everybody on a server hears of its gap at once: not all of them ask it back in one moment.
      if (claims.length > 0) tellIn(Math.random() * SECOND_MS);
    },
    closed: (code: number): void => {
      const wasTold = told !== undefined;
      told = undefined;
      confirmed = null;
      if (code !== socket.badFrame || !wasTold) return;
      heldUntil = clock() + withChance(Math.min(HOLD_MOST_MS, HOLD_MS * 2 ** holds));
      holds += 1;
    },
    frame: (raw: unknown): void => {
      const read = roomFrameOf(raw);
      if (read !== null && client !== null) take(read, client.cache);
    },
  };

  function claim(held: Cache, room: WatchedRoom | null): () => void {
    if (client === null) {
      client = { cache: held };
      socket.read(reader);
      stopHearingEnd = host.session.onEnd(finish);
    }
    const mine: Claim = { room };
    claims.push(mine);
    if (room !== null) {
      isBack = false;
      forgetComing();
    }
    tellIn(0);
    return () => {
      const at = claims.indexOf(mine);
      if (at < 0) return;
      claims.splice(at, 1);
      if (room !== null) forgetComing();
      tellIn(LEAVE_MS);
    };
  }

  return {
    watchChats: (held) => claim(held, null),
    watchRoom: claim,
    isWatched: (roomId) => confirmed === roomId && socket.isOpen(),
  };
}
