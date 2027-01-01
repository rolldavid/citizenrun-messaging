// Whether an older core, which carries no log of keys, reads a text that names a state of one, and answers it.
// `node web/test/log-word.mjs <the older core's dist>`
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';
import { Chat, knowEachOther, Phone } from '../../expo/check/chats.js';

const older = process.argv[2];
if (older === undefined) throw new Error('Name the folder of the older core.');
async function coreIn(folder) {
  const { initSync, Device } = await import(new URL('protected_core_web.js', folder).href);
  initSync({ module: await readFile(new URL('protected_core_web_bg.wasm', folder)) });
  return Device;
}
// A state that the real log has signed.
const vectors = new URL('../../../key-log/rust/check/tests/vectors.txt', import.meta.url);
const lines = (await readFile(vectors, 'utf8')).split('\n').map((line) => line.split(' '));
const words = new Map(lines);
const bytes = (name) => ({ $b: Buffer.from(words.get(name), 'hex').toString('base64url') });
const log = {
  vrf: bytes('vrf'),
  first: { epoch: 1, root: words.get('root1') },
  signers: [bytes('signer')],
};
const signer = createHash('sha384')
  .update(Buffer.from(words.get('signer'), 'hex'))
  .digest('hex');
const given = {
  ...{ state: { epoch: 3, root: words.get('root3') }, time: Number(words.get('time')) },
  ...{ signer, signature: bytes('signature') },
};

const key = randomBytes(32);
const openWith = (Device, keys) => (_account, input) => {
  const device = new Device(JSON.stringify({ ...JSON.parse(input), log: keys }), key.slice());
  return {
    id: device.device(),
    call: (name, say) => device.call(name, say),
    close: () => device.free(),
  };
};
const now = await coreIn(new URL('../dist/', import.meta.url));
const before = await coreIn(pathToFileURL(`${older}/`));
const ann = await new Phone(openWith(now, null)).enter();
const ben = await new Phone(openWith(before, null)).enter();
await knowEachOther([ann, ben]);
const chat = await new Chat('dm').begin(ann, [ben]);
// Ann's application has come to carry the log.
ann.open = openWith(now, log);
await ann.again();
await ann.ask('log.settle', { given });
const { value } = await ann.ask('log.newest');
if (value?.epoch !== 3) throw new Error('Ann names no state.');

async function reads(phone, place, body) {
  const envelope = { chat: chat.chat, period: 1, place, ...chat.queue[place - 1] };
  const { item } = await phone.ask('chats.open', { envelope });
  const said = item.type === 'text' ? JSON.parse(item.content).body : item.error;
  if (said !== body) throw new Error(`${String(said)}, not ${body}`);
}
await chat.write(ann, 'with a state of the log');
for (const one of [ann, ben]) await reads(one, 2, 'with a state of the log');
await chat.write(ben, 'without one');
for (const one of [ann, ben]) await reads(one, 3, 'without one');
process.stdout.write('the older core reads a text that names a log, and is answered\n');
