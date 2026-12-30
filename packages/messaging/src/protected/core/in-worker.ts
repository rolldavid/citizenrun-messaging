import type { CoreDoor } from './by-call.ts';

/** What is used of a worker of the browser. */
export type CoreWorker = {
  postMessage: (message: unknown) => void;
  terminate: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
};
type Answer = { id: number; answer?: string; error?: string };

/**
 * Starts the worker of a core. `address` is that of `worker.mjs` on the application's own site, with
 * the other built files beside it. Nothing is fetched before this is called, so an application calls it
 * when somebody opens the private chats and not when it starts.
 */
export function startWorker(address: string): CoreWorker {
  const { Worker } = globalThis as unknown as {
    Worker: new (address: string, options: { type: 'module' }) => CoreWorker;
  };
  return new Worker(address, { type: 'module' });
}

/** The door to a core in a worker. A worker that fails answers every call with `internal` from then on. */
export function connect(worker: CoreWorker): CoreDoor {
  type Call = { resolve: (answer: string) => void; reject: (error: Error) => void };
  const waiting = new Map<number, Call>();
  let isOver = false;
  let count = 0;
  const stop = (): void => {
    isOver = true;
    worker.terminate();
    for (const { reject } of waiting.values()) reject(new Error('internal'));
    waiting.clear();
  };
  worker.onmessage = ({ data }) => {
    const { id, answer, error } = data as Answer;
    const call = waiting.get(id);
    waiting.delete(id);
    if (error === undefined) call?.resolve(answer ?? '');
    else call?.reject(new Error(error));
  };
  worker.onerror = stop;

  const ask = (name: string, input = '', keep?: 'trusted' | 'session'): Promise<string> =>
    new Promise((resolve, reject) => {
      if (isOver) {
        reject(new Error('internal'));
        return;
      }
      count += 1;
      waiting.set(count, { resolve, reject });
      worker.postMessage({ id: count, name, input, keep });
    });
  const end = async (name: string): Promise<void> => {
    try {
      await ask(name);
    } finally {
      stop();
    }
  };
  return {
    open: (input, keep) => ask('open', input, keep),
    call: (name, input) => ask(name, input),
    close: () => end('close'),
    erase: () => end('erase'),
  };
}
