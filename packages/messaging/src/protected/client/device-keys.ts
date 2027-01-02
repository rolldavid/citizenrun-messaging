// The keys other devices have left with the server, one for each chat they are brought into. Each question takes
// some away, so this device counts its own.
import type { DevicePackage, DeviceRef, ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import { Waits } from './engine-parts.ts';
import type { Kept, Move } from './kept.ts';
import { CLIENT_PACE } from './pace.ts';
import { PAUSES, PostError, stopsAll } from './post.ts';
import type { Post } from './post.ts';
import { isStill } from './rows.ts';

const DAY = 24 * 3_600;
const KEY_REQUESTS = 'key_requests';
type KeyRequests = {
  times: readonly UnixSeconds[];
  /** Those that brought no keys. */
  empty: readonly UnixSeconds[];
  /** Seconds after the last one of these. */
  pause: number;
};
/** The one of a chat that no answer has come to yet. */
const KEY_REQUEST = 'key_request';
type KeyRequest = {
  request: Uuid;
  chat: Uuid | null;
  devices: readonly Uuid[];
  at: UnixSeconds;
};

/** What the engine does for them. */
type With = {
  newId: () => Uuid;
  /** When this person last opened a chat, or came to the application. */
  lookedAt: () => UnixSeconds;
};

export class DeviceKeys {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  readonly #with: With;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    now: () => UnixSeconds;
    with: With;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#with = input.with;
  }

  /**
   * One package of each device that has left some. Those that were asked for before and brought no device
   * in stand in the row `by`, and are taken first.
   */
  async of(
    by: Uuid,
    chat: Uuid | null,
    devices: readonly DeviceRef[],
    /** Before the next question when nobody had left keys. In a chat that stands the server says when. */
    emptyPauses: readonly number[] = [],
  ): Promise<readonly DevicePackage[]> {
    if (devices.length === 0) return [];
    const was = this.#kept.chats.get(by);
    const spare = was?.spare ?? null;
    const now = this.#now();
    const isFresh = Math.abs(now - (spare?.since ?? 0)) <= CLIENT_PACE.sparePackagesSeconds;
    const kept = (isFresh ? (spare?.packages ?? []) : []).filter((one) =>
      devices.some(({ account, device }) => account === one.account && device === one.device),
    );
    const others = devices.filter(({ device }) => !kept.some((one) => one.device === device));
    if (others.length === 0) return kept;
    const since = kept.length > 0 && spare !== null ? spare.since : now;
    const given = await this.ask({ by, chat, devices: others, emptyPauses }, (move, fresh) => {
      const there = move.chat(by);
      if (was === undefined || there === null || !isStill(was, there)) return;
      move.changeChat(by, { spare: { packages: [...kept, ...fresh], since } });
    });
    return [...kept, ...given];
  }
  /**
   * Each question takes a key of a device away, and the server gives only so many a day. This device keeps
   * count itself, also over a restart, and does not ask where nothing can come of it. One whose answer was
   * lost is asked again as the same request, which takes nothing more. With the answer its id is over: the
   * same keys would come again, and no key may go into two chats. `keep` runs in the step that ends it.
   */
  async ask(
    ask: {
      by: Uuid;
      chat: Uuid | null;
      devices: readonly DeviceRef[];
      emptyPauses: readonly number[];
    },
    keep: (move: Move, packages: readonly DevicePackage[]) => void,
  ): Promise<readonly DevicePackage[]> {
    const { by, chat, emptyPauses } = ask;
    const devices = [...ask.devices].sort((a, b) => (a.device < b.device ? -1 : 1));
    const { account } = this.#core.device;
    const { keyRequestsPerDay, emptyKeysPerDay } = CLIENT_PACE;
    const people = [...new Set(devices.map((one) => one.account))].filter((one) => one !== account);
    const now = this.#now();
    // Looked at and counted in one, before it is asked: the answer may be lost, and another chat with the
    // same person may ask at the same time.
    const request = await this.#kept.move(async (move) => {
      const before = (await move.get('notes', `${KEY_REQUEST}/${by}`)) as KeyRequest | null;
      const age = now - (before?.at ?? 0);
      const isSame =
        before?.chat === chat &&
        before.devices.join() === devices.map(({ device }) => device).join() &&
        age >= 0 &&
        age < CLIENT_PACE.sameRequestSeconds;
      if (isSame) return before.request;
      for (const person of people) {
        const key = `${KEY_REQUESTS}/${person}`;
        const known = this.#requestsOf(await move.get('notes', key));
        const { times, empty, pause } = known;
        for (const [some, most] of [
          [times, keyRequestsPerDay],
          [empty, emptyKeysPerDay],
        ] as const) {
          const [first = now] = some;
          if (some.length >= most) throw new Waits('keys_later', person, first + DAY - now);
        }
        const last = empty.at(-1);
        if (last !== undefined) {
          const { newKeysOnLookSeconds, newKeysOnLookPart, newKeysOnLookPerDay } = CLIENT_PACE;
          const soonest = Math.max(newKeysOnLookSeconds, pause * newKeysOnLookPart);
          const isLook =
            this.#with.lookedAt() - last >= soonest && empty.length < newKeysOnLookPerDay;
          const wait = isLook ? 0 : last + pause - now;
          if (wait > 0) throw new Waits('keys_missing', person, wait);
        }
        // Until there is an answer it counts as one that brings keys.
        move.put('notes', key, KEY_REQUESTS, 0, { ...known, times: [...times, now] });
      }
      const fresh = this.#with.newId();
      const named = devices.map(({ device }) => device);
      const asked: KeyRequest = { request: fresh, chat, devices: named, at: now };
      move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, asked);
      return fresh;
    });
    try {
      const given = await this.#post.packages(chat, devices, request);
      // One for each device that was asked for. The core can use no device twice.
      const packages = devices.flatMap(
        (one) =>
          given.find(({ account: of, device }) => of === one.account && device === one.device) ??
          [],
      );
      const empty = people.filter((person) => !packages.some((one) => one.account === person));
      await this.#kept.move(async (move) => {
        move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, null);
        keep(move, packages);
        for (const person of empty) {
          const key = `${KEY_REQUESTS}/${person}`;
          const known = this.#requestsOf(await move.get('notes', key));
          const last = emptyPauses.at(-1);
          if (last === undefined) continue;
          const pause = emptyPauses[known.empty.length] ?? last;
          const times = known.times.slice(0, -1);
          const asked: KeyRequests = { times, empty: [...known.empty, now], pause };
          move.put('notes', key, KEY_REQUESTS, 0, asked);
        }
      });
      return packages;
    } catch (error) {
      if (error instanceof PostError && !['no_answer', 'later'].includes(error.code)) {
        await this.#kept.move((move) => {
          move.put('notes', `${KEY_REQUEST}/${by}`, KEY_REQUEST, 0, null);
          return Promise.resolve();
        });
      }
      if (!(error instanceof PostError) || error.code !== 'later' || stopsAll(error)) throw error;
      // It took nothing: the server says when to come again, and may be right about it before the day is over.
      await this.#kept.move(async (move) => {
        for (const person of people) {
          const key = `${KEY_REQUESTS}/${person}`;
          const known = this.#requestsOf(await move.get('notes', key));
          const times = known.times.filter((at) => at !== now);
          move.put('notes', key, KEY_REQUESTS, 0, { ...known, times });
        }
      });
      if (PAUSES.includes(error.reason)) throw error;
      // Another device of this person may have asked as well.
      const [person = null] = people;
      throw new Waits('keys_later', person, error.afterSeconds ?? DAY / keyRequestsPerDay);
    }
  }
  /** Those of the last day. A time that is still to come was noted by a wrong clock. */
  #requestsOf(value: unknown): KeyRequests {
    const { times = [], empty = [], pause = 0 } = (value ?? {}) as Partial<KeyRequests>;
    const now = this.#now();
    const ofToday = (all: readonly UnixSeconds[]) =>
      all.filter((at) => at <= now && at > now - DAY);
    return { times: ofToday(times), empty: ofToday(empty), pause };
  }
  /** The person asks for it: the server decides then, and one press is one question. */
  async mayAskOnceMore(move: Move, people: readonly Uuid[]): Promise<void> {
    for (const person of people) {
      const key = `${KEY_REQUESTS}/${person}`;
      const { times, empty } = this.#requestsOf(await move.get('notes', key));
      const { keyRequestsPerDay, emptyKeysPerDay } = CLIENT_PACE;
      const isUsedUp = times.length >= keyRequestsPerDay || empty.length >= emptyKeysPerDay;
      if (!isUsedUp && empty.length === 0) continue;
      const asked: KeyRequests = {
        times: times.slice(1 - keyRequestsPerDay),
        empty: empty.slice(1 - emptyKeysPerDay),
        pause: 0,
      };
      move.put('notes', key, KEY_REQUESTS, 0, asked);
    }
  }
}
