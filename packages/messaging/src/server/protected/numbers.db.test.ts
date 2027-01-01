import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { heirIn } from '../../protected/testing/fake-core.ts';
import { kit } from '../../protected/testing/kit.ts';
import { ProtectedError } from '../../protected/types.ts';
import type { DeviceRef, Invitation, ProtectedCore, Role, Uuid } from '../../protected/types.ts';
import type { RosterPerson } from './host.ts';
import { bookAfter, followerByKeys, keepRoster } from './rosters.ts';
import { messageId } from './testing/chats.ts';
import { checksOfTests } from './testing/checks.ts';
import { protectedDatabase } from './testing/world.ts';

// The same histories through the count of the server and through that of the core. Both have to say the
// same of everybody after each change, and name the same person when the owner leaves.

const db = protectedDatabase();
const PEOPLE = 7;
const STEPS = 70;

type One = { account: Uuid; core: ProtectedCore };
type Kept = { account: Uuid; role: Role; since: number };
const byAccount = (a: { account: Uuid }, b: { account: Uuid }): number =>
  a.account < b.account ? -1 : 1;
const plain = (people: readonly Kept[]): Kept[] =>
  people.map(({ account, role, since }) => ({ account, role, since })).toSorted(byAccount);

/** The same numbers for the same seed. */
function randomBy(seed: number): (below: number) => number {
  let state = seed * 7_919 + 1;
  return (below) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
}

class History {
  readonly now = kit().start();
  readonly chat = randomUUID();
  readonly room = randomUUID();
  readonly all: One[] = [];
  /** Whose devices are inside. */
  readonly inside = new Set<Uuid>();
  readonly counts: Record<string, number> = {};
  place = 1;

  count(what: string): void {
    this.counts[what] = (this.counts[what] ?? 0) + 1;
  }
  of(account: Uuid): One {
    const one = this.all.find((each) => each.account === account);
    if (one === undefined) throw new Error('nobody');
    return one;
  }

  /** `random`: the order of the accounts decides between two of one number, so they come from the seed. */
  async begin(random: (below: number) => number): Promise<void> {
    const open = kit().cores(Number.parseInt(this.chat.slice(0, 6), 16));
    const entries: [Uuid, Uint8Array][] = [];
    for (let n = 0; n < PEOPLE; n += 1) {
      const account = `${String(10_000_000 + random(89_999_999))}${randomUUID().slice(8)}`;
      const input = {
        account,
        deviceClass: 'ios',
        keep: 'trusted',
        records: [],
        log: null,
      } as const;
      const core = await open(input);
      await core.begin(this.now);
      const { entry } = await core.lists.first(this.now);
      await core.lists.accepted(entry);
      this.all.push({ account, core });
      entries.push([account, entry]);
      await db().execute(sql`insert into users (id) values (${account}::uuid)`);
    }
    for (const { account: own, core } of this.all) {
      for (const [account, entry] of entries) {
        const rest = { proof: null, handle: null, now: this.now };
        if (account !== own) await core.lists.learn({ account, entries: [entry], ...rest });
      }
    }
    await db().execute(
      sql`insert into rooms (id, kind, name) values (${this.room}::uuid, 'group', 'Fixture group')`,
    );
    await db().execute(
      sql`insert into chat_queues (id, kind, room_id)
          values (${this.chat}::uuid, 'group', ${this.room}::uuid)`,
    );
    const three = this.all.slice(0, 3);
    for (const [at, { account }] of three.entries()) await this.enter(account, at === 0);
    const [ann, ...others] = three as [One, ...One[]];
    const { prepared } = await ann.core.chats.start({
      ...{ chat: this.chat, kind: 'group', period: 1, previousPlace: null, now: this.now },
      roster: three.map(({ account }) => ({
        account,
        role: account === ann.account ? 'owner' : 'member',
      })),
      packages: await this.packages(others),
      invites: others.map(({ account }) => account),
    });
    await ann.core.chats.started(this.chat, prepared.attempt, this.now);
    this.inside.add(ann.account);
    const roster = prepared.invitation?.roster ?? new Uint8Array();
    const added = prepared.invitation?.devices ?? [];
    await this.take(ann, roster, { added, removed: [], isStart: true });
    await this.join(prepared.invitation, others);
    await this.compare();
  }

