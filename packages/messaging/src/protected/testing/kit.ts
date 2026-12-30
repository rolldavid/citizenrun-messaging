import type { Hash, LogProof, OpenCore, UnixSeconds, Uuid } from '../types.ts';
import { fakeCores, fakeHash, fakeLogProof, readFake } from './fake-core.ts';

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
  proof: (account, views, now) => {
    const values = views.map((view) => ({
      value: {
        type: 'account' as const,
        identity: view.identity,
        number: view.number,
        listHash: fakeHash(JSON.stringify(view)),
      },
      epoch: 1,
    }));
    const state = { epoch: 1, root: fakeHash('root 1') };
    return fakeLogProof({ type: 'account', account }, values, state, now);
  },
};

let used = fakeKit;
export const kit = (): Kit => used;
/** Before the first world is made. */
export const useKit = (other: Kit): void => {
  used = other;
};
