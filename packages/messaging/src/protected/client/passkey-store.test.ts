import { afterEach, describe, expect, it } from 'vitest';
import { addPasskey, hold } from '../testing/passkeys.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { StoreKey, Uuid } from '../types.ts';
import { StoreError } from './store.ts';

// The key of a browser's store is sealed for every passkey of the own list, so that one of them opens the store
// where the server does not give its part. When, says the engine.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const KEY = new Uint8Array(32).fill(7);
type Asked = { ids: readonly Uuid[]; sealed: readonly StoreKey[] };
/** A device whose store needs the server's part, and what it was asked to seal. */
async function withPart(fails?: () => Error | null) {
  const asked: Asked[] = [];
  const ann = await world.device('ann', 'Browser', (device) => {
    device.disk = {
      ...device.disk,
      async forPasskeys(ids, seal) {
        const error = fails?.() ?? null;
        if (error !== null) throw error;
        asked.push({ ids, sealed: await seal('a store', KEY.slice()) });
      },
    };
  });
  return { ann, asked };
}
/** Another page of the same person puts a passkey on the list. */
async function addTo(ann: Device, byte: number): Promise<Uuid> {
  const { core } = ann.engine;
  const { now } = world.office;
  const { entry, passkey } = await addPasskey(core, byte, now);
  const person = world.office.people.get(ann.account);
  if (person === undefined) throw new Error('nobody');
  const { Buffer } = await import('node:buffer');
  const entries = [...person.entries, Buffer.from(entry).toString('base64url')];
  world.office.people.set(ann.account, { ...person, entries });
  return passkey.device;
}

describe('the key of a store for the passkeys', () => {
  it('is sealed at a start, and when a passkey came', async () => {
    const { ann, asked } = await withPart();
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every(({ ids }) => ids.length === 0)).toBe(true);
    const passkey = await addTo(ann, 1);
    await ann.engine.heardDevices();
    await world.pass(60);
    const last = asked.at(-1);
    expect(last?.ids).toEqual([passkey]);
    expect(last?.sealed.map(({ device }) => device)).toEqual([passkey]);
    // The one it was sealed for opens it.
    const { core } = ann.engine;
    const held = await hold(core, 1, world.office.now);
    const mine = last?.sealed[0]?.sealed ?? new Uint8Array();
    expect(await core.recovery.openHere(held, 'a store', mine, world.office.now)).toEqual(KEY);

    const before = asked.length;
    await (await ann.open()).sync();
    await world.pass(60);
    expect(asked.slice(before).at(-1)?.ids).toEqual([passkey]);
  });

  it('does not keep a device from its chats when it cannot be stored', async () => {
    let isFull = true;
    const { ann, asked } = await withPart(() => (isFull ? new StoreError('full') : null));
    const ben = await world.device('ben');
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'all the same');
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: all the same']);
    expect(asked).toEqual([]);
    // And it is tried again at the next look.
    isFull = false;
    await ann.engine.heardDevices();
    await world.pass(60);
    expect(asked.length).toBeGreaterThan(0);
  });

  it('is sealed for nobody while two versions of the own list were seen', async () => {
    const { ann, asked } = await withPart();
    const passkey = await addTo(ann, 1);
    ann.openCore = async (input) => {
      const core = await world.openCore(input);
      const contact: typeof core.lists.contact = async (account, now) => {
        const seen = await core.lists.contact(account, now);
        return account === ann.account ? { ...seen, state: 'fraud' } : seen;
      };
      return { ...core, lists: { ...core.lists, contact } };
    };
    asked.length = 0;
    await (await ann.open()).sync();
    await world.pass(60);
    expect(asked).toEqual([]);
    ann.openCore = null;
    await (await ann.open()).sync();
    await world.pass(60);
    expect(asked.at(-1)?.ids).toEqual([passkey]);
  });

  it('is asked of no store that needs no part', async () => {
    const ann = await world.device('ann');
    await addTo(ann, 1);
    await ann.engine.heardDevices();
    await world.pass(60);
    expect(ann.calls.get('sealHere') ?? 0).toBe(0);
  });
});
