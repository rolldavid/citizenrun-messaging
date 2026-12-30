// Runs the built checks against check/vectors.json. `node check/node/check.mjs` after `sh build.sh check`.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import * as checks from '../dist/index.mjs';

const v = JSON.parse(readFileSync(new URL('../vectors.json', import.meta.url), 'utf8'));
const bytes = (text) => Uint8Array.from(Buffer.from(text, 'hex'));
const entries = v.entries.map(bytes);
const refuses = (code, work) =>
  assert.throws(work, (error) => error instanceof checks.CheckError && code.test(error.code));

const two = checks.checkList(v.account, entries.slice(0, 2));
assert.equal(two.number, 2);
assert.deepEqual(
  two.devices.map((device) => device.device),
  [v.phone, v.tablet],
);
assert.equal(two.devices[0].signatureKey, v.phoneKey);
assert.equal(two.hash, checks.entryHash(entries[1]));
assert.equal(two.newest.request, v.request);
const three = checks.checkList(v.account, entries);
assert.equal(three.newest.action, 'remove');
assert.equal(three.devices.length, 1);
refuses(/^list_invalid$/, () => checks.checkList(v.account, [entries[0], entries[2]]));
refuses(/^list_invalid$/, () => checks.checkList(v.tablet, entries));
refuses(/^list_invalid$/, () => checks.checkList(v.account, []));
for (const at of [0, 9, 200, 2000, 5000]) {
  const bad = entries[1].slice();
  bad[at] ^= 1;
  refuses(/^(malformed|list_invalid|signature_invalid|too_new|wrong_suite)$/, () =>
    checks.checkList(v.account, [entries[0], bad]),
  );
}

// One entry after the other, from what was kept beside the one before, says the same as the whole list.
const answerOf = (work) => {
  try {
    return { list: work() };
  } catch (error) {
    assert.ok(error instanceof checks.CheckError);
    return { code: error.code };
  }
};
/** At once `few` entries, as when somebody comes back with two of them. */
const oneByOne = (account, list, few = 1) => {
  let known = checks.checkList(account, list.slice(0, 1));
  for (let at = 1; at < list.length; at += few) {
    known = checks.checkNext(account, known, known.state, list.slice(at, at + few));
  }
  return known;
};
let same = 0;
const refused = new Map();
const bothWays = (account, list) => {
  const whole = answerOf(() => checks.checkList(account, list));
  for (const few of [1, 2]) {
    assert.deepEqual(
      answerOf(() => oneByOne(account, list, few)),
      whole,
    );
  }
  if (whole.code) refused.set(whole.code, (refused.get(whole.code) ?? 0) + 1);
  same += 1;
};
for (const order of [
  [0],
  [0, 1],
  [0, 1, 2],
  [0, 2],
  [0, 1, 1],
  [0, 0],
  [1],
  [1, 2],
  [0, 1, 2, 1],
]) {
  bothWays(
    v.account,
    order.map((at) => entries[at]),
  );
  bothWays(
    v.tablet,
    order.map((at) => entries[at]),
  );
}
// A small generator with a fixed start, so that a failure comes back.
let seed = 20_261;
const below = (most) => {
  seed = (seed * 48_271) % 2_147_483_647;
  return seed % most;
};
const spoil = (entry) => {
  const at = below(entry.length);
  const ways = [
    () => entry.with(at, entry[at] ^ (1 << below(8))),
    // The first 200 bytes hold the numbers, names and lengths.
    () => entry.with(at % 200, below(256)),
    () => entry.slice(0, at),
    () => Uint8Array.from([...entry, below(256)]),
    () => Uint8Array.from({ length: below(400) }, () => below(256)),
  ];
  return ways[below(ways.length)]();
};
for (let turn = 0; turn < 3_000; turn += 1) {
  const list = entries.slice();
  const at = below(list.length);
  list[at] = spoil(list[at]);
  bothWays(v.account, list);
}
assert.ok(refused.size >= 5, [...refused.keys()].join());

// What was kept counts for this very list, in this version, and undamaged. Else the whole list is read.
const { state } = two;
const next = (account, head, kept, list = [entries[2]]) =>
  checks.checkNext(account, head, kept, list);
assert.deepEqual(next(v.account, two, state), three);
refuses(/^list_invalid$/, () => next(v.account, two, state, []));
for (const head of [
  { ...two, number: 1 },
  { ...two, number: 2 + 2 ** 32 },
  { ...two, hash: three.hash },
  { ...two, identity: two.hash },
]) {
  refuses(/^state_old$/, () => next(v.account, head, state));
}
refuses(/^state_old$/, () => next(v.tablet, two, state));
refuses(/^state_old$/, () => next(v.account, two, three.state));
refuses(/^state_old$/, () => next(v.account, two, new Uint8Array()));
refuses(/^state_old$/, () => next(v.account, two, new Uint8Array(40_000)));
for (let at = 0; at < state.length; at += 1) {
  refuses(/^state_old$/, () => next(v.account, two, state.slice(0, at)));
  refuses(/^state_old$/, () => next(v.account, two, state.with(at, state[at] ^ 1)));
}

const key = bytes(v.phoneKey);
const device = { account: v.account, device: v.phone, signatureKey: key };
checks.checkPackage(device, bytes(v.package));
refuses(/^not_a_member$/, () =>
  checks.checkPackage({ ...device, device: v.tablet }, bytes(v.package)),
);

const proof = bytes(v.proof.signature);
const value = bytes(v.proof.value);
checks.checkProof(device, v.proof.session, value, proof);
refuses(/^signature_invalid$/, () => checks.checkProof(device, v.tablet, value, proof));
refuses(/^signature_invalid$/, () =>
  checks.checkProof({ ...device, device: v.tablet }, v.proof.session, value, proof),
);
refuses(/^malformed$/, () => checks.checkProof(device, v.proof.session, proof, proof));

const started = performance.now();
for (let turn = 0; turn < 50; turn += 1) {
  checks.checkList(v.account, entries);
}
const each = (performance.now() - started) / 50;
const alone = performance.now();
for (let turn = 0; turn < 50; turn += 1) next(v.account, two, state);
const one = (performance.now() - alone) / 50;
console.log(
  `the checks hold, ${String(same)} lists both ways; a list of three entries takes ` +
    `${each.toFixed(1)} ms, one more entry ${one.toFixed(1)} ms`,
);
