import { registerRootComponent, requireNativeModule } from 'expo';
import { createElement, useEffect, useState } from 'react';
import { AppState, Text } from 'react-native';

// Tries the module on a real system: a device opens, is found again with its records, and is erased.
// The result goes to the log of the system in one line that run-ios.sh and run-android.sh look for.

const ANN = '00000000-0000-4000-8000-000000000001';
const NOW = Math.floor(Date.now() / 1000);

function expect(what, isRight) {
  if (!isRight) throw new Error(what);
}
/** The last one in the log is the one that did not end. */
const step = (name) => globalThis.console.log(`protected-core-step: ${name}`);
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
  const ask = (options) =>
    core.call(
      handle,
      'recovery.create',
      JSON.stringify({ secret: { type: 'ask', options: JSON.stringify(options) }, now: NOW }),
    );
  step('a wrong question');
  const wrong = await ask({ rpId: 'example.org' });
  step('a passkey');
  expect(`a question without its parts: ${wrong.error}`, wrong.error === 'malformed');
  const options = { challenge: 'AQIDBAUGBwgJCgsMDQ4PEA', rpId: 'example.org' };
  const none = await within(60, ask(options));
  expect(
    `no passkey: ${JSON.stringify(none)}`,
    ['passkey_unsupported', 'passkey_cancelled'].includes(none.error) &&
      Object.keys(none).length === 1,
  );
  return none.error;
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

  const first = await answerOf(open([]), 'open');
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
  step('a passkey, answered');
  await answerOf(core.close(first.handle), 'close');
  expect(
    'nothing after closing',
    (await core.call(first.handle, 'begin', '{}')).error === 'internal',
  );

  // The key is found again, and only this one opens the records.
  const again = await answerOf(open(records), 'open again');
  expect('the same device', again.answer === first.answer);
  expect('no kept key', (await open(records, false)).error === 'keys_unavailable');
  await answerOf(core.erase(again.handle), 'erase');
  expect('no key after erasing', (await open(records)).error === 'state_damaged');

  // One key for each opening that is not kept.
  const passing = await answerOf(open([], false), 'open for this time');
  await answerOf(core.close(passing.handle), 'close');
  const { answer: folder } = await answerOf(core.storeDirectory(), 'storeDirectory');
  expect('a folder', folder.startsWith('/') && folder.endsWith('/protected'));
  return `ok, begin took ${took} ms, without a passkey: ${passkey}`;
}

function Check() {
  const [result, setResult] = useState('running');
  useEffect(() => {
    run()
      .catch((error) => `failed, ${error.message}`)
      .then((text) => {
        setResult(text);
        globalThis.console.error(`protected-core-check: ${text}`);
        // The simulator reaches the computer it runs on.
        globalThis
          .fetch('http://localhost:8099/', { method: 'POST', body: text })
          .catch(() => undefined);
      });
  }, []);
  return createElement(Text, { style: { marginTop: 100 } }, result);
}

registerRootComponent(Check);
