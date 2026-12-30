import { Buffer } from 'node:buffer';
import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Hash } from '../../protected/types.ts';

/** Bytes as a parameter. */
export function bytesParam(bytes: Uint8Array): SQL {
  return sql`${sql.param(Buffer.from(bytes))}::bytea`;
}

export function bytesOfHex(hex: Hash): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/.test(hex)) {
    throw new RangeError('Not lower case hexadecimal.');
  }
  return Buffer.from(hex, 'hex');
}

export function hexOf(bytes: Uint8Array): Hash {
  return Buffer.from(bytes).toString('hex');
}

export const secondsOf = (now: Date): number => Math.floor(now.getTime() / 1000);
export const after = (now: Date, seconds: number): Date => new Date(now.getTime() + seconds * 1000);
