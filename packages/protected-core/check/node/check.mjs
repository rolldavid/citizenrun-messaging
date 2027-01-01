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

const two = checks.checkList(v.account, entries.slice(0, 2), v.time);
assert.equal(two.number, 2);
assert.deepEqual(
  two.devices.map((device) => device.device),
  [v.phone, v.tablet],
);
assert.equal(two.devices[0].signatureKey, v.phoneKey);
assert.equal(two.hash, checks.entryHash(entries[1]));
assert.equal(two.newest.request, v.request);
const three = checks.checkList(v.account, entries, v.time);
assert.equal(three.newest.action, 'remove');
assert.equal(three.devices.length, 1);
refuses(/^list_invalid$/, () => checks.checkList(v.account, [entries[0], entries[2]], v.time));
refuses(/^list_invalid$/, () => checks.checkList(v.tablet, entries, v.time));
refuses(/^list_invalid$/, () => checks.checkList(v.account, [], v.time));
for (const at of [0, 9, 200, 2000, 5000]) {
  const bad = entries[1].slice();
  bad[at] ^= 1;
  refuses(/^(malformed|list_invalid|signature_invalid|too_new|wrong_suite)$/, () =>
    checks.checkList(v.account, [entries[0], bad], v.time),
  );
}

// A device that comes in says which list it expects, or that it does not know. Before, it said nothing.
for (const add of [v.earlierAdd, v.unknownAdd]) {
  const list = checks.checkList(v.account, [entries[0], bytes(add)], v.time);
  const named = add === v.unknownAdd;
  assert.deepEqual(
    list.devices,
    two.devices.map((device) => ({ ...device, hasCopyKey: named })),
  );
  assert.notEqual(list.hash, two.hash);
}
refuses(/^list_invalid$/, () =>
  checks.checkList(v.account, [entries[0], bytes(v.addOfAnother)], v.time),
);

