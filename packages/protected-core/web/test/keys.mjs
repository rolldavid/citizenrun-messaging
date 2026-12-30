// The worker with a browser that is not one: the key of the records counts as stored when its transaction
// is complete, and not when the browser has said yes to the request. `node web/test/keys.mjs`.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import process from 'node:process';
import { setImmediate } from 'node:timers/promises';
import { URL } from 'node:url';

const { crypto, TextEncoder } = globalThis;
/** What the worker asked of the database, in order, and whether its next writing ends well. */
const asked = [];
let end = 'complete';
const kept = new Map();
const later = (work) => void setImmediate().then(work);

function transaction(_store, mode, options) {
  asked.push([mode, options?.durability]);
  const one = { oncomplete: null, onabort: null };
  const request = (work) => {
    const answer = { onsuccess: null, onerror: null, result: undefined };
    later(() => {
      answer.result = work();
      answer.onsuccess?.();
      if (mode === 'readonly' || end === 'complete') later(() => one.oncomplete?.());
      if (mode === 'readwrite' && end === 'abort') later(() => one.onabort?.());
    });
    return answer;
  };
  one.objectStore = () => ({
    get: (key) => request(() => kept.get(key)),
    put: (value, key) => request(() => void kept.set(key, value)),
    delete: (key) => request(() => void kept.delete(key)),
  });
  return one;
}
const indexedDB = {
  open() {
    const opening = { onsuccess: null, result: { transaction, close: () => undefined } };
    later(() => opening.onsuccess?.());
    return opening;
  },
};
const answers = new Map();
const self = { postMessage: ({ id, ...answer }) => answers.set(id, answer), onmessage: null };
globalThis.inTest = { indexedDB, crypto, self, URL, TextEncoder };

registerHooks({
  resolve(name, context, next) {
    const isOurs = name === './browser.mjs' || name === './protected_core_web.js';
    return isOurs ? { url: `ours:${name}`, shortCircuit: true } : next(name, context);
  },
  load(url, context, next) {
    if (!url.startsWith('ours:')) return next(url, context);
    const source = url.endsWith('browser.mjs')
      ? 'export const { indexedDB, crypto, self, URL, TextEncoder } = globalThis.inTest;'
      : `export default async () => undefined;
         export class Device { device() { return 'opened'; } free() {} }`;
    return { format: 'module', source, shortCircuit: true };
  },
});
await import(new URL('../js/worker.mjs', import.meta.url).href);

let id = 0;
/** What the worker has answered once nothing moves any more; undefined while it still waits. */
async function ask(name, input) {
  id += 1;
  self.onmessage({ data: { id, name, input, keep: 'trusted' } });
  for (let turn = 0; turn < 200; turn += 1) await setImmediate();
  return answers.get(id);
}
const open = (account) => ask('open', JSON.stringify({ account, records: [] }));

assert.deepEqual(await open('ann'), { answer: 'opened' });
assert.deepEqual(asked, [
  ['readonly', 'strict'],
  ['readwrite', 'strict'],
]);
await ask('close');

end = 'abort';
assert.deepEqual(await open('ben'), { error: 'keys_unavailable' });

end = 'never';
assert.equal(await open('cat'), undefined);

process.stdout.write('the key of a browser counts as stored when it is on the disk\n');
