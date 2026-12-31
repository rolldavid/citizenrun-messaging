import { Buffer } from 'node:buffer';
import { FAKE_MARK, fakeHash, isInTime } from '../../../protected/testing/fake-core.ts';
import { ProtectedError } from '../../../protected/types.ts';
import type { DeviceClass, Hash, ListAction, Uuid } from '../../../protected/types.ts';
import type { CheckedList, SignatureChecks } from '../host.ts';

// The checks of a server for the core of tests, which signs nothing: what it makes is read, and a chain
// that does not hold is refused. Every key it has is the hash of the device's id.

type Entry = {
  is: 'entry';
  account: Uuid;
  identity: Hash;
  number: number;
  previous: Hash | null;
  action: ListAction;
  device: Uuid;
  deviceClass: DeviceClass;
  by: Uuid;
  gone: Uuid | null;
  touchedBy: Uuid | null;
  time: number;
  request?: Uuid;
};

type FakeProof = { is: 'proof of device'; account: Uuid; session: Uuid; value: number[] };

export function readFake<T extends { is: string }>(bytes: Uint8Array, is: T['is']): T {
  const text = Buffer.from(bytes).toString('utf8');
  if (!text.startsWith(FAKE_MARK)) {
    throw new ProtectedError('malformed');
  }
  const value = JSON.parse(text.slice(FAKE_MARK.length)) as T;
  if (value.is !== is) {
    throw new ProtectedError('malformed');
  }
  return value;
}

export function makeFake(value: { is: string }): Uint8Array {
  return Buffer.from(FAKE_MARK + JSON.stringify(value), 'utf8');
}

const refuse = (): never => {
  throw new ProtectedError('signature_invalid');
};
export const fakeKey = (device: Uuid): Hash => fakeHash(`key ${device}`);
const entryHash = (entry: Entry): Hash => fakeHash(JSON.stringify(entry));

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const checkList: SignatureChecks['checkList'] = (account, entries, now) => {
  let devices: CheckedList['devices'] = [];
  let last: Entry | null = null;
  for (const bytes of entries) {
    const entry = readFake<Entry>(bytes, 'entry');
    const ids = [entry.account, entry.device, entry.by, entry.gone, entry.touchedBy];
    ids.push(entry.request ?? null);
    if (ids.some((id) => id !== null && !ID.test(id))) {
      return refuse();
    }
    const isFirst = last === null;
    if (
      entry.account !== account ||
      isFirst !== (entry.action === 'first') ||
      entry.number !== (last?.number ?? 0) + 1 ||
      entry.previous !== (last === null ? null : entryHash(last)) ||
      (!isFirst && !devices.some(({ device }) => device === entry.by))
    ) {
      return refuse();
    }
    const { device, deviceClass, action } = entry;
    const isTaken = action === 'recovery_replace' || action === 'swap';
    const listed = { device, deviceClass, signatureKey: fakeKey(device) };
    if (action === 'remove' || action === 'recovery_remove' || isTaken) {
      const goes = isTaken ? entry.gone : device;
      devices = devices.filter((one) => one.device !== goes);
    }
    if (action === 'replace') {
      devices = devices.map((one) => (one.device === entry.by ? listed : one));
    } else if (action !== 'remove' && action !== 'recovery_remove') {
      devices = [...devices, listed];
    }
    if (entry.time > now + 86_400) throw new ProtectedError('list_ahead');
    last = entry;
  }
  if (last === null) {
    return refuse();
  }
  const { identity, number, action, device, deviceClass, by, gone, touchedBy, time } = last;
  const newest = {
    number,
    hash: entryHash(last),
    action,
    device,
    deviceClass,
    by,
    gone,
    touchedBy,
    time,
    request: last.request ?? null,
    signatureKey: fakeKey(device),
  };
  return { account, identity, number, hash: newest.hash, devices, newest };
};

export const fakeChecks: SignatureChecks = {
  checkList,
  hashOf: (bytes) => fakeHash(bytes.join()),
  // The core of tests does not say which device it is, for it has no keys.
  checkProof: ({ account }, session, value, signature) => {
    const given = readFake<FakeProof>(signature, 'proof of device');
    if (
      given.account !== account ||
      given.session !== session ||
      given.value.join() !== Array.from(value).join()
    ) {
      refuse();
    }
  },
  checkPackage: (owner, bytes, now) => {
    const given = readFake<{ is: 'package'; account: Uuid; device: Uuid; expiresAt: number }>(
      bytes,
      'package',
    );
    if (given.account !== owner.account || given.device !== owner.device) {
      refuse();
    }
    if (!isInTime(given.expiresAt, now)) throw new ProtectedError('clock_wrong');
  },
};
