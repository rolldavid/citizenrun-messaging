import { afterEach, describe, expect, it } from 'vitest';
import { chatsOf } from '../../protected/client/chats.ts';
import type { GroupStand } from '../../protected/client/group-views.ts';
import { kit } from '../../protected/testing/kit.ts';
import { WorldAt } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type { Uuid } from '../../protected/types.ts';
import { checksOfTests } from './testing/checks.ts';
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
/** What stands in the place of the bar. */
async function standOf(who: Device, chat: Uuid): Promise<GroupStand | undefined> {
  const list = await chatsOf(who.engine).list(null);
  return list.find((one) => one.chat === who.engine.kept.chatOf(chat))?.group?.stand;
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

type Made = Awaited<ReturnType<typeof newWorld>> & { room: Uuid; chat: Uuid };
/** The owner has made a group and invited these people with it. */
async function begun(owner: Device, others: readonly Device[], at: ReturnType<typeof newWorld>) {
  const chosen = others.map(({ account }) => account);
  const room = await at.rooms.make(owner.account, chosen);
  const { chat } = await chatsOf(owner.engine).beginGroup({
    room,
    chosen,
    people: [owner.account],
  });
  await at.world.settled();
  return { ...at, room, chat } satisfies Made;
}
/** "Join", with what the application does around it. */
async function joins(
  who: Device,
  { world, rooms, room }: Made,
  inviter: Device,
  ...others: Device[]
): Promise<void> {
  const chats = chatsOf(who.engine);
  const { act } = await chats.act({ do: 'join', room, inviter: inviter.account });
  await rooms.accept(room, who.account);
  await chats.acted({ act, isTaken: true });
  await syncAll(world, ...others, who);
  await world.pass(60);
}
/** Ann leads, Ben and Cem have joined. */
async function three() {
  const at = newWorld();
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
    // The same room once more is the same chat.
    const again = await chatsOf(ann.engine).beginGroup({
      room,
      chosen: [ben.account],
      people: [ann.account],
    });
    expect(again).toEqual(shownAs(chat));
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

  it('shows the page of the invitation to whoever has not said yes on this device', async () => {
    const at = newWorld();
    const ann = await at.world.device('ann');
    const ben = await at.world.device('ben');
    const made = await begun(ann, [ben], at);
    // The room has a yes this device knows nothing of.
    await at.rooms.accept(made.room, ben.account);
    await syncAll(at.world, ann, ben);
    await at.world.pass(60);
    expect(await standOf(ben, made.chat)).toEqual({ is: 'invited' });
    await ann.write(made.chat, 'nobody else may see it');
    await at.world.pass(30);
    const chats = chatsOf(ben.engine);
    await chats.act({ do: 'join', room: made.room, inviter: ann.account });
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
    await chatsOf(ben.engine).act({ do: 'join', room: made.room, inviter: dan.account });
    await at.rooms.accept(made.room, ben.account);
    await syncAll(at.world, ann, ben);
    await at.world.pass(60);
    expect(await standOf(ben, made.chat)).toEqual({ is: 'invited' });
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
    expect(await standOf(ben, chat)).toEqual({ is: 'out' });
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
    expect(await standOf(ben, chat)).toEqual({ is: 'out' });
    expect(ann.chat(chat).people).not.toContain(ben.account);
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
