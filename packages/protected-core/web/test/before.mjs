// Whether an older core opens what this one stored, as long as the person used nothing that is new: after a way
// back, and in a tab that still runs the version before. `node web/test/before.mjs <the older core's dist>`
import { randomBytes } from 'node:crypto';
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
const cores = {
  now: await coreIn(new URL('../dist/', import.meta.url)),
  before: await coreIn(pathToFileURL(`${older}/`)),
};
const keys = new Map();
const openWith = (core) => async (account, input, isKept, hasRecords) => {
  const key = hasRecords ? keys.get(account) : randomBytes(32);
  if (isKept) keys.set(account, key);
  const device = new cores[core](input, Uint8Array.from(key));
  return {
    id: device.device(),
    call: async (name, words) => device.call(name, words),
    close: async () => device.free(),
  };
};
const [now, before] = [openWith('now'), openWith('before')];
const same = (what, one, other) => {
  if (JSON.stringify(one) !== JSON.stringify(other)) {
    throw new Error(`${what}: ${JSON.stringify(one)}, not ${JSON.stringify(other)}`);
  }
};
/**
 * What a chat says from here on: of a text its words, and of one nobody can read here why. The older core may
 * not know whole pages.
 */
async function read(chat, phone) {
  const from = phone.read.get(chat.chat);
  const items = [];
  for (const [at, one] of chat.queue.slice(from).entries()) {
    const envelope = { chat: chat.chat, period: 1, place: from + at + 1, ...one };
    const { item } = await phone.ask('chats.open', { envelope });
    items.push(item.type === 'text' ? { ...item, content: JSON.parse(item.content) } : item);
  }
  phone.read.set(chat.chat, chat.queue.length);
  const said = items.filter(({ type }) => type === 'text' || type === 'unreadable');
  return said.map(({ content, error }) => error ?? content.body ?? content.t);
}
const goesOnWith = async (open, people) => {
  for (const one of people) {
    one.open = open;
    await one.again();
  }
};

// A store that this core began, and nothing in it yet.
const lone = await new Phone(now, true).enter();
await goesOnWith(before, [lone]);
await lone.package();
await goesOnWith(now, [lone]);