  async packages(whose: readonly One[]) {
    const packages = [];
    for (const { core } of whose) {
      const [made] = (await core.packages.make(1, false, this.now)).packages;
      packages.push({ ...core.device, package: made?.package ?? new Uint8Array() });
    }
    return packages;
  }

  async join(invitation: Invitation | null, whose: readonly One[]): Promise<void> {
    for (const { account, core } of whose) {
      const secrets = invitation?.devices.find((one) => one.account === account)?.secrets;
      if (invitation === null || secrets === undefined) throw new Error('not invited');
      const { welcome, roster, tree } = invitation;
      const input = {
        ...{ welcome, roster, secrets, tree: tree.map(({ bytes }) => bytes), place: this.place },
        expected: { chat: this.chat, kind: 'group', period: 1, people: null },
        now: this.now,
      } as const;
      try {
        await core.chats.join(input);
      } catch (error) {
        const { offered } = await core.chats.status(this.chat, this.now);
        // Whoever comes back after others got other roles is shown them, and says yes.
        if (!(error instanceof ProtectedError) || offered === null) throw error;
        await core.chats.askAgain(this.chat, this.now, offered.hash);
        await core.chats.join(input);
        this.count('came back');
      }
      const { request } = await core.chats.status(this.chat, this.now);
      await core.chats.acceptRequest(this.chat, request, this.now);
      this.inside.add(account);
    }
  }

  // ------------------------------------------------------------------------------------- the room

  async enter(account: Uuid, isOwner = false): Promise<void> {
    await db().execute(
      sql`insert into room_members (room_id, user_id, entry, role)
          values (${this.room}::uuid, ${account}::uuid, 'invite', ${isOwner ? 'owner' : 'member'})
          on conflict (room_id, user_id) do update set status = 'active', role = 'member', ended_at = null`,
    );
  }
  async roles(): Promise<Map<Uuid, Role>> {
    const rows = await db().execute<{ id: string; role: Role }>(
      sql`select user_id as id, role from room_members
          where room_id = ${this.room}::uuid and status = 'active' order by user_id`,
      'objects',
    );
    return new Map(rows.map(({ id, role }) => [id, role]));
  }
  async setRole(account: Uuid, role: Role): Promise<void> {
    await db().execute(
      sql`update room_members set role = ${role}
          where room_id = ${this.room}::uuid and user_id = ${account}::uuid`,
    );
  }
  async leave(account: Uuid): Promise<void> {
    await db().execute(
      sql`update room_members set status = 'left', role = 'member', ended_at = now()
          where room_id = ${this.room}::uuid and user_id = ${account}::uuid`,
    );
  }

  // ------------------------------------------------------------------------------------- the keys

  async book(): Promise<Kept[]> {
    return db().execute<Kept>(
      sql`select account_id as account, role, since::float8 as since from chat_people
          where queue_id = ${this.chat}::uuid and role is not null order by account_id`,
      'objects',
    );
  }
  async keys(): Promise<Kept[]> {
    const [first] = this.inside;
    const { binding } = await this.of(first ?? '').core.chats.status(this.chat, this.now);
    return plain(binding.roster);
  }
  async compare(): Promise<void> {
    expect(await this.book()).toEqual(await this.keys());
  }

  /** What the server does with the roster beside a change. */
  async take(
    by: One,
    roster: Uint8Array,
    given: { added: readonly DeviceRef[]; removed: readonly DeviceRef[]; isStart: boolean },
    change = (people: readonly RosterPerson[]): readonly RosterPerson[] => people,
  ): Promise<void> {
    const sender = (await this.roles()).get(by.account) ?? null;
    const people = change(checksOfTests().readRoster(roster).people);
    await db().transaction(async (tx) => {
      const queue = { id: this.chat, roomId: this.room };
      const all = { queue, account: by.account, sender, people, ...given, now: new Date() };
      const book = await bookAfter(tx, all);
      if (book === null) throw new Error('An honest roster was refused.');
      await keepRoster(tx, this.chat, book);
    });
  }

