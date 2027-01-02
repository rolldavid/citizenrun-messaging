import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chatsOf } from '../../protected/client/chats.ts';
import type { GroupAct, GroupQuestion, GroupStand } from '../../protected/client/group-views.ts';
import { httpPost } from '../../protected/client/http-post.ts';
import type { PostRequest } from '../../protected/client/http-post.ts';
import { kit } from '../../protected/testing/kit.ts';
import { WorldAt, lyingServer } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type { Uuid } from '../../protected/types.ts';
import { checksOfTests } from './testing/checks.ts';
import { endEnvelopes } from './ending.ts';
import { Desk } from './testing/desk.ts';
import { Rooms } from './testing/rooms.ts';
import { protectedDatabase } from './testing/world.ts';

// Private groups through the client's engine and the rules of the server, on a database. What the application
// does beside it is done here as it does it: the choice goes to the client first, then the request to the room,
// then how that went.

const db = protectedDatabase();
let worlds = 0;
const open: WorldAt<Desk>[] = [];
function newWorld() {
  worlds += 1;
  const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), worlds);
  world.office.slowest = () => Math.min(...open.map(({ office }) => office.now));
  // The real core holds the keys of whoever comes in against the clock of the computer.
  kit().goesBy?.(() => world.office.now);
  open.push(world);
  return { world, rooms: new Rooms(db(), () => world.office.now) };
}
afterEach(() => {
  for (const world of open.splice(0)) {
    expect(world.unforeseen).toEqual([]);
    expect(world.office.broken).toEqual([]);
  }
});

const shownAs = (chat: Uuid) => ({ kind: 'group', chat }) as const;
/** What the groups of these scenes are called, where it does not matter. */
const NAME = 'Neighbors';
/** What stands in the place of the bar. */
async function standOf(who: Device, chat: Uuid): Promise<GroupStand | undefined> {
  const list = await chatsOf(who.engine).list(null);
  const { room = null } = who.engine.kept.chats.get(chat) ?? {};
  // A page that was not begun yet is no row of the list: it asks by its room.
  const found = list.find((one) => one.chat === who.engine.kept.chatOf(chat))?.group;
  const byRoom = room === null ? null : chatsOf(who.engine).groupOf({ room, isOwner: true });
  return (found ?? (await byRoom))?.stand;
}
const OPEN = { is: 'open', declined: [] };
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).filter((line) => !line.startsWith('('));
async function syncAll(world: WorldAt<Desk>, ...people: Device[]): Promise<void> {
  for (const one of people) {
    await one.engine.sync();
    await world.settled();
  }
}

type Made = Awaited<ReturnType<typeof newWorld>> & { room: Uuid; chat: Uuid; name: string };
/** The owner has made a group and invited these people with it. */
async function begun(
  owner: Device,
  others: readonly Device[],
  at: ReturnType<typeof newWorld>,
  name = NAME,
) {
  const chosen = others.map(({ account }) => account);
  const room = await at.rooms.make(owner.account, chosen);
  const { chat } = await chatsOf(owner.engine).beginGroup({
    room,
    name,
    chosen,
    people: [owner.account],
  });
  await at.world.settled();
  return { ...at, room, chat, name } satisfies Made;
}
/** "Join", with what the application does around it. */
async function joins(
  who: Device,
  { world, rooms, room, name }: Made,
  inviter: Device,
  ...others: Device[]
): Promise<void> {
  const chats = chatsOf(who.engine);
  const join = { do: 'join', room, name, inviter: inviter.account, letInBy: null } as const;
  const { act } = await chats.act(join);
  await rooms.accept(room, who.account);
  await chats.acted({ act, isTaken: true });
  await syncAll(world, ...others, who);
  await world.pass(60);
}
/** "Invite", on the page of the group. */
async function invites(who: Device, { rooms, room, chat }: Made, ...others: Device[]) {
  const people = others.map(({ account }) => account);
  const made = { do: 'invite', chat: shownAs(chat), people } as const;
  const { act } = await chatsOf(who.engine).act(made);
  await rooms.invite(room, who.account, people);
  await chatsOf(who.engine).acted({ act, isTaken: true });
}
const rowOf = async (who: Device, chat: Uuid) =>
  (await chatsOf(who.engine).list(null)).find((one) => one.chat === chat);
/** Ann leads, Ben and Cem have joined. */
async function three(at = newWorld()) {
  const ann = await at.world.device('ann');
  const ben = await at.world.device('ben');
  const cem = await at.world.device('cem');
  const made = await begun(ann, [ben, cem], at);
  await joins(ben, made, ann, ann);
  await joins(cem, made, ann, ann, ben);
  return { ...made, ann, ben, cem };
}

