import { describe, expect, it } from 'vitest';
import { ProtectedError } from '../types.ts';
import { openBy } from './by-call.ts';
import { connect } from './in-worker.ts';
import type { CoreWorker } from './in-worker.ts';

const open = {
  account: 'ann',
  deviceClass: 'web',
  keep: 'trusted',
  records: [],
  log: null,
} as const;

/** A worker that answers as told. */
function worker(answer: (name: string) => object | null) {
  const asked: string[] = [];
  const self: CoreWorker & { ended: boolean } = {
    ended: false,
    onmessage: null,
    onerror: null,
    terminate: () => (self.ended = true),
    postMessage: (message) => {
      const { id, name } = message as { id: number; name: string };
      asked.push(name);
      const data = answer(name);
      if (data !== null) queueMicrotask(() => self.onmessage?.({ data: { id, ...data } }));
    },
  };
  return { self, asked };
}

describe('a core in a worker', () => {
  it('gives answers and codes back, and ends the worker with it', async () => {
    const { self, asked } = worker((name) =>
      name === 'open'
        ? { answer: 'phone' }
        : name === 'close'
          ? {}
          : { error: 'chat_not_open and a text' },
    );
    const core = await openBy(() => connect(self))(open);
    expect(core.device).toEqual({ account: 'ann', device: 'phone', deviceClass: 'web' });
    // Whatever is not a code says nothing about itself.
    await expect(core.chats.status('chat', 1)).rejects.toEqual(new ProtectedError('internal'));
    await core.close();
    expect(self.ended).toBe(true);
    expect(asked).toEqual(['open', 'chats.status', 'close']);
  });

  it('fails at once when the worker cannot be loaded, and for every call after that', async () => {
    const { self } = worker(() => null);
    const door = connect(self);
    const opening = openBy(() => door)(open);
    self.onerror?.({});
    await expect(opening).rejects.toEqual(new ProtectedError('internal'));
    await expect(door.call('begin', '{}')).rejects.toThrow('internal');
    expect(self.ended).toBe(true);
  });
});
