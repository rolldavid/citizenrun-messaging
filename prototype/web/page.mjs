import { measure } from './conversation.mjs';

window.inWorker = () =>
  new Promise((done) => {
    const worker = new Worker('./worker.mjs', { type: 'module' });
    worker.onmessage = ({ data }) => done(data);
    worker.onerror = (e) => done({ error: e.message });
  });
window.inPage = measure;

const database = () =>
  new Promise((done, fail) => {
    const open = indexedDB.open('chat', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('state');
    open.onsuccess = () => done(open.result);
    open.onerror = () => fail(open.error);
  });
const inStore = async (mode, work) => {
  const db = await database();
  return new Promise((done, fail) => {
    const request = work(db.transaction('state', mode).objectStore('state'));
    request.onsuccess = () => done(request.result);
    request.onerror = () => fail(request.error);
  });
};

// The state is stored under a key that cannot be exported.
window.store = async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const secret = new TextEncoder().encode('private keys of a made-up device');
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, secret);
  await inStore('readwrite', (s) => s.put({ key, iv, sealed }, 'device'));
};
// What any other script of the same site can do with it, after a reload.
window.steal = async () => {
  const { key, iv, sealed } = await inStore('readonly', (s) => s.get('device'));
  const exported = await crypto.subtle.exportKey('raw', key).then(
    () => true,
    () => false,
  );
  const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed);
  return { keyCanBeExported: exported, stateReadAnyway: new TextDecoder().decode(text) };
};

// For a browser that nothing steers: `run.mjs` opens it with this mark and waits for the answer.
if (location.hash === '#report') {
  const result = await window.inWorker();
  await window.store();
  const stolen = await window.steal();
  await fetch('/report', { method: 'POST', body: JSON.stringify({ result, stolen }) });
}