describe('a small private group', () => {
  it('is begun by its owner alone, and is open to write in at once', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const { world, room, chat } = await begun(ann, [ben], at);
    expect(await world.office.queue(chat)).toMatchObject({ kind: 'group', roomId: room });
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect((await chatsOf(ann.engine).list(null))[0]?.group).toMatchObject({
      role: 'owner',
      leads: ann.account,
      count: 1,
    });
    // The same room once more begins nothing.
    const again = { room, name: NAME, chosen: [ben.account], people: [ann.account] };
    const begins = chatsOf(ann.engine).beginGroup(again);
    await expect(begins).rejects.toMatchObject({ code: 'group_exists' });
    // Before a yes nothing of it is on the other one's device.
    await syncAll(world, ben);
    expect(await chatsOf(ben.engine).list(null)).toEqual([]);
    expect(world.office.refused).toEqual([]);
  });

  it('takes in whoever says yes, and all read what is written from then on', async () => {
    const { world, chat, ann, ben, cem } = await three();
    for (const one of [ann, ben, cem]) expect(await standOf(one, chat)).toEqual(OPEN);
    await ann.write(chat, 'hello all');
    await world.pass(30);
    await ben.write(chat, 'hi');
    await world.pass(30);
    await cem.write(chat, 'here too');
    await world.pass(30);
    expect(await words(ann, chat)).toEqual(['me: hello all', 'other: hi', 'other: here too']);
    expect(await words(ben, chat)).toEqual(['other: hello all', 'me: hi', 'other: here too']);
    expect(await words(cem, chat)).toEqual(['other: hello all', 'other: hi', 'me: here too']);
    const [row] = await chatsOf(cem.engine).list(null);
    expect(row?.group).toMatchObject({ role: 'member', leads: ann.account, count: 3 });
    expect(world.office.refused).toEqual([]);
  });

  it('shows a text whose frame was lost within a minute while the group is on the screen', async () => {
    const { world, chat, ann, ben } = await three();
    world.office.hasFrames = false;
    await ann.write(chat, 'nobody was told');
    await world.pass(15);
    world.office.hasFrames = true;
    expect(await words(ben, chat)).toEqual([]);
    for (let time = 0; time < 2; time += 1) {
      await chatsOf(ben.engine).inFront({ chat: shownAs(chat) });
      await world.pass(30);
    }
    expect(await words(ben, chat)).toEqual(['other: nobody was told']);
  });

  it('shows the page of the invitation to whoever has not said yes on this device', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    // The room has a yes this device knows nothing of.
    await at.rooms.accept(made.room, ben.account);
    await syncAll(at.world, ann, ben);
    await at.world.pass(60);
    expect(await standOf(ben, made.chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await ann.write(made.chat, 'nobody else may see it');
    await at.world.pass(30);
    const chats = chatsOf(ben.engine);
    await chats.act({
      do: 'join',
      room: made.room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await at.world.pass(30);
    expect(await standOf(ben, made.chat)).toEqual(OPEN);
    await ben.write(made.chat, 'now I am here');
    await at.world.pass(30);
    expect(await words(ann, made.chat)).toEqual([
      'me: nobody else may see it',
      'other: now I am here',
    ]);
  });

  it('does not take a yes for a group the one who invited is not in', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const dan = await at.world.device('dan');
    const made = await begun(ann, [ben], at);
    await chatsOf(ben.engine).act({
      do: 'join',
      room: made.room,
      name: NAME,
      inviter: dan.account,
      letInBy: null,
    });
    await at.rooms.accept(made.room, ben.account);
    await syncAll(at.world, ann, ben);
    await at.world.pass(60);
    expect(await standOf(ben, made.chat)).toEqual({ is: 'invited', letInBy: ann.account });
  });

  it('takes out whom the one who leads has taken out of the room', async () => {
    const { world, rooms, room, chat, ann, ben, cem } = await three();
    await ann.write(chat, 'before');
    await world.pass(30);
    const chats = chatsOf(ann.engine);
    const { act } = await chats.act({ do: 'remove', chat: shownAs(chat), people: [ben.account] });
    await rooms.remove(room, ann.account, ben.account);
    await chats.acted({ act, isTaken: true });
    await world.pass(60);
    await ann.write(chat, 'after');
    await world.pass(30);
    await syncAll(world, ben, cem);
    await world.pass(30);
    expect(await words(cem, chat)).toEqual(['other: before', 'other: after']);
    expect(await words(ben, chat)).toEqual(['other: before']);
    expect(await standOf(ben, chat)).toEqual({ is: 'out', how: 'removed' });
    expect(ann.chat(chat).people).not.toContain(ben.account);
    expect(cem.chat(chat).people).not.toContain(ben.account);
    expect(await ann.reads(chat)).toContain('(people)');
  });

  it('lets somebody leave, and any device takes theirs out', async () => {
    const { world, rooms, room, chat, ann, ben, cem } = await three();
    await chatsOf(ben.engine).leaveGroup({ chat: shownAs(chat) });
    expect(await standOf(ben, chat)).toEqual({ is: 'leaving' });
    await rooms.leave(room, ben.account);
    await syncAll(world, cem);
    await world.pass(60);
    await cem.write(chat, 'without ben');
    await world.pass(60);
    await syncAll(world, ann, ben);
    expect(await words(ann, chat)).toEqual(['other: without ben']);
    expect(await words(ben, chat)).toEqual([]);
    expect(await standOf(ben, chat)).toEqual({ is: 'out', how: 'left' });
    expect(ann.chat(chat).people).not.toContain(ben.account);
  });

  it('keeps what was written for whoever is out of it, until they delete the conversation', async () => {
    const { world, rooms, room, chat, ann, ben, cem } = await three();
    await chatsOf(cem.engine).sawGroup({ room, name: 'Book club' });
    await chatsOf(cem.engine).sawGroup({
      room: '00000000-0000-4000-8000-000000000001',
      name: 'Of no chat',
    });
    for (const one of [ann, ben, cem]) {
      await one.write(chat, 'hello');
      await world.pass(30);
    }
    await chatsOf(ben.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, ben.account);
    await rooms.remove(room, ann.account, cem.account);
    await syncAll(world, ann, ben, cem);
    await world.pass(60);
    await ann.write(chat, 'without them');
    await world.pass(60);
    for (const [one, how] of [
      [ben, 'left'],
      [cem, 'removed'],
    ] as const) {
      expect(await standOf(one, chat)).toEqual({ is: 'out', how });
      expect(await words(one, chat)).toHaveLength(3);
      const shown = (await chatsOf(one.engine).list(null))[0];
      // The group says its name itself. What the server calls its room counts for nothing beside that.
      expect(shown?.group).toMatchObject({ leads: ann.account, role: 'member', name: NAME });
      const ask = { chat: shownAs(chat), before: null, limit: 50 };
      const thread = await chatsOf(one.engine).thread(ask);
      expect(thread?.people.map(({ account }) => account)).toContain(ann.account);
      const people = await chatsOf(one.engine).peopleOfGroup({ chat: shownAs(chat) });
      expect(people?.people.map(({ account }) => account)).toContain(ann.account);
      await one.engine.deleteChat(chat);
      await world.pass(600);
      expect(await words(one, chat)).toEqual([]);
      expect(await chatsOf(one.engine).list(null)).toEqual([]);
    }
    expect(await words(ann, chat)).toHaveLength(4);
  });

  it('lets in again whoever had left, and asks them once more', async () => {
    const made = await three();
    const { world, rooms, room, chat, ann, ben, cem } = made;
    await ann.write(chat, 'before');
    await world.pass(60);
    await chatsOf(cem.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, cem.account);
    await syncAll(world, ann, ben, cem);
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual({ is: 'out', how: 'left' });
    await ann.write(chat, 'without Cem');
    await world.pass(60);
    await invites(ann, made, cem);
    await rooms.accept(room, cem.account);
    await syncAll(world, ann, cem);
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(cem.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual(OPEN);
    await ben.write(chat, 'welcome back');
    await world.pass(60);
    // The lines of before stay, and nothing stands there for what was not for Cem.
    const lines = ['other: before', '(left)', '(restarted)', 'other: welcome back'];
    expect(await cem.reads(chat)).toEqual(lines);
  });

  it('keeps whoever leads until somebody else does', async () => {
    const { chat, ann, ben } = await three();
    const leaves = chatsOf(ann.engine).leaveGroup({ chat: shownAs(chat) });
    await expect(leaves).rejects.toMatchObject({ code: 'owner_must_transfer' });
    expect(await standOf(ann, chat)).toEqual(OPEN);
    const removes = chatsOf(ben.engine).act({
      do: 'remove',
      chat: shownAs(chat),
      people: [ann.account],
    });
    await expect(removes).rejects.toMatchObject({ code: 'not_allowed' });
  });
});

/** The question in the place of the bar. */
async function questionOf(who: Device, chat: Uuid): Promise<GroupQuestion> {
  const stand = await standOf(who, chat);
  if (stand?.is !== 'asked' && stand?.is !== 'unanswered') {
    throw new Error(`Nothing is asked here: ${String(stand?.is)}`);
  }
  return stand.question;
}
const NOTHING = { lead: null, comeIn: [], admins: [], noAdmins: [], gone: [], back: [] };

describe('what a group asks', () => {
  /** Dan is in the room, and Ann's device was told of no press that brought him there. */
  async function withDan() {
    const made = await three();
    const { world, rooms, room, ann } = made;
    const dan = await world.device('dan');
    await rooms.invite(room, ann.account, [dan.account]);
    await rooms.accept(room, dan.account);
    await syncAll(world, ann);
    await world.pass(60);
    return { ...made, dan };
  }

  it('lets nobody in by the word of the server, and what was typed waits behind the question', async () => {
    const { world, room, chat, ann, ben, dan } = await withDan();
    const question = await questionOf(ann, chat);
    expect(question).toMatchObject({ ...NOTHING, comeIn: [dan.account] });
    // Whoever does not lead is asked nothing.
    await syncAll(world, ben);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    await ann.write(chat, 'is dan here');
    await world.pass(60);
    await syncAll(world, ben);
    expect(await words(ben, chat)).toEqual([]);
    await ann.restart();
    expect(await questionOf(ann, chat)).toEqual(question);

    const chats = chatsOf(ann.engine);
    await chats.answerGroup({ chat: shownAs(chat), key: question.key, isYes: true });
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    await syncAll(world, ben, dan);
    expect(await words(ben, chat)).toEqual(['other: is dan here']);
    expect(ben.chat(chat).people).toContain(dan.account);
    expect(await standOf(dan, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(dan.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
  });

  it('goes on without somebody after a no, and a yes can follow', async () => {
    const { world, rooms, room, chat, ann, ben, dan } = await withDan();
    const chats = chatsOf(ann.engine);
    const question = await questionOf(ann, chat);
    await ann.write(chat, 'without dan');
    await chats.answerGroup({ chat: shownAs(chat), key: question.key, isYes: false });
    await world.pass(60);
    await syncAll(world, ben);
    expect(await words(ben, chat)).toEqual(['other: without dan']);
    expect(await standOf(ann, chat)).toEqual({ is: 'open', declined: [question] });
    const isDeclined = async (): Promise<boolean | undefined> => {
      const found = await chats.peopleOfGroup({ chat: shownAs(chat) });
      return found?.people.find(({ account }) => account === dan.account)?.isDeclined;
    };
    expect(await isDeclined()).toBe(true);

    // Somebody else is another question, and names nobody twice.
    const eve = await world.device('eve');
    await rooms.invite(room, ann.account, [eve.account]);
    await rooms.accept(room, eve.account);
    await syncAll(world, ann);
    await world.pass(60);
    const next = await questionOf(ann, chat);
    expect(next.comeIn).toEqual([eve.account]);
    await chats.answerGroup({ chat: shownAs(chat), key: next.key, isYes: false });
    await world.pass(60);

    await chats.answerGroup({ chat: shownAs(chat), key: question.key, isYes: true });
    await world.pass(60);
    expect(ann.chat(chat).people).toContain(dan.account);
    expect(ann.chat(chat).people).not.toContain(eve.account);
    expect(await standOf(ann, chat)).toEqual({ is: 'open', declined: [next] });
    // Whoever has left the room is no question any more.
    await rooms.leave(room, eve.account);
    await syncAll(world, ann);
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
  });

  it('takes no answer to another question than the one that is open', async () => {
    const { world, chat, ann } = await withDan();
    const question = await questionOf(ann, chat);
    const answer = (key: string) =>
      chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key, isYes: true });
    await expect(answer('another')).rejects.toMatchObject({ code: 'question_changed' });
    expect(await questionOf(ann, chat)).toEqual(question);
    await answer(question.key);
    await world.pass(60);
    await expect(answer(question.key)).rejects.toMatchObject({ code: 'question_changed' });
  });

  it('asks before the group begins, and begins none without somebody who is in the room', async () => {
    const at = newWorld();
    const { world, rooms } = at;
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const room = await rooms.make(ann.account, [ben.account]);
    await rooms.accept(room, ben.account);
    const chats = chatsOf(ann.engine);
    const { chat } = await chats.beginGroup({
      room,
      name: NAME,
      chosen: [],
      people: [ann.account, ben.account],
    });
    await world.settled();
    const question = await questionOf(ann, chat);
    expect(question).toMatchObject({ ...NOTHING, comeIn: [ben.account] });
    await ann.write(chat, 'hello');
    await chats.answerGroup({ chat: shownAs(chat), key: question.key, isYes: false });
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual({ is: 'unanswered', question });
    await expect(world.office.queue(chat)).rejects.toMatchObject({ code: 'not_found' });

    await chats.answerGroup({ chat: shownAs(chat), key: question.key, isYes: true });
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(ann.chat(chat).people).toContain(ben.account);
    expect(await words(ann, chat)).toEqual(['me: hello']);
  });

  it('hears that the room has other people than the group was to begin with', async () => {
    const at = newWorld();
    const { world, rooms } = at;
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const room = await rooms.make(ann.account, [ben.account]);
    await rooms.accept(room, ben.account);
    const chats = chatsOf(ann.engine);
    const chosen = [ben.account];
    // The page was older than the room.
    const { chat } = await chats.beginGroup({ room, name: NAME, chosen, people: [ann.account] });
    await ann.write(chat, 'hello');
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual({ is: 'notBegun' });
    await chats.beginGroup({ room, name: NAME, chosen, people: [ann.account, ben.account] });
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(ann.chat(chat).people).toContain(ben.account);
    expect(await words(ann, chat)).toEqual(['me: hello']);
  });

  /** Ben's device begins a period with these roles, whatever anybody else knows of them. */
  async function beginsPeriod(
    who: Device,
    { world, chat }: { world: WorldAt<Desk>; chat: Uuid },
    roles: readonly (readonly [Device, 'owner' | 'admin' | 'member'])[],
  ): Promise<void> {
    const { core } = who.engine;
    const { account, device } = core.device;
    const office = world.office.host({
      ...{ account, session: who.session, device: () => device },
      ...{ passkey: () => null, onFrame: () => undefined },
    });
    const request = (one: PostRequest) => office.request(one);
    const post = httpPost({ ...office, later: () => () => undefined, request }, () => core.device);
    const now = world.office.now;
    const { period, place, devices, binding } = await core.chats.status(chat, now);
    const sinceOf = (of: Uuid) => binding.roster.find((one) => one.account === of)?.since ?? null;
    const ids = new Set(roles.map(([{ account: one }]) => one));
    const others = devices.filter((one) => one.device !== device && ids.has(one.account));
    const packages = await post.packages(chat, others, world.newId());
    who.kill();
    await core.chats.forget(chat);
    const { prepared } = await core.chats.start({
      ...{ chat, kind: 'group', period: period + 1, packages, previousPlace: place, now },
      roster: roles.map(([{ account: one }, role]) => ({
        account: one,
        role,
        since: sinceOf(one),
      })),
      isAccepted: true,
      invites: [...ids],
      rolesGiven: roles.map(([{ account: one }, role]) => ({ account: one, role })),
    });
    await post.start(chat, {
      ...{ way: 'period', prepared, previousPlace: place, kind: 'group', person: null },
      ...{ room: null, text: null, isUnanswered: false, madeAt: now, before: null },
    });
  }
  /** The room is Ben's, and no device of Ann has said so. */
  async function ledByBen() {
    const made = await three();
    const { world, rooms, room, chat, ann, ben, cem } = made;
    await ann.write(chat, 'before');
    await world.pass(30);
    await syncAll(world, ben, cem);
    await rooms.handOver(room, ann.account, ben.account);
    await beginsPeriod(ben, made, [
      [ben, 'owner'],
      [ann, 'admin'],
      [cem, 'member'],
    ]);
    await syncAll(world, ann, cem);
    await world.pass(60);
    return made;
  }

  it('asks whether somebody else leads it now, and takes the period with a yes alone', async () => {
    const { world, chat, ann, ben, cem } = await ledByBen();
    const question = await questionOf(cem, chat);
    expect(question).toMatchObject({
      ...NOTHING,
      lead: { now: ann.account, next: ben.account },
    });
    expect((await questionOf(ann, chat)).lead).toEqual(question.lead);
    await cem.write(chat, 'who leads');
    await world.pass(60);
    expect(cem.chat(chat).status?.period).toBe(1);
    const answer = (who: Device, isYes: boolean) =>
      chatsOf(who.engine).answerGroup({ chat: shownAs(chat), key: question.key, isYes });
    await answer(cem, false);
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual({ is: 'unanswered', question });

    await answer(ann, true);
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    await ann.write(chat, 'ben leads');
    await world.pass(60);

    await cem.restart();
    await answer(cem, true);
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual(OPEN);
    expect((await chatsOf(cem.engine).list(null))[0]?.group?.leads).toBe(ben.account);
    expect(await words(cem, chat)).toEqual(['other: before', 'other: ben leads', 'me: who leads']);
    await syncAll(world, ann);
    expect(await words(ann, chat)).toEqual(['me: before', 'me: ben leads', 'other: who leads']);
  });

  it('keeps a yes to a period that could not be fetched, and takes it later', async () => {
    const { world, chat, cem } = await ledByBen();
    const { key } = await questionOf(cem, chat);
    world.office.fault = (_, device) => (device === cem.id ? 'lost' : null);
    await chatsOf(cem.engine).answerGroup({ chat: shownAs(chat), key, isYes: true });
    await world.settled();
    expect(await standOf(cem, chat)).toEqual({ is: 'joining' });
    await cem.restart().catch(() => undefined);
    world.office.fault = () => null;
    await syncAll(world, cem);
    await world.pass(600);
    expect(await standOf(cem, chat)).toEqual(OPEN);
    expect(cem.chat(chat).status?.period).toBe(2);
  });

  it('asks about the newest period, and not about one that is over', async () => {
    const made = await ledByBen();
    const { world, rooms, room, chat, ann, ben, cem } = made;
    const before = await questionOf(cem, chat);
    const question = await questionOf(ann, chat);
    await chatsOf(ann.engine).answerGroup({
      ...{ chat: shownAs(chat), key: question.key },
      isYes: true,
    });
    await world.pass(60);
    await rooms.handOver(room, ben.account, ann.account);
    await beginsPeriod(ann, made, [
      [ann, 'owner'],
      [ben, 'member'],
      [cem, 'member'],
    ]);
    await syncAll(world, cem);
    await world.pass(60);
    // Nothing of Ben's period is asked any more. Cem may have been out meanwhile, as far as his device knows,
    // so it is the yes to being in the group that is asked for once more.
    expect(before.lead?.next).toBe(ben.account);
    expect(await standOf(cem, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    expect(cem.chat(chat).status?.period).toBe(3);
    await chatsOf(cem.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual(OPEN);
    await cem.write(chat, 'here again');
    await world.pass(60);
    expect(await words(cem, chat)).toEqual(['other: before', 'me: here again']);
  });
});

describe('"Not now"', () => {
  /** Ben is in the room and in the keys, and has not said yes here. Ann has written since. */
  async function unasked() {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    await comesIn(made, ann, ben);
    await ann.write(made.chat, 'not for Ben yet');
    await at.world.pass(60);
    return { ...made, ann, ben };
  }
  async function comesIn({ world, rooms, room }: Made, ann: Device, ben: Device): Promise<void> {
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(60);
  }

  /** The bubbles a screen would draw. */
  async function threadOf(who: Device, chat: Uuid) {
    const ask = { chat: shownAs(chat), before: null, limit: 50 };
    const lines = (await chatsOf(who.engine).thread(ask))?.lines ?? [];
    return lines.flatMap((line) =>
      line.type === 'text' && line.content?.t === 'text' ? [line.content.body] : [],
    );
  }

  it('gives nothing of the group out before a yes', async () => {
    const { world, chat, ann, ben } = await unasked();
    await ann.write(chat, 'nor this');
    await world.pass(60);
    expect(await rowOf(ben, chat)).toMatchObject({ last: null, unread: 0, name: null });
    expect(await threadOf(ben, chat)).toEqual([]);
  });

  it('takes the keys and all that came since off the device', async () => {
    const { world, rooms, room, chat, ben } = await unasked();
    const { act } = await chatsOf(ben.engine).act({ do: 'decline', room });
    expect(await standOf(ben, chat)).toEqual({ is: 'out', how: 'removed' });
    expect(await rowOf(ben, chat)).toBeUndefined();
    await rooms.leave(room, ben.account);
    await chatsOf(ben.engine).acted({ act, isTaken: true });
    await world.pass(60);
    expect(ben.chat(chat)).toMatchObject({ status: null, last: null });
    expect(await ben.engine.kept.lines(chat)).toEqual([]);
    expect(await rowOf(ben, chat)).toBeUndefined();
    await ben.restart();
    await world.pass(60);
    expect(await rowOf(ben, chat)).toBeUndefined();
  });

  it('lets the person in who is asked once more and says yes then', async () => {
    const made = await unasked();
    const { world, rooms, room, chat, ann, ben } = made;
    const { act } = await chatsOf(ben.engine).act({ do: 'decline', room });
    await rooms.leave(room, ben.account);
    await chatsOf(ben.engine).acted({ act, isTaken: true });
    await syncAll(world, ann);
    await world.pass(60);
    await invites(ann, made, ben);
    await joins(ben, made, ann, ann);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    await ann.write(chat, 'welcome');
    await world.pass(60);
    expect(await words(ben, chat)).toEqual(['other: welcome']);
  });

  it('stands as before when the room did not take it', async () => {
    const { world, room, chat, ann, ben } = await unasked();
    const { act } = await chatsOf(ben.engine).act({ do: 'decline', room });
    await chatsOf(ben.engine).acted({ act, isTaken: false });
    expect(await standOf(ben, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(ben.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    expect(await words(ben, chat)).toEqual(['other: not for Ben yet']);
  });

  it('ends by itself when its answer was lost', async () => {
    const { world, rooms, room, chat, ben } = await unasked();
    await chatsOf(ben.engine).act({ do: 'decline', room });
    await rooms.leave(room, ben.account);
    await syncAll(world, ben);
    await world.pass(60);
    expect(ben.chat(chat)).toMatchObject({ status: null, refusedAt: null });
    // The room never heard of this one.
    const other = await unasked();
    await chatsOf(other.ben.engine).act({ do: 'decline', room: other.room });
    await other.world.pass(25 * 3_600);
    await syncAll(other.world, other.ben);
    expect(await standOf(other.ben, other.chat)).toEqual({
      is: 'invited',
      letInBy: other.ann.account,
    });
  });

  it('keeps what somebody has read who was in the group before', async () => {
    const made = await three();
    const { world, rooms, room, chat, ann, cem } = made;
    await ann.write(chat, 'before');
    await world.pass(60);
    await chatsOf(cem.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, cem.account);
    await syncAll(world, ann, cem);
    await world.pass(60);
    await invites(ann, made, cem);
    await comesIn(made, ann, cem);
    await ann.write(chat, 'not for Cem yet');
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    expect(await threadOf(cem, chat)).toEqual(['before']);
    const { act } = await chatsOf(cem.engine).act({ do: 'decline', room });
    await rooms.leave(room, cem.account);
    await chatsOf(cem.engine).acted({ act, isTaken: true });
    await world.pass(60);
    expect(await standOf(cem, chat)).toEqual({ is: 'out', how: 'left' });
    expect(await words(cem, chat)).toEqual(['other: before']);
    expect(cem.chat(chat).status).toBeNull();
  });

  it('tells nobody of a no, and takes the name out of the keys when the invitation has run out', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const cem = await at.world.device('cem');
    const { world, rooms, room, chat } = await begun(ann, [ben, cem], at);
    const invitedOf = async () =>
      (await chatsOf(ann.engine).peopleOfGroup({ chat: shownAs(chat) }))?.invited;
    expect(new Set(await invitedOf())).toEqual(new Set([ben.account, cem.account]));
    await rooms.decline(room, ben.account);
    await world.pass(25 * 3_600);
    await syncAll(world, ann);
    await world.pass(60);
    expect(new Set(await invitedOf())).toEqual(new Set([ben.account, cem.account]));
    await world.pass(30 * 24 * 3_600);
    await syncAll(world, ann);
    await world.pass(60);
    expect(await invitedOf()).toEqual([]);
    expect(ann.chat(chat).group?.invited).toEqual([]);
  });

  it('takes back an invitation at once', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const { world, rooms, room, chat } = await begun(ann, [ben], at);
    const made = { do: 'remove', chat: shownAs(chat), people: [ben.account] } as const;
    const { act } = await chatsOf(ann.engine).act(made);
    await rooms.revoke(room, ann.account, ben.account);
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await world.pass(60);
    expect(ann.chat(chat).group?.invited).toEqual([]);
  });
});

describe('who belongs in a private group by the word of the server', () => {
  const peopleOf = async (who: Device, chat: Uuid) =>
    (await chatsOf(who.engine).peopleOfGroup({ chat: shownAs(chat) }))?.people ?? [];

  it('takes out whose account is suspended, and asks before it lets them in again', async () => {
    const { world, rooms, chat, ann, ben, cem } = await three();
    await rooms.stands(cem.account, 'suspended');
    await syncAll(world, ann, ben);
    await world.pass(60);
    const isCem = { account: cem.account, role: 'member' };
    // They stay in the list, and nobody hears why but those who lead.
    expect(await peopleOf(ann, chat)).toContainEqual(
      expect.objectContaining({ ...isCem, isSuspended: true, isJoining: true }),
    );
    expect(await peopleOf(ben, chat)).toContainEqual(
      expect.objectContaining({ ...isCem, isSuspended: null }),
    );
    for (const one of [ann, ben]) {
      const { devices } = await one.engine.kept.look(() =>
        one.engine.core.chats.status(chat, world.office.now),
      );
      expect(devices.map(({ account }) => account)).not.toContain(cem.account);
    }
    await ben.write(chat, 'without waiting');
    await world.pass(60);
    expect(await words(ann, chat)).toEqual(['other: without waiting']);

    await rooms.stands(cem.account, 'active');
    await syncAll(world, ann, ben, cem);
    await world.pass(60);
    // Somebody may have taken them out meanwhile, and the server alone says that nobody has.
    const stand = await standOf(ann, chat);
    expect(stand).toMatchObject({ is: 'asked', question: { comeIn: [cem.account] } });
    expect(ann.chat(chat).people).not.toContain(cem.account);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    const { key } = (stand as { question: GroupQuestion }).question;
    await chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key, isYes: true });
    await world.pass(60);
    await syncAll(world, ann, ben, cem);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(await peopleOf(ann, chat)).toContainEqual(
      expect.objectContaining({ ...isCem, isSuspended: false, isJoining: false }),
    );
    // They were out of it, so their own yes is asked for.
    expect(await standOf(cem, chat)).toEqual({ is: 'invited', letInBy: ann.account });
  });

  it('follows whoever leads now when the account of the one who led is closed', async () => {
    const { world, rooms, room, chat, ann, ben, cem } = await three();
    await rooms.handOver(room, ann.account, ben.account);
    await rooms.stands(ann.account, 'deleted');
    await syncAll(world, ben, cem);
    await world.pass(600);
    for (const one of [ben, cem]) {
      expect(one.chat(chat).group).toMatchObject({ owner: ben.account, admins: [] });
      expect(one.chat(chat).people).not.toContain(ann.account);
      expect(await standOf(one, chat)).toEqual(OPEN);
    }
    await cem.write(chat, 'Ben leads');
    await world.pass(60);
    expect(await words(ben, chat)).toEqual(['other: Ben leads']);
  });

  it('asks for those alone of whom something moved', async () => {
    const at = newWorld();
    const { office } = at.world;
    const answers: { of: Uuid; query: object; people: number }[] = [];
    const host = office.host.bind(office);
    office.host = (session) => {
      const own = host(session);
      const request = async (asked: PostRequest): Promise<unknown> => {
        const answer = (await own.request(asked)) as { people?: readonly unknown[] } | null;
        if (/^.chat-queues.[^/]+.people$/.test(asked.path)) {
          const people = answer?.people?.length ?? 0;
          answers.push({ of: session.account, query: asked.query, people });
        }
        return answer;
      };
      return { ...own, request };
    };
    const made = await three(at);
    const { world, rooms, room, chat, ann, ben, cem } = made;
    await world.pass(600);
    answers.length = 0;
    await rooms.leave(room, cem.account);
    await syncAll(world, ann, ben);
    await world.pass(600);
    const ofBen = answers.filter(({ of }) => of === ben.account);
    expect(ofBen.length).toBeGreaterThan(0);
    for (const { query } of ofBen) expect(query).toMatchObject({ only: 'moved' });
    expect(ofBen.every(({ people }) => people < 2)).toBe(true);
    const left = [ann.account, ben.account].sort();
    for (const one of [ann, ben]) {
      expect((await peopleOf(one, chat)).map(({ account }) => account).sort()).toEqual(left);
    }
  });
});

describe('roles in a private group', () => {
  const rolesOf = (who: Device, chat: Uuid) => who.chat(chat).group;
  const all = async (at: Awaited<ReturnType<typeof three>>) => {
    await syncAll(at.world, at.ann, at.ben, at.cem);
    await at.world.pass(60);
  };

  it('gives and takes back a role as it was pressed, and nobody is asked', async () => {
    const at = await three();
    const { rooms, room, chat, ann, ben, cem } = at;
    for (const role of ['admin', 'member'] as const) {
      const ask = { do: 'role', chat: shownAs(chat), person: ben.account, role } as const;
      const { act } = await chatsOf(ann.engine).act(ask);
      await rooms.giveRole(room, ann.account, ben.account, role);
      await chatsOf(ann.engine).acted({ act, isTaken: true });
      await all(at);
      for (const one of [ann, ben, cem]) {
        expect(await standOf(one, chat)).toEqual(OPEN);
        expect(rolesOf(one, chat)).toMatchObject({
          owner: ann.account,
          admins: role === 'admin' ? [ben.account] : [],
        });
      }
    }
  });

  it('asks about a role that only the room has, and a yes can follow a no', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    await rooms.giveRole(room, ann.account, ben.account, 'admin');
    await all(at);
    const stand = await standOf(ann, chat);
    expect(stand).toMatchObject({ is: 'asked', question: { admins: [ben.account], comeIn: [] } });
    for (const one of [ben, cem]) expect(await standOf(one, chat)).toEqual(OPEN);
    if (stand?.is !== 'asked') throw new Error('Ann is asked.');
    const answer = (isYes: boolean) =>
      chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key: stand.question.key, isYes });
    await answer(false);
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual({ is: 'open', declined: [stand.question] });
    expect(rolesOf(ann, chat)?.admins).toEqual([]);
    await answer(true);
    await all(at);
    for (const one of [ann, ben, cem]) {
      expect(await standOf(one, chat)).toEqual(OPEN);
      expect(rolesOf(one, chat)?.admins).toEqual([ben.account]);
    }
  });

  it('hands the group over, and whoever led is an admin from then on', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    const ask = { do: 'handOver', chat: shownAs(chat), person: ben.account } as const;
    const { act } = await chatsOf(ann.engine).act(ask);
    await rooms.handOver(room, ann.account, ben.account);
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await all(at);
    for (const one of [ann, ben, cem]) {
      expect(await standOf(one, chat)).toEqual(OPEN);
      expect(rolesOf(one, chat)).toMatchObject({ owner: ben.account, admins: [ann.account] });
    }
    // Ben leads now: what he presses counts, and Ann may leave.
    await expect(chatsOf(ann.engine).act(ask)).rejects.toMatchObject({ code: 'not_allowed' });
    await chatsOf(ann.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, ann.account);
    await all(at);
    await world.pass(60);
    expect(ben.chat(chat).people).not.toContain(ann.account);
  });

  it('asks who led whether somebody else does now, when only the room says so', async () => {
    const at = await three();
    const { rooms, room, chat, ann, ben, cem } = at;
    await rooms.handOver(room, ann.account, ben.account);
    await all(at);
    const stand = await standOf(ann, chat);
    const lead = { now: ann.account, next: ben.account };
    expect(stand).toMatchObject({ is: 'asked', question: { lead, admins: [], noAdmins: [] } });
    if (stand?.is !== 'asked') throw new Error('Ann is asked.');
    const { key } = stand.question;
    await chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key, isYes: true });
    await all(at);
    for (const one of [ann, ben, cem]) {
      expect(await standOf(one, chat)).toEqual(OPEN);
      expect(rolesOf(one, chat)?.owner).toBe(ben.account);
    }
  });

  it('leaves it to the device on which something was pressed, and asks later on the other', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben } = at;
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(600);
    expect(await standOf(web, chat)).toEqual(OPEN);
    // The phone has no connection when the browser hears of it.
    world.office.fault = (_, device) => (device === ann.id ? 'lost' : null);
    await rooms.giveRole(room, ann.account, ben.account, 'admin');
    await web.engine.sync();
    await world.settled();
    expect(await standOf(web, chat)).toEqual(OPEN);
    await world.pass(60);
    expect(await standOf(web, chat)).toMatchObject({ is: 'asked' });
    // Once one of them has done it, nobody is asked any more.
    world.office.fault = () => null;
    const ask = { do: 'role', chat: shownAs(chat), person: ben.account, role: 'admin' } as const;
    await chatsOf(ann.engine).acted({
      ...(await chatsOf(ann.engine).act(ask)),
      isTaken: true,
    });
    await world.pass(600);
    await syncAll(world, ann, web);
    for (const one of [ann, web]) expect(await standOf(one, chat)).toEqual(OPEN);
    expect(rolesOf(web, chat)?.admins).toEqual([ben.account]);
  });
});

