import type { LogKeys, LogState } from '../types.ts';
import { fromBase64Url } from './bytes.ts';

/**
 * The public keys of the log of keys as its command prints them: plain data an application keeps in its own code,
 * one set for each server. `signers`: the key that signs, and the one in reserve.
 */
export type PrintedLogKeys = { vrf: string; first: LogState; signers: readonly [string, string] };

const VRF_BYTES = 32;
/** ML-DSA-44. */
const SIGNER_BYTES = 1_312;
/** Throws when something is wrong with them: an application that starts with half of them would check nothing. */
export function logKeysFrom({ vrf, first, signers }: PrintedLogKeys): LogKeys {
  const read = (printed: string, length: number): Uint8Array => {
    const url = printed.replace(/=+$/, '').replaceAll('+', '-').replaceAll('/', '_');
    const bytes = fromBase64Url(url);
    if (bytes?.length !== length) throw new Error('A key of the log has the wrong length.');
    return bytes;
  };
  const isState = Number.isSafeInteger(first.epoch) && first.epoch >= 0;
  if (!isState || !/^[0-9a-f]{64}$/.test(first.root)) {
    throw new Error('The first state of the log is none.');
  }
  const keys = signers.map((one) => read(one, SIGNER_BYTES));
  const [inUse, inReserve, ...others] = keys;
  if (inUse === undefined || inReserve === undefined || others.length > 0) {
    throw new Error('The log has one key that signs and one in reserve.');
  }
  if (inUse.every((byte, at) => byte === inReserve[at])) {
    throw new Error('The key in reserve is the one that signs.');
  }
  return { vrf: read(vrf, VRF_BYTES), first, signers: keys };
}
