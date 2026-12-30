import { Buffer } from 'node:buffer';
import { LogError } from './error.ts';

export const u8 = (value: number): Buffer => Buffer.of(value);

export function u16(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

export function u32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(value);
  return out;
}

export function u64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

/** Bytes with their length before them. */
export const long = (bytes: Uint8Array): Buffer => Buffer.concat([u32(bytes.length), bytes]);

export const list = (items: readonly Uint8Array[]): Buffer =>
  Buffer.concat([u32(items.length), ...items]);

export class Reader {
  readonly #bytes: Buffer;
  #at = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  take(length: number): Buffer {
    const from = this.#at;
    if (length > this.#bytes.length - from) {
      throw new LogError('malformed');
    }
    this.#at = from + length;
    return this.#bytes.subarray(from, this.#at);
  }

  u8(): number {
    return this.take(1).readUInt8();
  }

  u32(): number {
    return this.take(4).readUInt32BE();
  }

  u64(): number {
    const value = Number(this.take(8).readBigUInt64BE());
    if (!Number.isSafeInteger(value)) {
      throw new LogError('malformed');
    }
    return value;
  }

  long(): Buffer {
    return this.take(this.u32());
  }

  list<T>(one: () => T): T[] {
    const items: T[] = [];
    for (let left = this.u32(); left > 0; left -= 1) {
      items.push(one());
    }
    return items;
  }

  end(): void {
    if (this.#at !== this.#bytes.length) {
      throw new LogError('malformed');
    }
  }
}