// A key that nothing can be sealed for would keep everybody on the list.
refuses(/^list_invalid$/, () =>
  checks.checkList(v.account, [entries[0], bytes(v.uselessAdd)], v.time),
);
assert.deepEqual(
  two.devices.map((device) => device.hasCopyKey),
  [true, true],
);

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
const oneByOne = (account, list, few, now) => {
  let known = checks.checkList(account, list.slice(0, 1), now);
  for (let at = 1; at < list.length; at += few) {
    known = checks.checkNext(account, known, known.state, list.slice(at, at + few), now);
  }
  return known;
};
let same = 0;
const refused = new Map();
const bothWays = (account, list, now = v.time) => {
  const whole = answerOf(() => checks.checkList(account, list, now));
  for (const few of [1, 2]) {
    assert.deepEqual(
      answerOf(() => oneByOne(account, list, few, now)),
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
const next = (account, head, kept, list = [entries[2]], now = v.time) =>
  checks.checkNext(account, head, kept, list, now);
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

// An id that no answer of a server can say, signed as it should be.
for (const entry of v.strange.map(bytes)) {
  refuses(/^list_invalid$/, () => checks.checkList(v.account, [entry], v.time));
}

// A day ahead and no more, by the clock of the server. Both ways say so, for the same entry.
const times = [1, 2, 3].map(
  (count) => checks.checkList(v.account, entries.slice(0, count), v.time).newest.time,
);
const newest = Math.max(...times);
const DAY = 86_400;
checks.checkList(v.account, entries, newest - DAY);
for (const time of times) {
  for (const list of [entries, [entries[0], entries[2]], entries.slice(0, 2)]) {
    for (const off of [-1, 0, 1]) bothWays(v.account, list, time - DAY + off);
  }
}
next(v.account, two, state, [entries[2]], times[2] - DAY);
refuses(/^list_ahead$/, () => checks.checkList(v.account, entries, newest - DAY - 1));
refuses(/^list_ahead$/, () => next(v.account, two, state, [entries[2]], times[2] - DAY - 1));
for (const now of [undefined, Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, 2 ** 60]) {
  refuses(/^malformed$/, () => checks.checkList(v.account, entries, now));
  refuses(/^malformed$/, () => next(v.account, two, state, [entries[2]], now ?? Number.NaN));
}

const key = bytes(v.phoneKey);
const device = { account: v.account, device: v.phone, signatureKey: key };
const given = (text, now = v.time, from = device) => checks.checkPackage(from, bytes(text), now);
const [begins, ends] = [v.time - 2 * DAY, v.time + 84 * DAY];
for (const now of [begins, v.time, ends - 1]) given(v.package, now);
for (const now of [0, begins - 1, ends, ends + 1_000 * DAY]) {
  refuses(/^clock_wrong$/, () => given(v.package, now));
}
refuses(/^malformed$/, () => given(v.longPackage));
// It lacks what our groups demand: whoever takes it into a change loses the whole change.
refuses(/^malformed$/, () => given(v.barePackage));
// As the core once made them: an hour ahead was all, and it is still.
for (const ahead of [0, 1_200, 3_600]) given(v.earlierPackage, v.time - ahead);
for (const ahead of [3_601, 20 * 3_600, 25 * 3_600]) {
  refuses(/^clock_wrong$/, () => given(v.earlierPackage, v.time - ahead));
  given(v.package, v.time - ahead);
}
refuses(/^not_a_member$/, () => given(v.package, v.time, { ...device, device: v.tablet }));
// A signature that does not hold is no matter of the clock.
refuses(/^signature_invalid$/, () =>
  given(
    v.package.replace(/.$/, (last) => (last === '0' ? '1' : '0')),
    ends,
  ),
);
for (const now of [undefined, Number.NaN, -1, 1.5]) {
  refuses(/^malformed$/, () => checks.checkPackage(device, bytes(v.package), now));
}

assert.equal(given(v.package).expiresAt, v.time + 84 * 86_400);

// Who is in a group and as what, from the roster beside an invitation.
const r = JSON.parse(readFileSync(new URL('../rosters.json', import.meta.url), 'utf8'));
assert.deepEqual(checks.readRoster(bytes(r.roster)), { people: r.people });
assert.deepEqual(
  r.people.map(({ role }) => role),
  ['owner', 'admin', 'member', 'invited', 'invited'],
);
assert.deepEqual(checks.readRoster(bytes(r.wide)), { people: r.wide_people });
assert.ok(r.wide_people.some(({ since }) => since === Number.MAX_SAFE_INTEGER));
const everybody = checks.readRoster(bytes(r.full)).people;
assert.equal(new Set(everybody.map(({ account }) => account)).size, 1_000);
for (const { what, code, roster } of r.refused) {
  assert.deepEqual(
    answerOf(() => checks.readRoster(bytes(roster))),
    { code },
    what,
  );
}
refuses(/^malformed$/, () => checks.readRoster(new Uint8Array(2 ** 20)));

const proof = bytes(v.proof.signature);
const value = bytes(v.proof.value);
checks.checkProof(device, v.proof.session, value, proof);
refuses(/^signature_invalid$/, () => checks.checkProof(device, v.tablet, value, proof));
refuses(/^signature_invalid$/, () =>
  checks.checkProof({ ...device, device: v.tablet }, v.proof.session, value, proof),
);
refuses(/^malformed$/, () => checks.checkProof(device, v.proof.session, proof, proof));

// The first day of the tablet: only the touch of the passkey lets it take the phone off.
const four = checks.checkNext(v.account, two, state, [bytes(v.addPasskey)], v.time);
assert.equal(four.newest.touchedBy, null);
const after = (entry) => checks.checkNext(v.account, four, four.state, [bytes(entry)], v.time);
refuses(/^list_invalid$/, () => after(v.withoutTouch));
assert.equal(after(v.withTouch).newest.touchedBy, v.recovery);
refuses(/^list_invalid$/, () => after(v.withTouch.slice(0, -2 * 2_422)));

// The copy of the chats, of which the server opens nothing.
const [copyKey, front] = [v.copyKey, v.front].map(bytes);
const { copy, ...sealedKey } = checks.checkSealed(state, copyKey);
const byPhone = { version: 1, by: v.phone };
const { keyHash } = sealedKey;
assert.match(keyHash, /^[0-9a-f]{96}$/);
assert.deepEqual(sealedKey, { is: 'key', ...byPhone, to: v.tablet, keyHash, front: null });
assert.deepEqual(checks.checkSealed(state, front), {
  is: 'piece',
  copy,
  ...byPhone,
  number: 0,
  revision: 1,
});
for (const sealed of [copyKey, front]) {
  for (let at = 0; at < 260; at += 1) {
    assert.throws(() => checks.checkSealed(state, sealed.with(at, sealed[at] ^ 1)));
  }
  refuses(/^signature_invalid$/, () =>
    checks.checkSealed(state, sealed.with(-1, sealed.at(-1) ^ 1)),
  );
  refuses(/^malformed$/, () => checks.checkSealed(state, sealed.slice(0, -1)));
  // The list has gone on.
  refuses(/^list_older$/, () => checks.checkSealed(four.state, sealed));
  refuses(/^state_old$/, () => checks.checkSealed(new Uint8Array(), sealed));
}

// A list from before the passkeys: only the phone, which added one, has a key for the copy, and the passkey.
const ofBefore = v.listOfBefore.entries.map(bytes);
bothWays(v.account, ofBefore);
const before = checks.checkList(v.account, ofBefore, v.time);
assert.deepEqual(
  before.devices.map(({ device, hasCopyKey }) => [device, hasCopyKey]),
  [
    [v.phone, true],
    [v.tablet, false],
    [v.recovery, true],
  ],
);
const its = v.listOfBefore.copyKeys.map((key) => checks.checkSealed(before.state, bytes(key)));
assert.deepEqual(
  its.map(({ to }) => to),
  [v.phone, v.recovery],
);
assert.equal(its[0].keyHash, its[1].keyHash);
assert.equal(its[0].copy, its[1].copy);
assert.notEqual(its[0].keyHash, keyHash);

// A passkey that a later device added goes without a touch, and no other one, however old the device is.
const { passkeyOfTablet } = v;
const five = [...entries.slice(0, 2), bytes(passkeyOfTablet.entry)];
const off = [passkeyOfTablet.offByPhone, passkeyOfTablet.offByTablet].map(bytes);
const { newest: taken } = checks.checkList(v.account, [...five, off[0]], passkeyOfTablet.time);
assert.deepEqual(
  [taken.action, taken.touchedBy, taken.addedLater],
  ['recovery_remove', null, true],
);
refuses(/^list_invalid$/, () =>
  checks.checkList(v.account, [...five, off[1]], passkeyOfTablet.time),
);
for (const one of off) bothWays(v.account, [...five, one], passkeyOfTablet.time);
assert.equal(three.newest.addedLater, false);

const started = performance.now();
for (let turn = 0; turn < 50; turn += 1) {
  checks.checkList(v.account, entries, v.time);
}
const each = (performance.now() - started) / 50;
const alone = performance.now();
for (let turn = 0; turn < 50; turn += 1) next(v.account, two, state);
const one = (performance.now() - alone) / 50;
console.log(
  `the checks hold, ${String(same)} lists both ways; a list of three entries takes ` +
    `${each.toFixed(1)} ms, one more entry ${one.toFixed(1)} ms`,
);