  /** One device brings into the keys what it may of what the room has, or a part of it. */
  async change(by: One, isWhole: boolean, random: (below: number) => number): Promise<void> {
    const [room, keys] = [await this.roles(), await this.keys()];
    const had = new Map(keys.map(({ account, role }) => [account, role]));
    const own = had.get(by.account);
    const { needed } = await by.core.chats.status(this.chat, this.now, [...room.keys()]);
    const roster = new Map((needed?.roster ?? []).map(({ account, role }) => [account, role]));
    for (const [account, role] of roster) {
      // Whoever wants to leave stays until the room does not have them any more, and so does the owner.
      if (role === null ? room.has(account) : room.get(account) !== role) return;
    }
    const isSkipped = (): boolean => !isWhole && random(3) === 0;
    for (const [account, role] of room) {
      const before = had.get(account);
      if (roster.has(account) || before === role || isSkipped()) continue;
      if (own === 'owner') roster.set(account, role);
      else if (own === 'admin' && before === undefined) roster.set(account, 'member');
    }
    for (const [account, role] of had) {
      const mayGo = own === 'owner' || (own === 'admin' && role === 'member');
      if (mayGo && !room.has(account) && !isSkipped()) roster.set(account, null);
    }
    // One owner at a time: whoever gives the group away names both.
    const next = (account: Uuid) => (roster.has(account) ? roster.get(account) : had.get(account));
    const owners = [...new Set([...had.keys(), ...roster.keys()])].filter(
      (id) => next(id) === 'owner',
    );
    if (roster.size === 0 || owners.length !== 1 || next(by.account) === null) return;
    const comers = [...roster.keys()].filter((id) => !had.has(id)).map((id) => this.of(id));
    const goers = [...roster].filter(([, role]) => role === null).map(([id]) => this.of(id));
    const { prepared } = await by.core.chats.change({
      ...{ chat: this.chat, now: this.now, remove: goers.map(({ core }) => core.device) },
      add: await this.packages(comers),
      // The person of the device lets each of them in by an own act.
      invites: comers.map(({ account }) => account),
      rolesGiven: [...roster].flatMap(([account, role]) =>
        role === null ? [] : [{ account, role }],
      ),
      roster: [...roster].map(([account, role]) => ({ account, role })),
    });
    const said = prepared.invitation?.roster ?? prepared.roster ?? new Uint8Array();
    const added = prepared.invitation?.devices ?? [];
    await this.take(by, said, { added, removed: prepared.removed, isStart: false });
    this.place += 1;
    const envelope = { chat: this.chat, period: 1, place: this.place, message: null };
    for (const account of this.inside) {
      const change = { ...envelope, kind: 'change', bytes: prepared.change } as const;
      const { item } = await this.of(account).core.chats.open(change, this.now);
      const goes = goers.some((one) => one.account === account);
      expect(item.type).toBe(goes ? 'out' : 'change');
    }
    for (const { account } of goers) this.inside.delete(account);
    await this.join(prepared.invitation, comers);
    this.count(`change by ${String(own)}`);
    if (comers.length > 1 || roster.size > 1) this.count('several at once');
    if ([...roster.values()].includes('owner')) this.count('another owner');
    await this.compare();
  }

  /** A change no device can read, with a roster beside it that lies about roles and numbers. */
  async rubbish(by: One, random: (below: number) => number): Promise<void> {
    const keys = await this.keys();
    const room = await this.roles();
    const owner = keys.find(({ role }) => role === 'owner')?.account ?? '';
    // Whoever has the group may give roles, and once they left anybody may name who follows: then the
    // server cannot tell a true roster from a false one, and that person has the number too early.
    if (!room.has(owner) || owner === by.account || room.get(by.account) === 'owner') return;
    // It may lack people of the room as well.
    const isSaid = ({ account }: Kept): boolean =>
      account === by.account || !room.has(account) || random(3) > 0;
    const people = keys.filter(isSaid).map((person) => ({
      ...{ account: person.account, since: 1 + random(40) },
      role: (['owner', 'admin', 'member'] as const)[random(3)] ?? 'member',
    }));
    const sender = room.get(by.account) ?? null;
    await db().transaction(async (tx) => {
      const queue = { id: this.chat, roomId: this.room };
      const rest = { added: [], removed: [], isStart: false, now: new Date() };
      const book = await bookAfter(tx, { queue, account: by.account, sender, people, ...rest });
      if (book !== null) await keepRoster(tx, this.chat, book);
    });
    this.count('rubbish');
    await this.compare();
  }

