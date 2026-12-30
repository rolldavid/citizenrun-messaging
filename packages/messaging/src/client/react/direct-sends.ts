import { useMutation, useMutationState, useQueryClient } from '@tanstack/react-query';
import type { MutationCache, QueryClient } from '@tanstack/react-query';
import { useCallback, useMemo } from 'react';
import type { MessageInput } from '../../schemas/messages.ts';
import type { LocalSend, LocalSendState } from '../unsent.ts';
import type { ChatTypes, ChatsHost } from './host.ts';

// A message between two people is drawn from its mutation until it was stored: nothing of it enters
// what was read before that. Its text lives in the mutation's variables alone, and reaches no log and no
// error report.

const SEND_KEY = 'directSend';
const START_KEY = 'directStart';
const RETRY_AFTER_MS = [1_000, 2_000, 4_000] as const;

type AnyMutation = ReturnType<MutationCache['getAll']>[number];

/** Who carries a message between two people, and what is done with the answer. */
export type DirectHost<Shared, Message, Started> = {
  /** Into a conversation that is there. */
  send: (conversationId: string, input: MessageInput) => Promise<Message>;
  /** The first one to a person, which begins the conversation. */
  start: (recipientId: string, input: MessageInput) => Promise<Started>;
  /** It is stored: the application puts it where it keeps the conversation. */
  onSent: (client: QueryClient, conversationId: string, message: Message) => void;
  onStarted: (client: QueryClient, answer: Started, send: LocalSend<Shared>) => void;
};

export type DirectSends<Shared> = {
  send: (send: LocalSend<Shared>) => void;
  /** The same message once more, under the same id: whoever has it already answers with it. */
  retry: (messageId: string) => void;
  discard: (messageId: string) => void;
};

export function createDirectSends<T extends ChatTypes, Message, Started>(
  host: Pick<ChatsHost<T>, 'errors' | 'session' | 'app' | 'files' | 'drafts'> & {
    direct: DirectHost<T['shared'], Message, Started>;
  },
) {
  type Send = LocalSend<T['shared']>;
  type State = LocalSendState<T['shared'], T['code']>;
  const { errors, session, files, direct } = host;
  const { refusalOf } = errors;

  /** Three more tries after a lost connection, a failing server or a limit; none while offline. */
  function directSendRetry(failures: number, error: unknown): boolean {
    if (errors.isSessionOver(error)) return false;
    if (!host.app.isOnline()) return false;
    if (failures >= RETRY_AFTER_MS.length) return false;
    const status = refusalOf(error)?.wireStatus ?? null;
    return status === null || status >= 500 || status === 429;
  }

  /** As long as a limit asks for, else 1, 2 and 4 seconds; `failures` before this one. */
  function directSendWait(failures: number, error: unknown): number {
    const refusal = refusalOf(error);
    if (refusal?.wireStatus === 429 && refusal.retryAfterSeconds !== null) {
      return refusal.retryAfterSeconds * 1_000;
    }
    return RETRY_AFTER_MS[failures] ?? RETRY_AFTER_MS[2];
  }

  function sendOf(mutation: AnyMutation): Send {
    // Only the hooks below make mutations of these keys.
    return mutation.state.variables as Send;
  }

  function failedSends(client: QueryClient, key: string, messageId: string): AnyMutation[] {
    return client.getMutationCache().findAll({
      mutationKey: [key],
      status: 'error',
      predicate: (mutation) => sendOf(mutation).input.id === messageId,
    });
  }

  // The session each one was sent in. A try waits, and what one person wrote is never sent in the session
  // of the next.
  const sentIn = new WeakMap<Send, () => boolean>();

  function useSends<Answer>(
    key: string,
    ask: (send: Send) => Promise<Answer>,
    stored: (client: QueryClient, answer: Answer, send: Send) => void,
  ): DirectSends<T['shared']> {
    const client = useQueryClient();
    const { mutate } = useMutation<Answer, unknown, Send>({
      mutationKey: [key],
      mutationFn: (send) =>
        sentIn.get(send)?.() === false ? Promise.reject(errors.sessionOver()) : ask(send),
      retry: directSendRetry,
      retryDelay: directSendWait,
      // Without a network it fails at once.
      networkMode: 'always',
      // One that failed stays until it is sent again or dropped.
      gcTime: Infinity,
      // Here and not where it is called: it is stored too when its screen has gone.
      onSuccess: (answer, send) => {
        files.noteSent(send.input.id);
        stored(client, answer, send);
      },
      onError: (error, { input }) => {
        // It went with its session, and what it held goes too.
        if (errors.isSessionOver(error)) files.release(input.id);
      },
    });
    const send = useCallback(
      (next: Send) => {
        sentIn.set(next, session.hold());
        mutate(next);
      },
      [mutate],
    );
    const retry = useCallback(
      (messageId: string) => {
        const failed = failedSends(client, key, messageId);
        const [first] = failed;
        if (first === undefined) return;
        for (const mutation of failed) client.getMutationCache().remove(mutation);
        send(sendOf(first));
      },
      [client, key, send],
    );
    const discard = useCallback(
      (messageId: string) => {
        for (const mutation of failedSends(client, key, messageId)) {
          client.getMutationCache().remove(mutation);
        }
        files.release(messageId);
      },
      [client, key],
    );
    return useMemo(() => ({ send, retry, discard }), [send, retry, discard]);
  }

  /** Into one conversation. */
  function useDirectSends(conversationId: string): DirectSends<T['shared']> {
    return useSends<Message>(
      SEND_KEY,
      (send) => direct.send(send.conversationId ?? conversationId, send.input),
      (client, message, send) => {
        const id = send.conversationId ?? conversationId;
        direct.onSent(client, id, message);
        host.drafts.remove(id);
      },
    );
  }

  /** The first message to somebody. The recipient goes with it, so that a retry reaches the same person. */
  function useFirstSends(): DirectSends<T['shared']> {
    return useSends<Started>(
      START_KEY,
      (send) =>
        send.recipientId === null
          ? Promise.reject(new Error('A first message needs a recipient'))
          : direct.start(send.recipientId, send.input),
      direct.onStarted,
    );
  }

  /** What is on its way to a person or did not get there, in the order it was written. */
  function useDirectSendsOf(of: {
    conversationId: string | null;
    recipientId: string | null;
  }): readonly State[] {
    const { conversationId, recipientId } = of;
    const states = useMutationState<State | null>({
      filters: {
        predicate: (mutation) => {
          const name = mutation.options.mutationKey?.[0];
          if (name !== SEND_KEY && name !== START_KEY) return false;
          const send = sendOf(mutation);
          return (
            (conversationId !== null && send.conversationId === conversationId) ||
            (recipientId !== null && send.recipientId === recipientId)
          );
        },
      },
      select: (mutation) => {
        const { status, error, submittedAt } = mutation.state;
        if (status !== 'pending' && status !== 'error') return null;
        return {
          variables: sendOf(mutation),
          status,
          errorCode: status === 'error' ? (refusalOf(error)?.code ?? null) : null,
          submittedAt,
        };
      },
    });
    return useMemo(
      () =>
        states
          .filter((state): state is State => state !== null)
          // The id is made as the message is written, and sorts by that time.
          .sort((a, b) => (a.variables.input.id < b.variables.input.id ? -1 : 1)),
      [states],
    );
  }

  return { directSendRetry, directSendWait, useDirectSends, useFirstSends, useDirectSendsOf };
}
