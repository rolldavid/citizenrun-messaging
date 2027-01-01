import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ChangeInput,
  ChatBinding,
  ChatBrief,
  ChatStatus,
  DeviceRef,
  ProtectedContent,
  ProtectedCore,
  Role,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { groupView, roleIn, rolesIn } from './group-views.ts';
import type { GroupAct, GroupPeople, GroupView } from './group-views.ts';
import type { Kept, Move } from './kept.ts';
import { AskedError } from './one-of-many.ts';
import { PostError } from './post.ts';
import type { PersonOfChat } from './post.ts';
import { newChat } from './rows.ts';
import type { ChatOnScreen, ChatRow } from './rows.ts';

// Private groups. The room says who belongs into one, and that is the server's word: the keys take nobody in and
// give no role by it alone. So what the person of this device has chosen is noted here, before the room hears
// of it, and a change goes only as far as the room and these notes, or the keys themselves, allow.

/** Who is in the room, as the server said it last. */
type Room = {
  people: readonly Pick<PersonOfChat, 'account' | 'role' | 'stopped'>[];
  /** Named to those alone who lead. */
  invited: readonly Uuid[];
};
type Noted = { act: Uuid; at: UnixSeconds; made: GroupAct };

/** What a change brings into the group beside what the core asks for by itself. */
export type GroupNeed = {
  add: readonly DeviceRef[];
  remove: readonly DeviceRef[];
  roster: readonly { account: Uuid; role: Role | null }[];
} & Required<Pick<ChangeInput, 'invites' | 'rolesGiven'>>;

const ACTS = 'group_acts';
const ROOMS = 'group_rooms';
const DAY = 24 * 3_600;
const keyOf = ({ account, device }: DeviceRef): string => `${account}/${device}`;

/** What the engine does for them. */
type Engine = {
  newId: () => Uuid;
  newMessageId: () => Uuid;
  put: (move: Move, chat: Uuid, message: Uuid, content: ProtectedContent) => Promise<void>;
  discard: (message: Uuid) => Promise<boolean>;
  /** Brings a chat forward at once, and ends when nothing more can be done for it now. */
  work: (chat: Uuid) => Promise<void>;
  /** The room of this chat may have moved, whatever number the server has given it. */
  lookAt: (chat: Uuid) => void;
  sync: () => void;
  shownAs: (shown: ChatOnScreen) => Uuid;
};

