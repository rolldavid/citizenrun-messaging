import { toBase64Url } from '../client/bytes.ts';
import type { Hash, LogProof, LogProofAnswer, OpenCore, UnixSeconds, Uuid } from '../types.ts';
import { fakeCores, fakeHash, readFake } from './fake-core.ts';

// What the tests of the client take for granted: a core, and a server that can read its lists. It is the
// fake one unless a run puts the real one in its place.

export type EntryView = {
  identity: Hash;
  number: number;
  action: string;
  device: Uuid;
  deviceClass: string;
  by: Uuid;
  gone: Uuid | null;
  time: UnixSeconds;
};
export type Kit = {
  /** The real core compares some times with the clock of the computer. */
  start: () => UnixSeconds;
  /** Another number, another line of ids of the fake core. */
  cores: (number: number) => OpenCore;
  hashOf: (bytes: Uint8Array) => Hash;
  /** All entries of an account, those of former identities included. */
  read: (account: Uuid, entries: readonly Uint8Array[]) => EntryView[];
  /** `null`: there is no key log yet. */
  proof: ((account: Uuid, views: readonly EntryView[], now: UnixSeconds) => LogProof) | null;
};

const fakeKit: Kit = {
  start: () => 1_800_000_000,
  cores: (number) => {
    let seed = 7 + number * 1_009;
    const random = () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    return fakeCores({ random });
  },
  hashOf: (bytes) => fakeHash(bytes.join()),
  read: (_account, entries) => entries.map((entry) => readFake(entry) as EntryView),
  proof: null,
};

/** A proof as a server sends it. */
export const answerOf = (proof: LogProof): LogProofAnswer => ({
  ...proof,
  bytes: toBase64Url(proof.bytes),
  signature: toBase64Url(proof.signature),
});

let used = fakeKit;
export const kit = (): Kit => used;
/** Before the first world is made. */
export const useKit = (other: Kit): void => {
  used = other;
};
