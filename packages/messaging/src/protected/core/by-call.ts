import { fromBase64Url, toBase64Url } from '../client/bytes.ts';
import { PROTECTED_ERRORS, ProtectedError } from '../types.ts';
import type {
  ArchiveLine,
  Envelope,
  Moved,
  OpenCore,
  Opened,
  OpenedPage,
  ProtectedCore,
  ProtectedContent,
  ProtectedErrorCode,
  Uuid,
} from '../types.ts';

// The real core behind one door: the name of a call and its input as JSON. In a browser it stands in a
// worker, on a phone in a native module. Keys never come through this door.

export type CoreDoor = {
  /** The key of the records is found or made on the other side. Answers with the id of the device. */
  open: (input: string, keep: 'trusted' | 'session') => Promise<string>;
  /** Fails with an error whose message is a code. */
  call: (name: string, input: string) => Promise<string>;
  close: () => Promise<void>;
  erase: () => Promise<void>;
};

const CODES = new Set<string>(PROTECTED_ERRORS);
const failure = (error: unknown): ProtectedError => {
  const code = error instanceof Error ? error.message : '';
  return new ProtectedError(CODES.has(code) ? (code as ProtectedErrorCode) : 'internal');
};

/** Bytes travel as `{ "$b": base64url }`. */
const toText = (input: unknown): string =>
  JSON.stringify(input, (_, value: unknown) =>
    value instanceof Uint8Array ? { $b: toBase64Url(value) } : value,
  );
const fromText = (text: string): unknown =>
  JSON.parse(text, (_, value: unknown) => {
    if (typeof value !== 'object' || value === null || !('$b' in value)) return value;
    const bytes = typeof value.$b === 'string' ? fromBase64Url(value.$b) : null;
    if (bytes === null) throw new ProtectedError('internal');
    return bytes;
  });

/** Texts come as they were written, in a string of their own: nothing in them is read as our form. */
type OpenedAsText = Omit<Opened, 'item'> & {
  item: Exclude<Opened['item'], { type: 'text' }> | { type: 'text'; content: string };
};

function readable(item: OpenedAsText['item']): Opened['item'] {
  if (item.type !== 'text') return item;
  const content = JSON.parse(item.content) as ProtectedContent;
  return { ...item, content } as Opened['item'];
}

