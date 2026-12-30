import { Buffer } from 'node:buffer';
import { list, long, Reader, u64, u8 } from './bytes.ts';
import { LogError } from './error.ts';
import type { NameSecret } from './keys.ts';

// What went into each epoch, kept outside the database. It is how a database that was set back is
// noticed, and how it comes forward again to the very same states: the tree follows from its entries
// alone. Nobody reads it without the secret of the names.

/**
 * A store outside the database whose objects are written once. The log takes none away: whoever makes
 * the backups of its database knows which pages they no longer need. A page may go when every backup
 * that is still kept has its epoch, and the newest one never.
 */
export type LogStore = {
  /** Writes unless the key is there. `exists` must be certain, not a guess. */
  put(key: string, content: Uint8Array): Promise<'stored' | 'exists'>;
  /** Null when it is not there. Every other failure throws. */
  get(key: string): Promise<Uint8Array | null>;
  /** The first key in the order of the alphabet, or null. */
  first(): Promise<string | null>;
};

export type Entry = { name: Buffer; value: Buffer };
export type JournalPage = {
  epoch: number;
  root: Buffer;
  time: number;
  signer: Buffer;
  signature: Buffer;
  entries: readonly Entry[];
};

const VERSION = 1;
const HIGHEST = 999_999_999_999;

/** Counts down, so that the newest epoch comes first in a store that lists from A to Z. */
export const journalKey = (epoch: number): string =>
  `epoch-${String(HIGHEST - epoch).padStart(12, '0')}`;

export function epochOfKey(key: string): number {
  const digits = /^epoch-(\d{12})$/.exec(key)?.[1];
  if (digits === undefined) {
    throw new LogError('damaged');
  }
  return HIGHEST - Number(digits);
}

const about = (vrf: Uint8Array, epoch: number): Buffer =>
  Buffer.concat([Buffer.from('log journal', 'latin1'), u8(VERSION), vrf, u64(epoch)]);

export function sealPage(secret: NameSecret, vrf: Uint8Array, page: JournalPage): Buffer {
  const content = Buffer.concat([
    page.root,
    u64(page.time),
    page.signer,
    long(page.signature),
    list(page.entries.map(({ name, value }) => Buffer.concat([long(name), long(value)]))),
  ]);
  return Buffer.concat([u8(VERSION), secret.seal(content, about(vrf, page.epoch))]);
}

export function openPage(
  secret: NameSecret,
  vrf: Uint8Array,
  epoch: number,
  sealed: Uint8Array,
): JournalPage {
  if (sealed[0] !== VERSION) {
    throw new LogError('damaged');
  }
  const reader = new Reader(secret.open(sealed.subarray(1), about(vrf, epoch)));
  const page = {
    epoch,
    root: reader.take(32),
    time: reader.u64(),
    signer: reader.take(48),
    signature: reader.long(),
    entries: reader.list(() => ({ name: reader.long(), value: reader.long() })),
  };
  reader.end();
  return page;
}
