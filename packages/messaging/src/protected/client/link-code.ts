import { fromBase64Url } from './bytes.ts';
import type { Uuid } from '../types.ts';

// The code a new device shows. The core reads all of it. The client needs its random id alone, to ask the
// server for what the device offers. The rest of the code must never be sent anywhere.

const PREFIX = 'pc-link1:';
/** Format, version and suite stand before the id. */
const HEAD = 6;
const ID = 16;

/** Null when it is no such code. */
export function requestOf(text: string): Uuid | null {
  const bytes = text.startsWith(PREFIX) ? fromBase64Url(text.slice(PREFIX.length)) : null;
  if (bytes === null || bytes.length < HEAD + ID) return null;
  const hex = [...bytes.slice(HEAD, HEAD + ID)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}
