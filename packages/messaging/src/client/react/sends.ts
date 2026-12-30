import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { MutationCache, QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import { isGone, withSent } from '../room-window.ts';
import type { RoomWindow } from '../room-window.ts';
import type { RoomMessage } from '../shapes.ts';
import { busyFor } from '../turns.ts';
import type { RoomSend, RoomSendState } from '../unsent.ts';
import type { ChatTypes, ChatsHost } from './host.ts';
import { chatsKeys, roomKeys } from './store.ts';
import type { RoomStore } from './store.ts';

// What one writes into a room is drawn from its mutation until the server has answered. Its text
// lives in the mutation's variables alone, and reaches no log and no error report.

const SEND_KEY = ['roomSend'] as const;
/** A crowded room is asked for about a minute: until then the message is still on its way. */
const BUSY_TRIES = 14;
const RETRY_AFTER_MS = [1_000, 2_000, 4_000] as const;
/** A pause longer than this is told, not waited for. */
const LONGEST_WAIT_MS = 10_000;

/** The refusals that a wait does not change: a room at rest, and one with a pause between messages. */
const FINAL: readonly string[] = ['room_paused', 'slow_mode', 'daily_limit_reached'];

type AnyMutation = ReturnType<MutationCache['getAll']>[number];

export type RoomSends<Person, Shared> = {
  send: (send: RoomSend<Person, Shared>) => void;
  /** The same message once more, as the membership is now. */
  retry: (sendKey: string, epoch: number) => void;
  discard: (sendKey: string) => void;
};

export type Sends<T extends ChatTypes> = ReturnType<typeof createSends<T>>;

export function createSends<T extends ChatTypes>(
  host: Pick<ChatsHost<T>, 'requests' | 'errors' | 'session' | 'app' | 'files'>,
  { changeRoom, changeWindow }: Pick<RoomStore<T>, 'changeRoom' | 'changeWindow'>,
) {
  const { requests, errors, session, files } = host;
  const { refusalOf } = errors;

  function waitOf(failures: number, error: unknown): number {
    const named = refusalOf(error)?.retryAfterSeconds ?? null;
    return named === null
      ? (RETRY_AFTER_MS[failures] ?? RETRY_AFTER_MS[2])
      : Math.max(1, named) * 1_000;
  }

  /** Three more tries after a lost connection, a busy server or a short limit; none while offline. */
  function roomSendRetry(failures: number, error: unknown): boolean {
    if (errors.isSessionOver(error)) return false;
    if (!host.app.isOnline()) return false;
    const refusal = refusalOf(error);
    if (busyFor(refusal) !== null) return failures < BUSY_TRIES;
    if (failures >= RETRY_AFTER_MS.length) return false;
    if (refusal !== null && FINAL.includes(refusal.code)) return false;
    const status = refusal?.wireStatus ?? null;
    const mayPass = status === null || status >= 500 || status === 429;
    return mayPass && waitOf(failures, error) <= LONGEST_WAIT_MS;
  }

  // The session each message was written in. A try waits, and what one person wrote is never sent in the
  // session of the next.
  const writtenIn = new WeakMap<RoomSend<T['person'], T['shared']>, () => boolean>();

  function sendOf(mutation: AnyMutation): RoomSend<T['person'], T['shared']> {
    // Only useRoomSends makes mutations of this key.
    return mutation.state.variables as RoomSend<T['person'], T['shared']>;
  }

  /** The server knows no such message to answer, for this person. */
  function isReplyRefused(error: unknown): boolean {
    return refusalOf(error)?.fields['replyToId'] !== undefined;
  }

  function failedSends(client: QueryClient, sendKey: string): AnyMutation[] {
    return client.getMutationCache().findAll({
      mutationKey: SEND_KEY,
      status: 'error',
      predicate: (mutation) => sendOf(mutation).input.sendKey === sendKey,
    });
  }

  /** One that failed for want of an answer did arrive: its copy on this device goes. */
  function forgetArrived(
    client: QueryClient,
    messages: readonly RoomMessage<T['person'], T['shared']>[],
  ): void {
    for (const { sendKey } of messages) {
      if (sendKey === null) continue;
      const failed = failedSends(client, sendKey);
      if (failed.length === 0) continue;
      for (const mutation of failed) client.getMutationCache().remove(mutation);
      files.noteSent(sendKey);
    }
  }

  /** The message stands in the room, the sender has read it, and its chat moves up in the inbox. */
  function stored(
    client: QueryClient,
    roomId: string,
    message: RoomMessage<T['person'], T['shared']>,
  ): void {
    changeWindow(client, roomId, (window) => withSent(window, message));
    const { position } = message;
    if (position !== null) {
      changeRoom(client, roomId, (room) => ({
        ...room,
        lastReadPosition: Math.max(room.lastReadPosition, position),
        latestPosition: Math.max(room.latestPosition, position),
      }));
    }
    void client.invalidateQueries({ queryKey: chatsKeys.lists(), refetchType: 'active' });
  }

  /** Sends into one room, one after the other, so that they stand there in the order they were written. */
  function useRoomSends(roomId: string): RoomSends<T['person'], T['shared']> {
    const client = useQueryClient();
    const { mutate } = useMutation<
      RoomMessage<T['person'], T['shared']>,
      unknown,
      RoomSend<T['person'], T['shared']>
    >({
      mutationKey: SEND_KEY,
      mutationFn: (send) =>
        writtenIn.get(send)?.() === false
          ? Promise.reject(errors.sessionOver())
          : requests.send(send.roomId, send.input),
      scope: { id: `room:${roomId}` },
      retry: roomSendRetry,
      retryDelay: waitOf,
      networkMode: 'always',
      // One that failed stays until it is sent again or dropped.
      gcTime: Infinity,
      onSuccess: (message, { roomId: id, input }) => {
        files.noteSent(input.sendKey);
        stored(client, id, message);
      },
      onError: (error, { roomId: id, input }) => {
        if (errors.isSessionOver(error)) {
          // It went with its session, and what it held goes too.
          files.release(input.sendKey);
          return;
        }
        // Whether one may write may have changed.
        void client.invalidateQueries({ queryKey: roomKeys.access(id), refetchType: 'active' });
      },
    });
    const begin = useCallback(
      (send: RoomSend<T['person'], T['shared']>) => {
        writtenIn.set(send, session.hold());
        mutate(send);
      },
      [mutate],
    );
    const drop = useCallback(
      (sendKey: string): RoomSend<T['person'], T['shared']> | null => {
        const failed = failedSends(client, sendKey);
        for (const mutation of failed) client.getMutationCache().remove(mutation);
        const [first] = failed;
        if (first === undefined) return null;
        const send = sendOf(first);
        const { replyTo } = send.local;
        const window = client.getQueryData<RoomWindow<T['person'], T['shared']>>(
          roomKeys.messages(send.roomId),
        );
        const isAnswerGone =
          replyTo !== null &&
          window !== undefined &&
          isGone(window, { id: replyTo.messageId, position: replyTo.position });
        if (!isAnswerGone && !isReplyRefused(first.state.error)) return send;
        const input = { ...send.input };
        delete input.replyToId;
        return { ...send, input, local: { ...send.local, replyTo: null } };
      },
      [client],
    );
    return useMemo(
      () => ({
        send: begin,
        retry: (sendKey, epoch) => {
          const send = drop(sendKey);
          if (send !== null) begin({ ...send, input: { ...send.input, epoch } });
        },
        discard: (sendKey) => {
          drop(sendKey);
          files.release(sendKey);
        },
      }),
      [begin, drop],
    );
  }

  /** What is on its way into a room or did not get there, in the order it was written. */
  function useSendsOf(
    roomId: string,
  ): readonly RoomSendState<T['person'], T['shared'], T['code']>[] {
    const states = useMutationState<RoomSendState<T['person'], T['shared'], T['code']> | null>({
      filters: {
        mutationKey: SEND_KEY,
        predicate: (mutation) => sendOf(mutation).roomId === roomId,
      },
      select: (mutation) => {
        const { status, error } = mutation.state;
        if (status !== 'pending' && status !== 'error') return null;
        return {
          send: sendOf(mutation),
          status,
          errorCode: status === 'error' ? (refusalOf(error)?.code ?? null) : null,
          isReplyRefused: status === 'error' && isReplyRefused(error),
        };
      },
    });
    return useMemo(
      () =>
        states
          .filter(
            (state): state is RoomSendState<T['person'], T['shared'], T['code']> => state !== null,
          )
          // The key is made as the message is written, and sorts by that time.
          .sort((a, b) => (a.send.input.sendKey < b.send.input.sendKey ? -1 : 1)),
      [states],
    );
  }

  return { roomSendRetry, forgetArrived, useRoomSends, useSendsOf };
}
