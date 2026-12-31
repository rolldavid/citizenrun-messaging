import { Buffer } from 'node:buffer';
import type { SignedState } from './keys.ts';
import type { Evidence, WitnessRecord, WitnessSource } from './witness.ts';

// The log of a server as it is read from outside: `GET /chat-log/state` and `GET /chat-log/follow`.

const LIMITS = {
  milliseconds: 30_000,
  /** One answer of `follow` as base64url, with room for a single step that is larger. */
  bytes: 8 * 1024 * 1024,
} as const;

const BASE64URL = /^[A-Za-z0-9_-]*$/;
const base64url = (value: unknown): Buffer => {
  if (typeof value !== 'string' || !BASE64URL.test(value)) {
    throw new Error('not base64url');
  }
  return Buffer.from(value, 'base64url');
};
const whole = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('not a whole number');
  }
  return value;
};
const hex = (value: unknown, bytes: number): string => {
  if (typeof value !== 'string' || !/^[0-9a-f]*$/.test(value) || value.length !== 2 * bytes) {
    throw new Error('not a hash');
  }
  return value;
};
const fields = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) {
    throw new Error('not an object');
  }
  return value as Record<string, unknown>;
};

/** A signed state as JSON, in an answer and in the record of a witness. Throws when it is none. */
export function readState(value: unknown): SignedState {
  const { state, time, signer, signature } = fields(value);
  const { epoch, root } = fields(state);
  return {
    state: { epoch: whole(epoch), root: hex(root, 32) },
    time: whole(time),
    signer: hex(signer, 48),
    signature: base64url(signature),
  };
}
export const writeState = ({ state, time, signer, signature }: SignedState): object => ({
  state: { epoch: state.epoch, root: state.root },
  time,
  signer,
  signature: Buffer.from(signature).toString('base64url'),
});

/** `address` is that of the server's interface, up to `/chat-log`. `ask` is the host's `fetch`. */
export function logAt(address: string, ask: typeof globalThis.fetch): WitnessSource {
  const base = new URL(address.endsWith('/') ? address : `${address}/`);
  const isHere = base.hostname === '127.0.0.1' || base.hostname === 'localhost';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && isHere)) {
    throw new Error('The address must begin with https.');
  }
  const get = async (path: string, query: Record<string, number>): Promise<unknown> => {
    const url = new URL(path, base);
    for (const [name, value] of Object.entries(query)) {
      url.searchParams.set(name, String(value));
    }
    const answer = await ask(url, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(LIMITS.milliseconds),
    });
    if (!answer.ok || answer.body === null) {
      throw new Error(`answered ${answer.status}`);
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of answer.body as AsyncIterable<Uint8Array>) {
      size += part.length;
      if (size > LIMITS.bytes) {
        throw new Error('larger than an answer can be');
      }
      parts.push(part);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
  };
  return {
    state: async (epoch) => readState(await get('chat-log/state', epoch === null ? {} : { epoch })),
    follow: async (from, to) =>
      base64url(fields(await get('chat-log/follow', { from, to }))['proof']),
  };
}

/** The record as the file of a witness holds it. A reader who doubts a result checks it from this. */
export function writeRecord({ since, good, broken }: WitnessRecord): {
  since: number;
  good: object | null;
  broken: { isSameEpoch: boolean; known: object; other: object } | null;
} {
  return {
    since,
    good: good === null ? null : writeState(good),
    broken:
      broken === null
        ? null
        : {
            isSameEpoch: broken.isSameEpoch,
            known: writeState(broken.known),
            other: writeState(broken.other),
          },
  };
}
/** Throws when it is none: a damaged record is never a first run. */
export function readRecord(value: unknown): WitnessRecord {
  const { since, good, broken } = fields(value);
  let evidence: Evidence | null = null;
  if (broken !== null) {
    const { known, other } = fields(broken);
    const [one, two] = [readState(known), readState(other)];
    evidence = { known: one, other: two, isSameEpoch: one.state.epoch === two.state.epoch };
  }
  return { since: whole(since), good: good === null ? null : readState(good), broken: evidence };
}
