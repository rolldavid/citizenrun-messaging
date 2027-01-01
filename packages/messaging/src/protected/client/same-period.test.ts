import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { kit } from '../testing/kit.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';

// Ben has lost his old laptop, and the chat has gone on with his new phone. Whoever has the laptop makes a
// group with the name of the chat, and the server helps: it ends what Ann reads of the chat, and invites her
// into a period she has been in already.

const HOUR = 3_600;
let world = new World();
beforeEach(() => {
  world = new World();
  world.office.hasFrames = false;
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const rounds = async (...all: Device[]): Promise<void> => {
  for (const one of all) {
    await one.engine.sync();
    await world.settled();
  }
};

async function movedOn(): Promise<{ ann: Device; old: Device; fresh: Device; chat: Uuid }> {
  const ann = await world.device('ann');
  const old = await world.device('ben', 'Old laptop');
  const chat = await ann.engine.begin(old.account);
  await ann.write(chat, 'one');
  await rounds(old);
  await old.engine.accept(chat);
  await world.settled();
  await old.write(chat, 'two');
  await rounds(ann);
  // The laptop asks the server nothing more: it would hear there that it is on no list now, and stop.
  world.office.fault = (_route, device) => (device === old.id ? 'lost' : null);
  const fresh = await world.device('ben', 'New phone');
  await fresh.engine.startFresh();
  await world.settled();
  await ann.write(chat, 'three');
  await world.pass(60);
  await rounds(ann, fresh);
  await fresh.engine.accept(chat);
  await fresh.write(chat, 'four');
  await rounds(fresh, ann);
  return { ann, old, fresh, chat };
}
const chatOf = (chat: Uuid): NonNullable<ReturnType<typeof world.office.chats.get>> => {
  const found = world.office.chats.get(chat);
  if (found === undefined) throw new Error('no such chat');
  return found;
};
/** Puts something into the queue that nobody has sent. */
function put(chat: Uuid, one: Partial<ReturnType<typeof chatOf>['envelopes'][number]>): number {
  const real = chatOf(chat);
  const { period, epoch } = real;
  const place = (real.envelopes.at(-1)?.place ?? 0) + 1;
  const empty = { message: null, bytes: null, removeHash: null };
  real.envelopes.push({
    ...empty,
    kind: 'text',
    at: world.office.now,
    place,
    period,
    epoch,
    ...one,
  });
  return place;
}

/** The laptop begins a period of its own under a number of its choice, and writes there. */
async function falseStart(by: Device, to: Device, chat: Uuid, period: number): Promise<void> {
  const { chats } = by.engine.core;
  const { now } = world.office;
  await chats.forget(chat).catch(() => undefined);
  // Each package is given out once, to this one as well.
  const kept = world.office.packages.get(to.id)?.shift();
  if (kept === undefined) throw new Error('no package');
  const packages = [
    {
      account: to.account,
      device: to.id,
      package: new Uint8Array(Buffer.from(kept.package, 'base64url')),
    },
  ];
  const roster = [to, by].map(({ account }) => ({ account, role: 'member' as const }));
  const input = { chat, kind: 'dm' as const, period, roster, packages, previousPlace: 9, now };
  const { invitation, epoch, attempt } = (await chats.start(input)).prepared;
  await chats.started(chat, attempt, now);
  if (invitation === null) throw new Error('no invitation');
  const place = put(chat, { kind: 'start', period, epoch });
  const tree = invitation.tree.map(({ hash, bytes }) => {
    world.office.pieces.set(hash, toBase64Url(bytes));
    return hash;
  });
  chatOf(chat).invitations.set(to.id, {
    place,
    welcome: toBase64Url(invitation.welcome),
    roster: toBase64Url(invitation.roster),
    tree,
    secrets: toBase64Url(invitation.devices[0]?.secrets ?? new Uint8Array()),
  });
  // The server says that the chat stands where this one does.
  Object.assign(chatOf(chat), { period, epoch });
  // The first ones may count as heard: this device has written in the chat before.
  for (const body of ['Hello', 'Hello?', 'It is me, Ben']) {
    const message = world.newMessage();
    const content = { t: 'text' as const, body, files: [] };
    const { envelope } = await chats.seal({
      chat,
      message,
      time: now,
      replyTo: null,
      content,
      files: [],
    });
    put(chat, { message, bytes: toBase64Url(envelope), period, epoch });
  }
}
/** Ben's phone is given a false list of Ann's devices, and takes hers out with its next text. */
async function takeOut(ann: Device, by: Device, chat: Uuid): Promise<() => void> {
  const { office } = world;
  const { entries = [] } = office.people.get(ann.account) ?? {};
  const say = (given: readonly string[], version: number): void => {
    office.people.set(ann.account, { entries: [...given], version });
    for (const one of office.chats.values()) {
      if (one.people.has(ann.account)) one.people.set(ann.account, version);
    }
  };
  const input = { account: ann.account, deviceClass: 'web', keep: 'session' } as const;
  const stranger = await kit().cores(900)({ ...input, records: [], log: null });
  await stranger.begin(office.now);
  const { entry } = await stranger.lists.first(office.now);
  say([toBase64Url(entry)], 9_000);
  // Only a server that lies gives her the change that took her out: the real one names one list to all.
  office.givesToAnyone = true;
  await rounds(by);
  await by.write(chat, 'five');
  await world.pass(60);
  await rounds(by, ann);
  return () => {
    say(entries, 9_001);
  };
}
const all = async (who: Device): Promise<string[]> => {
  const lines: string[] = [];
  for (const { chat } of await chatsOf(who.engine).list(null))
    lines.push(...(await who.reads(chat)));
  return lines;
};

/** The chat goes on with the phone. */
async function goesOn(ann: Device, fresh: Device, chat: Uuid): Promise<void> {
  await ann.write(chat, 'after it');
  for (let hour = 0; hour < 3; hour += 1) {
    await ann.engine.look();
    await fresh.engine.look();
    await world.pass(HOUR);
  }
  expect(await all(fresh)).toContain('other: after it');
}

/** The chat breaks for Ann, and the laptop, on the list no more, brings her into the same period again. */
async function afterLoss(): Promise<{ ann: Device; fresh: Device; chat: Uuid }> {
  const { ann, old, fresh, chat } = await movedOn();
  const real = chatOf(chat);
  const was = { period: real.period, epoch: real.epoch };
  put(chat, { kind: 'change', bytes: toBase64Url(new Uint8Array(300).fill(7)) });
  // Between the two the server names a period nobody has invited her to.
  put(chat, { kind: 'start', period: was.period + 1, epoch: 1 });
  Object.assign(real, { period: was.period + 1, epoch: 1 });
  await rounds(ann);
  Object.assign(real, was);
  await falseStart(old, ann, chat, was.period);
  await rounds(ann);
  await world.pass(60);
  await rounds(ann);
  await ann.restart();
  await rounds(ann);
  return { ann, fresh, chat };
}
/** A true change takes her out, and the laptop brings her in again. */
async function afterChange(): Promise<{ ann: Device; fresh: Device; chat: Uuid }> {
  const { ann, old, fresh, chat } = await movedOn();
  const isOver = await takeOut(ann, fresh, chat);
  expect(ann.chat(chat).status).toMatchObject({ state: 'out', period: 1 });
  const { period, epoch } = chatOf(chat);
  expect(period).toBe(1);
  await falseStart(old, ann, chat, period);
  isOver();
  await rounds(ann);
  await world.pass(60);
  await rounds(ann);
  Object.assign(chatOf(chat), { period, epoch });
  return { ann, fresh, chat };
}

describe('a period this device has been in', () => {
  it('lets nobody in who is on the list no more, after a loss', async () => {
    const { ann } = await afterLoss();
    expect(await all(ann)).not.toContain('other: It is me, Ben');
  });
  it('lets nobody in who is on the list no more, after a change that took this device out', async () => {
    const { ann } = await afterChange();
    expect(await all(ann)).not.toContain('other: It is me, Ben');
  });
  it('is not waited for: the chat goes on in the next one', async () => {
    const { ann, fresh, chat } = await afterLoss();
    await goesOn(ann, fresh, chat);
  });
  it('is the one a device that was taken out comes back into with the next text of the other one', async () => {
    const { ann, fresh, chat } = await afterChange();
    await fresh.write(chat, 'come in');
    await world.pass(60);
    expect(ann.chat(chat).status).toMatchObject({ state: 'active', period: 1 });
    await goesOn(ann, fresh, chat);
  });
});