  /** The owner says that they leave, and leaves: room and devices name the same person. */
  async ownerLeaves(owner: One): Promise<void> {
    const keys = await this.keys();
    const room = await this.roles();
    const gone = keys.filter(({ account }) => !room.has(account)).map(({ account }) => account);
    const next = await db().transaction((tx) =>
      followerByKeys(tx, { roomId: this.room, ownerId: owner.account }),
    );
    const isOwner = keys.find(({ account }) => account === owner.account)?.role === 'owner';
    if (!isOwner || next === null) return;
    expect(next).toBe(heirIn(keys, [...gone, owner.account]));
    await this.says(owner);
    await this.setRole(owner.account, 'admin');
    await this.setRole(next, 'owner');
    await this.leave(owner.account);
    this.count('an owner left');
  }
  async says(one: One): Promise<void> {
    const message = messageId();
    const content = { t: 'leave' } as const;
    const text = { chat: this.chat, message, time: this.now, replyTo: null, content, files: [] };
    const { envelope } = await one.core.chats.seal(text);
    this.place += 1;
    for (const account of this.inside) {
      const all = { chat: this.chat, period: 1, place: this.place, message, bytes: envelope };
      const { item } = await this.of(account).core.chats.open({ ...all, kind: 'text' }, this.now);
      expect(item.type).toBe('text');
    }
  }
}

async function run(seed: number): Promise<Record<string, number>> {
  const random = randomBy(seed);
  const history = new History();
  await history.begin(random);
  const pick = <T>(all: readonly T[]): T | undefined => all[random(Math.max(1, all.length))];
  for (let step = 0; step < STEPS; step += 1) {
    const room = await history.roles();
    const isInside = ({ account }: One): boolean => history.inside.has(account);
    const members = history.all.filter((one) => room.has(one.account) && isInside(one));
    const one = pick(members);
    if (one === undefined) break;
    const role = room.get(one.account);
    const what = random(12);
    if (what < 2) {
      const outside = pick(history.all.filter(({ account }) => !room.has(account)));
      // Somebody whose device is still inside would come back before they were taken out.
      if (outside !== undefined && !isInside(outside)) await history.enter(outside.account);
    } else if (what < 4) {
      if (role !== 'owner')
        await history.setRole(one.account, role === 'admin' ? 'member' : 'admin');
    } else if (what === 4) {
      if (members.length > 2) {
        if (role === 'owner') await history.ownerLeaves(one);
        else if (random(2) === 0) await history.says(one).then(() => history.leave(one.account));
        else await history.leave(one.account);
      }
    } else if (what === 5) {
      const owner = [...room].find(([, each]) => each === 'owner')?.[0];
      if (owner !== undefined && role !== 'owner') {
        await history.setRole(owner, 'admin');
        await history.setRole(one.account, 'owner');
      }
    } else if (what === 6) {
      await history.rubbish(one, random);
    } else {
      await history.change(one, random(2) === 0, random);
    }
  }
  for (const { core } of history.all) await core.close();
  return history.counts;
}

it('counts as the core does, whatever comes and goes', async () => {
  const seen: Record<string, number> = {};
  for (let seed = 1; seed <= 8; seed += 1) {
    const counts = await run(seed).catch((error: unknown) => {
      throw new Error(`The history of seed ${String(seed)}.`, { cause: error });
    });
    for (const [what, count] of Object.entries(counts)) seen[what] = (seen[what] ?? 0) + count;
  }
  // Without these the histories would show little.
  for (const what of [
    ...['change by owner', 'change by admin', 'change by member', 'several at once'],
    ...['another owner', 'an owner left', 'came back', 'rubbish'],
  ]) {
    expect(seen[what] ?? 0, what).toBeGreaterThan(2);
  }
}, 120_000);