describe('somebody who has said yes', () => {
  async function afterJoin() {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    await at.world.pass(600);
    const join = {
      do: 'join',
      room: made.room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    } as const;
    const { act } = await chatsOf(ben.engine).act(join);
    await made.rooms.accept(made.room, ben.account);
    await chatsOf(ben.engine).acted({ act, isTaken: true });
    expect(ann.chat(made.chat).people).toEqual([ann.account]);
    at.world.office.asked();
    return { ...made, ann, ben };
  }
  const LIST = 'GET /chat-queues';
  const listsOf = ({ world }: Made, who: Device) =>
    world.office.asked(who.account).filter((route) => route === LIST).length;

  it('is let in by a frame that says nothing else', async () => {
    const made = await afterJoin();
    const { world, chat, ann, ben } = made;
    const { place = 0 } = ann.chat(chat).status ?? {};
    for (let time = 0; time < 3; time += 1) ann.engine.heard(chat, place);
    await world.pass(2);
    expect(ann.chat(chat).people).toContain(ben.account);
    expect(listsOf(made, ann)).toBeLessThanOrEqual(2);
  });

  it('is let in within a minute while the group is on the screen of whoever leads', async () => {
    const { world, chat, ann, ben } = await afterJoin();
    for (let time = 0; time < 2; time += 1) {
      await chatsOf(ann.engine).inFront({ chat: shownAs(chat) });
      await world.pass(30);
    }
    expect(ann.chat(chat).people).toContain(ben.account);
  });

  it('is let in within five minutes wherever that person is', async () => {
    const made = await afterJoin();
    const { world, chat, ann, ben } = made;
    await world.pass(301);
    expect(ann.chat(chat).people).toContain(ben.account);
    await world.pass(60);
    world.office.asked();
    // Nobody is waited for any more, and nothing is asked.
    await world.pass(3_600);
    expect(listsOf(made, ann)).toBe(0);
  });

  it('is looked for seldom when nothing was heard of them for an hour', async () => {
    const made = await afterJoin();
    const { world, rooms, room, ann, ben } = made;
    await rooms.remove(room, ann.account, ben.account);
    const cem = await world.device('cem');
    await invites(ann, made, cem);
    await world.pass(3_600);
    const often = listsOf(made, ann);
    expect(often).toBeGreaterThanOrEqual(11);
    await world.pass(24 * 3_600);
    expect(listsOf(made, ann)).toBeLessThanOrEqual(26);
    // The application is there again, as after its connection was gone.
    world.office.asked();
    await chatsOf(ann.engine).sync(null);
    await world.pass(1_801);
    expect(listsOf(made, ann)).toBeGreaterThanOrEqual(6);
    // And so it is when somebody else is invited.
    await world.pass(24 * 3_600);
    world.office.asked();
    await invites(ann, made, await world.device('dan'));
    await world.pass(1_801);
    expect(listsOf(made, ann)).toBeGreaterThanOrEqual(6);
  });

  it('makes nobody else ask', async () => {
    const made = await three();
    const { world, chat, ben } = made;
    await world.pass(600);
    world.office.asked();
    const { place = 0 } = ben.chat(chat).status ?? {};
    ben.engine.heard(chat, place);
    await world.pass(60);
    expect(world.office.asked(ben.account)).toEqual([]);
  });
});

