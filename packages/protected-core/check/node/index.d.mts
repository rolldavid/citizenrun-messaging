type DeviceClass = 'ios' | 'android' | 'web' | 'recovery';
type ListAction =
  | 'first'
  | 'add'
  | 'remove'
  | 'replace'
  | 'recovery_add'
  | 'recovery_remove'
  | 'recovery_replace'
  | 'swap';

/** Hashes and keys are lower case hexadecimal, times are seconds since 1970. */
export type CheckedList = {
  account: string;
  identity: string;
  number: number;
  hash: string;
  /** Who is on the list now, the recovery key included. */
  devices: {
    device: string;
    deviceClass: DeviceClass;
    signatureKey: string;
    /** Whether the list names its key for the copy. Nobody can seal one for a device without. */
    hasCopyKey: boolean;
  }[];
  newest: {
    number: number;
    hash: string;
    action: ListAction;
    device: string;
    deviceClass: DeviceClass;
    by: string;
    /** Whose place was taken: for `swap` and `recovery_replace` alone. */
    gone: string | null;
    /** The recovery key whose passkey was touched for it, beside the device that signed. */
    touchedBy: string | null;
    /**
     * For `recovery_remove`: whether a device had added this passkey that came onto the list after the one
     * that signs. That needs no touch; every other one is refused without `touchedBy`.
     */
    addedLater: boolean;
    time: number;
    /** The pairing it answers. */
    request: string | null;
    signatureKey: string;
  };
  /**
   * What the next entry is checked against, 32 KB at most: kept beside the number and the hash, in the same
   * transaction. All of it is public. Nobody but this module reads or makes it, and no device ever gets it.
   */
  state: Uint8Array;
};
export declare class CheckError extends Error {
  readonly code: string;
}
/**
 * Every entry of one identity, from the first on. Throws `CheckError` for a list that does not hold.
 * `now`: whole seconds since 1970 by the clock of the server. An entry from more than a day ahead is
 * `list_ahead`: the clock of the device that signed it is wrong, or it was meant to stay the newest.
 */
export declare function checkList(
  account: string,
  entries: readonly Uint8Array[],
  now: number,
): CheckedList;
/**
 * One more entry of a list, or a few, after the one that `state` came with. `head` is what the server has
 * of the list itself: a state that is not of this very head counts as old. The answer, and the code of a
 * refusal, are those of `checkList` over the whole list, at the cost of the new entries alone.
 *
 * Throws `state_old` when the state is missing (give an empty one), damaged, of another version of this
 * module or of another list. That says nothing about the entry: read all entries with `checkList` once and
 * keep the state it answers with.
 */
export declare function checkNext(
  account: string,
  head: { identity: string; number: number; hash: string },
  state: Uint8Array,
  entries: readonly Uint8Array[],
  now: number,
): CheckedList;
/**
 * What a server can tell of the copy of the chats without opening anything. `version`: that of the key.
 * `front` of a key: the newest one that its maker knew. Number 0 is the front.
 */
export type CheckedSealed =
  | {
      is: 'key';
      copy: string;
      version: number;
      by: string;
      to: string;
      /** Of the public key that belongs to this version. The same in all keys of one version. */
      keyHash: string;
      front: { revision: number; hash: string } | null;
    }
  | {
      is: 'piece';
      copy: string;
      version: number;
      by: string;
      number: number;
      revision: number;
    };
/**
 * A sealed key of the copy, a piece of it or its front, before it is stored: a device of the list signed it,
 * at the very place where the list stands. `state` is that of `checkList` or `checkNext`; for keys that come
 * with an entry it is the state after that entry. `list_older`: it names another place of the list, so the
 * device has to learn the list first. `not_a_member`: whoever signed it is not on the list.
 *
 * Whether it opens nobody but the devices can tell. The rest is for the caller to compare: `version`, `to`,
 * `number` and `revision` with the request, `front` with the fronts it has, and `keyHash`: new keys are taken
 * only when all of them name the same one, and a key of the same version for a newcomer only with the one that
 * is there. Else a device could give each of the others another key.
 */
export declare function checkSealed(state: Uint8Array, bytes: Uint8Array): CheckedSealed;
/** `value` and `session` are the server's own, never those of the request. */
export declare function checkProof(
  device: { account: string; device: string; signatureKey: Uint8Array },
  session: string,
  value: Uint8Array,
  signature: Uint8Array,
): void;
/**
 * Throws when the package is not one of this device, or a signature in it does not hold. `now`: whole
 * seconds since 1970 by the clock of the server. `clock_wrong`: the signatures hold, but the time of the
 * package has not begun or is over. A device that sends fresh ones of its own has a wrong clock then.
 * `malformed` also for one that could bring nobody into a group. `expiresAt` stands in the package itself:
 * the server keeps that, whatever was said beside it.
 */
export declare function checkPackage(
  device: { account: string; device: string; signatureKey: Uint8Array },
  bytes: Uint8Array,
  now: number,
): { expiresAt: number };
/**
 * Who is in a group and as what, from the roster beside an invitation or a change, by account id. `since`
 * numbers the change that gave the role, and decides who follows the last owner (`heirs.json`): whoever is
 * new or gets another role has the largest number there was plus one, everybody else keeps theirs. Refused
 * as a device refuses it: `too_new` for a later version, `wrong_suite`, and `malformed` for all else.
 *
 * It says what whoever sent it claims. That it is the roster of that group only a device can tell, for the
 * hash of it is encrypted: so it finds a mistake, and somebody who lies is stopped by the devices.
 */
export declare function readRoster(roster: Uint8Array): {
  people: { account: string; role: 'owner' | 'admin' | 'member' | 'invited'; since: number }[];
};
/** For the log. It does not check the entry. */
export declare function entryHash(entry: Uint8Array): string;
