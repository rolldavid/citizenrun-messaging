// The page's side: starts the worker and speaks with it. `openBy` of the messaging package makes a core
// out of what `connect` gives.
export { default as startWorker } from './start.mjs';

/** `worker` has loaded `worker.mjs`, however the application bundles it. */
export function connect(worker) {
  const waiting = new Map();
  let count = 0;
  const stop = () => {
    for (const { reject } of waiting.values()) reject(new Error('internal'));
    waiting.clear();
  };
  worker.onmessage = ({ data }) => {
    const call = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.error === undefined) call?.resolve(data.answer);
    else call?.reject(new Error(data.error));
  };
  worker.onerror = stop;
  const ask = (name, input, keep) =>
    new Promise((resolve, reject) => {
      count += 1;
      waiting.set(count, { resolve, reject });
      worker.postMessage({ id: count, name, input, keep });
    });
  const end = async (name) => {
    try {
      await ask(name);
    } finally {
      worker.terminate();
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