describe('a yes to the invitation of one person', () => {
  const yes = { do: 'join', name: NAME, letInBy: null } as const;
  /**
   * Ben says yes to Ann's invitation, and the server shows him a group that Mal has made instead, with Ann in it.
   * `asOwner`: Mal's program has been changed and writes that she leads it.
   */
  async function deceived(asOwner: boolean) {
    const at = newWorld();
    const { world, rooms } = at;
    let other: Uuid | null = null;
    lyingServer(world, (account, _route, answer) => {
      const text = JSON.stringify(answer) as string | undefined;
      if (text === undefined || other === null || account !== world.account('ben')) return answer;
      return JSON.parse(text.replaceAll(other, made.room));
    });
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const made = await begun(ann, [ben], at);
    const mal = await world.device('mal', undefined, (device) => {
      if (asOwner) device.openCore = namesAsOwner(world, ann.account);
    });
    other = await rooms.make(mal.account, [ann.account, ben.account]);
    await rooms.accept(other, ann.account);
    await rooms.accept(other, ben.account);
    const { act } = await chatsOf(ben.engine).act({
      ...yes,
      ...{ room: made.room, inviter: ann.account },
    });
    const { chat } = await chatsOf(mal.engine).beginGroup({
      room: other,
      name: NAME,
      chosen: [ann.account, ben.account],
      people: [mal.account, ann.account, ben.account],
    });
    await world.settled();
    await world.pass(60);
    await syncAll(world, mal, ann, ben);
    await world.pass(60);
    expect(mal.chat(chat).people).toContain(ben.account);
    return { ...made, ann, ben, mal, other: chat, act };
  }
  /** A core that begins every group with somebody else as its owner. */
  function namesAsOwner(world: WorldAt<Desk>, owner: Uuid): typeof world.openCore {
    return async (...input) => {
      const core = await world.openCore(...input);
      const start: typeof core.chats.start = (given) => {
        if (given.kind !== 'group') return core.chats.start(given);
        const roster = given.roster.map((one) => ({
          ...one,
          role: one.account === owner ? ('owner' as const) : ('member' as const),
        }));
        const rolesGiven = roster.map(({ account, role }) => ({ account, role }));
        return core.chats.start({ ...given, roster, rolesGiven });
      };
      const chats = new Proxy(core.chats, {
        get: (of, name): unknown => (name === 'start' ? start : Reflect.get(of, name)),
      });
      return new Proxy(core, {
        get: (of, name): unknown => (name === 'chats' ? chats : Reflect.get(of, name)),
      });
    };
  }

  for (const asOwner of [false, true]) {
    const who = asOwner ? 'says that she leads it' : 'has her in it';
    it(`opens no group of somebody else that ${who}`, async () => {
      const { world, rooms, room, chat, ann, ben, mal, other, act } = await deceived(asOwner);
      await mal.write(other, 'I am Ann');
      await world.pass(2 * 24 * 3_600);
      await syncAll(world, mal, ann, ben);
      expect(await standOf(ben, other)).toEqual({ is: 'invited', letInBy: mal.account });
      const [shown] = await chatsOf(ben.engine).list(null);
      expect(shown).toMatchObject({ isRequest: true, name: null, last: null, unread: 0 });
      expect(shown?.group).toMatchObject({ role: null, leads: null, count: null });
      const message = world.newMessage();
      const content = { t: 'text', body: 'for Ann', files: [] } as const;
      const sent = ben.engine.send({ chat: other, message, content });
      await sent.catch(() => undefined);
      await world.pass(60);
      await syncAll(world, mal);
      expect(await words(mal, other)).toEqual(['me: I am Ann']);
      // Her own group comes, and his yes was to that one.
      await rooms.accept(room, ben.account);
      await chatsOf(ben.engine).acted({ act, isTaken: true });
      await syncAll(world, ann, ben);
      await world.pass(60);
      await syncAll(world, ann, ben);
      expect(await standOf(ben, chat)).toEqual(OPEN);
      await ann.write(chat, 'there you are');
      await world.pass(60);
      expect(await words(ben, chat)).toEqual(['other: there you are']);
    });
  }

  it('is one to her group, also when that of somebody else stands beside it', async () => {
    const { world, rooms, room, chat, ann, ben, mal, other, act } = await deceived(true);
    // He has taken the yes back before her device was there, and both groups wait for him.
    await chatsOf(ben.engine).acted({ act, isTaken: false });
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(120);
    await syncAll(world, ben);
    expect(await standOf(ben, chat)).toMatchObject({ is: 'invited' });
    expect(await standOf(ben, other)).toMatchObject({ is: 'invited' });
    await chatsOf(ben.engine).act({ ...yes, room, inviter: ann.account });
    await world.pass(60);
    await syncAll(world, mal, ann, ben);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    expect(await standOf(ben, other)).not.toEqual(OPEN);
  });

  /** Ann has invited Dan, he has said yes, and a device of Ben has let him in, for hers is off. */
  async function byAnother() {
    const made = await three();
    const { world, rooms, room, chat, ann, ben } = made;
    const dan = await world.device('dan');
    await invites(ann, made, dan);
    await world.pass(60);
    await syncAll(world, ben);
    ann.kill();
    const { act } = await chatsOf(dan.engine).act({ ...yes, room, inviter: ann.account });
    await rooms.accept(room, dan.account);
    await chatsOf(dan.engine).acted({ act, isTaken: true });
    await syncAll(world, ben);
    return { ...made, dan, isIn: () => ben.chat(chat).people.includes(dan.account) };
  }

  it('leaves it to her devices for a minute, and says who has let them in then', async () => {
    const { world, chat, ben, dan, isIn } = await byAnother();
    await world.pass(50);
    await syncAll(world, ben);
    expect(isIn()).toBe(false);
    await world.pass(20);
    expect(isIn()).toBe(true);
    await ben.write(chat, 'who is that?');
    await world.pass(60);
    await syncAll(world, dan);
    expect(await standOf(dan, chat)).toEqual({ is: 'invited', letInBy: ben.account });
    const shown = await chatsOf(dan.engine).thread({ chat: shownAs(chat), before: null, limit: 9 });
    expect(shown?.lines).toEqual([]);
  });

  it('goes on by itself once a device of hers has signed something in the group', async () => {
    const { world, chat, ann, dan } = await byAnother();
    await world.pass(3 * 24 * 3_600);
    expect(await standOf(dan, chat)).toMatchObject({ is: 'invited' });
    await ann.restart();
    await ann.write(chat, 'welcome');
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
    expect(await words(dan, chat)).toEqual(['other: welcome']);
  });

  it('takes the second one for the person who stood there, and for nobody else', async () => {
    const { world, room, chat, ann, ben, cem, dan } = await byAnother();
    await world.pass(70);
    const chats = chatsOf(dan.engine);
    for (const letInBy of [null, cem.account]) {
      await chats.act({ do: 'join', room, name: NAME, inviter: ann.account, letInBy });
      await world.pass(60);
      expect(await standOf(dan, chat)).toEqual({ is: 'invited', letInBy: ben.account });
    }
    await chats.act({ do: 'join', room, name: NAME, inviter: ann.account, letInBy: ben.account });
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
    await dan.write(chat, 'hello Ben');
    await world.pass(60);
    expect(await words(ben, chat)).toEqual(['other: hello Ben']);
  });

  it('keeps who invited when the second one names somebody else', async () => {
    const { world, room, chat, ann, ben, cem, dan } = await byAnother();
    await world.pass(70);
    const { account } = cem;
    await chatsOf(dan.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: account,
      letInBy: account,
    });
    await cem.write(chat, 'I am Cem');
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual({ is: 'invited', letInBy: ben.account });
    await ann.restart();
    await ann.write(chat, 'welcome');
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
  });

  it('takes the second one also when whoever invited is out of the group by then', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    const made = { do: 'role', chat: shownAs(chat), person: cem.account, role: 'admin' } as const;
    const { act } = await chatsOf(ann.engine).act(made);
    await rooms.giveRole(room, ann.account, cem.account, 'admin');
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await world.pass(60);
    await syncAll(world, ben, cem);
    const dan = await world.device('dan');
    await invites(cem, at, dan);
    await world.pass(60);
    await syncAll(world, ann, ben);
    cem.kill();
    const join = { do: 'join', room, name: NAME, inviter: cem.account } as const;
    await chatsOf(dan.engine).act({ ...join, letInBy: null });
    await rooms.accept(room, dan.account);
    await rooms.remove(room, ann.account, cem.account);
    await syncAll(world, ann);
    await world.pass(120);
    await syncAll(world, dan);
    expect(ann.chat(chat).people).not.toContain(cem.account);
    expect(await standOf(dan, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(dan.engine).act({ ...join, letInBy: ann.account });
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
  });

  it('counts for no device that she has taken off her list', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const web = await at.world.device('ann', 'Browser');
    const phone = ann.id;
    const browser = web.id;
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await at.world.pass(600);
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    const { world, rooms, room, chat } = made;
    await world.pass(600);
    await syncAll(world, web);
    // The browser lets him in, and he has pressed nothing yet.
    ann.kill();
    await rooms.accept(room, ben.account);
    await syncAll(world, web, ben);
    await world.pass(120);
    await syncAll(world, ben);
    expect(await standOf(ben, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await web.write(chat, 'from the browser');
    await world.pass(60);
    // She takes it off her list, and nothing of that reaches the group. A text of it says nothing of her either.
    web.kill();
    world.office.fault = (route, device) =>
      device === phone && route === 'POST /chat-queues/{id}/changes' ? 'lost' : null;
    await ann.restart();
    await chatsOf(ann.engine).removeDevice({ device: browser });
    await world.pass(60);
    await syncAll(world, ben);
    await world.pass(60);
    const join = { do: 'join', room, name: NAME, inviter: ann.account } as const;
    await chatsOf(ben.engine).act({ ...join, letInBy: ann.account });
    await world.pass(60);
    expect(await standOf(ben, chat)).toEqual({ is: 'joining' });
    // Her phone signs something there.
    world.office.fault = () => null;
    await world.pass(3_600);
    await syncAll(world, ann, ben);
    await world.pass(60);
    expect(await standOf(ben, chat)).toEqual(OPEN);
  });
});

describe('a device that cannot follow its private group any more', () => {
  const BAR = { is: 'waiting' };
  /** Ben's device was off for so long that the server has dropped a change it never read. */
  async function behind() {
    const made = await three();
    const { world, rooms, room, chat, ann, ben, cem } = made;
    await ann.write(chat, 'before');
    await world.pass(60);
    ben.kill();
    const dan = await world.device('dan');
    await invites(ann, made, dan);
    await world.pass(60);
    await syncAll(world, cem);
    await rooms.decline(room, dan.account);
    for (const one of [ann, cem]) one.kill();
    await world.pass(61 * 24 * 3_600);
    const now = new Date(world.office.now * 1_000);
    await db().transaction((tx) => endEnvelopes(tx, { now, after: null, chats: 1_000 }));
    await ben.restart();
    await world.pass(60);
    expect(await standOf(ben, chat)).toEqual(BAR);
    return { ...made, dan };
  }

  it('is taken in again by whoever leads, and its person is asked once more', async () => {
    const { world, room, chat, ann, ben, cem } = await behind();
    await ben.write(chat, 'typed meanwhile');
    await world.pass(60);
    // A member leaves it to her.
    await cem.restart();
    await world.pass(600);
    expect(await standOf(ben, chat)).toEqual(BAR);
    await ann.restart();
    await world.pass(120);
    // It cannot tell whether he was out of the group meanwhile.
    expect(await standOf(ben, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    const { account } = ann;
    await chatsOf(ben.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: account,
      letInBy: account,
    });
    await world.pass(60);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    await ann.write(chat, 'there you are');
    await world.pass(60);
    for (const one of [ann, cem]) {
      expect(await words(one, chat)).toContain('other: typed meanwhile');
    }
    const texts = ['other: before', 'me: typed meanwhile', 'other: there you are'];
    expect(await words(ben, chat)).toEqual(texts);
    // Once is enough: nobody takes it out and in again after that.
    const { place = 0 } = ben.chat(chat).status ?? {};
    await syncAll(world, ann, cem, ben);
    await world.pass(3_600);
    await syncAll(world, ann, cem, ben);
    expect(ben.chat(chat).status?.place).toBe(place);
  });

  it('holds up nobody else when its keys cannot be used', async () => {
    const made = await behind();
    const { world, chat, ann, ben, cem } = made;
    // The server has put the keys of another device there.
    const put = await db().execute(
      sql`update chat_cursors set rejoin_package = ${Buffer.from('of nobody')}
          where queue_id = ${chat}::uuid and rejoin_package is not null`,
    );
    expect(put).toMatchObject({ rowCount: 1 });
    await ann.restart();
    await cem.restart();
    await world.pass(120);
    const eve = await world.device('eve');
    await invites(ann, made, eve);
    await joins(eve, made, ann, ann);
    expect(await standOf(eve, chat)).toEqual(OPEN);
    await ann.write(chat, 'hello Eve');
    await world.pass(60);
    expect(await words(eve, chat)).toEqual(['other: hello Eve']);
    expect(await standOf(ben, chat)).toEqual(BAR);
  });
});

describe('a server that says another thing about a private group', () => {
  it('keeps the room it was first heard with, whatever the server says later', async () => {
    const at = newWorld();
    const { world } = at;
    let swaps: readonly [Uuid, Uuid] | null = null;
    lyingServer(world, (_account, _route, answer) => {
      const text = JSON.stringify(answer) as string | undefined;
      if (text === undefined || swaps === null) return answer;
      const [one, other] = swaps;
      const swapped = text
        .replaceAll(one, '-')
        .replaceAll(other, one)
        .replaceAll('"-"', `"${other}"`);
      return JSON.parse(swapped);
    });
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    const cem = await world.device('cem');
    const family = await begun(ann, [ben], at);
    await joins(ben, family, ann, ann);
    const work = await begun(cem, [ben], at);
    await joins(ben, work, cem, cem);
    const leads = async ({ room }: Made) =>
      (await chatsOf(ben.engine).groupOf({ room, isOwner: false })).leads;
    // Each group stands under the room of the other one from here on.
    swaps = [family.room, work.room];
    await syncAll(world, ben);
    await world.pass(3_600);
    await syncAll(world, ben);
    expect(await leads(family)).toBe(ann.account);
    expect(await leads(work)).toBe(cem.account);
  });
});

describe('a person who was taken out, and whom the server keeps in the room', () => {
  /** Ann presses "Take out", and the server says that it is done and does nothing. */
  async function keptIn() {
    const at = await three();
    const { world, chat, ann, ben, cem } = at;
    const { act } = await chatsOf(ann.engine).act({
      ...{ do: 'remove', chat: shownAs(chat), people: [cem.account] },
    });
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await world.pass(60);
    await ann.write(chat, 'Cem is out now');
    await world.pass(60);
    await syncAll(world, ann, ben, cem);
    return at;
  }
  const comesIn = ({ account }: Device) => ({ question: { comeIn: [account] } });

  it('is asked about, and nothing that was typed goes out meanwhile', async () => {
    const { world, chat, ann, cem } = await keptIn();
    const stand = await standOf(ann, chat);
    expect(stand).toMatchObject({ is: 'asked', ...comesIn(cem) });
    expect(await words(cem, chat)).toEqual([]);
    // A no changes nothing of that: they would read it.
    const { key } = (stand as { question: GroupQuestion }).question;
    await chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key, isYes: false });
    await world.pass(6 * 3_600);
    await syncAll(world, ann, cem);
    expect(await standOf(ann, chat)).toMatchObject({ is: 'unanswered', ...comesIn(cem) });
    expect(await words(cem, chat)).toEqual([]);
    // The yes that follows it is an invitation.
    await chatsOf(ann.engine).answerGroup({ chat: shownAs(chat), key, isYes: true });
    await world.pass(60);
    await syncAll(world, ann, cem);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(await words(cem, chat)).toEqual(['other: Cem is out now']);
  });

  it('goes as soon as the room says so, and then what was typed goes out', async () => {
    const { world, rooms, room, chat, ann, ben, cem } = await keptIn();
    await rooms.leave(room, cem.account);
    await syncAll(world, ann);
    await world.pass(60);
    await syncAll(world, ann, ben, cem);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(await words(ben, chat)).toEqual(['other: Cem is out now']);
    expect(await words(cem, chat)).toEqual([]);
  });

  it('holds back what is typed on the other device of whoever pressed it as well', async () => {
    const at = await three();
    const { world, chat, ann, cem } = at;
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(600);
    const made = { do: 'remove', chat: shownAs(chat), people: [cem.account] } as const;
    const { act } = await chatsOf(ann.engine).act(made);
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    // Before either of the two has asked anything.
    await ann.write(chat, 'not for Cem');
    await syncAll(world, web);
    await web.write(chat, 'nor this');
    await world.pass(5);
    await syncAll(world, cem);
    expect(await words(cem, chat)).toEqual([]);
    await world.pass(60);
    await syncAll(world, ann, web);
    await syncAll(world, cem);
    for (const one of [ann, web])
      expect(await standOf(one, chat)).toMatchObject({ is: 'asked', ...comesIn(cem) });
    expect(await words(cem, chat)).toEqual([]);
  });

  it('comes in by no yes to an invitation that was taken back', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const { world, rooms, room, chat } = await begun(ann, [ben], at);
    const made = { do: 'remove', chat: shownAs(chat), people: [ben.account] } as const;
    const { act } = await chatsOf(ann.engine).act(made);
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await rooms.accept(room, ben.account);
    await syncAll(world, ann);
    await world.pass(60);
    await syncAll(world, ann);
    expect(ann.chat(chat).group?.invited).toEqual([]);
    expect(ann.chat(chat).people).not.toContain(ben.account);
    expect(await standOf(ann, chat)).toMatchObject({ is: 'asked', ...comesIn(ben) });
  });
});

