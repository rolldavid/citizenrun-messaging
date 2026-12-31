// The other people of a group, and the server between them, in Node with the same module a browser gets.
// Nothing of this is measured. Bytes stay as the core writes them in JSON, `{ "$b": … }`.
import { Buffer } from 'node:buffer';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL } from 'node:url';

const at = (name) => new URL(`../dist/${name}`, import.meta.url);
const now = () => Math.floor(Date.now() / 1_000);
export const sizeOf = ({ $b }) => Math.floor(($b.length * 3) / 4);

/** Each instance has a memory of its own, which holds 4 GB at most. */
let instances = 0;
async function instance() {
  instances += 1;
  const web = await import(`${at('protected_core_web.js').href}?${instances}`);
  web.initSync({ module: await readFile(at('protected_core_web_bg.wasm')) });
  return web.Device;
}

class Core {
  constructor(Device, account, deviceClass) {
    this.account = account;
    const open = { account, deviceClass, records: [], log: null };
    this.device = new Device(JSON.stringify(open), randomBytes(32));
    this.id = this.call('begin', { now: now() }).self;
  }
  call(name, input) {
    return JSON.parse(this.device.call(name, JSON.stringify(input)));
  }
  value(name, input) {
    return this.call(name, input).value;
  }
  package() {
    const input = { count: 1, withLastResort: false, now: now() };
    const [{ package: bytes }] = this.call('packages.make', input).packages;
    return { account: this.account, device: this.id, package: bytes };
  }
  learn({ account, entries }) {
    const input = { account, entries, proof: null, handle: null, now: now() };
    this.call('lists.learn', input);
  }
  open(envelope) {
    return this.call('chats.open', { envelope, now: now() }).item;
  }
  joinInput(invitation, place, { chat, kind }) {
    const { welcome, roster, tree, devices } = invitation;
    const { secrets } = devices.find(({ device }) => device === this.id);
    const expected = { chat, kind, period: 1, people: null };
    return { welcome, secrets, roster, tree: tree.map(({ bytes }) => bytes), place, expected };
  }
  join(invitation, place, chat) {
    this.chat = chat;
    const input = { ...this.joinInput(invitation, place, { chat, kind: 'group' }), now: now() };
    this.call('chats.join', input);
  }
  change(change = { add: [], remove: [], roster: [] }) {
    return this.call('chats.change', { chat: this.chat, ...change, now: now() }).prepared;
  }
  say(body) {
    const message = randomUUID();
    const content = JSON.stringify({ t: 'text', body, files: [] });
    const input = { chat: this.chat, message, time: now(), replyTo: null, content, files: [] };
    return { message, bytes: this.call('chats.seal', input).envelope };
  }
  free() {
    this.device.free();
  }
}

/** Somebody with devices that came in one after the other, each by its code. */
function person(Device, count) {
  const account = randomUUID();
  const first = new Core(Device, account, 'ios');
  const { entry } = first.call('lists.first', { now: now() });
  first.call('lists.accepted', { entry });
  const entries = [entry];
  const packages = [first.package()];
  if (count > 1) {
    const chat = randomUUID();
    const own = { chat, kind: 'own' };
    const queue = { chat, period: 1 };
    const roster = [{ account, role: 'owner' }];
    const start = { ...own, period: 1, roster, packages: [], previousPlace: null, now: now() };
    const { attempt } = first.call('chats.start', start).prepared;
    first.call('chats.started', { chat, attempt, now: now() });
    let place = 1;
    for (let i = 1; i < count; i += 1) {
      const other = new Core(Device, account, 'ios');
      const { text, offer, request } = other.call('link.show', { entries, now: now() });
      first.value('link.read', { text, offer, now: now() });
      const said = first.call('link.approve', { request, now: now() });
      entries.push(said.entry);
      first.call('lists.accepted', { entry: said.entry });
      place += 1;
      const { change, invitation } = said.ownChange;
      first.open({ ...queue, place, kind: 'change', message: null, bytes: change });
      const join = { ...other.joinInput(invitation, place, own), now: now() };
      other.call('link.finish', { entries, answer: said.answer, join });
      // A new device takes part once it was told everything.
      const message = randomUUID();
      const content = JSON.stringify({ t: 'own_summary', contacts: 0, chats: 0 });
      const summary = { chat, message, time: now(), replyTo: null, content, files: [] };
      const { envelope } = first.call('chats.seal', summary);
      place += 1;
      const told = { ...queue, place, kind: 'text', message, bytes: envelope };
      first.open(told);
      other.open(told);
      packages.push(other.package());
      other.free();
    }
  }
  return { account, first, entries, packages };
}

