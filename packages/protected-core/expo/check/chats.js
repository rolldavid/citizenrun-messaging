// People with a device each write to each other through the door of a phone: a group, what a text says was
// read, a second device by its code, and how long a device with many chats takes to open. Between them
// stands a list that knows only bytes, as the server does. Bytes stay as the core writes them in JSON,
// `{ "$b": … }`. It uses nothing of a host, so that it runs on a phone and beside the build as well.

const now = () => Math.floor(Date.now() / 1_000);
/** The ids of a test. An application takes them from the system. */
const id = () =>
  'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replaceAll('x', () =>
    Math.floor(Math.random() * 16).toString(16),
  );
function check(what, holds) {
  if (!holds) throw new Error(what);
}
const text = (body) => ({ t: 'text', body, files: [] });
const NOTHING = { add: [], remove: [], roster: [] };

/** One device and what it stored. `open(account, input, isKept, hasRecords)` gives `{ id, call, close,
 * erase }`; `isKept` keeps the key of the records until `erase`. */
export class Phone {
  account = id();
  records = new Map();
  entries = [];
  /** How far it has read, by chat. */
  read = new Map();

  constructor(open, isKept = false) {
    this.open = open;
    this.isKept = isKept;
  }
  async start() {
    const all = [...this.records].filter(([key]) => !key.startsWith('chat/'));
    const records = all.map(([key, value]) => ({ key, value }));
    const input = { account: this.account, deviceClass: 'ios', records, log: null };
    this.door = await this.open(
      this.account,
      JSON.stringify(input),
      this.isKept,
      records.length > 0,
    );
    await this.ask('begin');
  }
  /** The person says yes to the invitation that is open now. */
  async saysYes(chat) {
    const { value } = await this.ask('chats.status', { chat });
    await this.ask('chats.acceptRequest', { chat, request: value.request ?? null });
  }
  /** Keeps what a call wants stored before it gives the answer on, as an application does. */
  async ask(name, input = {}) {
    const words = JSON.stringify({ ...input, now: now() });
    let answer;
    try {
      answer = JSON.parse(await this.door.call(name, words));
    } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error });
    }
    for (const { key, value } of answer.writes ?? []) {
      if (value === null) this.records.delete(key);
      else this.records.set(key, value);
    }
    return answer;
  }
  async enter() {
    await this.start();
    const { entry } = await this.ask('lists.first');
    await this.accept(entry);
    return this;
  }
  async accept(entry) {
    await this.ask('lists.accepted', { entry });
    this.entries.push(entry);
  }
  learn({ account, entries }) {
    return this.ask('lists.learn', { account, entries, proof: null, handle: null });
  }
  async package() {
    const { packages } = await this.ask('packages.make', { count: 1, withLastResort: false });
    return { account: this.account, device: this.door.id, package: packages[0].package };
  }
  load(chat) {
    const own = [...this.records].filter(([key]) => key.startsWith(`chat/${chat}/`));
    const records = own.map(([key, value]) => ({ key, value }));
    return this.ask('chats.load', { chat, records });
  }
  /** For good: no key stays behind. */
  leave() {
    return this.isKept ? this.door.erase() : this.door.close();
  }
  /** Closed, and opened with nothing but what was stored. */
  async again() {
    await this.door.close();
    await this.start();
    for (const chat of this.read.keys()) await this.load(chat);
  }
}

/** What the server has of a chat. The start has a place and no bytes. */
export class Chat {
  chat = id();
  queue = [null];

