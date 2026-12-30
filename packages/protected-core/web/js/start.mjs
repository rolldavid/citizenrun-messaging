/** Starts the worker beside this file. */
export default function startWorker() {
  const { Worker, URL } = globalThis;
  return new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
}