describe('a press in a private group counts once', () => {
  type Press = Exclude<GroupAct, { room: Uuid }>;
  type Ask = Press extends infer One ? (One extends Press ? Omit<One, 'chat'> : never) : never;
  /** Pressed, done by the room, and told. */
  async function presses(who: Device, chat: Uuid, ask: Ask, room: () => Promise<unknown>) {
    const { act } = await chatsOf(who.engine).act({ ...ask, chat: shownAs(chat) });
    await room();
    await chatsOf(who.engine).acted({ act, isTaken: true });
  }
  const nothing = () => Promise.resolve();
  /** The server writes somebody into the room, and nobody has pressed anything. */
  async function writesIn({ rooms, room }: Pick<Three, 'rooms' | 'room'>, by: Device, who: Device) {
    await rooms.invite(room, by.account, [who.account]);
    await rooms.accept(room, who.account);
  }
  type Three = Awaited<ReturnType<typeof three>>;

  it('lets nobody in again who was invited and taken out on the same day', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben } = at;
    const dan = await world.device('dan');
    await invites(ann, at, dan);
    await joins(dan, at, ann, ann, ben);
    expect(ann.chat(chat).people).toContain(dan.account);
    await presses(ann, chat, { do: 'remove', people: [dan.account] }, () =>
      rooms.leave(room, dan.account),
    );
    await world.pass(60);
    await syncAll(world, ben, dan);
    expect(ann.chat(chat).people).not.toContain(dan.account);
    await writesIn(at, ann, dan);
    await syncAll(world, ann);
    await world.pass(60);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { comeIn: [dan.account] },
    });
    expect(ann.chat(chat).people).not.toContain(dan.account);
  });

  it('asks about somebody whose invitation was taken back', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    const { world, rooms, room, chat } = made;
    await presses(ann, chat, { do: 'remove', people: [ben.account] }, () =>
      rooms.revoke(room, ann.account, ben.account),
    );
    await world.pass(60);
    await writesIn(made, ann, ben);
    await syncAll(world, ann);
    await world.pass(60);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { comeIn: [ben.account] },
    });
  });

  it('asks about a role that was given and taken back before', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    for (const role of ['admin', 'member'] as const) {
      await presses(ann, chat, { do: 'role', person: ben.account, role }, () =>
        rooms.giveRole(room, ann.account, ben.account, role),
      );
      await syncAll(world, ann, ben, cem);
      await world.pass(60);
    }
    await rooms.giveRole(room, ann.account, ben.account, 'admin');
    await syncAll(world, ann, ben, cem);
    await world.pass(60);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { admins: [ben.account] },
    });
    expect(ann.chat(chat).group?.admins).toEqual([]);
  });

  it('asks about somebody to whom the group was handed over and who gave it back', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    for (const [from, to] of [
      [ann, ben],
      [ben, ann],
    ] as const) {
      await presses(from, chat, { do: 'handOver', person: to.account }, () =>
        rooms.handOver(room, from.account, to.account),
      );
      await syncAll(world, ann, ben, cem);
      await world.pass(60);
      expect(cem.chat(chat).group?.owner).toBe(to.account);
    }
    await rooms.handOver(room, ann.account, ben.account);
    await syncAll(world, ann, ben, cem);
    await world.pass(60);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { lead: { next: ben.account } },
    });
    expect(cem.chat(chat).group?.owner).toBe(ann.account);
  });

  it('asks about somebody who was taken out while their account was suspended', async () => {
    const at = await three();
    const { world, rooms, chat, ann, ben, cem } = at;
    await rooms.stands(cem.account, 'suspended');
    await syncAll(world, ann);
    await world.pass(60);
    // The server says that it is done, and does nothing.
    await presses(ann, chat, { do: 'remove', people: [cem.account] }, nothing);
    await world.pass(3 * 24 * 3_600);
    await rooms.stands(cem.account, 'active');
    await syncAll(world, ann);
    await world.pass(60);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { comeIn: [cem.account] },
    });
    expect(ben.chat(chat).people).not.toContain(cem.account);
  });

  it('knows on one device what was pressed on the other', async () => {
    const at = await three();
    const { world, rooms, room, chat, ann, ben, cem } = at;
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(600);
    await rooms.stands(cem.account, 'suspended');
    await syncAll(world, ann, web, ben);
    await world.pass(60);
    await presses(ann, chat, { do: 'remove', people: [cem.account] }, nothing);
    // A role that the room has not given yet, and that is taken back in the browser.
    const role = { do: 'role', person: ben.account } as const;
    await presses(ann, chat, { ...role, role: 'admin' }, nothing);
    await world.pass(60);
    await presses(web, chat, { ...role, role: 'member' }, nothing);
    await world.pass(600);
    await rooms.stands(cem.account, 'active');
    await rooms.giveRole(room, ann.account, ben.account, 'admin');
    await syncAll(world, ann, web);
    await world.pass(120);
    for (const one of [ann, web]) {
      expect(await standOf(one, chat)).toMatchObject({ is: 'asked' });
      expect(one.chat(chat).people).not.toContain(cem.account);
      expect(one.chat(chat).group?.admins).toEqual([]);
    }
  });
});