/** A core whose calls go through `connect`. Each opening gets a door of its own. */
export function openBy(connect: () => CoreDoor): OpenCore {
  return async ({ account, deviceClass, keep, records, log }) => {
    const door = connect();
    let device: Uuid;
    try {
      device = await door.open(toText({ account, deviceClass, records, log }), keep);
    } catch (error) {
      throw failure(error);
    }

    const ask = async <T>(name: string, input: object = {}): Promise<T> => {
      try {
        const { self, ...answer } = fromText(await door.call(name, toText(input))) as {
          self: Uuid;
        };
        device = self;
        return answer as T;
      } catch (error) {
        throw error instanceof ProtectedError ? error : failure(error);
      }
    };
    const end = (work: () => Promise<void>) =>
      work().catch((error: unknown) => {
        throw failure(error);
      });
    const value = async <T>(name: string, input: object = {}): Promise<T> =>
      (await ask<{ value: T }>(name, input)).value;

    const piecesOf = (stream: number) => ({
      piece: (piece: Uint8Array) => value<Uint8Array>('files.piece', { stream, piece }),
      // Nobody waits for it, and a file that is gone already is no failure.
      cancel: () => void ask('files.cancel', { stream }).catch(() => undefined),
    });

    const core: ProtectedCore = {
      isFake: false,
      get device() {
        return { account, device, deviceClass };
      },
      begin: (now) => ask('begin', { now }),
      close: () => end(() => door.close()),
      erase: () => end(() => door.erase()),
      lists: {
        first: (now) => ask('lists.first', { now }),
        reset: (now) => ask('lists.reset', { now }),
        remove: (of, now) => ask('lists.remove', { device: of, now }),
        replace: (now) => ask('lists.replace', { now }),
        accepted: (entry) => ask('lists.accepted', { entry }),
        release: (entry) => ask('lists.release', { entry }),
        learn: (input) => ask('lists.learn', input),
        contact: (of, now) => value('lists.contact', { account: of, now }),
        own: (now) => value('lists.own', { now }),
        ownFrom: (after) => value('lists.ownFrom', { after }),
      },
      link: {
        show: (now, list = null) => ask('link.show', { now, list }),
        read: (text, offer, now) => value('link.read', { text, offer, now }),
        approve: (request, now) => ask('link.approve', { request, now }),
        finish: ({ entries, answer, join }, now) =>
          ask('link.finish', { entries, answer, join: { ...join, now } }),
      },
      packages: {
        make: (count, withLastResort, now) => ask('packages.make', { count, withLastResort, now }),
      },
      chats: {
        load: (chat, kept, now) => value('chats.load', { chat, records: kept, now }),
        unload: async (chat) => {
          await ask('chats.unload', { chat });
        },
        status: (chat, now, room = null) => value('chats.status', { chat, now, room }),
        start: (input) => ask('chats.start', input),
        started: (chat, attempt, now) => ask('chats.started', { chat, attempt, now }),
        join: (input) => ask('chats.join', input),
        acceptRequest: (chat, now) => ask('chats.acceptRequest', { chat, now }),
        change: (input) => ask('chats.change', input),
        absent: (chat, devices, now, stopped) =>
          ask('chats.absent', { chat, devices, stopped, now }),
        dropped: (chat, attempt) => ask('chats.dropped', { chat, attempt }),
        seal: (input) => ask('chats.seal', { ...input, content: JSON.stringify(input.content) }),
        unsent: (chat, message) => ask('chats.unsent', { chat, message }),
        open: (envelope, now) => opened(envelope, now),
        openPage: (envelopes, now) => openedPage(envelopes, now),
        skip: (chat, toPlace, lostChange, now) =>
          ask('chats.skip', { chat, toPlace, lostChange, now }),
        follows: (chat, previous, now) => ask('chats.follows', { chat, previous, now }),
        askAgain: (chat, now, asItIs = null) => ask('chats.askAgain', { chat, now, asItIs }),
        forget: (chat) => ask('chats.forget', { chat }),
      },
      numbers: {
        make: (of, now) => value('numbers.make', { account: of, now }),
        scan: (of, code, now) => ask('numbers.scan', { account: of, code, now }),
        confirm: (of, code, now) => ask('numbers.confirm', { account: of, code, now }),
      },
      files: {
        async seal(plainBytes) {
          const { stream, sealedBytes } = await value<{ stream: number; sealedBytes: number }>(
            'files.seal',
            { plainBytes },
          );
          return {
            sealedBytes,
            ...piecesOf(stream),
            finish: async () => ({ handle: await value<Uint8Array>('files.sealed', { stream }) }),
          };
        },
        async open(handle) {
          const { stream, plainBytes } = await value<{ stream: number; plainBytes: number }>(
            'files.open',
            { handle },
          );
          return {
            plainBytes,
            ...piecesOf(stream),
            finish: async () => {
              await ask('files.opened', { stream });
            },
          };
        },
      },
      recovery: {
        state: (now) => value('recovery.state', { now }),
        create: (secret, now) => ask('recovery.create', { secret, now }),
        check: (secret, sealed) => ask('recovery.check', { secret, sealed }),
        // As one text each way, so that nothing in the lines is read as a form of ours.
        add: (lines, number, now) =>
          ask('recovery.add', { lines: JSON.stringify(lines), number, now }),
        restore: (secret, given, now) => ask('recovery.restore', { secret, ...given, now }),
        async read(bytes) {
          const { lines, ...moved } = await ask<Moved & { lines: string }>('recovery.read', {
            bytes,
          });
          return { ...moved, lines: JSON.parse(lines) as ArchiveLine[] };
        },
        done: () => ask('recovery.done'),
        remove: (now) => ask('recovery.remove', { now }),
      },
      log: {
        lookup: (name, proof, now) => ask('log.lookup', { name, proof, now }),
        own: (name, proof, now) => ask('log.own', { name, proof, now }),
        unsettled: () => value('log.unsettled'),
        checked: (name) => value('log.checked', { name }),
        settle: (given) => ask('log.settle', { given }),
        newest: () => value('log.newest'),
      },
      sealRecord: (kept) => value('sealRecord', { records: kept }),
      openRecord: (kept) => value('openRecord', { records: kept }),
      proveDevice: (input) => ask('proveDevice', input),
    };
    return core;

    async function opened(envelope: Envelope, now: number): Promise<Opened> {
      const { item, ...rest } = await ask<OpenedAsText>('chats.open', { envelope, now });
      return { ...rest, item: readable(item) };
    }
    async function openedPage(envelopes: readonly Envelope[], now: number): Promise<OpenedPage> {
      type AsText = Omit<OpenedPage, 'items'> & { items: OpenedAsText['item'][] };
      const { items, ...rest } = await ask<AsText>('chats.openPage', { envelopes, now });
      return { ...rest, items: items.map(readable) };
    }
  };
}
