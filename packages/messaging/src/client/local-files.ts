import type { SessionMark } from './host.ts';
import type { LocalAttachment } from './unsent.ts';

// What the device still holds of the photos, videos and files that were sent from it, by the key or the
// id of their message. A message that was stored goes on being drawn from here, so that nothing is
// loaded and nothing moves while the server looks at it. All of it goes with the session.

/** So many sent ones are kept at most; the oldest goes first. */
const SENT_MOST = 6;

type Kept = {
  local: LocalAttachment;
  /** Everything that choosing and preparing made. */
  files: readonly { previewUri: string }[];
  isSent: boolean;
};

export type LocalFiles = {
  keep: (key: string, local: LocalAttachment, files: Kept['files']) => void;
  of: (key: string | null) => LocalAttachment | null;
  /** Frees what was kept for a message. Safe to call twice. */
  release: (key: string) => void;
  /** The message is stored: its file stays for this visit, until enough others were sent after it. */
  noteSent: (key: string) => void;
};

/** One for the whole application. `release` frees what choosing and preparing made. */
export function createLocalFiles(host: {
  release: (files: Kept['files']) => void;
  session: Pick<SessionMark, 'onEnd'>;
}): LocalFiles {
  const kept = new Map<string, Kept>();

  function keep(key: string, local: LocalAttachment, files: Kept['files']): void {
    kept.set(key, { local, files, isSent: false });
  }

  function of(key: string | null): LocalAttachment | null {
    return key === null ? null : (kept.get(key)?.local ?? null);
  }

  function release(key: string): void {
    const held = kept.get(key);
    if (held === undefined) return;
    kept.delete(key);
    host.release(held.files);
  }

  function noteSent(key: string): void {
    const held = kept.get(key);
    if (held === undefined) return;
    kept.delete(key);
    kept.set(key, { ...held, isSent: true });
    const sent = [...kept].filter(([, { isSent }]) => isSent).map(([each]) => each);
    for (const old of sent.slice(0, Math.max(0, sent.length - SENT_MOST))) release(old);
  }

  host.session.onEnd(() => {
    for (const key of [...kept.keys()]) release(key);
  });

  return { keep, of, release, noteSent };
}
