import { Buffer } from 'node:buffer';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { Uuid } from '../../../protected/types.ts';

// A device list as a server can write one by itself: well made, and signed with a key it has just made.

const LABEL = 'MLS 1.0 ProtectedChat v1 ListEntry';
/** Before the account in what is signed: format, version and suite. */
const HEAD = 6;
/** From the start of a first entry to its key: head, account, no identity, number, no entry before, action, device, class. */
const BEFORE_KEY = HEAD + 16 + 1 + 4 + 1 + 1 + 16 + 1;
const KEY_BYTES = 1_312;

const withLength = (bytes: Uint8Array): Buffer => {
  const { length } = bytes;
  const head =
    length < 64
      ? [length]
      : length < 16_384
        ? [(length >> 8) | 0x40, length & 255]
        : [0x80, (length >> 16) & 255, (length >> 8) & 255, length & 255];
  return Buffer.concat([Buffer.from(head), bytes]);
};
const readLength = (bytes: Buffer, at: number): [bytes: Buffer, next: number] => {
  const first = bytes.readUInt8(at);
  const size = [1, 2, 4][first >> 6] ?? 8;
  const length = bytes.readUIntBE(at, size === 8 ? 6 : size) & (2 ** (size * 8 - 2) - 1);
  return [bytes.subarray(at + size, at + size + length), at + size + length];
};
const bytesOf = (id: Uuid): Buffer => Buffer.from(id.replaceAll('-', ''), 'hex');

export function forgedList(like: Uint8Array, account: Uuid, device: Uuid): Uint8Array {
  const [content] = readLength(Buffer.from(like), 0);
  const [, afterKey] = readLength(content, BEFORE_KEY);
  const { publicKey, privateKey } = generateKeyPairSync('ml-dsa-44');
  const key = publicKey.export({ format: 'der', type: 'spki' }).subarray(-KEY_BYTES);
  const id = bytesOf(device);
  const forged = Buffer.concat([
    content.subarray(0, HEAD),
    bytesOf(account),
    content.subarray(HEAD + 16, BEFORE_KEY - 17),
    id,
    content.subarray(BEFORE_KEY - 1, BEFORE_KEY),
    withLength(key),
    id,
    content.subarray(afterKey + 16),
  ]);
  const signed = Buffer.concat([withLength(Buffer.from(LABEL)), withLength(forged)]);
  const signature = sign(null, signed, privateKey);
  return new Uint8Array(
    Buffer.concat([withLength(forged), withLength(signature), withLength(Buffer.alloc(0))]),
  );
}
