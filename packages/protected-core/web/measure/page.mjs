// One person's browser in a group of the size the address names: it begins the group, changes it, enters it
// as somebody new, opens it from what was stored, reads and writes. The other people live in run.mjs.
// Every call is the one an application makes, and what it wants stored goes into the store of the client
// in one transaction.
import { connect, openBy, startWorker } from '/messaging/src/protected/core/index.ts';
import { indexedDbStore } from '/messaging/src/protected/client/store-indexed-db.ts';

const { crypto, fetch, indexedDB, IDBKeyRange, location, navigator, performance } = globalThis;
const { PerformanceObserver, Uint8Array, URLSearchParams } = globalThis;
const asked = new URLSearchParams(location.search);
const SIZE = Number(asked.get('size'));
const DEVICES = Number(asked.get('devices'));
const TEXTS = Number(asked.get('texts'));
/** A browser slows down only the page and never a worker, so the slow core stands in the page itself. */
const IN_PAGE = asked.get('place') === 'page';
const AT_MOST = 1_000;
const PER_CHANGE = 100;

const now = () => Math.floor(Date.now() / 1_000);
const toText = (value) =>
  JSON.stringify(value, (_, one) =>
    one instanceof Uint8Array
      ? { $b: one.toBase64({ alphabet: 'base64url', omitPadding: true }) }
      : one,
  );
const fromText = (text) =>
  JSON.parse(text, (_, one) =>
    typeof one?.$b === 'string' ? Uint8Array.fromBase64(one.$b, { alphabet: 'base64url' }) : one,
  );
const others = async (name, input = {}) => {
  const answer = await fetch(`/others/${name}`, { method: 'POST', body: toText(input) });
  if (!answer.ok) throw new Error(`others: ${await answer.text()}`);
  return fromText(await answer.text());
};
const bytes = (list) => list.reduce((sum, one) => sum + one.length, 0);

// What a step costs. `core` is the time until the other side of the door has answered, `glue` what the page
// itself does with the bytes around it, `store` the transaction, `blocked` the longest time in which the
// page answered nobody.
const steps = [];
let step = null;
let longest = 0;
new PerformanceObserver((list) => {
  for (const { duration } of list.getEntries()) longest = Math.max(longest, duration);
}).observe({ type: 'longtask' });
const pause = () => new Promise((resolve) => globalThis.setTimeout(resolve, 60));
async function measured(name, work) {
  await pause();
  longest = 0;
  step = { step: name, total: 0, core: 0, store: 0, sent: 0, fetched: 0, written: 0, others: 0 };
  const mine = step;
  const from = performance.now();
  const answer = await work(mine);
  // While the others follow, this page only waits.
  mine.total = performance.now() - from - mine.others;
  await pause();
  mine.blocked = longest;
  mine.glue = mine.total - mine.core - mine.store;
  mine.memory = (await others('memory')).browser;
  steps.push(mine);
  step = null;
  await others('note', mine);
  return answer;
}

const timed =
  (door) =>
  async (...input) => {
    const from = performance.now();
    try {
      return await door(...input);
    } finally {
      if (step !== null) step.core += performance.now() - from;
    }
  };

let inPage = null;
/** The door to a core in this page. What it computes stops the page, as the slowing down is to show. */
function doorHere(keys) {
  let device = null;
  return {
    open: timed(async (input) => {
      inPage ??= import('/protected-core/web/dist/protected_core_web.js').then(async (web) => ({
        ...web,
        memory: (await web.default('/protected-core/web/dist/protected_core_web_bg.wasm')).memory,
      }));
      const { Device } = await inPage;
      keys.key ??= crypto.getRandomValues(new Uint8Array(32));
      device = new Device(input, keys.key.slice());
      return device.device();
    }),
    call: timed(async (name, input) => device.call(name, input)),
    memory: async () => (await inPage).memory.buffer.byteLength,
    close: async () => device.free(),
    erase: async () => device.free(),
  };
}
function doorOfWorker() {
  const worker = startWorker('/protected-core/web/measure/worker.mjs');
  const door = connect(worker);
  return {
    ...door,
    open: timed(door.open),
    call: timed(door.call),
    memory: async () => Number(await door.call('memory', '')),
  };
}

class Phone {
  account = crypto.randomUUID();
  keys = {};
  entries = [];

