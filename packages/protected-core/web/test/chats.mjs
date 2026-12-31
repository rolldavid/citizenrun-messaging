// What the application that tries the module of a phone does with chats, here with the module of a browser:
// so its steps are known to be right before a phone takes them.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';
import { openMany, tryChats } from '../../expo/check/chats.js';
import { initSync, Device } from '../dist/protected_core_web.js';

initSync({
  module: await readFile(new URL('../dist/protected_core_web_bg.wasm', import.meta.url)),
});
const { stdout } = process;
const keys = new Map();
const open = async (account, input, isKept, hasRecords) => {
  const key = hasRecords ? keys.get(account) : randomBytes(32);
  if (isKept) keys.set(account, key);
  const device = new Device(input, Uint8Array.from(key));
  return {
    id: device.device(),
    call: async (name, words) => device.call(name, words),
    close: async () => device.free(),
    erase: async () => {
      keys.delete(account);
      device.free();
    },
  };
};
await tryChats(open, (name) => stdout.write(`${name}\n`));
const { times, bytes } = await openMany(open, 50);
stdout.write(`50 chats: ${JSON.stringify(times)} ms, ${bytes} bytes\n`);
