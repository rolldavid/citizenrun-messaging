import { toBase64Url } from '../client/bytes.ts';
import type { Hash, LogProof, LogProofAnswer, OpenCore, UnixSeconds, Uuid } from '../types.ts';
import { fakeCores, fakeHash, forgeFake, readFake } from './fake-core.ts';
import { sealedView } from './fake-recovery.ts';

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
export type SealedView = { copy: Uuid; version: number; by: Uuid } & (
  | { is: 'key'; to: Uuid; keyHash: Hash; front: { revision: number; hash: Hash } | null }
  | { is: 'piece'; number: number; revision: number }
);
/** A proof of the key log for the list of an account; null: there is no log. */
export type Prove =
  ((account: Uuid, views: readonly EntryView[], now: UnixSeconds) => LogProof) | null;
export type Kit = {
  /** The real core compares some times with the clock of the computer. */
  start: () => UnixSeconds;
  /** So that clock goes with the one of the test. */
  goesBy?: (now: () => UnixSeconds) => void;
  /** Another number, another line of ids of the fake core. */
  cores: (number: number) => OpenCore;
  hashOf: (bytes: Uint8Array) => Hash;
  /** All entries of an account, those of former identities included. */
  read: (account: Uuid, entries: readonly Uint8Array[]) => EntryView[];
  /** What a server sees of a sealed key or a piece of the copy, checked against the list as it stands. */
  sealed: (account: Uuid, entries: readonly Uint8Array[], bytes: Uint8Array) => SealedView;
  /**
   * What a server can write by itself: a list of one entry with a key of its own, under the account and the
   * id of a device it names. `like` is an honest first entry.
   */
  forged: (like: Uint8Array, account: Uuid, device: Uuid) => Uint8Array;
  /** `null`: there is no key log yet. */
  proof: Prove;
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
  sealed: sealedView,
  forged: forgeFake,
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
