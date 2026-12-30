import { registerRootComponent, requireNativeModule } from 'expo';
import { createElement, useEffect, useState } from 'react';
import { Text } from 'react-native';

// Tries the module on a real system: a device opens, is found again with its records, and is erased.
// The result goes to the log of the system in one line that check.sh looks for.

const ANN = '00000000-0000-4000-8000-000000000001';
const NOW = Math.floor(Date.now() / 1000);

function expect(what, isRight) {
  if (!isRight) throw new Error(what);
}
async function answerOf(promise, what) {
  const { answer, error, handle } = await promise;
  expect(`${what}: ${error}`, error === undefined);
  return { answer, handle };
}

async function run() {
  const core = requireNativeModule('ProtectedCore');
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
  return `ok, begin took ${took} ms`;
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
