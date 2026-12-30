type DeviceClass = 'ios' | 'android' | 'web' | 'recovery';
type ListAction = 'first' | 'add' | 'remove' | 'replace' | 'recovery_add' | 'recovery_remove';

/** Hashes and keys are lower case hexadecimal, times are seconds since 1970. */
export type CheckedList = {
  account: string;
  identity: string;
  number: number;
  hash: string;
  /** Who is on the list now, the recovery key included. */
  devices: { device: string; deviceClass: DeviceClass; signatureKey: string }[];
  newest: {
    number: number;
    hash: string;
    action: ListAction;
    device: string;
    deviceClass: DeviceClass;
    by: string;
    time: number;
    /** The pairing it answers. */
    request: string | null;
    signatureKey: string;
  };
};
export declare class CheckError extends Error {
  readonly code: string;
}
/** Every entry of one identity, from the first on. Throws `CheckError` for a list that does not hold. */
export declare function checkList(account: string, entries: readonly Uint8Array[]): CheckedList;
/** The time it holds from, never later than `now`; null for one of an older list. */
export declare function checkConfirmation(
  account: string,
  entries: readonly Uint8Array[],
  confirmation: Uint8Array,
  now: number,
): number | null;
/** `key` comes from the row of the device. Throws when the signature is not of this device and act. */
export declare function checkAct(
  key: Uint8Array,
  act: {
    act: string;
    chat: string | null;
    challenge: Uint8Array;
    count: number;
    /** SHA-384 of the body's text, made by the server itself. */
    bodyHash: string;
  },
  signature: Uint8Array,
): void;
/** Throws when the package is not one of this device, or a signature in it does not hold. */
export declare function checkPackage(
  device: { account: string; device: string; signatureKey: Uint8Array },
  bytes: Uint8Array,
): void;
/** For the log. It does not check the entry. */
export declare function entryHash(entry: Uint8Array): string;