  constructor(kind) {
    this.kind = kind;
  }
  /** The first one begins it and owns it, if it has an owner. */
  async begin(first, others = []) {
    const role = this.kind === 'dm' ? 'member' : 'owner';
    const roster = others.map(({ account }) => ({ account, role: 'member' }));
    const packages = [];
    for (const one of others) packages.push(await one.package());
    const { prepared } = await first.ask('chats.start', {
      chat: this.chat,
      kind: this.kind,
      period: 1,
      roster: [{ account: first.account, role }, ...roster],
      packages,
      previousPlace: null,
      invites: others.map(({ account }) => account),
    });
    await first.ask('chats.started', { chat: this.chat, attempt: prepared.attempt });
    first.read.set(this.chat, 1);
    for (const one of others) {
      await one.ask('chats.join', this.joinInput(prepared.invitation, one, 1));
      one.read.set(this.chat, 1);
      await one.saysYes(this.chat);
    }
    return this;
  }
  joinInput({ welcome, roster, tree, devices }, phone, place) {
    const { secrets } = devices.find(({ device }) => device === phone.door.id);
    const expected = { chat: this.chat, kind: this.kind, period: 1, people: null };
    return { welcome, secrets, roster, tree: tree.map(({ bytes }) => bytes), place, expected };
  }
  put(kind, message, bytes) {
    this.queue.push({ kind, message, bytes });
    return this.queue.length;
  }
  async seal(phone, content, answered = null) {
    const message = id();
    const sealed = await phone.ask('chats.seal', {
      chat: this.chat,
      message,
      time: now(),
      replyTo: answered?.message ?? null,
      replyMark: answered?.mark ?? null,
      content: JSON.stringify(content),
      files: [],
    });
    return { message, mark: sealed.mark, bytes: sealed.envelope };
  }
  async write(phone, body) {
    const sealed = await this.seal(phone, text(body));
    this.put('text', sealed.message, sealed.bytes);
    return sealed;
  }
  /** Whoever changes it reads the change at its place as everybody does. */
  async change(phone, change = NOTHING) {
    const { prepared } = await phone.ask('chats.change', { chat: this.chat, ...change });
    return { ...prepared, place: this.put('change', null, prepared.change) };
  }
  /** Everything it has not read, as one page. */
  async readBy(phone) {
    const from = phone.read.get(this.chat);
    const envelopes = this.queue.slice(from).map((one, i) => ({
      chat: this.chat,
      period: 1,
      place: from + i + 1,
      ...one,
    }));
    const { items, stopped } = await phone.ask('chats.openPage', { envelopes });
    check(`a page is read to its end: ${stopped}`, stopped === null);
    phone.read.set(this.chat, this.queue.length);
    const wrong = items.find(({ type }) => type === 'unreadable');
    check(`everything can be read: ${JSON.stringify(wrong)}`, wrong === undefined);
    return items.map((item) =>
      item.type === 'text' ? { ...item, content: JSON.parse(item.content) } : item,
    );
  }
}
const bodies = (items) =>
  items.filter(({ type }) => type === 'text').map(({ content }) => content.body);
export const knowEachOther = async (people) => {
  for (const one of people) for (const other of people) if (one !== other) await one.learn(other);
};

async function group([ann, ben, cat]) {
  const chat = await new Chat('group').begin(ann, [ben, cat]);
  await chat.write(ann, 'Grüße 🌍');
  check('Ben reads the first text', bodies(await chat.readBy(ben)).join() === 'Grüße 🌍');
  await chat.change(ben);
  await chat.readBy(ben);
  await chat.write(ben, 'And back');
  const all = [await chat.readBy(ann), await chat.readBy(cat)];
  check(
    'the others read both',
    all.every((items) => bodies(items).join() === 'Grüße 🌍,And back'),
  );
  await chat.readBy(ben);

  await ben.again();
  await chat.write(cat, 'Still there?');
  check('Ben reads on', bodies(await chat.readBy(ben)).join() === 'Still there?');
  await chat.readBy(ann);
  const { account } = cat;
  const refs = [{ account, device: cat.door.id }];
  await chat.change(ann, { ...NOTHING, remove: refs, roster: [{ account, role: null }] });
  await chat.readBy(ann);
  await chat.readBy(ben);
  const items = await chat.readBy(cat);
  check('Cat is told that she is out', items.at(-1).type === 'out');
  const { value: status } = await ann.ask('chats.status', { chat: chat.chat, room: null });
  check('two are left', status.binding.roster.length === 2);
  return chat;
}

/** The fields of the third version of a text. */
async function whatWasRead([ann, ben]) {
  const chat = await new Chat('dm').begin(ann, [ben]);
  await chat.write(ann, 'one');
  await chat.seal(ann, text('two, which never comes'));
  const third = await chat.write(ann, 'three');
  await chat.readBy(ben);
  await chat.write(ben, 'I have one and three');
  const said = (await chat.readBy(ann)).at(-1);
  const isThird = (read) => read?.message === third.message && read.mark === third.mark;
  check('a text says what was read of the other person', isThird(said.readOfOther));
  check('and what was read last', isThird(said.authorRead) && said.authorRead.place === 3);
  check('and how many were missing', said.missedOfOther === 1);
  await chat.readBy(ben);

  // Another chat of the same two goes on where this one ended, also after a new start.
  const next = await new Chat('dm').begin(ben, [ann]);
  await ben.again();
  await ben.ask('chats.follows', { chat: next.chat, previous: chat.chat });
  await next.write(ben, 'Here from now on');
  const [first] = await next.readBy(ann);
  check('the next chat knows it still', isThird(first.readOfOther) && first.missedOfOther === 1);
  const answer = await next.seal(ann, text('Yes'), first);
  next.put('text', answer.message, answer.bytes);
  const reply = (await next.readBy(ben)).at(-1);
  check('an answer names its text', reply.replyTo === first.message);
  check('and its mark', first.mark !== null && reply.replyMark === first.mark);
}

