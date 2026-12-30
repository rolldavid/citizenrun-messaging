// Two made-up devices talk to each other. Reports times in milliseconds and bytes.
export async function measure() {
const t0 = performance.now();
const { default: init, Chat } = await import('./pkg/private_chat_web.js');
const response = await fetch('./pkg/private_chat_web_bg.wasm');
const bytes = await response.arrayBuffer();
const t1 = performance.now();
const wasm = await init({ module_or_path: bytes });
const t2 = performance.now();

const utf8 = (s) => new TextEncoder().encode(s);
const room = utf8('room-1');
const times = {};
const timed = (what, f) => {
  const start = performance.now();
  const value = f();
  (times[what] ??= []).push(performance.now() - start);
  return value;
};
const middle = (list) => [...list].sort((a, b) => a - b)[list.length >> 1];

try {
  const ada = timed('make a device identity', () => new Chat(utf8('ada/1')));
  let ben = new Chat(utf8('ben/1'));
  const pack = timed('key package', () => ben.keyPackage());
  ada.start(room);
  const made = timed('add a device', () => ada.change(room, pack, undefined));
  ada.accepted(room);
  const firstText = performance.now();
  timed('join', () => ben.join(made.welcome, ada.tree(room)));
  for (let i = 0; i < 50; i += 1) {
    const sent = timed('send', () => ada.send(room, utf8(`message ${i}`)));
    const got = timed('read', () => ben.receive(room, sent));
    if (new TextDecoder().decode(got.body) !== `message ${i}`) throw new Error('wrong text');
  }
  for (let i = 0; i < 10; i += 1) {
    const change = timed('new keys, make commit', () => ada.change(room, undefined, undefined));
    ada.accepted(room);
    timed('new keys, read commit', () => ben.receive(room, change.commit));
  }
  const state = timed('save', () => ben.save());
  ben = timed('restore', () => Chat.restore(state));
  const out = ada.change(room, undefined, utf8('ben/1'));
  ada.accepted(room);
  const secret = ada.send(room, utf8('without ben'));
  let shut = false;
  try {
    ben.receive(room, secret);
  } catch {
    shut = true;
  }
  const last = ben.receive(room, out.commit).kind;
  const small = wasm.memory.buffer.byteLength;

  // The largest group that is comfortable to build in a page: enough to see how it grows.
  const big = utf8('room-2');
  const members = 64;
  ada.start(big);
  const start = performance.now();
  for (let i = 1; i < members; i += 1) {
    ada.change(big, new Chat(utf8(`m-${i}/1`)).keyPackage(), undefined);
    ada.accepted(big);
  }
  const grown = performance.now() - start;
  const late = new Chat(utf8('late/1'));
  const welcome = ada.change(big, late.keyPackage(), undefined).welcome;
  ada.accepted(big);
  const tree = ada.tree(big);
  timed('join a group of 65 devices', () => late.join(welcome, tree));
  timed('send in a group of 65 devices', () => ada.send(big, utf8('hello')));

  return {
    wasmBytes: bytes.byteLength,
    loadMs: t1 - t0,
    compileAndStartMs: t2 - t1,
    firstConversationMs: firstText - t2,
    removedDeviceIsShutOut: shut,
    removedDeviceSees: last,
    memoryAfterTwoPeople: small,
    memoryAfterGroupOf65: wasm.memory.buffer.byteLength,
    addingSixtyThreeMs: grown,
    times: Object.fromEntries(Object.entries(times).map(([k, l]) => [k, middle(l)])),
  };
} catch (e) {
  return { error: String(e), times };
}
}
