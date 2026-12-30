import { Buffer } from 'node:buffer';
import { hashOfText as hashOf } from '../bytes.ts';
import { FAKE_MARK, fakeHash } from '../../../protected/testing/fake-core.ts';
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
  time: number;
  request?: Uuid;
};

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

const checkList: SignatureChecks['checkList'] = (account, entries) => {
  let devices: CheckedList['devices'] = [];
  let last: Entry | null = null;
  for (const bytes of entries) {
    const entry = readFake<Entry>(bytes, 'entry');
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
    if (action === 'remove' || action === 'recovery_remove' || action === 'replace') {
      const goes = action === 'replace' ? entry.by : device;
      devices = devices.filter((one) => one.device !== goes);
    }
    if (action !== 'remove' && action !== 'recovery_remove') {
      devices = [...devices, { device, deviceClass, signatureKey: fakeKey(device) }];
    }
    last = entry;
  }
  if (last === null) {
    return refuse();
  }
  const { identity, number, action, device, deviceClass, by, time } = last;
  const newest = {
    number,
    hash: entryHash(last),
    action,
    device,
    deviceClass,
    by,
    time,
    request: last.request ?? null,
    signatureKey: fakeKey(device),
  };
  return { account, identity, number, hash: newest.hash, devices, newest };
};

export const fakeChecks: SignatureChecks = {
  checkList,
  checkConfirmation: (account, entries, confirmation, now) => {
    const given = readFake<{ is: 'confirmation'; account: Uuid; hash: Hash; time: number }>(
      confirmation,
      'confirmation',
    );
    if (given.account !== account) {
      return refuse();
    }
    return given.hash === checkList(account, entries).hash ? Math.min(given.time, now) : null;
  },
  checkAct: (key, given, signature) => {
    const { act, by } = readFake<{
      is: 'act';
      act: { act: string; chat: Uuid | null; challenge: string; count: number; body: string };
      by: { device: Uuid };
    }>(signature, 'act');
    if (
      Buffer.from(key).toString('hex') !== fakeKey(by.device) ||
      act.act !== given.act ||
      act.chat !== given.chat ||
      act.challenge !== Buffer.from(given.challenge).toString('base64url') ||
      act.count !== given.count ||
      hashOf(act.body) !== given.bodyHash
    ) {
      refuse();
    }
  },
  checkPackage: (owner, bytes) => {
    const given = readFake<{ is: 'package'; account: Uuid; device: Uuid }>(bytes, 'package');
    if (given.account !== owner.account || given.device !== owner.device) {
      refuse();
    }
  },
};
