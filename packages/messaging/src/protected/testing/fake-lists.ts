import {
  PROTECTED_LIMITS,
  ProtectedError,
  type ListEntryView,
  type ListView,
  type ListedDevice,
  type ProtectedErrorCode,
  type Uuid,
} from '../types.ts';

// NO PROTECTION. The bytes and the device lists of the core of tests: JSON that anybody can read and forge.

const MARK = 'FAKE CORE, NOT PROTECTED';

/** What the bytes of this core start with, for a check that none of them reached a real place. */
export const FAKE_MARK = MARK;

export function refuse(code: ProtectedErrorCode): never {
  throw new ProtectedError(code);
}

export function toBytes(value: unknown): Uint8Array {
  const text = encodeURIComponent(MARK + JSON.stringify(value));
  const bytes: number[] = [];
  for (let at = 0; at < text.length; at += 1) {
    if (text.charAt(at) === '%') {
      bytes.push(Number.parseInt(text.slice(at + 1, at + 3), 16));
      at += 2;
    } else {
      bytes.push(text.charCodeAt(at));
    }
  }
  return Uint8Array.from(bytes);
}

/** What the server of a test may look at. The real one reads lists and never a text. */
export function readFake(bytes: Uint8Array): Readonly<Record<string, unknown>> {
  let text = '';
  for (const byte of bytes) {
    text += `%${byte.toString(16).padStart(2, '0')}`;
  }
  return JSON.parse(decodeURIComponent(text).slice(MARK.length)) as Record<string, unknown>;
}

let forgeries = 0;
/** A first entry under an account and an id that somebody else has. */
export function forgeFake(like: Uint8Array, account: Uuid, device: Uuid): Uint8Array {
  forgeries += 1;
  const forgery = `forged ${String(forgeries)}`;
  return toBytes({ ...readFake(like), is: 'entry', account, device, by: device, forgery });
}

/** Whatever is not an object of the kind asked for is refused, as the real core refuses it. */
const ID_KEYS = 'account device by addedBy gone touchedBy request chat message replyTo'.split(' ');
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** Whoever makes the bytes may write anything. An id that no answer of a server can say is refused. */
const properId = (key: string, value: unknown): unknown =>
  typeof value === 'string' && ID_KEYS.includes(key) && !ID.test(value)
    ? refuse('list_invalid')
    : value;

export function fromBytes<T extends { is: string }>(bytes: Uint8Array, is: T['is']): T {
  let value: unknown;
  try {
    let text = '';
    for (const byte of bytes) {
      text += `%${byte.toString(16).padStart(2, '0')}`;
    }
    const plain = decodeURIComponent(text);
    if (!plain.startsWith(MARK)) {
      return refuse('malformed');
    }
    value = JSON.parse(plain.slice(MARK.length), properId);
  } catch (error) {
    return refuse(error instanceof ProtectedError && is === 'entry' ? 'list_invalid' : 'malformed');
  }
  if (typeof value !== 'object' || value === null || !('is' in value) || value.is !== is) {
    return refuse('malformed');
  }
  return value as T;
}

/** A number for a text, spread over the length of a real hash. It protects against nothing. */
export function fakeHash(text: string): string {
  let result = '';
  for (let part = 0; part < 12; part += 1) {
    let sum = 0x811c9dc5 ^ part;
    for (let at = 0; at < text.length; at += 1) {
      sum = Math.imul(sum ^ text.charCodeAt(at), 0x01000193) >>> 0;
      sum = (sum ^ (sum >>> 13)) >>> 0;
    }
    result += sum.toString(16).padStart(8, '0');
  }
  return result;
}

export const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** `opensFor`: of a passkey, what stands for its public key. */
export type Entry = { is: 'entry'; request?: Uuid; opensFor?: string } & Omit<
  ListEntryView,
  'hash'
>;
/** A list of one identity, and whether two true entries were seen under one number of it. */
export type Book = { entries: Entry[]; fraud: boolean };
export const identityOf = (book: Book | undefined): string | null =>
  book?.entries[0]?.identity ?? null;
export const entryHash = (entry: Entry): string => fakeHash(JSON.stringify(entry));
export const viewOf = (entry: Entry): ListEntryView => {
  const { account, identity, number, previous, action, device, deviceClass, by } = entry;
  const { gone, touchedBy, time } = entry;
  const signed = { account, identity, number, previous, hash: entryHash(entry), action };
  return { ...signed, device, deviceClass, by, gone, touchedBy, time };
};
export const isFull = (devices: readonly ListedDevice[]): boolean =>
  devices.filter(({ deviceClass }) => deviceClass !== 'recovery').length >=
  PROTECTED_LIMITS.devicesPerAccount;

/**
 * Whether a device may do this without the touch of a passkey: it takes off itself, whoever came after it and
 * the passkeys that such a one added, and all else but a passkey once it is on the list for some time. `time`:
 * the latest one of the list.
 */
export function isFree(
  entries: readonly Entry[],
  devices: readonly ListedDevice[],
  signer: ListedDevice,
  { action, device, gone }: Pick<Entry, 'action' | 'device' | 'gone'>,
  time: number,
): boolean {
  if (signer.deviceClass === 'recovery') return true;
  if (action === 'recovery_remove') {
    const added = entries.find((entry) => entry.device === device);
    return added !== undefined && cameAt(entries, added.by) > cameAt(entries, signer.device);
  }
  if (time - signer.since >= PROTECTED_LIMITS.newDeviceNoticeSeconds) return true;
  const order = devices.map((one) => one.device);
  const isNotAfter = (of: Uuid | null): boolean =>
    of === null || !order.includes(of) || order.indexOf(of) >= order.indexOf(signer.device);
  if (action === 'remove') return isNotAfter(device);
  if (action === 'swap') return isNotAfter(gone);
  return action !== 'recovery_add' || cameAt(entries, signer.device) === 1;
}
/**
 * Whether this device took itself off after that number, and nothing on the list since then speaks of a newer
 * key of the copy. Who leaves by itself brings none. Whoever takes somebody off does, and after a leaving
 * everybody who changes the list, for the key is due then.
 */
