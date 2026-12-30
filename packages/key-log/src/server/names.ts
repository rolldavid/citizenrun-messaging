import { Buffer } from 'node:buffer';
import { u16, u32, u64, u8 } from './bytes.ts';
import { LogError } from './error.ts';

// The bytes of names and values in the log, the same as in rust/check.

/** Hashes are lower case hexadecimal, ids are uuids. */
export type LogName = { type: 'account'; account: string } | { type: 'handle'; handle: string };
export type LogValue =
  | { type: 'account'; identity: string; number: number; listHash: string }
  | { type: 'handle'; account: string };
export type LogState = { epoch: number; root: string };

const SUITE = 0x0020;
const header = (format: number): Buffer => Buffer.concat([u16(format), u16(1), u16(SUITE)]);
const VALUE = header(16);
const STATE = header(20);
const HASH = 48;

function hash(hex: string): Buffer {
  if (!/^[0-9a-f]{96}$/.test(hex)) {
    throw new LogError('malformed');
  }
  return Buffer.from(hex, 'hex');
}

export function root(hex: string): Buffer {
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw new LogError('malformed');
  }
  return Buffer.from(hex, 'hex');
}

function id(uuid: string): Buffer {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid)) {
    throw new LogError('malformed');
  }
  return Buffer.from(uuid.replaceAll('-', ''), 'hex');
}

function uuid(bytes: Buffer): string {
  return bytes.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

/** The part of a name behind its kind. */
export function nameBody(name: LogName): Buffer {
  if (name.type === 'account') {
    return id(name.account);
  }
  const handle = name.handle.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  if (!/^[a-z0-9_.-]{1,64}$/.test(handle)) {
    throw new LogError('malformed');
  }
  return Buffer.from(handle, 'latin1');
}

export const nameKind = (name: LogName): number => (name.type === 'account' ? 1 : 2);

export function nameBytes(name: LogName): Buffer {
  return Buffer.concat([VALUE, u8(nameKind(name)), nameBody(name)]);
}

/** The other way round, for the pages of the journal. */
export function readName(bytes: Buffer): LogName {
  const rest = bytes.subarray(VALUE.length + 1);
  const name: LogName =
    bytes[VALUE.length] === 1
      ? { type: 'account', account: uuid(rest) }
      : { type: 'handle', handle: rest.toString('latin1') };
  if (!nameBytes(name).equals(bytes)) {
    throw new LogError('damaged');
  }
  return name;
}

export function valueBytes(value: LogValue): Buffer {
  if (value.type === 'handle') {
    return Buffer.concat([VALUE, id(value.account)]);
  }
  return Buffer.concat([VALUE, hash(value.identity), u32(value.number), hash(value.listHash)]);
}

/** What stands under a name that was given up: an account that is gone, a handle nobody holds. */
export function released(type: LogName['type']): Buffer {
  return Buffer.concat([VALUE, Buffer.alloc(type === 'account' ? 2 * HASH + 4 : 16)]);
}

export function readValue(type: LogName['type'], bytes: Buffer): LogValue {
  const length = type === 'account' ? 2 * HASH + 4 : 16;
  if (bytes.length !== VALUE.length + length || !bytes.subarray(0, 6).equals(VALUE)) {
    throw new LogError('damaged');
  }
  const rest = bytes.subarray(VALUE.length);
  if (type === 'handle') {
    return { type, account: uuid(rest) };
  }
  return {
    type,
    identity: rest.toString('hex', 0, HASH),
    number: rest.readUInt32BE(HASH),
    listHash: rest.toString('hex', HASH + 4),
  };
}

/** What is signed of a state: this log, this epoch, this root, and that it was the newest then. */
export function stateContent(vrf: Uint8Array, state: LogState, time: number): Buffer {
  return Buffer.concat([STATE, vrf, u64(state.epoch), root(state.root), u64(time)]);
}