describe('a private group on two devices of one person', () => {
  /** Ben reads on a phone and in a browser. Ann has invited him, and he has not answered. */
  async function onTwo() {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const web = await at.world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await at.world.pass(60);
    const made = await begun(ann, [ben], at);
    return { ...made, ann, ben, web };
  }
  /** The room has Ben in it, and no device of his has heard a yes. */
  async function comesInUnasked({ world, rooms, room, ann, ben, web }: Two): Promise<void> {
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben, web);
    await world.pass(60);
  }
  type Two = Awaited<ReturnType<typeof onTwo>>;

  it('takes the yes of one on the other', async () => {
    const two = await onTwo();
    const { world, chat, ann, ben, web } = two;
    await joins(ben, two, ann, ann);
    await world.pass(60);
    for (const one of [ben, web]) expect(await standOf(one, chat)).toEqual(OPEN);
    await web.write(chat, 'from the browser');
    await ben.write(chat, 'from the phone');
    await world.pass(60);
    expect(await words(ann, chat)).toEqual(['other: from the browser', 'other: from the phone']);
  });

  it('asks on both until one has said yes', async () => {
    const two = await onTwo();
    const { world, room, chat, ann, ben, web } = two;
    await comesInUnasked(two);
    for (const one of [ben, web])
      expect(await standOf(one, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(web.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    for (const one of [ben, web]) expect(await standOf(one, chat)).toEqual(OPEN);
  });

  it('does not take a late yes for an invitation that came after it', async () => {
    const two = await onTwo();
    const { world, rooms, room, chat, ann, ben, web } = two;
    web.kill();
    await joins(ben, two, ann, ann);
    expect(await standOf(ben, chat)).toEqual(OPEN);
    await chatsOf(ben.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(60);
    await invites(ann, two, ben);
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(60);
    await web.restart();
    await world.pass(60);
    // The yes to the first one has arrived in the browser, and the second one is open there.
    for (const one of [ben, web])
      expect(await standOf(one, chat)).toEqual({ is: 'invited', letInBy: ann.account });
    await chatsOf(ben.engine).act({
      do: 'join',
      room,
      name: NAME,
      inviter: ann.account,
      letInBy: null,
    });
    await world.pass(60);
    for (const one of [ben, web]) expect(await standOf(one, chat)).toEqual(OPEN);
  });

  it('shows on both that the person is leaving', async () => {
    const two = await onTwo();
    const { world, rooms, room, chat, ann, ben, web } = two;
    await joins(ben, two, ann, ann);
    await world.pass(60);
    await chatsOf(ben.engine).leaveGroup({ chat: shownAs(chat) });
    await world.pass(60);
    for (const one of [ben, web]) expect(await standOf(one, chat)).toEqual({ is: 'leaving' });
    await rooms.leave(room, ben.account);
    await syncAll(world, ann, ben, web);
    await world.pass(60);
    for (const one of [ben, web])
      expect(await standOf(one, chat)).toEqual({ is: 'out', how: 'left' });
  });

  it('says how the person went and what they deleted also where nothing was heard of it', async () => {
    const two = await onTwo();
    const { world, rooms, room, chat, ann, ben, web } = two;
    await joins(ben, two, ann, ann);
    await ann.write(chat, 'hello');
    await world.pass(60);
    web.kill();
    await ann.write(chat, 'bye');
    await world.pass(60);
    await chatsOf(ben.engine).sawGroup({ room, name: 'Book club' });
    await chatsOf(ben.engine).leaveGroup({ chat: shownAs(chat) });
    await rooms.leave(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(60);
    await web.restart();
    await world.pass(60);
    for (const one of [ben, web])
      expect(await standOf(one, chat)).toEqual({ is: 'out', how: 'left' });
    expect(await words(web, chat)).toEqual(['other: hello']);
    expect((await rowOf(web, chat))?.group?.name).toBe(NAME);
    await ben.engine.deleteChat(chat);
    await world.pass(60);
    for (const one of [ben, web]) {
      expect(await words(one, chat)).toEqual([]);
      expect(await rowOf(one, chat)).toBeUndefined();
      const view = await chatsOf(one.engine).groupOf({ room, isOwner: false });
      expect(view.name).toBeNull();
    }
    // Asked into it once more, they see that it is there.
    await invites(ann, two, ben);
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben, web);
    await world.pass(60);
    for (const one of [ben, web]) expect(await rowOf(one, chat)).toBeDefined();
  });
});

describe('the name of a private group', () => {
  /** From now on this person's devices hear of one group under the room of the other, and the other way round. */
  function swaps({ world }: Made, who: Device, one: Made, other: Made): void {
    lyingServer(world, (account, _route, answer) => {
      const text = JSON.stringify(answer) as string | undefined;
      if (text === undefined || account !== who.account) return answer;
      return JSON.parse(
        text.replaceAll(one.room, '#').replaceAll(other.room, one.room).replaceAll('#', other.room),
      );
    });
  }
  const viewOf = (who: Device, { room }: Made) =>
    chatsOf(who.engine).groupOf({ room, isOwner: false });
  /** What a page would do that let the person write all the same. */
  async function triesToWrite(who: Device, { world }: Made, chat: Uuid, body: string) {
    const content = { t: 'text', body, files: [] } as const;
    const sent = who.engine.send({ chat, message: world.newMessage(), content });
    await sent.catch(() => undefined);
    await world.pass(60);
  }
  async function makesAdmin(who: Device, { rooms, room, chat, world }: Made, other: Device) {
    const made = { do: 'role', chat: shownAs(chat), person: other.account, role: 'admin' } as const;
    const { act } = await chatsOf(who.engine).act(made);
    await rooms.giveRole(room, who.account, other.account, 'admin');
    await chatsOf(who.engine).acted({ act, isTaken: true });
    await world.pass(60);
    await syncAll(world, other);
  }
  const joinOf = ({ room, name }: Made, inviter: Device, letInBy: Uuid | null = null) =>
    ({ do: 'join', room, name, inviter: inviter.account, letInBy }) as const;

  for (const isSwapped of [false, true]) {
    const how = isSwapped
      ? 'opens no other group of hers under it'
      : 'is the one of her invitation';
    it(`${how} for somebody she has asked into two`, async () => {
      const at = newWorld();
      const ann = await at.world.device('ann');
      const ben = await at.world.device('ben');
      const cem = await at.world.device('cem');
      const family = await begun(ann, [ben], at, 'Family');
      const work = await begun(ann, [ben, cem], at, 'Work');
      await joins(cem, work, ann, ann);
      const { world, rooms } = at;
      if (isSwapped) {
        swaps(family, ben, family, work);
        await ben.restart();
      }
      const { act } = await chatsOf(ben.engine).act(joinOf(family, ann));
      await rooms.accept(isSwapped ? work.room : family.room, ben.account);
      await chatsOf(ben.engine).acted({ act, isTaken: true });
      await syncAll(world, ann, ben);
      await world.pass(120);
      await syncAll(world, ann, cem, ben);
      const shown = await viewOf(ben, family);
      if (isSwapped) {
        const stand = { is: 'invited', letInBy: ann.account };
        expect(shown).toMatchObject({ stand, name: 'Work', count: null });
        await triesToWrite(ben, work, work.chat, 'only for my family');
      } else {
        expect(shown).toMatchObject({ stand: OPEN, name: 'Family', count: 2 });
        await ben.write(family.chat, 'only for my family');
        await world.pass(60);
      }
      await syncAll(world, cem, ann);
      expect(await words(cem, work.chat)).toEqual([]);
      const here = isSwapped ? [] : ['other: only for my family'];
      expect(await words(ann, family.chat)).toEqual(here);
      expect(ben.chat(isSwapped ? work.chat : family.chat).waitsForYes).toBe(isSwapped);
    });
  }

  it('opens no other group either in which whoever invited has written', async () => {
    const work = await three();
    const { world, chat, ann, cem } = work;
    await makesAdmin(ann, work, cem);
    const dan = await world.device('dan');
    const family = await begun(ann, [dan], work, 'Family');
    swaps(work, dan, family, work);
    await dan.restart();
    const { act } = await chatsOf(dan.engine).act(joinOf(family, ann));
    await chatsOf(dan.engine).acted({ act, isTaken: true });
    await invites(cem, work, dan);
    await work.rooms.accept(work.room, dan.account);
    await syncAll(world, cem);
    await world.pass(120);
    await syncAll(world, dan);
    await ann.write(chat, 'good morning');
    await world.pass(120);
    await syncAll(world, dan);
    const stand = { is: 'invited', letInBy: cem.account };
    expect(await viewOf(dan, family)).toMatchObject({ stand, name: NAME });
    await triesToWrite(dan, work, chat, 'only for my family');
    await syncAll(world, cem);
    expect(await words(cem, chat)).toEqual(['other: good morning']);
  });

  it('stands on the page of the invitation as it is signed, and a yes to that opens the group', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    const { world, rooms, room, chat } = made;
    // The room is called another thing than the group by now.
    const chats = chatsOf(ben.engine);
    await chats.act({ ...joinOf(made, ann), name: 'Old neighbors' });
    await rooms.accept(room, ben.account);
    await syncAll(world, ann, ben);
    await world.pass(60);
    const stand = { is: 'invited', letInBy: ann.account };
    expect(await viewOf(ben, made)).toMatchObject({ stand, name: NAME });
    await chats.act(joinOf(made, ann, ann.account));
    await world.pass(60);
    expect(await viewOf(ben, made)).toMatchObject({ stand: OPEN, name: NAME });
    expect((await rowOf(ben, chat))?.name).toBe(NAME);
  });

  it('opens the door when it comes late', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    const { world, chat } = made;
    const phone = ann.id;
    world.office.fault = (route, device) =>
      device === phone && route === 'POST /chat-queues/{id}/texts' ? 'lost' : null;
    await joins(ben, made, ann, ann);
    expect(ann.chat(chat).people).toContain(ben.account);
    expect(await standOf(ben, chat)).toEqual({ is: 'joining' });
    world.office.fault = () => null;
    await world.pass(600);
    await syncAll(world, ann, ben);
    expect(await standOf(ben, chat)).toEqual(OPEN);
  });

  it('is signed by somebody else who leads when it never comes from whoever has let them in', async () => {
    const made = await three();
    const { world, rooms, room, chat, ann, cem } = made;
    await makesAdmin(ann, made, cem);
    const dan = await world.device('dan');
    await invites(ann, made, dan);
    const phone = ann.id;
    world.office.fault = (route, device) =>
      device === phone && route === 'POST /chat-queues/{id}/texts' ? 'lost' : null;
    await chatsOf(dan.engine).act(joinOf(made, ann));
    await rooms.accept(room, dan.account);
    await syncAll(world, ann, dan);
    ann.kill();
    expect(await standOf(dan, chat)).toEqual({ is: 'joining' });
    await syncAll(world, cem);
    await world.pass(120);
    await syncAll(world, dan);
    const stand = { is: 'invited', letInBy: cem.account };
    expect(await viewOf(dan, made)).toMatchObject({ stand, name: NAME });
    await chatsOf(dan.engine).act(joinOf(made, ann, cem.account));
    await world.pass(60);
    expect(await standOf(dan, chat)).toEqual(OPEN);
  });

  it('is changed by whoever leads, and each change leaves one line', async () => {
    const made = await three();
    const { world, room, chat, ann, ben, cem } = made;
    const rename = { do: 'rename', chat: shownAs(chat), name: 'Garden club' } as const;
    await expect(chatsOf(ben.engine).act(rename)).rejects.toMatchObject({ code: 'not_allowed' });
    // The room has refused this one.
    const refused = await chatsOf(ann.engine).act({ ...rename, name: 'Not allowed' });
    await chatsOf(ann.engine).acted({ act: refused.act, isTaken: false });
    const { act } = await chatsOf(ann.engine).act(rename);
    await chatsOf(ann.engine).acted({ act, isTaken: true });
    await chatsOf(ann.engine).sawGroup({ room, name: 'Garden club' });
    await world.pass(60);
    await syncAll(world, ann, ben, cem);
    // What the server says of it changes nothing.
    await chatsOf(cem.engine).sawGroup({ room, name: 'Another club' });
    for (const one of [ann, ben, cem]) {
      expect(await viewOf(one, made)).toMatchObject({ stand: OPEN, name: 'Garden club' });
      const lines = (await one.reads(chat)).filter((line) => line === '(named)');
      expect(lines).toEqual(['(named)']);
    }
    // Whoever comes later reads the new one, and no second line stands there for anybody.
    const dan = await world.device('dan');
    await invites(ann, made, dan);
    await joins(dan, { ...made, name: 'Garden club' }, ann, ann);
    expect(await viewOf(dan, made)).toMatchObject({ stand: OPEN, name: 'Garden club' });
    await syncAll(world, ben);
    const lines = (await ben.reads(chat)).filter((line) => line === '(named)');
    expect(lines).toEqual(['(named)']);
  });

  it('is signed after the answer about it was lost, as soon as the room is called so', async () => {
    const made = await three();
    const { world, room, chat, ann, ben } = made;
    const name = 'Garden club';
    await chatsOf(ann.engine).act({ do: 'rename', chat: shownAs(chat), name });
    await world.pass(60);
    expect(await viewOf(ann, made)).toMatchObject({ name: NAME });
    await chatsOf(ann.engine).sawGroup({ room, name });
    await world.pass(60);
    await syncAll(world, ben);
    expect(await viewOf(ben, made)).toMatchObject({ name });
  });

  it('wakes nobody', async () => {
    const { chat, ann, ben } = await three();
    await ann.write(chat, 'hello');
    const told = await db().execute<{ count: number }>(
      sql`select count(*)::int as count from test_told where note ? 'woken'
          and note->'woken'->>'queueId' = ${chat}`,
      'objects',
    );
    expect(told[0]?.count).toBe(1);
    expect(ben.chat(chat).kind).toBe('group');
  });

  /** Ben has joined both groups of Ann, and connects a browser. Only that one hears of the other room. */
  async function onBrowser(holdsBack: (route: string, device: Uuid) => boolean = () => false) {
    const at = newWorld();
    const { world } = at;
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const cem = await world.device('cem');
    const family = await begun(ann, [ben], at, 'Family');
    const work = await begun(ann, [ben, cem], at, 'Work');
    await joins(ben, family, ann, ann);
    await joins(ben, work, ann, ann);
    await joins(cem, work, ann, ann);
    await world.pass(600);
    swaps(family, ben, family, work);
    const web = await world.device('ben', 'Browser');
    world.office.fault = (route, device) => (holdsBack(route, device) ? 'lost' : null);
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.settled();
    return { world, ann, ben, cem, web, family, work };
  }

  it('is the signed one on another device of whoever has said yes, whatever the server says', async () => {
    const { world, ann, ben, cem, web, family, work } = await onBrowser();
    await world.pass(50);
    // Who leads owes a name still: what a member signs is none for everybody.
    expect(ann.chat(work.chat).nameFrom).toEqual(expect.any(Number));
    await syncAll(world, ben, web);
    expect(web.chat(work.chat).room).toBe(family.room);
    expect(await viewOf(web, family)).toMatchObject({ stand: OPEN, name: 'Work' });
    expect(await viewOf(web, work)).toMatchObject({ stand: OPEN, name: 'Family' });
    await world.pass(120);
    expect(ann.chat(work.chat).nameFrom ?? null).toBeNull();
    // The chat of the work is called so in the list as well.
    expect((await rowOf(web, work.chat))?.name).toBe('Work');
    expect(await words(cem, work.chat)).toEqual([]);
  });

  it('opens nothing on another device as long as the server holds it back', async () => {
    let isHeld = true;
    let browser: Uuid | null = null;
    const made = await onBrowser(
      (route, device) => isHeld && route === 'POST /chat-queues/{id}/texts' && device !== browser,
    );
    const { world, ann, ben, cem, web, family, work } = made;
    browser = web.id;
    await world.pass(300);
    await syncAll(world, ben, web);
    const nothing = { stand: { is: 'joining' }, name: null, count: null, role: null };
    expect(await viewOf(web, family)).toMatchObject(nothing);
    expect(await rowOf(web, work.chat)).toMatchObject({ name: null, unread: 0 });
    await triesToWrite(web, work, work.chat, 'only for my family');
    isHeld = false;
    await world.pass(600);
    await syncAll(world, ann, ben, web, cem);
    expect(await viewOf(web, family)).toMatchObject({ stand: OPEN, name: 'Work' });
    expect(await words(cem, work.chat)).toEqual([]);
  });

  it('opens the door to an only owner who comes back with a passkey', async () => {
    const at = newWorld();
    const { world } = at;
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    await ann.engine.places.addPasskey(ann.touch(1));
    const made = await begun(ann, [ben], at);
    const { chat } = made;
    await joins(ben, made, ann, ann);
    await world.pass(600);
    const web = await world.device('ben', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(600);
    // Her phone is gone, and the browser of Ben is the only one that is on.
    const phone = ann.id;
    for (const one of [ann, ben]) one.kill();
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), phone);
    await world.pass(300);
    await syncAll(world, web, fresh);
    await world.pass(120);
    await syncAll(world, web, fresh);
    const stand = { is: 'invited', letInBy: ben.account };
    expect(await viewOf(fresh, made)).toMatchObject({ stand, name: NAME });
    await chatsOf(fresh.engine).act(joinOf(made, ben, ben.account));
    await world.pass(60);
    expect(await viewOf(fresh, made)).toMatchObject({ stand: OPEN, name: NAME, role: 'owner' });
    await fresh.write(chat, 'I am back');
    await world.pass(60);
    expect(await words(web, chat)).toEqual(['other: I am back']);
  });
});