// The same with a chat, and texts that were sent and received in it.
const [ann, ben] = [await new Phone(now, true).enter(), await new Phone(now, true).enter()];
await knowEachOther([ann, ben]);
const chat = await new Chat('dm').begin(ann, [ben]);
await chat.write(ann, 'one');
same('Ben reads', await read(chat, ben), ['one']);
await chat.write(ben, 'two');
same('Ann reads', await read(chat, ann), ['one', 'two']);
await read(chat, ben);
// The notes between the devices of one person, and new keys.
const own = await new Chat('own').begin(ann);
const note = async () => {
  const sealed = await own.seal(ann, { t: 'own_summary', contacts: 1, chats: 1 });
  own.put('text', sealed.message, sealed.bytes);
};
await note();
await read(own, ann);
await chat.change(ben);
same('Nobody wrote', await read(chat, ann), []);
await read(chat, ben);
// A request nobody has said yes to, a package that waits, and a text on its way.
const cat = await new Phone(now, true).enter();
await knowEachOther([ann, ben, cat]);
const asked = new Chat('dm');
const { prepared } = await cat.ask('chats.start', {
  ...{ chat: asked.chat, kind: 'dm', period: 1, previousPlace: null },
  roster: [cat, ben].map(({ account }) => ({ account, role: 'member' })),
  packages: [await ben.package()],
  invites: [ben.account],
});
await cat.ask('chats.started', { chat: asked.chat, attempt: prepared.attempt });
await ben.ask('chats.join', asked.joinInput(prepared.invitation, ben, 1));
for (const one of [cat, ben]) one.read.set(asked.chat, 1);
await ben.package();
// A group: what is noted of it says which invitation a yes is to. Cat has not said hers yet.
const room = new Chat('group');
const opened = await ann.ask('chats.start', {
  ...{ chat: room.chat, kind: 'group', period: 1, previousPlace: null },
  roster: [ann, ben, cat].map(({ account }) => ({
    account,
    role: account === ann.account ? 'owner' : 'member',
  })),
  packages: [await ben.package(), await cat.package()],
  invites: [ben.account, cat.account],
});
await ann.ask('chats.started', { chat: room.chat, attempt: opened.prepared.attempt });
for (const one of [ben, cat]) {
  await one.ask('chats.join', room.joinInput(opened.prepared.invitation, one, 1));
}
for (const one of [ann, ben, cat]) one.read.set(room.chat, 1);
await ben.saysYes(room.chat);
const inRoom = async (one) => (await one.ask('chats.status', { chat: room.chat })).value;
same('a name for the yes', typeof (await inRoom(cat)).request.moment, 'string');
same('and for the one that was said', typeof (await inRoom(ben)).said.moment, 'string');
await chat.write(ann, 'on its way');
await asked.write(cat, 'Do you know me?');
await read(asked, cat);
process.stdout.write(
  `stored: ${[...ben.records.keys()].map((key) => key.split('/')[0]).filter((key, at, all) => all.indexOf(key) === at)}\n`,
);
await goesOnWith(before, [ann, ben, cat]);
// The texts themselves have a later format: the older core says so, and goes on behind them.
same('Ben is told of the text', await read(chat, ben), ['too_new']);
same('and in the request', await read(asked, ben), ['too_new']);
// What this one noted of the open request the older one passes over, and it takes the yes.
const open = (await ben.ask('chats.status', { chat: asked.chat })).value;
same('the older one shows the request', open.state, 'request');
await ben.ask('chats.acceptRequest', { chat: asked.chat, request: open.request ?? null });
await asked.write(ben, 'Yes');
same('Cat reads', await read(asked, cat), ['Yes']);
await chat.write(ann, 'three');
same('Ben reads in the older one', await read(chat, ben), ['three']);
await chat.write(ben, 'four');
same('Ann reads in the older one', await read(chat, ann), ['too_new', 'three', 'four']);
await read(chat, ben);
await note();
same('Ann reads her own', await read(own, ann), ['own_summary']);
// The group as well, whose names it does not know.
same('and the group is a request', (await inRoom(cat)).state, 'request');
await cat.saysYes(room.chat);
await room.change(cat);
for (const one of [ann, ben, cat]) await read(room, one);
await room.write(ben, 'in the group');
same('Cat reads in it', await read(room, cat), ['in the group']);
// A request that came in the older one has no place in this one. It is shown like any other.
const late = new Chat('dm');
const begun = await cat.ask('chats.start', {
  ...{ chat: late.chat, kind: 'dm', period: 1, previousPlace: null },
  roster: [cat, ann].map(({ account }) => ({ account, role: 'member' })),
  packages: [await ann.package()],
  invites: [ann.account],
});
await cat.ask('chats.started', { chat: late.chat, attempt: begun.prepared.attempt });
await ann.ask('chats.join', late.joinInput(begun.prepared.invitation, ann, 1));
ann.read.set(late.chat, 1);
// And forward again.
await goesOnWith(now, [ann, ben, cat]);
const shown = (await ann.ask('chats.status', { chat: late.chat })).value;
same('what this one shows of it', [shown.state, shown.request.period], ['request', 1]);
const { status } = await ann.ask('chats.acceptRequest', {
  chat: late.chat,
  request: shown.request,
});
same('and it takes the yes', [status.state, status.request], ['active', null]);
// The older one has dropped the names, and no yes is open: nothing is asked again.
for (const one of [ann, ben, cat]) {
  const { state, request, said } = await inRoom(one);
  same('the group goes on', [state, request, said], ['active', null, null]);
}
await read(room, ben);
await room.write(cat, 'and on');
same('Ben reads in the group', await read(room, ben), ['and on']);
await chat.change(ann);
await read(chat, ann);
await chat.write(ann, 'five');
same('Ben reads in this one', await read(chat, ben), ['five']);
process.stdout.write('the older core opens what this one stored, and goes on with it\n');
