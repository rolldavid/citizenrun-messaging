import { describe, expect, it } from 'vitest';
import { phoneCore } from './in-native.ts';
import type { NativeCore } from './in-native.ts';

const ANN = '00000000-0000-4000-8000-000000000001';
const HANDLE = new Uint8Array([1, 2]);
const refused = (code: string) => ({ code });
type Steps = (string | { doneBytes: number; done: object | null })[];

/** A phone whose module takes two steps for a file, or answers as the test says. */
async function phone(steps: Steps, more: Partial<NativeCore> = {}) {
  const asked: [string, Record<string, unknown>][] = [];
  const left = [...steps];
  const native: NativeCore = {
    open: () => Promise.resolve({ handle: 1, answer: 'phone' }),
    call(_, name, input) {
      asked.push([name, JSON.parse(input) as Record<string, unknown>]);
      const begun = { job: 5, plainBytes: 100, sealedBytes: 132, readBytes: 100 };
      const value = name === 'disk.step' ? left.shift() : name === 'disk.stop' ? null : begun;
      if (typeof value === 'string') return Promise.resolve({ error: value });
      return Promise.resolve({ answer: JSON.stringify({ self: 'phone', value }) });
    },
    close: () => Promise.resolve({ answer: '' }),
    erase: () => Promise.resolve({ answer: '' }),
    storeDirectory: () => Promise.resolve({ answer: '/store' }),
    filesDirectory: () => Promise.resolve({ answer: '/the cache/files' }),
    ...more,
  };
  const input = { account: ANN, deviceClass: 'ios', keep: 'session', log: null } as const;
  const { files } = await phoneCore(native).open({ ...input, records: [] });
  if (files.onDisk === null) throw new Error('a phone has files');
  return { onDisk: files.onDisk, asked, names: () => asked.map(([name]) => name) };
}
const half = { doneBytes: 60, done: null };
const whole = (handle: object | null) => ({
  doneBytes: 100,
  done: { file: '/the cache/files/sealed/a b', handle },
});

describe('a file from disk to disk', () => {
  it('is sealed in steps, and says how far it is', async () => {
    const { onDisk, asked } = await phone([half, whole({ $b: 'AQI' })]);
    const seen: number[][] = [];
    const made = await onDisk.seal('file:///photos/one%20of%20them.jpg', {
      progress: (...of) => seen.push(of),
    });
    expect(made).toEqual({
      handle: HANDLE,
      file: 'file:///the%20cache/files/sealed/a%20b',
      plainBytes: 100,
      sealedBytes: 132,
    });
    expect(seen).toEqual([
      [60, 100],
      [100, 100],
    ]);
    const from = '/photos/one of them.jpg';
    expect(asked).toEqual([
      ['disk.seal', { from, folder: '/the cache/files/sealed' }],
      ['disk.step', { job: 5 }],
      ['disk.step', { job: 5 }],
    ]);
  });

  it('is opened into a folder of its own, with the ending it is asked for', async () => {
    const { onDisk, asked } = await phone([whole(null)]);
    const opened = await onDisk.open(HANDLE, 'file:///sealed', { extension: 'jpg' });
    expect(opened).toEqual({ file: 'file:///the%20cache/files/sealed/a%20b', plainBytes: 100 });
    const folder = '/the cache/files/opened';
    const input = { from: '/sealed', folder, handle: { $b: 'AQI' }, extension: 'jpg' };
    expect(asked[0]).toEqual(['disk.open', input]);
  });

  it('ends when it is stopped or refused, and leaves nothing behind', async () => {
    const stop = new AbortController();
    const stopped = await phone([half, half, half]);
    const work = stopped.onDisk.seal('file:///a', {
      progress: () => {
        stop.abort();
      },
      signal: stop.signal,
    });
    await expect(work).rejects.toMatchObject(refused('file_cancelled'));
    expect(stopped.names()).toEqual(['disk.seal', 'disk.step', 'disk.stop']);
    // During the last step, when the file is whole.
    const last = new AbortController();
    const atTheEnd = await phone([whole(null)]);
    const opened = atTheEnd.onDisk.open(HANDLE, 'file:///a', {
      progress: () => {
        last.abort();
      },
      signal: last.signal,
    });
    await expect(opened).rejects.toMatchObject(refused('file_cancelled'));
    expect(atTheEnd.names()).toEqual(['disk.open', 'disk.step', 'disk.stop']);
    const late = await phone([]);
    await expect(
      late.onDisk.open(HANDLE, 'file:///a', { signal: stop.signal }),
    ).rejects.toMatchObject(refused('file_cancelled'));
    expect(late.asked).toEqual([]);

    const full = await phone([half, 'storage_full']);
    await expect(full.onDisk.seal('file:///a')).rejects.toMatchObject(refused('storage_full'));
    expect(full.names()).toEqual(['disk.seal', 'disk.step', 'disk.step', 'disk.stop']);
  });

  it('takes files by their address, and needs a folder', async () => {
    const { onDisk, asked } = await phone([]);
    for (const from of ['/a', 'content://a/b', 'file://host/a', 'file:///%', '']) {
      await expect(onDisk.seal(from)).rejects.toMatchObject(refused('malformed'));
    }
    expect(asked).toEqual([]);
    const without = await phone([], {
      filesDirectory: () => Promise.resolve({ error: 'internal' }),
    });
    await expect(without.onDisk.seal('file:///a')).rejects.toMatchObject(refused('internal'));
  });
});
