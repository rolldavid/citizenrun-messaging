import { describe, expect, it } from 'vitest';
import { logKeysFrom } from './log-keys.ts';
import type { PrintedLogKeys } from './log-keys.ts';

const printed = (length: number, byte: number): string =>
  Buffer.from(new Uint8Array(length).fill(byte)).toString('base64');
const good: PrintedLogKeys = {
  vrf: printed(32, 251),
  first: { epoch: 1, root: 'ab'.repeat(32) },
  signers: [printed(1_312, 1), printed(1_312, 2)],
};

describe('the public keys of the log, as an application carries them', () => {
  it('are read as they are printed', () => {
    const { vrf, first, signers } = logKeysFrom(good);
    expect([...vrf]).toEqual(Array.from({ length: 32 }, () => 251));
    expect(first).toEqual(good.first);
    expect(signers.map((one) => [one.length, one[0]])).toEqual([
      [1_312, 1],
      [1_312, 2],
    ]);
  });
  it.each<[string, Partial<PrintedLogKeys>]>([
    ['a short key', { vrf: printed(31, 1) }],
    ['no base64', { vrf: 'not a key' }],
    ['one key twice', { signers: [printed(1_312, 1), printed(1_312, 1)] }],
    ['no key in reserve', { signers: [printed(1_312, 1)] as unknown as [string, string] }],
    ['a root that is none', { first: { epoch: 1, root: 'ab' } }],
    ['an epoch that is none', { first: { epoch: -1, root: 'ab'.repeat(32) } }],
  ])('are refused with %s', (_what, change) => {
    expect(() => logKeysFrom({ ...good, ...change })).toThrow();
  });
});
