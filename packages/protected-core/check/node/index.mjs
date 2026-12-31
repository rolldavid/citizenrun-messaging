// The checks of a server, for Node. One copy of the module for a process; every call stands alone.
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import * as built from './protected_core_check.js';

built.initSync({
  module: readFileSync(new URL('./protected_core_check_bg.wasm', import.meta.url)),
});

/** Carries one of the codes of the interface in `code`. */
export class CheckError extends Error {
  name = 'CheckError';
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const run = (work) => {
  try {
    return work();
  } catch (error) {
    // A failure of the module itself says nothing about the bytes and is never a yes.
    throw new CheckError(/^[a-z_]+$/.test(error?.message) ? error.message : 'internal');
  }
};
const all = (entries) => {
  const list = new built.Entries();
  for (const entry of entries) {
    list.add(entry);
  }
  return list;
};

const listOf = (answer) => {
  const { state, ...list } = JSON.parse(answer);
  return { ...list, state: Uint8Array.from(Buffer.from(state, 'hex')) };
};

export const checkList = (account, entries, now) =>
  run(() => listOf(built.checkList(account, all(entries), now)));
export const checkNext = (account, head, state, entries, now) =>
  run(() => {
    const { identity, number, hash } = head;
    return listOf(built.checkNext(account, identity, number, hash, state, all(entries), now));
  });
export const checkSealed = (state, bytes) =>
  run(() => {
    const sealed = JSON.parse(built.checkSealed(state, bytes));
    return sealed.is === 'key' ? { front: null, ...sealed } : sealed;
  });
export const checkProof = (device, session, value, signature) =>
  run(() => {
    const { account, device: id, signatureKey } = device;
    built.checkProof(account, id, signatureKey, session, value, signature);
  });
export const checkPackage = (device, bytes, now) =>
  run(() => {
    const { account, device: id, signatureKey } = device;
    return { expiresAt: built.checkPackage(account, id, signatureKey, bytes, now) };
  });
export const readRoster = (roster) => run(() => ({ people: JSON.parse(built.readRoster(roster)) }));
export const entryHash = (entry) => run(() => built.entryHash(entry));