/** A second device of Ann's by its code, and it comes into the group. */
async function linking([ann, ben], chat) {
  const own = await new Chat('own').begin(ann);
  const tablet = new Phone(ann.open);
  tablet.account = ann.account;
  await tablet.start();
  const { value: entries } = await ann.ask('lists.ownFrom', { after: 0 });
  const shown = await tablet.ask('link.show', { entries });
  const { request, offer } = shown;
  await ann.ask('link.read', { text: shown.text, offer });
  const { entry, answer, ownChange } = await ann.ask('link.approve', { request });
  await ann.accept(entry);
  const place = own.put('change', null, ownChange.change);
  await own.readBy(ann);
  const join = { ...own.joinInput(ownChange.invitation, tablet, place), now: now() };
  await tablet.ask('link.finish', { entries: ann.entries, answer, join });
  tablet.read.set(own.chat, place);
  const summary = await own.seal(ann, { t: 'own_summary', contacts: 0, chats: 1 });
  own.put('text', summary.message, summary.bytes);
  const [told] = await own.readBy(tablet);
  check('the new device is told of the chats', told.content.t === 'own_summary');

  // Its code was for the true list, and on another one it signs for nothing.
  const other = new Phone(ann.open);
  other.account = ann.account;
  await other.start();
  const forger = new Phone(ann.open);
  forger.account = ann.account;
  await forger.start();
  const { entry: forged } = await forger.ask('lists.first');
  await forger.leave();
  const wrong = await other.ask('link.show', { entries: [forged] });
  const refused = await ann
    .ask('link.read', { text: wrong.text, offer: wrong.offer })
    .catch((error) => error.message);
  check('a false list is seen', refused === 'link.read: link_mismatch');
  await other.leave();

  await ben.learn(ann);
  await tablet.learn(ben);
  const { value: status } = await ann.ask('chats.status', { chat: chat.chat, room: null });
  check(
    'the group needs the new device',
    status.needed.add.map(({ device }) => device).join() === tablet.door.id,
  );
  const added = await chat.change(ann, { ...NOTHING, add: [await tablet.package()] });
  await tablet.ask('chats.join', chat.joinInput(added.invitation, tablet, added.place));
  tablet.read.set(chat.chat, added.place);
  await tablet.saysYes(chat.chat);
  await chat.readBy(ben);
  await chat.write(ben, 'Now on both');
  await chat.readBy(ann);
  check('the tablet reads the group', bodies(await chat.readBy(tablet)).join() === 'Now on both');
  await chat.write(tablet, 'From the tablet');
  check('and writes', bodies(await chat.readBy(ben)).includes('From the tablet'));
  const names = [];
  for (const one of [ann, tablet]) {
    const { value } = await one.ask('chats.status', { chat: chat.chat });
    names.push(value.said.moment);
  }
  check('both name the yes alike', names[0].length === 96 && names[0] === names[1]);
  await tablet.leave();
}

/**
 * A device with so many chats is opened from what it stored: four of five with one person each, the others
 * groups of eight. In each somebody has written since. Gives milliseconds and bytes.
 */
export async function openMany(open, count) {
  const ann = await new Phone(open, true).enter();
  const groups = Math.floor(count / 5);
  const people = [];
  for (let i = 0; i < Math.max(count - groups, 14); i += 1) {
    people.push(await new Phone(open).enter());
    await knowEachOther([ann, people[i]]);
  }
  await knowEachOther(people.slice(0, 14));
  const chats = [];
  for (let i = 0; i < count; i += 1) {
    const isGroup = i < groups;
    const some = isGroup
      ? Array.from({ length: 7 }, (_, j) => people[(i + j) % 14])
      : [people[i - groups]];
    const chat = await new Chat(isGroup ? 'group' : 'dm').begin(ann, some);
    await chat.write(ann, 'Hello');
    await chat.readBy(ann);
    await chat.readBy(some[0]);
    await chat.write(some[0], 'What waits');
    chats.push(chat);
  }
  for (const one of people) await one.leave();
  await ann.door.close();

  const times = {};
  const timed = async (name, work) => {
    const from = Date.now();
    await work();
    times[name] = Date.now() - from;
  };
  await timed('open', () => ann.start());
  await timed('first', () => ann.load(chats.at(-1).chat));
  await timed('others', async () => {
    for (const { chat } of chats.slice(0, -1)) await ann.load(chat);
  });
  await timed('read', async () => {
    for (const chat of chats) {
      check('what waits is read', bodies(await chat.readBy(ann)).join() === 'What waits');
    }
  });
  const bytes = [...ann.records.values()].reduce((sum, { $b }) => sum + ($b.length * 3) / 4, 0);
  await ann.leave();
  return { times, bytes: Math.round(bytes) };
}

/** Everything but the times. `step` is told what comes next. */
export async function tryChats(open, step = () => undefined) {
  const people = [];
  for (let i = 0; i < 3; i += 1) people.push(await new Phone(open, i === 1).enter());
  await knowEachOther(people);
  step('a group');
  const chat = await group(people);
  step('what was read');
  await whatWasRead(people);
  step('a second device');
  await linking(people, chat);
  for (const one of people) await one.leave();
}