  async open() {
    const { account } = this;
    if (this.store === undefined) {
      const host = { factory: indexedDB, range: IDBKeyRange, crypto };
      this.store = await indexedDbStore(host, account);
    }
    const records = await this.kept('');
    this.door = IN_PAGE ? doorHere(this.keys) : doorOfWorker();
    const input = { account, deviceClass: 'web', keep: 'trusted', records, log: null };
    this.core = await openBy(() => this.door)(input);
  }
  async kept(group) {
    const from = performance.now();
    const rows = await this.store.list('core', group);
    if (step !== null) step.store += performance.now() - from;
    return rows.map(({ key, bytes: value }) => ({ key, value }));
  }
  /** What some calls want stored, in one transaction; the last word on a record counts. */
  async keep(...answers) {
    const writes = new Map(answers.flatMap((one) => one.writes).map((one) => [one.key, one.value]));
    const from = performance.now();
    await this.store.write(
      [...writes].map(([key, value]) => {
        const group = key.startsWith('chat/') ? `chat/${key.split('/')[1]}` : '';
        return {
          table: 'core',
          key,
          row: value === null ? null : { group, order: 0, bytes: value },
        };
      }),
    );
    if (step !== null) {
      step.store += performance.now() - from;
      step.written += [...writes.values()].reduce((sum, value) => sum + (value?.length ?? 0), 0);
    }
    return answers.at(-1);
  }
  async enter() {
    await this.open();
    await this.keep(await this.core.begin(now()));
    const { entry, ...moved } = await this.core.lists.first(now());
    await this.keep(moved);
    await this.keep(await this.core.lists.accepted(entry));
    this.entries = [entry];
  }
  /** As many lists as one answer of the server holds go into one transaction. */
  async learn(people) {
    for (let i = 0; i < people.length; i += PER_CHANGE) {
      const answers = [];
      for (const { account, entries } of people.slice(i, i + PER_CHANGE)) {
        if (step !== null) step.fetched += bytes(entries);
        const input = { account, entries, proof: null, handle: null, now: now() };
        answers.push(await this.core.lists.learn(input));
      }
      await this.keep(...answers);
    }
  }
  async read(envelope) {
    if (step !== null) step.fetched += envelope.bytes.length;
    return (await this.keep(await this.core.chats.open(envelope, now()))).item;
  }
  /** The first page is small, so that something stands there early. */
  async readPages(envelopes) {
    const items = [];
    for (let from = 0; from < envelopes.length;) {
      const page = envelopes.slice(from, from + (from === 0 ? 30 : 100));
      if (step !== null) step.fetched += bytes(page.map((one) => one.bytes));
      const read = await this.keep(await this.core.chats.openPage(page, now()));
      check('a page is read to its end', read.stopped === null);
      items.push(...read.items);
      from += page.length;
    }
    return items;
  }
  async size() {
    const all = [await this.kept(''), await this.kept(`chat/${CHAT}`)];
    return all.map((records) =>
      records.reduce((sum, { key, value }) => sum + key.length + value.length, 0),
    );
  }
}

const CHAT = crypto.randomUUID();
const check = (name, holds) => {
  if (!holds) throw new Error(`failed: ${name}`);
};
/** What the server is sent of an invitation: all but the pieces of the tree it has already. */
const known = new Set();
function sizeOfInvitation({ welcome, devices, tree, roster }) {
  const fresh = tree.filter(({ hash }) => !known.has(hash));
  for (const { hash } of tree) known.add(hash);
  return (
    welcome.length +
    roster.length +
    bytes(devices.map((one) => one.secrets)) +
    bytes(fresh.map((one) => one.bytes))
  );
}
const refs = ({ account, packages }) => packages.map(({ device }) => ({ account, device }));

