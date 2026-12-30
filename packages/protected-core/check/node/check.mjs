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
console.log(`the checks hold; a list of three entries takes ${each.toFixed(1)} ms`);