export function hasLeftAlone(entries: readonly Entry[], device: Uuid, after: number): boolean {
  const id = nowOf(entries, device);
  const since = entries.filter(({ number }) => number > after);
  const isAlone = (one: Entry): boolean => one.action === 'remove' && one.by === one.device;
  const first = since.findIndex(isAlone);
  const isQuiet = (one: Entry, at: number): boolean =>
    isAlone(one) || (at < first && ['first', 'add', 'recovery_add'].includes(one.action));
  return since.every(isQuiet) && since.some((one) => isAlone(one) && one.device === id);
}
/** The id that a device has now or had last: new keys give it another one. */
export const nowOf = (entries: readonly Entry[], device: Uuid): Uuid =>
  entries.reduce(
    (id, entry) => (entry.action === 'replace' && entry.by === id ? entry.device : id),
    device,
  );
/** The number of the entry with which a device came. New keys do not make it a later one. */
export function cameAt(entries: readonly Entry[], device: Uuid): number {
  const entry = entries.find((one) => one.device === device && isComing(one.action));
  if (entry === undefined) return Number.MAX_SAFE_INTEGER;
  return entry.action === 'replace' ? cameAt(entries, entry.by) : entry.number;
}
const isComing = (action: Entry['action']): boolean =>
  action !== 'remove' && action !== 'recovery_remove';

/** The devices after the last entry. Refuses a list that the real core would refuse. */
export function devicesOf(entries: readonly Entry[]): ListedDevice[] {
  let devices: ListedDevice[] = [];
  let previous: Entry | null = null;
  let time = 0;
  if ((entries.at(-1)?.number ?? 0) > PROTECTED_LIMITS.listEntries) return refuse('list_full');
  for (const [at, entry] of entries.entries()) {
    const isFirst = previous === null;
    if (
      isFirst !== (entry.action === 'first') ||
      entry.number !== (previous?.number ?? 0) + 1 ||
      entry.previous !== (previous === null ? null : entryHash(previous)) ||
      (!isFirst && !devices.some((device) => device.device === entry.by))
    ) {
      return refuse('list_invalid');
    }
    const signer = devices.find(({ device }) => device === entry.by);
    time = Math.max(time, entry.time);
    const isTouched =
      entry.touchedBy !== null &&
      signer?.deviceClass !== 'recovery' &&
      ['remove', 'swap', 'recovery_add', 'recovery_remove'].includes(entry.action) &&
      devices.some((one) => one.device === entry.touchedBy && one.deviceClass === 'recovery');
    const isAllowed =
      entry.touchedBy === null
        ? signer === undefined || isFree(entries.slice(0, at), devices, signer, entry, time)
        : isTouched;
    if (!isAllowed) return refuse('list_invalid');
    const added: ListedDevice = {
      device: entry.device,
      deviceClass: entry.deviceClass,
      since: time,
      addedBy: entry.by,
      isNew: false,
    };
    switch (entry.action) {
      case 'first':
      case 'add':
        devices = [...devices, added];
        break;
      case 'recovery_add':
        if (
          devices.filter(({ deviceClass }) => deviceClass === 'recovery').length >=
          PROTECTED_LIMITS.recoveryKeysPerAccount
        ) {
          return refuse('too_many_devices');
        }
        devices = [...devices, added];
        break;
      case 'replace':
        // New keys, and the same place and age as before.
        devices = devices.map((one) => (one === signer ? { ...added, since: signer.since } : one));
        break;
      case 'swap':
      case 'recovery_replace': {
        const goes = devices.find(({ device }) => device === entry.gone);
        const isRight = (entry.action === 'swap') === (signer?.deviceClass !== 'recovery');
        if (
          goes === undefined ||
          goes.deviceClass === 'recovery' ||
          goes === signer ||
          !isRight ||
          (entry.action === 'swap' && !isFull(devices))
        ) {
          return refuse('list_invalid');
        }
        devices = [...devices.filter((device) => device !== goes), added];
        break;
      }
      case 'remove':
      case 'recovery_remove':
        if (!devices.some((device) => device.device === entry.device)) {
          return refuse('list_invalid');
        }
        devices = devices.filter((device) => device.device !== entry.device);
        break;
    }
    if (
      devices.filter((device) => device.deviceClass !== 'recovery').length >
      PROTECTED_LIMITS.devicesPerAccount
    ) {
      return refuse('too_many_devices');
    }
    previous = entry;
  }
  return devices;
}

export function listOf(entries: readonly Entry[], now: number): ListView | null {
  const last = entries.at(-1);
  if (last === undefined) {
    return null;
  }
  const devices = devicesOf(entries);
  return {
    account: last.account,
    identity: last.identity,
    number: last.number,
    hash: entryHash(last),
    devices: devices
      .filter((device) => device.deviceClass !== 'recovery')
      .map((device) => ({
        ...device,
        isNew:
          device.addedBy !== device.device &&
          now - device.since < PROTECTED_LIMITS.newDeviceNoticeSeconds,
      })),
    hasRecoveryKey: devices.some((device) => device.deviceClass === 'recovery'),
  };
}