async function story() {
  const [ann, zoe] = [new Phone(), new Phone()];
  await ann.enter();
  await zoe.enter();
  let people = await others('people');
  const present = people.slice(0, SIZE - 1);
  const later = people.slice(SIZE - 1);
  people = null;

  await measured('learn the lists of all', () => ann.learn(present));
  const start = await measured('begin', async (cost) => {
    const packages = present.flatMap((one) => one.packages);
    cost.fetched += bytes(packages.map((one) => one.package));
    const roster = [
      { account: ann.account, role: 'owner' },
      ...present.map(({ account }) => ({ account, role: 'member' })),
    ];
    const input = {
      chat: CHAT,
      kind: 'group',
      period: 1,
      roster,
      packages,
      previousPlace: null,
      invites: present.map(({ account }) => account),
      now: now(),
    };
    const { prepared, ...moved } = await ann.core.chats.start(input);
    await ann.keep(moved);
    cost.sent += sizeOfInvitation(prepared.invitation);
    await ann.keep(await ann.core.chats.started(CHAT, prepared.attempt, now()));
    return prepared.invitation;
  });

  /** A change of Ann's: made, stored, sent, and read back at its place. */
  const change = (name, input = { add: [], remove: [], roster: [] }, lists = []) =>
    measured(name, async (cost) => {
      await ann.learn(lists);
      cost.fetched += bytes(input.add.map((one) => one.package));
      const { prepared, ...moved } = await ann.core.chats.change({
        chat: CHAT,
        ...input,
        now: now(),
      });
      await ann.keep(moved);
      cost.sent += prepared.change.length;
      if (prepared.invitation !== null) cost.sent += sizeOfInvitation(prepared.invitation);
      const mine = step;
      step = null;
      const from = performance.now();
      const read = await others('follow', { change: prepared.change, lists });
      const away = performance.now() - from;
      step = mine;
      const item = await ann.read(read);
      check('the change is in force', item.type === 'change' && item.isOwn);
      cost.others = away;
      return { ...prepared, place: read.place };
    });

  const soon = await others('writers');
  const lists = [
    { account: ann.account, entries: ann.entries },
    ...present.filter(({ account }) => soon.includes(account)),
  ];
  const early = await others('enter', { chat: CHAT, invitation: start, lists, changes: [] });
  if (early.length > 0) {
    await measured(`read the first renewals (${early.length})`, async (cost) => {
      cost.first = early[0].bytes.length;
      cost.last = early.at(-1).bytes.length;
      const read = await ann.readPages(early);
      check(
        'the renewals are read',
        read.every(({ type }) => type === 'change'),
      );
    });
  }
  await change('renew');

  const writers = await others('writers');
  const free = present.filter(({ account }) => !writers.includes(account));
  const goes = (some) => ({
    add: [],
    remove: some.flatMap(refs),
    roster: some.map(({ account }) => ({ account, role: null })),
  });
  const comes = (some) => ({
    add: some.flatMap((one) => one.packages),
    remove: [],
    roster: some.map(({ account }) => ({ account, role: 'member' })),
    invites: some.map(({ account }) => account),
  });
  // A full group first loses as many as are to come: the new device and then the fifty.
  if (SIZE + 51 > AT_MOST) await change('remove 51', goes(free.splice(-51)));

  const made = await zoe.core.packages.make(1, false, now());
  await zoe.keep(made);
  const { device } = zoe.core.device;
  const packages = [{ account: zoe.account, device, package: made.packages[0].package }];
  const comer = [{ account: zoe.account, entries: zoe.entries, packages }];
  const added = await change('add one', comes(comer), comer);
  await measured('enter as a new device', async (cost) => {
    // Of whoever let this device in, the list is needed at once; those of all others may come later.
    await zoe.learn([{ account: ann.account, entries: ann.entries }]);
    const { welcome, roster, tree, devices } = added.invitation;
    const input = {
      welcome,
      secrets: devices[0].secrets,
      tree: tree.map((one) => one.bytes),
      roster,
    };
    cost.fetched += welcome.length + input.secrets.length + roster.length + bytes(input.tree);
    const expected = { chat: CHAT, kind: 'group', period: 1, people: null };
    await zoe.keep(
      await zoe.core.chats.join({ ...input, place: added.place, expected, now: now() }),
    );
  });
  const authors = present.filter(({ account }) => writers.includes(account));
  await measured('and learn the lists of eight', () => zoe.learn(authors));
  steps.at(-1).core_memory = IN_PAGE ? null : await zoe.door.memory();
  await zoe.core.close();

  const fifty = later.slice(0, 50);
  const together = Math.floor(PER_CHANGE / DEVICES);
  const rounds = Math.ceil(fifty.length / together);
  for (let i = 0; i < rounds; i += 1) {
    const some = fifty.slice(i * together, (i + 1) * together);
    const of = rounds === 1 ? '' : `, change ${i + 1} of ${rounds}`;
    await change(`add fifty${of}`, comes(some), some);
  }
  await change('remove one', goes([fifty[0]]));

  // The page is closed and opened again: a new core, and nothing but what was stored.
  const before = await ann.door.memory();
  const [own, chat] = await ann.size();
  await ann.core.close();
  const queue = await others('write', { count: TEXTS });
  await measured('open the core', async () => {
    await ann.open();
    await ann.keep(await ann.core.begin(now()));
  });
  await measured('open the group', async () => {
    await ann.core.chats.load(CHAT, await ann.kept(`chat/${CHAT}`), now());
  });
  const after = await ann.door.memory();
  await measured(`read ${TEXTS} texts`, async () => {
    for (const { type, content } of await ann.readPages(queue)) {
      check('a text is read', type === 'text' && content.body.startsWith('This is text'));
    }
  });
  const text = await measured('send one', async (cost) => {
    const message = crypto.randomUUID();
    const content = { t: 'text', body: 'And one of mine', files: [] };
    const input = { chat: CHAT, message, time: now(), replyTo: null, content, files: [] };
    const { envelope, ...moved } = await ann.core.chats.seal(input);
    await ann.keep(moved);
    cost.sent += envelope.length;
    return { message, bytes: envelope };
  });
  const { read, bodies } = await others('take', text);
  check(
    'the others read it',
    bodies.length > 0 && bodies.every((body) => body === 'And one of mine'),
  );
  await ann.read(read);
  const status = await measured('ask who is in it', () => ann.core.chats.status(CHAT, now()));
  const { usage } = await navigator.storage.estimate();
  return {
    people: status.binding.roster.length,
    devices: status.devices.length,
    disk: { lists: own, group: chat, browser: usage },
    core_memory: { after_changes: before, just_opened: after, at_the_end: await ann.door.memory() },
  };
}

const report = await story().catch((error) => ({
  error: `${error}\n${error?.stack ?? ''}`,
  during: step?.step,
}));
await fetch('/result', { method: 'POST', body: JSON.stringify({ steps, ...report }) });
