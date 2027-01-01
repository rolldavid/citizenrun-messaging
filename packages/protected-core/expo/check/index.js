import { registerRootComponent, requireNativeModule } from 'expo';
import { createElement, useEffect, useState } from 'react';
import { AppState, Text } from 'react-native';
import { openMany, tryChats } from './chats.js';

// Tries the module on a real system: a device opens, is found again with its records, and is erased; then
// some people write to each other.
// The result goes to the log of the system in one line that run-ios.sh and run-android.sh look for.

const ANN = '00000000-0000-4000-8000-000000000001';
const NOW = Math.floor(Date.now() / 1000);
const MANY = 50;

function expect(what, isRight) {
  if (!isRight) throw new Error(what);
}
/** The last one in the log is the one that did not end. */
const step = (name) => globalThis.console.log(`protected-core-step: ${name}`);
const pause = (seconds) =>
  new Promise((resolve) => globalThis.setTimeout(resolve, seconds * 1_000));
/** What gives no answer must not be waited for, a window nobody closes for one. */
const within = (seconds, promise) =>
  Promise.race([
    promise,
    new Promise((resolve) =>
      globalThis.setTimeout(() => resolve({ error: 'no answer' }), seconds * 1_000),
    ),
  ]);
async function answerOf(promise, what) {
  step(`${what}, asked`);
  const { answer, error, handle } = await within(60, promise);
  step(`${what}, answered`);
  expect(`${what}: ${error}`, error === undefined);
  return { answer, handle };
}

/** No passkey is there: what counts is a code of ours, and that nothing of the system comes with it. */
async function askPasskey(core, handle) {
  const ask = (options, isForChats = true) => core.askPasskey(JSON.stringify(options), isForChats);
  step('a wrong question');
  for (const { error } of [
    await ask({ rpId: 'example.org' }),
    await core.makePasskey(JSON.stringify({ challenge: 'AQID', rp: { id: 'example.org' } }), false),
  ]) {
    expect(`a question without its parts: ${error}`, error === 'malformed');
  }
  // What no window gave has no name here.
  const secret = { type: 'asked', id: '00000000-0000-4000-8000-000000000001' };
  const held = await core.call(handle, 'recovery.hold', JSON.stringify({ secret, now: NOW }));
  expect(`a name nobody gave: ${held.error}`, held.error === 'passkey_cancelled');
  const forgotten = await core.forgetPasskey(secret.id);
  expect('a name nobody gave is forgotten', forgotten.answer === '' && !('error' in forgotten));
  const options = { challenge: 'AQIDBAUGBwgJCgsMDQ4PEA', rpId: 'example.org' };
  // On a fast start the code runs before its screen is in front.
  for (let waited = 0; AppState.currentState !== 'active' && waited < 20; waited += 1)
    await pause(1);
  const recovery = async () =>
    JSON.stringify(await core.call(handle, 'recovery.state', JSON.stringify({ now: NOW })));
  const before = await recovery();
  const errors = [];
  // Whatever ended the first question, the next one is asked and answered as well.
  for (let asked = 0; asked < 2; asked += 1) {
    step('a passkey, asked');
    const none = await within(60, ask(options, asked === 0));
    step('a passkey, answered');
    expect(
      `no passkey: ${JSON.stringify(none)}`,
      ['passkey_unsupported', 'passkey_cancelled'].includes(none.error) &&
        Object.keys(none).length === 1,
    );
    expect('nothing of a recovery key', (await recovery()) === before);
    errors.push(none.error);
  }
  return errors.join(', ');
}

/** Keys that cannot be reached hold nobody for long, stop nothing else, and are there later. */
async function openAt(core, open, what) {
  for (let asked = 0; asked < 5; asked += 1) {
    step(`${what}, asked`);
    const given = await within(60, open());
    if (given.error !== 'keys_unavailable') return answerOf(Promise.resolve(given), what);
    step('no keys');
    const { error } = await within(2, core.storeDirectory());
    expect(`beside keys that cannot be reached: ${error}`, error === undefined);
    await pause(5);
  }
  throw new Error(`${what}: keys_unavailable`);
}