/**
 * A group of `size` people with `devices` each, one of whom the browser is. Those who renew their keys on
 * entering stand evenly in the tree, as the core has it, and the first eight of them write.
 */
export async function groupOf(size, devices, { renewing, writing, spare }) {
  const Device = await instance();
  const everybody = new Map();
  const active = [];
  const all = 1 + (size - 1) * devices;
  const apart = Math.ceil(all / renewing);
  const chosen = new Set();
  for (let leaf = apart; leaf < all; leaf += apart)
    chosen.add(1 + Math.floor((leaf - 1) / devices));
  for (let i = 1; i < size + spare; i += 1) {
    const one = person(Device, devices);
    everybody.set(one.account, one);
    if (chosen.has(i)) active.push(one.first);
    else one.first.free();
  }
  const known = ({ account, entries, packages }) => ({ account, entries, packages });
  let place = 1;
  let chat = '';
  const envelope = (kind, message, bytes) => {
    place += 1;
    return { chat, period: 1, place, kind, message, bytes };
  };
  return {
    memory: () => process.memoryUsage().rss,
    people: () => [...everybody.values()].map(known),
    /** They enter, and one after the other renews. Gives what stands in the queue for everybody. */
    enter(input) {
      chat = input.chat;
      const queue = [];
      for (const one of active) {
        for (const list of input.lists) if (list.account !== one.account) one.learn(list);
        one.join(input.invitation, 1, chat);
      }
      for (const change of input.changes) {
        const read = envelope('change', null, change);
        for (const one of active) one.open(read);
      }
      for (const [i, one] of active.entries()) {
        if (i >= renewing) break;
        const read = envelope('change', null, one.change().change);
        queue.push(read);
        // Who has renewed and will not write is not needed any more.
        for (const [j, other] of active.entries()) {
          if (j < writing || j > i) other.open(read);
        }
        if (i >= writing) one.free();
      }
      active.splice(writing);
      return queue;
    },
    /** A change of the browser: the others read it at its place. They ask for the lists of who comes. */
    follow({ change, lists }) {
      for (const one of active) for (const list of lists) one.learn(list);
      const read = envelope('change', null, change);
      for (const one of active) one.open(read);
      return read;
    },
    /** So many texts, the authors in turn. */
    write({ count }) {
      return Array.from({ length: count }, (_, i) => {
        const { message, bytes } = active[i % active.length].say(
          `This is text ${i} of those that wait.`,
        );
        return envelope('text', message, bytes);
      });
    },
    /** A text of the browser. */
    take({ message, bytes }) {
      const passed = { chat, toPlace: place, lostChange: false };
      const read = envelope('text', message, bytes);
      const items = active.map((one) => {
        // What they wrote to each other they have not read here.
        one.call('chats.skip', { ...passed, now: now() });
        return one.open(read);
      });
      return { read, bodies: items.map(({ content }) => JSON.parse(content ?? '{}').body) };
    },
    /** Who writes, and so is not to be taken out. */
    writers: () => active.map(({ account }) => account),
  };
}
export const bytesOf = (value) => Buffer.from(value.$b, 'base64url');
