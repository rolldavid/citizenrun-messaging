import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../types.ts';
import type {
  ChangeBody,
  CopyBody,
  CopyKeyAnswer,
  CopyKeys,
  CopyPieceAnswer,
  DeviceRef,
  DevicePackage,
  Invitation,
  InvitationBody,
  LogProof,
  LogProofAnswer,
  PreparedChange,
  ProtectedRoute,
  ProtectedRoutes,
  QueueAnswer,
  TextBody,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { isCount, isFetched, isList, isPeople, isQueue, isRaw, nameIn } from './answers.ts';
import { fromBase64Url, toBase64Url } from './bytes.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, SIGNED_OUT, ServerFault, TOO_OLD, WAIT_AFTER_RETURN } from './post.ts';
import type {
  Arrived,
  ChatNews,
  OutgoingText,
  PersonOfChat,
  PersonsLists,
  Post,
  PostErrorCode,
  StoredCopy,
  StoredKey,
  StoredPiece,
} from './post.ts';

/** One request as the application sends it, with the session of the person. */
export type PostRequest = {
  method: 'GET' | 'POST';
  /** Without the version prefix. */
  path: string;
  query: Readonly<Record<string, string>>;
  body: unknown;
  /** Past so many bytes of the answer's body the application stops reading: `AnswerTooLarge`. */
  mostBytes: number;
};
/** Thrown by the application when an answer weighs more than it may. */
export class AnswerTooLarge extends Error {
  override readonly name = 'AnswerTooLarge';
}
/** The server answered, and the answer was no. Every other failure counts as no answer. */
export class ServerRefusal extends Error {
  override readonly name = 'ServerRefusal';
  readonly status: number;
  readonly code: string;
  readonly afterSeconds: number | null;
  constructor(status: number, code: string, afterSeconds: number | null = null) {
    super(code);
    this.status = status;
    this.code = code;
    this.afterSeconds = afterSeconds;
  }
}
export type HttpPostHost = {
  /** The answer's body, read as JSON. */
  request: (request: PostRequest) => Promise<unknown>;
  /** The bytes behind an address the server gave, and no more than so many: `AnswerTooLarge`. */
  download: (url: string, mostBytes: number) => Promise<Uint8Array>;
  /** The application's own way to accept a request. */
  accept: (conversation: Uuid | null, chat: Uuid) => Promise<void>;
  /** The application's own way to block somebody, and to take it back. */
  block: (person: Uuid, isBlocked: boolean) => Promise<void>;
  now: () => UnixSeconds;
  /** The same as the engine's. A request that is never answered ends with it. */
  later: (seconds: number, work: () => void) => () => void;
};

type Answer<R extends ProtectedRoute> = ProtectedRoutes[R] extends { answer: infer A } ? A : never;
type Body<R extends ProtectedRoute> = ProtectedRoutes[R] extends { body: infer B } ? B : undefined;

const CODES: Readonly<Record<string, PostErrorCode>> = {
  epoch_over: 'read_first',
  period_over: 'read_first',
  members_changed: 'read_first',
  list_changed: 'read_first',
  // Of the sealed copy: another device was faster, or its key has to be turned first.
  copy_moved: 'read_first',
  copy_missing: 'read_first',
  state_old: 'state_old',
  device_not_active: 'device_gone',
  // In no group of this chat: the queue tells how it left, and another device takes it in.
  device_not_in_chat: 'read_first',
  // The value it signed ran out, or was another one's. The next try gets a new one.
  proof_invalid: 'later',
  // The person signs in once more, and asks for it again.
  recent_sign_in_required: 'refused',
  protected_paused: 'later',
  // An older way of the application was asked. There is no way back to it for these two people.
  chat_protected: 'later',
  // The application is too old for this server. What waits goes from the next one.
  [TOO_OLD]: 'later',
  too_many_changes: 'later',
  [WAIT_AFTER_RETURN]: 'later',
};
export function errorOf(error: unknown, route: string): PostError {
  if (error instanceof PostError) return error;
  if (error instanceof AnswerTooLarge) return new ServerFault(null, route);
  if (!(error instanceof ServerRefusal)) return new PostError('no_answer', null, null, route);
  const { status, code } = error;
  const { namedPauseSeconds } = CLIENT_PACE;
  const afterSeconds =
    error.afterSeconds === null ? null : Math.min(error.afterSeconds, namedPauseSeconds);
  // Of an error of its own a server cannot say what it has stored.
  if (status >= 500 && CODES[code] === undefined) {
    return new ServerFault(afterSeconds, route);
  }
  const known = CODES[code] ?? (status === 429 || status === 401 ? 'later' : 'refused');
  const isOut = status === 401 && known === 'later' && code !== 'proof_invalid';
  const hasReason = known === 'refused' || known === 'later';
  const reason = isOut ? SIGNED_OUT : hasReason ? code : null;
  return new PostError(known, reason, afterSeconds, route, code);
}

/** Bytes of the server. What is no base64url is no answer. */
function bytesOf(text: string): Uint8Array {
  const bytes = fromBase64Url(text);
  if (bytes === null) throw new ServerFault();
  return bytes;
}
/** Reads an answer. What cannot be read is a fault of the server, and no fault of this application. */
function readAs<T>(route: ProtectedRoute, read: () => T): T {
  try {
    return read();
  } catch {
    throw new ServerFault(null, route);
  }
}
function rowsOf(route: ProtectedRoute, value: unknown): readonly unknown[] {
  if (!Array.isArray(value)) throw new ServerFault(null, route);
  return value;
}
/** A piece weighs something of its own, so that not even empty ones come without end. */
const PIECE_BYTES = 64;
const sizeOf = (value: unknown): number => (typeof value === 'string' ? value.length : 0);
/** Requests about everything this device has. */
const BASE = ['/chat-queues', '/chat-devices'];
const secondsOf = (time: string): UnixSeconds => Math.floor(Date.parse(time) / 1_000);
/** A server of before says "closed" of both and nothing else: a suspension ends, so that is what it counts as. */
const stoppedAs = (person: {
  isClosed: boolean;
  isSuspended?: boolean | undefined;
}): PersonOfChat['stopped'] => {
  if (person.isClosed && person.isSuspended === false) return 'closed';
  return person.isClosed || person.isSuspended === true ? 'suspended' : null;
};
/** One that cannot be read says nothing, as none would: the list beside it may be good. */
const proofOf = (proof: LogProofAnswer | null): LogProof | null => {
  if (proof === null) return null;
  try {
    const { type, state, time, signer } = proof;
    const signed = { state: { epoch: state.epoch, root: state.root }, time, signer };
    const isSigned = [state.epoch, time].every(Number.isSafeInteger) && typeof signer === 'string';
    if (!isSigned || !['lookup', 'history'].includes(type)) return null;
    return { type, ...signed, bytes: bytesOf(proof.bytes), signature: bytesOf(proof.signature) };
  } catch {
    return null;
  }
};
const startedOf = (route: ProtectedRoute, queue: unknown): ChatNews => {
  if (!isQueue(queue)) throw new ServerFault(null, route);
  return newsOf(queue);
};
const placeIn = (route: ProtectedRoute, answer: unknown): { place: number } => {
  if (!isRaw(answer) || !isCount(answer['place'])) throw new ServerFault(null, route);
  return { place: answer['place'] };
};
const newsOf = (queue: QueueAnswer): ChatNews => ({
  chat: queue.chat,
  kind: queue.kind,
  conversation: queue.conversationId,
  room: queue.roomId,
  period: queue.period,
  nextPeriod: queue.nextPeriod ?? null,
  head: queue.head,
  invitedAt: queue.invitedAt,
  isRequest: queue.isRequest,
  lists: queue.lists,
  person: queue.person,
  read: queue.read,
  otherRead: queue.otherRead,
  cleared: queue.cleared,
  isCleared: queue.isCleared,
});
const textOf = (text: OutgoingText): TextBody => ({
  message: text.message,
  period: text.period,
  epoch: text.epoch,
  envelope: toBase64Url(text.envelope),
  sendNumber: text.sendNumber,
  lists: text.lists,
  removeHash: text.removeHash,
  files: text.uploads,
});

const copyBodyOf = ({ version, from, keys }: CopyKeys): CopyBody => ({
  ...{ version, from },
  keys: keys.map(({ to, sealed }) => ({ to, sealed: toBase64Url(sealed) })),
});
const withCopy = (copy: CopyKeys | null | undefined): { copy?: CopyBody } =>
  copy == null ? {} : { copy: copyBodyOf(copy) };
const keyOf = ({ version, to, sealed }: CopyKeyAnswer): StoredKey => ({
  ...{ version, to },
  sealed: bytesOf(sealed),
});
const smallPieceOf = ({ number, revision, key, data }: CopyPieceAnswer): StoredPiece[] =>
  data === null ? [] : [{ number, revision, key, bytes: bytesOf(data) }];

/** The way over the routes of `ProtectedRoutes`. */
export function httpPost(given: HttpPostHost, thisDevice: () => DeviceRef): Post {
  let silences = 0;
  let heardAt: UnixSeconds | null = null;
  const isConnected = (): boolean =>
    heardAt !== null && Math.abs(given.now() - heardAt) <= CLIENT_PACE.connectedForSeconds;
  const within = <T>(seconds: number, work: Promise<T>, isOfOne = false): Promise<T> =>
    new Promise((resolve, reject) => {
      const cancel = given.later(seconds, () => {
        silences += 1;
        const isAll = !isOfOne || silences > CLIENT_PACE.silencesInARow;
        reject(isAll ? new PostError('no_answer') : new ServerFault());
      });
      const isHeard = (error: unknown): void => {
        if (error !== null && !(error instanceof ServerRefusal)) return;
        silences = 0;
        heardAt = given.now();
      };
      work
        .then(
          (answer) => {
            isHeard(null);
            resolve(answer);
          },
          (error: unknown) => {
            isHeard(error);
            const isKnown = error instanceof ServerRefusal || error instanceof AnswerTooLarge;
            if (isOfOne && !isKnown && isConnected()) reject(new ServerFault());
            else reject(error instanceof Error ? error : new Error('no answer'));
          },
        )
        .finally(cancel);
    });
  const { answerWithinSeconds, downloadWithinSeconds } = CLIENT_PACE;
  const host: Omit<HttpPostHost, 'later'> = {
    now: given.now,
    // Without the list of the chats, or the device's own, nothing goes on. Any other is about some chats.
    request: (request) =>
      within(answerWithinSeconds, given.request(request), !BASE.includes(request.path)),
    download: (url, most) => within(downloadWithinSeconds, given.download(url, most), true),
    accept: (conversation, chat) => within(answerWithinSeconds, given.accept(conversation, chat)),
    block: (person, isBlocked) => within(answerWithinSeconds, given.block(person, isBlocked)),
  };
  const send = async <R extends ProtectedRoute>(
    route: R,
    input: {
      id?: Uuid;
      query?: Readonly<Record<string, string | number>>;
      body?: Body<R>;
    },
    mostBytes: number = CLIENT_PACE.answerBytes,
  ): Promise<Answer<R>> => {
    const [method, path] = route.split(' ') as ['GET' | 'POST', string];
    const query = Object.entries(input.query ?? {}).map(([name, value]) => [name, String(value)]);
    try {
      return (await host.request({
        method,
        path: path.replace('{id}', input.id ?? ''),
        query: Object.fromEntries(query) as Record<string, string>,
        body: input.body ?? null,
        mostBytes,
      })) as Answer<R>;
    } catch (error) {
      throw errorOf(error, route);
    }
  };
  /** Small trees go with the change, large ones ahead of it. */
  const invite = async (invitation: Invitation | null): Promise<InvitationBody | null> => {
    if (invitation === null) return null;
    const { welcome, devices, tree, roster } = invitation;
    const most = PROTECTED_BYTES_MAX.treePiece * 2;
    const batches: string[][] = [[]];
    let size = 0;
    for (const { bytes } of tree) {
      if (size + bytes.length > most) {
        batches.push([]);
        size = 0;
      }
      size += bytes.length;
      batches.at(-1)?.push(toBase64Url(bytes));
    }
    const pieces = batches.pop() ?? [];
    for (const batch of batches) await send('POST /chat-trees', { body: { pieces: batch } });
    return {
      welcome: toBase64Url(welcome),
      devices: devices.map(({ account, device, secrets }) => ({
        account,
        device,
        secrets: toBase64Url(secrets),
      })),
      tree: tree.map(({ hash }) => hash),
      pieces,
      roster: toBase64Url(roster),
    };
  };
  const changeOf = async (prepared: PreparedChange, lists: number): Promise<ChangeBody> => {
    const { period, epoch, change, removed, sendNumber, isRenewal } = prepared;
    const invitation = await invite(prepared.invitation);
    return {
      period,
      epoch,
      change: toBase64Url(change),
      invitation,
      removed,
      sendNumber,
      lists,
      isRenewal,
    };
  };

  return {
    async chats() {
      const chats: ChatNews[] = [];
      const broken: Uuid[] = [];
      let isWhole = true;
      let hasMoreRequests = false;
      let cursor: string | null = null;
      do {
        const query: Record<string, string> = cursor === null ? {} : { cursor };
        const answer: Answer<'GET /chat-queues'> = await send('GET /chat-queues', { query });
        for (const row of rowsOf('GET /chat-queues', answer.queues)) {
          const chat = nameIn(row, 'chat');
          if (isQueue(row)) chats.push(newsOf(row));
          else if (chat !== null) broken.push(chat);
          else isWhole = false;
        }
        hasMoreRequests ||= answer.moreRequests === true;
        // The same page again would never end.
        const isSame: boolean = answer.nextCursor !== null && answer.nextCursor === cursor;
        if (isSame) isWhole = false;
        cursor = isSame ? null : answer.nextCursor;
      } while (cursor !== null);
      return { chats, broken, isWhole, hasMoreRequests };
    },
    async arrived(wanted) {
      const route = 'POST /chat-queues/envelopes';
      const { largeAnswerBytes } = CLIENT_PACE;
      const { queues, more } = await send(route, { body: { queues: wanted } }, largeAnswerBytes);
      const from = new Map(wanted.map(({ chat, after }) => [chat, after]));
      const broken: Uuid[] = [];
      const chats = rowsOf(route, queues).flatMap((row) => {
        const named = nameIn(row, 'chat');
        if (!isFetched(row, from.get(named ?? '') ?? 0)) {
          if (named !== null) broken.push(named);
          return [];
        }
        const { chat, envelopes, head, ended, lostChange } = row;
        const arrived = envelopes.map((one): Arrived => {
          const { place, period, epoch, kind, message } = one;
          const at = secondsOf(one.createdAt);
          if (kind === 'start') return { type: 'start', place, at, period };
          return one.bytes === null
            ? { type: 'gone', place, at, kind, message }
            : {
                type: 'envelope',
                place,
                at,
                kind,
                period,
                epoch,
                message,
                bytes: bytesOf(one.bytes),
              };
        });
        if (ended > (from.get(chat) ?? ended)) {
          const at = arrived[0]?.at ?? host.now();
          arrived.unshift({ type: 'ended', place: ended, at, lostChange });
        }
        return [{ chat, head, arrived }];
      });
      return { chats, broken, more };
    },
    async fetched(places) {
      await send('POST /chat-queues/fetched', { body: { queues: places } });
    },
    async invitation(chat, place, kind) {
      const route = 'GET /chat-queues/{id}/invitation';
      const { invitationBytes, largeAnswerBytes } = CLIENT_PACE;
      const most = kind === 'group' ? largeAnswerBytes : invitationBytes;
      const answer = await send(route, { id: chat, query: { place } }, most);
      const tree: Uint8Array[] = [];
      const pieces = rowsOf(route, answer.tree) as typeof answer.tree;
      let left = most;
      const takes = (bytes: number): void => {
        left -= bytes;
        if (left < 0) throw new ServerFault(null, route);
      };
      // An application may have read more than it was told. Nothing of that is worked on.
      for (const one of [answer.welcome, answer.secrets, answer.roster]) takes(sizeOf(one));
      for (const { bytes } of pieces) takes(sizeOf(bytes) + PIECE_BYTES);
      for (const { bytes, url } of pieces) {
        if (bytes !== null) tree.push(bytesOf(bytes));
        else if (url !== null) {
          const piece = await host.download(url, left).catch((error: unknown) => {
            throw errorOf(error, route);
          });
          takes(piece.length);
          tree.push(piece);
        }
      }
      const { welcome, secrets, roster } = answer;
      return readAs(route, () => ({
        welcome: bytesOf(welcome),
        secrets: bytesOf(secrets),
        roster: bytesOf(roster),
        tree,
      }));
    },
    async invitationTaken(chat, place) {
      await send('POST /chat-queues/{id}/invitation/taken', { id: chat, body: { place } });
    },
    async accept(chat, conversation) {
      await host.accept(conversation, chat).catch((error: unknown) => {
        throw errorOf(error, 'accept');
      });
    },
    async read(chat, message) {
      await send('POST /chat-queues/{id}/read', { id: chat, body: { message } });
    },
    async clear(chat, place) {
      await send('POST /chat-queues/{id}/cleared', { id: chat, body: { place } });
    },

    async block(person, isBlocked) {
      await host.block(person, isBlocked).catch((error: unknown) => {
        throw errorOf(error, 'block');
      });
    },
    async report(id, person) {
      await send('POST /protected-reports', { body: { id, person } });
    },

    async text(chat, text) {
      const route = 'POST /chat-queues/{id}/texts';
      return placeIn(route, await send(route, { id: chat, body: textOf(text) }));
    },
    async change(chat, prepared, lists) {
      const body = await changeOf(prepared, lists);
      const route = 'POST /chat-queues/{id}/changes';
      return placeIn(route, await send(route, { id: chat, body }));
    },
    async start(chat, { way, prepared, previousPlace, kind, person, room, text }) {
      const start = {
        period: prepared.period,
        epoch: prepared.epoch,
        previousPlace,
        invitation: await invite(prepared.invitation),
        text: text === null ? null : textOf(text),
      };
      return startedOf(
        way === 'start' ? 'POST /protected-chats' : 'POST /chat-queues/{id}/periods',
        way === 'start'
          ? await send('POST /protected-chats', { body: { chat, kind, person, room, start } })
          : await send('POST /chat-queues/{id}/periods', { id: chat, body: start }),
      );
    },
    isStored: async (message) => (await send('GET /messages/{id}/state', { id: message })).stored,
    async remove(chat, message, token) {
      const body = { message, token: toBase64Url(token) };
      await send('POST /chat-queues/{id}/removals', { id: chat, body });
    },

    async people(chat, since) {
      const query: Record<string, number> = since === 0 ? {} : { known: since };
      const route = 'GET /chat-queues/{id}/people';
      const answer = await send(route, { id: chat, query });
      if (answer === null) return null;
      if (!isPeople(answer)) throw new ServerFault(null, route);
      const people = answer.people.flatMap(
        ({ account, role, identity, listNumber: number, devices, absent, ...person }) =>
          role === 'invited'
            ? []
            : [{ account, identity, number, devices, absent, stopped: stoppedAs(person) }],
      );
      return { lists: answer.lists, people };
    },
    async lists(known, { proofs, handles } = { proofs: false, handles: false }) {
      const people = known.map(({ account, identity, number }) => ({
        account,
        identity,
        known: number,
      }));
      const route = 'POST /chat-identities';
      const answer = await send(route, {
        body: { people, handles, ...(proofs && { proofs }) },
      });
      const lists: PersonsLists[] = [];
      const broken: Uuid[] = [];
      for (const row of rowsOf(route, answer.lists)) {
        try {
          if (!isList(row)) throw new ServerFault(null, route);
          const { account, entries, proof, handleProof, provenHandle } = row;
          const isNamed = typeof provenHandle === 'string';
          lists.push({
            account,
            entries: entries.map(bytesOf),
            proof: proofOf(proof),
            handle: isNamed ? { handle: provenHandle, proof: proofOf(handleProof) } : null,
          });
        } catch {
          const account = nameIn(row, 'account');
          if (account !== null) broken.push(account);
        }
      }
      return { lists, broken };
    },
    async packages(chat, devices, request) {
      const { packages } = await send('POST /chat-packages', {
        body: {
          chat,
          devices: devices.map(({ account, device }: DeviceRef) => ({ account, device })),
          request,
        },
      });
      return rowsOf('POST /chat-packages', packages).map((one): DevicePackage => {
        const account = nameIn(one, 'account');
        const device = nameIn(one, 'device');
        const bytes = isRaw(one) ? one['package'] : null;
        if (account === null || device === null || typeof bytes !== 'string') {
          throw new ServerFault(null, 'POST /chat-packages');
        }
        return { account, device, package: bytesOf(bytes) };
      });
    },

    async ownInLog({ account, handle }) {
      const route = 'GET /chat-log/own';
      const query = { ...(account !== null && { account }), ...(handle !== null && { handle }) };
      const answer = await send(route, { query });
      const proof = proofOf(answer.account);
      if (proof === null) throw new ServerFault(null, route);
      return { account: proof, handle: proofOf(answer.handle) };
    },
    async logState(epoch) {
      const route = 'GET /chat-log/state';
      const answer = await send(route, { query: epoch === null ? {} : { epoch } });
      const proof = proofOf({ ...answer, type: 'lookup', bytes: '' });
      if (proof === null) throw new ServerFault(null, route);
      const { state, time, signer, signature } = proof;
      return { state, time, signer, signature };
    },

    async ownDevices() {
      const answer = await send('GET /chat-devices', {}).catch((error: unknown) => {
        // Nobody of this account has a list yet.
        if (error instanceof PostError && error.reason === 'not_found') return null;
        throw error;
      });
      if (answer === null) {
        return {
          entries: [],
          proof: null,
          packagesLeft: 0,
          isTied: false,
          hasReader: false,
          hasPasskey: false,
          lastSeen: [],
        };
      }
      const { entries, proof, packagesLeft, devices } = answer;
      const isTied = devices.some(({ isThis }) => isThis);
      const lastSeen = devices.map(({ device, lastSeenOn: on }) => ({ device, on }));
      return {
        entries: entries.map(bytesOf),
        proof: proofOf(proof),
        packagesLeft,
        isTied,
        hasReader: devices.some(({ deviceClass: is }) => is === 'ios' || is === 'android'),
        hasPasskey: answer.hasRecoveryKey ?? null,
        lastSeen,
      };
    },
    async entry(entry, expected, { copy, passkey } = {}) {
      const body = {
        ...{ entry: toBase64Url(entry), expected, device: null },
        ...withCopy(copy),
        ...(passkey == null
          ? {}
          : {
              passkey: {
                credential: passkey.credential,
                sealed: toBase64Url(passkey.sealed),
              },
            }),
      };
      await send('POST /chat-devices/entries', { body });
    },
    async copies() {
      const route = 'GET /chat-copy';
      const { signingKeys, copies } = await send(route, {}, CLIENT_PACE.copyAnswerBytes);
      return readAs(route, () => ({
        // One that has a day on which it goes belongs to a passkey that was taken off.
        signingKeys: signingKeys
          .filter(({ until }) => until === null)
          .map(({ id, sealed }) => ({ id, sealed: bytesOf(sealed) })),
        copies: copies.map((one): StoredCopy => ({
          copy: one.copy,
          version: one.version,
          isDue: one.isDue,
          highest: one.highest,
          keys: one.keys.map(keyOf),
          moreKeys: one.moreKeys,
          // Where none counts now, the server still gives the kept ones of before, and no key of now names them.
          ...(one.asideUntil === null && one.revisions.front === null
            ? { fronts: [], moreFronts: false }
            : { fronts: one.fronts.flatMap(smallPieceOf), moreFronts: one.moreFronts }),
          isAside: one.asideUntil !== null,
          entries: one.entries?.map(bytesOf) ?? null,
        })),
      }));
    },
    async copyKeys(copy, before) {
      const route = 'GET /chat-copy/keys';
      const answer = await send(route, { query: { copy, before } }, CLIENT_PACE.copyAnswerBytes);
      return readAs(route, () => ({ keys: answer.keys.map(keyOf), more: answer.more }));
    },
    async copyFronts(copy, before) {
      const route = 'GET /chat-copy/fronts';
      const answer = await send(route, { query: { copy, before } }, CLIENT_PACE.copyAnswerBytes);
      return readAs(route, () => ({
        fronts: answer.fronts.flatMap(smallPieceOf),
        more: answer.more,
      }));
    },
    async copyPieces(copy, before, limit) {
      const route = 'GET /chat-copy/pieces';
      const query = { copy, before, limit };
      const answer = await send(route, { query }, CLIENT_PACE.copyAnswerBytes);
      const pieces: StoredPiece[] = [];
      for (const one of rowsOf(route, answer.pieces) as typeof answer.pieces) {
        if (one.url === null) pieces.push(...readAs(route, () => smallPieceOf(one)));
        else {
          const { number, revision, key, url } = one;
          const bytes = await host
            .download(url, PROTECTED_LIMITS.archivePieceBytes * 2)
            .catch((error: unknown) => {
              throw errorOf(error, route);
            });
          pieces.push({ number, revision, key, bytes });
        }
      }
      return { pieces, more: answer.more };
    },
    async turnCopy(keys) {
      await send('POST /chat-copy', { body: copyBodyOf(keys) });
    },
    async writeCopy(pieces) {
      const body = {
        pieces: pieces.map(({ number, revision, key, bytes }) => ({
          ...{ number, revision, key },
          data: toBase64Url(bytes),
        })),
      };
      await send('POST /chat-copy/pieces', { body });
    },
    async reset(entry) {
      await send('POST /chat-devices/reset', { body: { entry: toBase64Url(entry) } });
    },
    async tie(prove) {
      const { value, session } = await send('POST /chat-devices/proofs', { body: null });
      const { account, device } = thisDevice();
      const { signature } = await prove({ value: bytesOf(value), account, session });
      const body = { device, value, signature: toBase64Url(signature) };
      await send('POST /chat-devices/proofs/answer', { body });
    },
    async offer(request, offer) {
      await send('POST /chat-devices/pairings', { body: { request, offer: toBase64Url(offer) } });
    },
    async pairing(request) {
      try {
        const found = await send('GET /chat-devices/pairings/{id}', { id: request });
        const { offer, entries, answer, place } = found;
        return {
          offer: bytesOf(offer),
          entries: entries.map(bytesOf),
          answer: answer === null ? null : bytesOf(answer),
          place,
        };
      } catch (error) {
        if (error instanceof PostError && error.reason === 'not_found') return null;
        throw error;
      }
    },
    async letIn(request, { entry, expected, answer, ownChange, lists, copy }) {
      await send('POST /chat-devices/pairings/{id}', {
        id: request,
        body: {
          entry: toBase64Url(entry),
          expected,
          answer: toBase64Url(answer),
          ownChange: await changeOf(ownChange, lists),
          ...withCopy(copy),
        },
      });
    },
    async givePackages(packages) {
      await send('POST /chat-devices/packages', {
        body: {
          packages: packages.map((one) => ({ ...one, package: toBase64Url(one.package) })),
        },
      });
    },
  };
}