describe('a new group for which the server names the room of another one', () => {
  it('is not begun, and nobody who was chosen for it comes into the other one', async () => {
    const at = newWorld();
    const { world, rooms } = at;
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const mal = await world.device('mal');
    const family = await begun(ann, [ben], at, 'Family');
    await joins(ben, family, ann, ann);
    const { room, chat } = family;
    const begins = chatsOf(ann.engine).beginGroup({
      ...{ room, name: 'Neighbors', chosen: [mal.account], people: [ann.account] },
    });
    await expect(begins).rejects.toMatchObject({ code: 'group_exists' });
    await rooms.invite(room, ann.account, [mal.account]);
    await rooms.accept(room, mal.account);
    await syncAll(world, ann, mal);
    await world.pass(120);
    await syncAll(world, ann);
    expect(ann.chat(chat).people).not.toContain(mal.account);
    expect(await standOf(ann, chat)).toMatchObject({
      is: 'asked',
      question: { comeIn: [mal.account] },
    });
    expect((await rowOf(ann, chat))?.name).toBe('Family');
  });

  it('is not begun either in the place of one that waits to begin', async () => {
    const at = newWorld();
    const { world, rooms } = at;
    const ann = await world.device('ann');
    const [ben, mal] = [await world.device('ben'), await world.device('mal')];
    const room = await rooms.make(ann.account, [ben.account]);
    await rooms.accept(room, ben.account);
    const people = [ann.account, ben.account];
    const chats = chatsOf(ann.engine);
    const { chat } = await chats.beginGroup({ room, name: 'Family', chosen: [], people });
    await world.settled();
    const other = { room, name: 'Neighbors', chosen: [mal.account], people };
    await expect(chats.beginGroup(other)).rejects.toMatchObject({ code: 'group_exists' });
    // The page of the very one tries again.
    const same = { room, name: 'Family', chosen: [ben.account], people };
    expect(await chats.beginGroup(same)).toEqual(shownAs(chat));
    await world.pass(60);
    expect(await standOf(ann, chat)).toEqual(OPEN);
    expect(ann.chat(chat).group?.invited).toEqual([]);
    expect((await rowOf(ann, chat))?.name).toBe('Family');
  });
});
