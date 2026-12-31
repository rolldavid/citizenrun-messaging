// The worker of a browser as it is, which beside that says how much memory the core has taken.
import '../dist/worker.mjs';
import init from '../dist/protected_core_web.js';
import { self } from '../dist/browser.mjs';

const answer = self.onmessage;
self.onmessage = (event) => {
  if (event.data?.name !== 'memory') return answer(event);
  const given = event.data.id;
  return init().then(({ memory }) => {
    self.postMessage({ id: given, answer: String(memory.buffer.byteLength) });
  });
};
