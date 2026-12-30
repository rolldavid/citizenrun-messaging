// The checks of a server, for Node. One copy of the module for a process; every call stands alone.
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

export const checkList = (account, entries) =>
  run(() => JSON.parse(built.checkList(account, all(entries))));
export const checkProof = (device, session, value, signature) =>
  run(() => {
    const { account, device: id, signatureKey } = device;
    built.checkProof(account, id, signatureKey, session, value, signature);
  });
export const checkPackage = (device, bytes) =>
  run(() => built.checkPackage(device.account, device.device, device.signatureKey, bytes));
export const entryHash = (entry) => run(() => built.entryHash(entry));