export class Groups {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #now: () => UnixSeconds;
  readonly #with: Engine;
  constructor(input: { core: ProtectedCore; kept: Kept; now: () => UnixSeconds; with: Engine }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#now = input.now;
    this.#with = input.with;
  }
  get #self(): Uuid {
    return this.#core.device.account;
  }

  // What is known of a room, and what was chosen here

  /** The server has named the people of a group. Within the move that takes the number of their lists. */
  heard(move: Move, chat: Uuid, people: readonly PersonOfChat[], invited: readonly Uuid[]): void {
    const room: Room = {
      people: people.map(({ account, role, stopped }) => ({ account, role, stopped })),
      invited,
    };
    move.put('notes', `${ROOMS}/${chat}`, ROOMS, 0, room);
  }
  async #roomOf(chat: Uuid): Promise<Room | null> {
    return (await this.#kept.get('notes', `${ROOMS}/${chat}`)) as Room | null;
  }
  /** A choice counts for a day: what has not become of it by then is asked about once more. */
  async #acts(): Promise<Noted[]> {
    const from = this.#now() - DAY;
    const all = (await this.#kept.list('notes', ACTS)).map(({ value }) => value as Noted);
    return all.filter(({ at }) => at > from);
  }
  #note(move: Move, act: Uuid, made: GroupAct): void {
    const noted: Noted = { act, at: this.#now(), made };
    move.put('notes', `${ACTS}/${act}`, ACTS, noted.at, noted);
  }
  #forget(move: Move, act: Uuid): void {
    move.put('notes', `${ACTS}/${act}`, ACTS, 0, null);
  }
  #chatOf(room: Uuid): ChatRow | null {
    const all = [...this.#kept.chats.values()];
    return all.find((row) => row.kind === 'group' && row.room === room) ?? null;
  }
  async #chosenFor(chat: Uuid): Promise<ReadonlySet<Uuid>> {
    return new Set(
      (await this.#acts()).flatMap(({ made }) =>
        made.do === 'invite' && this.#kept.chatOf(made.chat.chat) === chat ? made.people : [],
      ),
    );
  }

  // What the application asks

  /** Keeps the group, and begins it. It stands here before the first request, so a lost one loses nothing. */
  async begin(ask: {
    room: Uuid;
    chosen: readonly Uuid[];
    people: readonly Uuid[];
  }): Promise<ChatOnScreen> {
    const { room, people } = ask;
    const self = this.#self;
    const chosen = ask.chosen.filter((one) => one !== self);
    const chat = await this.#kept.move((move) => {
      const known = this.#chatOf(room);
      const chat = known?.chat ?? this.#with.newId();
      if (known === null) {
        const group = { owner: self, admins: [], invited: [] };
        const isMine = { isNew: true, isAccepted: true, waitsForYes: false };
        move.putChat({ ...newChat(chat, 'group'), ...isMine, room, group, people: [self] });
      }
      if (known === null || known.isNew) {
        const inside = people.filter((one) => one !== self);
        const named: Room = {
          people: [
            { account: self, role: 'owner', stopped: null },
            ...inside.map((account) => ({ account, role: 'member' as const, stopped: null })),
          ],
          invited: chosen.filter((one) => !inside.includes(one)),
        };
        move.put('notes', `${ROOMS}/${chat}`, ROOMS, 0, named);
      }
      if (chosen.length > 0) {
        const made = { do: 'invite', chat: { kind: 'group', chat }, people: chosen } as const;
        this.#note(move, this.#with.newId(), made);
      }
      return Promise.resolve(chat);
    });
    void this.#with.work(chat);
    return { kind: 'group', chat };
  }

  /** What was chosen with a press, before the room hears of it. */
  async act(made: GroupAct): Promise<{ act: Uuid }> {
    const act = this.#with.newId();
    if ('chat' in made) {
      const chat = this.#with.shownAs(made.chat);
      await this.#kept.move((move) => {
        this.#mustBeAllowed(move.chat(chat), made);
        this.#note(move, act, { ...made, chat: { kind: 'group', chat } });
        return Promise.resolve();
      });
      return { act };
    }
    const before = (await this.#kept.list('notes', ACTS)).map(({ value }) => value as Noted);
    await this.#kept.move(async (move) => {
      // The last word about an invitation is the one that counts.
      for (const one of before) {
        if (!('chat' in one.made) && one.made.room === made.room) this.#forget(move, one.act);
      }
      this.#note(move, act, made);
      if (made.do === 'join') await this.#isThereAlready(move, made);
    });
    return { act };
  }
  #mustBeAllowed(row: ChatRow | null, made: Exclude<GroupAct, { room: Uuid }>): void {
    if (row?.kind !== 'group') throw new ProtectedError('unknown_chat');
    const { group } = row;
    if (group === undefined || row.waitsForYes) throw new AskedError('not_allowed');
    const role = roleIn(group, this.#self);
    const isOwners = (one: Uuid): boolean => roleIn(group, one) !== 'member';
    const isAllowed =
      role === 'owner' ||
      (role === 'admin' &&
        (made.do === 'invite' || (made.do === 'remove' && !made.people.some(isOwners))));
    if (!isAllowed) throw new AskedError('not_allowed');
  }

  /** How the request to the room went. */
  async acted({ act, isTaken }: { act: Uuid; isTaken: boolean }): Promise<void> {
    const noted = (await this.#kept.get('notes', `${ACTS}/${act}`)) as Noted | null;
    if (!isTaken) {
      await this.#kept.move((move) => {
        this.#forget(move, act);
        return Promise.resolve();
      });
      return;
    }
    if (noted !== null && 'chat' in noted.made) this.#with.lookAt(noted.made.chat.chat);
    this.#with.sync();
  }

  /** Ends when the others have been told, or will be by the word that is on its way. */
  async leave(shown: ChatOnScreen): Promise<void> {
    const chat = this.#with.shownAs(shown);
    const message = this.#with.newMessageId();
    const isSaid = await this.#kept.move(async (move) => {
      const row = move.chat(chat);
      if (row === null) throw new ProtectedError('unknown_chat');
      if (row.status === null || row.isOutside === true || row.isLeaving === true) return false;
      const isOwner = row.group?.owner === this.#self;
      if (isOwner && row.people.length > 1) throw new AskedError('owner_must_transfer');
      if (row.waitsForYes || row.people.length < 2) return false;
      await this.#with.put(move, chat, message, { t: 'leave' });
      move.changeChat(chat, { isLeaving: true });
      return true;
    });
    if (!isSaid) return;
    await this.#with.work(chat);
    if ((await this.#kept.get('outgoing', message)) === null) return;
    // One that may have arrived goes on by itself, and is not taken back.
    if (!(await this.#with.discard(message))) return;
    await this.#kept.move((move) => {
      move.changeChat(chat, { isLeaving: false });
      return Promise.resolve();
    });
    throw new PostError('no_answer');
  }

  view({ room, isOwner }: { room: Uuid; isOwner: boolean }): GroupView {
    const row = this.#chatOf(room);
    if (row !== null) return groupView(row, this.#self);
    return {
      stand: { is: isOwner ? 'notBegun' : 'joining' },
      ...{ role: null, leads: null, count: null },
    };
  }
  async people(shown: ChatOnScreen): Promise<GroupPeople | null> {
    const chat = this.#with.shownAs(shown);
    return this.#kept.look(async () => {
      const row = this.#kept.chats.get(chat);
      if (row?.kind !== 'group' || row.waitsForYes) return null;
      const room = await this.#roomOf(chat);
      if (row.status === null || row.group === undefined) {
        return { isWhole: false, people: [], invited: [] };
      }
      await this.#kept.open(chat);
      const { binding, devices, wantToLeave } = await this.#core.chats.status(chat, this.#now());
      const leads = roleIn(row.group, this.#self) !== 'member';
      const inside = new Set(devices.map(({ account }) => account));
      const byRoom = new Map(room?.people.map((one) => [one.account, one]) ?? []);
      const known = binding.roster.flatMap(({ account, role }) =>
        role === 'invited' ? [] : [{ account, role }],
      );
      const isIn = new Set(known.map(({ account }) => account));
      const joining = (room?.people ?? []).filter(({ account }) => !isIn.has(account));
      return {
        isWhole: room !== null && row.newestLists <= row.lists,
        people: [
          ...known,
          ...joining.map(({ account }) => ({ account, role: 'member' as const })),
        ].map(({ account, role }) => ({
          account,
          role,
          isLeaving: wantToLeave.includes(account),
          isJoining: !inside.has(account),
          isSuspended: leads ? byRoom.get(account)?.stopped === 'suspended' : null,
          isDeclined: false,
        })),
        invited: leads
          ? [...new Set([...row.group.invited, ...(room?.invited ?? [])])].filter(
              (one) => !isIn.has(one) && !byRoom.has(one),
            )
          : [],
      };
    });
  }

  // Joining

  /**
   * This device has been let into a group. A yes the person has said here to the group of that room counts, when
   * whoever had invited them is in it. Without one the page of the invitation stands there, and nothing of this
   * device goes into the group.
   */
  async joined(
    move: Move,
    row: ChatRow,
    { status: given, binding }: { status: ChatBrief; binding: ChatBinding },
  ): Promise<{ row: ChatRow; status: ChatBrief }> {
    let status = given;
    const yes = status.request === null ? null : await this.#yesTo(row.room, binding);
    if (yes !== null) status = await this.#saysYes(move, yes, status);
    const waitsForYes = status.request !== null;
    const group = rolesIn(binding.roster);
    const now = { group, waitsForYes, isAccepted: !waitsForYes, isLeaving: false };
    return { row: { ...row, ...now, isOutside: false }, status };
  }
  async #yesTo(room: Uuid | null, { roster }: ChatBinding): Promise<Noted | null> {
    const inside = roster.filter(({ role }) => role !== 'invited').map(({ account }) => account);
    const isYes = ({ made }: Noted): boolean =>
      made.do === 'join' && made.room === room && inside.includes(made.inviter);
    return (await this.#acts()).find(isYes) ?? null;
  }
  async #saysYes(move: Move, { act }: Noted, { chat, request }: ChatBrief): Promise<ChatBrief> {
    const { status } = move.took(await this.#core.chats.acceptRequest(chat, request, this.#now()));
    this.#forget(move, act);
    return status;
  }
  /** The group was faster than the yes: it stands here already, and waits for it. */
  async #isThereAlready(move: Move, made: Extract<GroupAct, { do: 'join' }>): Promise<void> {
    const row = this.#chatOf(made.room);
    if (row === null || row.status === null || !row.waitsForYes) return;
    const { chat } = row;
    await this.#kept.open(chat);
    const { binding, request } = await this.#core.chats.status(chat, this.#now());
    const isIn = binding.roster.some(
      ({ account, role }) => account === made.inviter && role !== 'invited',
    );
    if (request === null || !isIn) return;
    const { status } = move.took(await this.#core.chats.acceptRequest(chat, request, this.#now()));
    move.stands(chat, status);
    move.changeChat(chat, { waitsForYes: false, isAccepted: true, isRequest: false });
  }

  // What the group lacks

  /** Whom a new group begins with: those who are in the room already, and the others who were chosen. */
  async toBegin(chat: Uuid): Promise<{ inside: readonly Uuid[]; invited: readonly Uuid[] }> {
    const chosen = await this.#chosenFor(chat);
    const room = await this.#roomOf(chat);
    const inside = (room?.people ?? [])
      .map(({ account }) => account)
      .filter((one) => one !== this.#self);
    return {
      inside: inside.filter((one) => chosen.has(one)),
      invited: [...chosen].filter((one) => !inside.includes(one)),
    };
  }

  /**
   * How a group stands, and what this device has to change in it: what the core asks for by itself, and who by the
   * word of the room belongs in or out. Nobody comes in by that word alone: either the keys have them as invited
   * already, or the person of this device has chosen them. Whoever is out of the room goes without a question.
   */
  async needs(chat: Uuid): Promise<{ status: ChatStatus; need: GroupNeed | null }> {
    const now = this.#now();
    const self = this.#self;
    const room = await this.#roomOf(chat);
    const inRoom = new Map(room?.people.map((one) => [one.account, one]) ?? []);
    const names = room === null ? null : [...inRoom.keys()];
    const status = await this.#core.chats.status(chat, now, names);
    // The server takes nothing more from somebody who is out.
    if (room === null || !inRoom.has(self)) return { status, need: null };
    const { roster } = status.binding;
    const known = new Map(roster.map(({ account, role }) => [account, role]));
    const own = known.get(self) ?? 'invited';
    const isLed = own === 'owner' || own === 'admin';
    const mayPlace = (role: Role): boolean =>
      own === 'owner' || (own === 'admin' && (role === 'member' || role === 'invited'));
    const add = [...(status.needed?.add ?? [])];
    const remove = new Map((status.needed?.remove ?? []).map((one) => [keyOf(one), one]));
    const people = new Map((status.needed?.roster ?? []).map((one) => [one.account, one.role]));

    for (const { account, role } of roster) {
      const isIn = role === 'invited' ? room.invited.includes(account) : false;
      if (account === self || inRoom.has(account) || isIn || people.has(account)) continue;
      if (!mayPlace(role)) continue;
      people.set(account, null);
      for (const one of status.devices) {
        if (one.account === account)
          remove.set(keyOf(one), { account: one.account, device: one.device });
      }
    }

    const chosen = isLed ? await this.#chosenFor(chat) : new Set<Uuid>();
    const invites: Uuid[] = [];
    const absent = new Set(status.absent.map(keyOf));
    for (const { account, stopped } of room.people) {
      const role = known.get(account) ?? null;
      const mayCome = role === 'invited' || (role === null && chosen.has(account));
      if (account === self || stopped !== null || !mayCome) continue;
      const { list } = await this.#core.lists.contact(account, now);
      const devices = (list?.devices ?? [])
        .map(({ device }) => ({ account, device }))
        .filter((one) => !absent.has(keyOf(one)));
      // Nobody can bring them in yet. The first keys they leave are news of the room again.
      if (devices.length === 0) continue;
      if (add.length + devices.length > PROTECTED_LIMITS.addPerChange) break;
      add.push(...devices);
      people.set(account, 'member');
      if (role === null) invites.push(account);
    }
    for (const account of room.invited) {
      if (!chosen.has(account) || known.has(account) || people.has(account)) continue;
      people.set(account, 'invited');
      invites.push(account);
    }

    const need: GroupNeed = {
      ...{ add, remove: [...remove.values()] },
      roster: [...people].map(([account, role]) => ({ account, role })),
      ...{ invites, rolesGiven: [] },
    };
    const isAny = add.length + need.remove.length + need.roster.length > 0;
    return { status, need: isAny ? need : null };
  }
}
