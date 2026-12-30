import { useCallback, useEffect, useRef } from 'react';
import type { SessionMark } from '../host.ts';
import type { ChatTypes, ChatsHost } from './host.ts';

/** An unsent text is written this long after typing stops. */
export const DRAFT_WRITE_DELAY_MS = 500;

export type Drafts = ReturnType<typeof createDrafts>;

export function createDrafts({
  drafts,
  session,
}: Pick<ChatsHost<ChatTypes>, 'drafts'> & { session: Pick<SessionMark, 'hold'> }) {
  // What is typed and not written yet, by chat, with the session it was typed in: it is never kept for the
  // next person.
  const waiting = new Map<string, { text: string; isSameSession: () => boolean }>();

  /** Nothing typed in this chat is kept: it was sent, or the person is not in the chat any more. */
  function drop(chatId: string): void {
    waiting.delete(chatId);
    drafts.remove(chatId);
  }

  /** Keeps what is typed in a chat and not sent: half a second after the last key, and as it closes. */
  function useDraftWriter(chatId: string): {
    onDraftChange: (text: string) => void;
    /** What is typed and not sent, also what is not written yet. A bar asks for it as it is drawn. */
    readDraft: () => string;
  } {
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
    const write = useCallback(() => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
      const typed = waiting.get(chatId);
      waiting.delete(chatId);
      if (typed?.isSameSession() === true) drafts.write(chatId, typed.text);
    }, [chatId]);
    useEffect(() => write, [write]);

    const onDraftChange = useCallback(
      (text: string) => {
        waiting.set(chatId, { text, isSameSession: session.hold() });
        if (timer.current !== null) clearTimeout(timer.current);
        timer.current = setTimeout(write, DRAFT_WRITE_DELAY_MS);
      },
      [chatId, write],
    );
    const read = useCallback((): string => {
      const now = waiting.get(chatId);
      return now?.isSameSession() === true ? now.text : drafts.read(chatId);
    }, [chatId]);
    return { onDraftChange, readDraft: read };
  }

  return { drop, useDraftWriter };
}