/** A file goes from disk to disk and back. Expo's own module writes the first and reads the last. */
async function tryFiles(core, handle) {
  const { FileSystemFile } = requireNativeModule('FileSystem');
  const fileOf = (path) => new FileSystemFile(encodeURI(`file://${path}`));
  const call = async (name, input) => {
    const { answer } = await answerOf(core.call(handle, name, JSON.stringify(input)), name);
    return JSON.parse(answer).value;
  };
  const whole = async (name, input) => {
    const { job } = await call(name, input);
    for (;;) {
      const { done } = await call('disk.step', { job });
      if (done !== null) return done;
    }
  };
  step('files from disk to disk');
  const { answer: folder } = await answerOf(core.filesDirectory(), 'filesDirectory');
  const from = `${folder}/opened/words`;
  const words = 'some words. '.repeat(700_000);
  fileOf(from).create();
  fileOf(from).writeSync(words);
  const start = Date.now();
  const sealed = await whole('disk.seal', { from, folder: `${folder}/sealed` });
  const between = Date.now();
  const input = { handle: sealed.handle, from: sealed.file, folder: `${folder}/opened` };
  const opened = await whole('disk.open', { ...input, extension: 'txt' });
  const end = Date.now();
  expect('a file comes back as it was', fileOf(opened.file).textSync() === words);
  expect('sealed bytes are more', fileOf(sealed.file).size > words.length);
  expect('an ending', opened.file.endsWith('.txt'));
  const missing = await core.call(
    handle,
    'disk.seal',
    JSON.stringify({ from: `${from} no`, folder }),
  );
  expect(`a file that is not there: ${missing.error}`, missing.error === 'file_missing');
  return {
    isLeft: () => fileOf(opened.file).exists || fileOf(sealed.file).exists,
    took: `${words.length} bytes sealed in ${between - start} and opened in ${end - between} ms`,
  };
}

/** The module as chats.js wants it. */
function doorsOf(core) {
  const given = async (promise) => {
    const { answer, error, handle } = await promise;
    if (error !== undefined) throw new Error(error);
    return { answer, handle };
  };
  return async (...input) => {
    const { answer: id, handle } = await given(core.open(...input));
    return {
      id,
      call: async (name, words) => (await given(core.call(handle, name, words))).answer,
      close: () => given(core.close(handle)),
      erase: () => given(core.erase(handle)),
    };
  };
}

async function run() {
  globalThis.console.error('protected-core-started');
  globalThis.setInterval(
    () => step(`a timer runs, the application is ${AppState.currentState}`),
    5_000,
  );
  AppState.addEventListener('change', (state) => step(`the application is ${state}`));
  step(`load, the application is ${AppState.currentState}`);
  const core = requireNativeModule('ProtectedCore');
  step('loaded');
  const input = (records) => JSON.stringify({ account: ANN, deviceClass: 'ios', records });
  const open = (records, isKept = true) =>
    core.open(ANN, input(records), isKept, records.length > 0);

  const first = await openAt(core, () => open([]), 'open');
  const start = Date.now();
  const begun = await answerOf(
    core.call(first.handle, 'begin', JSON.stringify({ now: NOW })),
    'begin',
  );
  const took = Date.now() - start;
  const { state, writes } = JSON.parse(begun.answer);
  const records = writes.filter(({ value }) => value !== null);
  expect('a new device', state === 'new' && records.length > 0);
  const wrong = await core.call(first.handle, 'begin', '{');
  expect('a code for what is refused', wrong.error === 'malformed' && !('answer' in wrong));
  const passkey = await askPasskey(core, first.handle);
  await answerOf(core.close(first.handle), 'close');
  expect(
    'nothing after closing',
    (await core.call(first.handle, 'begin', '{}')).error === 'internal',
  );

  // The key is found again, and only this one opens the records.
  const again = await openAt(core, () => open(records), 'open again');
  expect('the same device', again.answer === first.answer);
  // Also when keys that came too late were asked for before: they open nothing beside it.
  expect('one core for each opening', again.handle === first.handle + 1);
  expect('no kept key', (await open(records, false)).error === 'keys_unavailable');
  const files = await tryFiles(core, again.handle);
  await answerOf(core.erase(again.handle), 'erase');
  expect('no file after erasing', !files.isLeft());
  expect('no key after erasing', (await open(records)).error === 'state_damaged');

  // One key for each opening that is not kept.
  const passing = await answerOf(open([], false), 'open for this time');
  await answerOf(core.close(passing.handle), 'close');
  const { answer: folder } = await answerOf(core.storeDirectory(), 'storeDirectory');
  expect('a folder', folder.startsWith('/') && folder.endsWith('/protected'));

  const tried = await within(90, tryChats(doorsOf(core), step));
  expect(`people write to each other: ${tried?.error}`, tried === undefined);
  step(`${MANY} chats`);
  const { times, bytes, error } = await within(90, openMany(doorsOf(core), MANY));
  expect(`${MANY} chats: ${error}`, error === undefined);
  const many = `${MANY} chats of ${bytes} bytes: ${JSON.stringify(times)} ms`;
  return `ok, begin took ${took} ms, without a passkey: ${passkey}, ${files.took}, ${many}`;
}

async function report() {
  const text = await run().catch((error) => `failed, ${error.message}`);
  globalThis.console.error(`protected-core-check: ${text}`);
  // The simulator reaches the computer it runs on.
  globalThis.fetch('http://localhost:8099/', { method: 'POST', body: text }).catch(() => undefined);
  return text;
}

/** One check for each process: Android may end the screen and show a new one while it goes on. */
let reported;

function Check() {
  const [result, setResult] = useState('running');
  useEffect(() => {
    reported ??= report();
    reported.then(setResult);
  }, []);
  return createElement(Text, { style: { marginTop: 100 } }, result);
}

registerRootComponent(Check);
