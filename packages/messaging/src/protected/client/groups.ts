import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type {
  ChangeInput,
  ChatBinding,
  ChatBrief,
  ChatRequest,
  ChatStatus,
  DeviceRef,
  ProtectedContent,
  ProtectedCore,
  Role,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { questionOf, questionOfPeriod, questionOfRoom, stillAsked } from './group-questions.ts';
import type { Differs, GroupAsked } from './group-questions.ts';
import { groupView, roleIn, rolesIn } from './group-views.ts';
import type { GroupAct, GroupPeople, GroupQuestion, GroupView } from './group-views.ts';
import type { Kept, Move } from './kept.ts';
import { AskedError } from './one-of-many.ts';
import { PostError } from './post.ts';
import type { PeopleOfChat } from './post.ts';
import { isPassedGroup, isShutGroup, leftNote, newChat, pressNote, yesNote } from './rows.ts';
import type { ChatOnScreen, ChatRow, PressedElsewhere } from './rows.ts';

// Private groups. The room says who belongs into one, and that is the server's word: the keys take nobody in and
// give no role by it alone. So what the person of this device has chosen is noted here, before the room hears
// of it, and a change goes only as far as the room and these notes, or the keys themselves, allow.

/** Who is in the room, as the server said it last. `lists` 0: as the application said it, before there was a chat. */
type Room = PeopleOfChat;
type Noted = { act: Uuid; at: UnixSeconds; made: GroupAct };

/** What a change brings into the group beside what the core asks for by itself. */
export type GroupNeed = {
  add: readonly DeviceRef[];
  remove: readonly DeviceRef[];
  roster: readonly { account: Uuid; role: Role | null }[];
} & Required<Pick<ChangeInput, 'invites' | 'rolesGiven'>>;

const ACTS = 'group_acts';
const ROOMS = 'group_rooms';
const SAID = 'group_said';
const DAY = 24 * 3_600;
/** So long another device of this person has to do what was pressed there, before this one asks about it. */
const OTHERS_FIRST_SECONDS = 30;
const keyOf = ({ account, device }: DeviceRef): string => `${account}/${device}`;

type PressInGroup = Exclude<GroupAct, { room: Uuid }>;
const peopleIn = (made: PressInGroup): readonly Uuid[] =>
  'people' in made ? made.people : [made.person];

/** What the person does with a yes, as if they had pressed it themselves. */
function actsOf(question: GroupQuestion, chat: ChatOnScreen): PressInGroup[] {
  const { lead, comeIn, admins, noAdmins } = question;
  const gets = (role: 'admin' | 'member') => (person: Uuid) =>
    ({ do: 'role', chat, person, role }) as const;
  return [
    ...(comeIn.length === 0 ? [] : [{ do: 'invite', chat, people: comeIn } as const]),
    ...(lead?.next == null ? [] : [{ do: 'handOver', chat, person: lead.next } as const]),
    ...admins.map(gets('admin')),
    ...noAdmins.map(gets('member')),
  ];
}

/** What the engine does for them. */
type Engine = {
  newId: () => Uuid;
  newMessageId: () => Uuid;
  put: (move: Move, chat: Uuid, message: Uuid, content: ProtectedContent) => Promise<void>;
  discard: (message: Uuid) => Promise<boolean>;
  /** Brings a chat forward at once, and ends when nothing more can be done for it now. */
  work: (chat: Uuid) => Promise<void>;
  /** No key of this chat stays on the device. Within a move. */
  forgetKeys: (move: Move, chat: Uuid) => Promise<void>;
  /** The room of this chat may have moved, whatever number the server has given it. */
  lookAt: (chat: Uuid) => void;
  /** Takes the period the person has just said yes to. */
  takePeriod: (chat: Uuid) => Promise<void>;
  /** The names of the person's own devices. */
  deviceNames: () => Promise<ReadonlyMap<Uuid, string>>;
  /** Within a move. */
  tellOthers: (move: Move, word: ProtectedContent) => Promise<void>;
  sync: () => void;
  /** Looks at everything again after that time. */
  syncIn: (seconds: number) => void;
  shownAs: (shown: ChatOnScreen) => Uuid;
};

export class Groups {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #now: () => UnixSeconds;
  readonly #with: Engine;
  /** When the server was last asked who is in the room of a group. */
  readonly #lookedAt = new Map<Uuid, UnixSeconds>();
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

  /**
   * The server says nothing when an invitation has run out, and names whoever has declined one until then. Whoever
   * leads asks once a day who is still invited, as long as the keys name somebody.
   */
  isToLookAt({ chat, group }: ChatRow): boolean {
    if (group === undefined || group.invited.length === 0) return false;
    if (roleIn(group, this.#self) === 'member') return false;
    return (this.#lookedAt.get(chat) ?? 0) <= this.#now() - DAY;
  }
  /** The server has named the people of a group. Within the move that takes the number of their lists. */
  heard(move: Move, chat: Uuid, { lists, people, invited }: PeopleOfChat): void {
    const room: Room = { lists, people, invited };
    move.put('notes', `${ROOMS}/${chat}`, ROOMS, 0, room);
    this.#lookedAt.set(chat, this.#now());
  }
  async roomOf(chat: Uuid): Promise<Room | null> {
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
          lists: 0,
          people: [self, ...inside].map((account) => ({
            ...{ account, role: account === self ? 'owner' : 'member' },
            ...{ identity: null, number: null, devices: [], absent: [], stopped: null },
          })),
          invited: chosen.filter((one) => !inside.includes(one)),
        };
        move.put('notes', `${ROOMS}/${chat}`, ROOMS, 0, named);
        if (known?.isRoomOther === true) move.changeChat(chat, { isRoomOther: false });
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
      await this.#kept.move(async (move) => {
        this.#mustBeAllowed(move.chat(chat), made);
        await this.#press(move, act, chat, made);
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
      const row = this.#chatOf(made.room);
      if (made.do === 'join') {
        if (row !== null) move.changeChat(row.chat, { refusedAt: null });
        await this.#isThereAlready(move, made);
      } else if (row !== null && isShutGroup(row)) {
        move.changeChat(row.chat, { refusedAt: this.#now() });
      }
    });
    // The person's other devices hear of a yes.
    if (made.do === 'join') this.#with.sync();
    return { act };
  }
  async #press(move: Move, act: Uuid, chat: Uuid, made: PressInGroup): Promise<void> {
    const people = peopleIn(made);
    const { takenOut = [] } = move.chat(chat) ?? {};
    await this.#endActs(move, chat, people, made.do);
    this.#note(move, act, { ...made, chat: { kind: 'group', chat } });
    // Nothing else that was pressed elsewhere before lets somebody in against an invitation.
    if (made.do === 'invite' && !people.some((one) => takenOut.includes(one))) return;
    await this.#with.tellOthers(move, pressNote(chat, { pressed: made.do, people, isDone: false }));
  }
  /** The room has said that they are out. Until the keys say so as well, that holds against the room's own list. */
  #isTakenOut(move: Move, chat: Uuid, people: readonly Uuid[]): void {
    const { takenOut = [] } = move.chat(chat) ?? {};
    const all = new Set([...takenOut, ...people]);
    move.changeChat(chat, { takenOut: [...all], wantsChange: true });
  }
  #isOutNoMore(move: Move, chat: Uuid, people: readonly Uuid[]): void {
    const { takenOut = [] } = move.chat(chat) ?? {};
    const isOther = (one: Uuid): boolean => !people.includes(one);
    if (takenOut.every(isOther)) return;
    move.changeChat(chat, { takenOut: takenOut.filter(isOther) });
  }
  /**
   * The last press about somebody is the one that counts, here and on the person's other devices. Whoever is taken
   * out comes back by no word of the room alone, also when their account was suspended then.
   */
  async #endActs(
    move: Move,
    chat: Uuid,
    people: readonly Uuid[],
    by: 'invite' | 'remove' | 'role' | 'handOver',
  ): Promise<void> {
    if (by === 'remove') {
      const { rested = [] } = move.chat(chat) ?? {};
      if (rested.length > 0) {
        move.changeChat(chat, { rested: rested.filter((one) => !people.includes(one)) });
      }
    } else if (by === 'invite') this.#isOutNoMore(move, chat, people);
    await this.#leaveActs(
      move,
      chat,
      (made, person) => !people.includes(person) && !(by === 'handOver' && made.do === 'handOver'),
    );
  }
  /** Of what was pressed about this group only that stays of which `isLeft` says so, person by person. */
  async #leaveActs(
    move: Move,
    chat: Uuid,
    isLeft: (made: PressInGroup, person: Uuid) => boolean,
  ): Promise<void> {
    for (const { act, at, made } of await this.#acts()) {
      if (!('chat' in made) || this.#kept.chatOf(made.chat.chat) !== chat) continue;
      const people = peopleIn(made);
      const left = people.filter((person) => isLeft(made, person));
      if (left.length === people.length) continue;
      if (left.length === 0 || !('people' in made)) this.#forget(move, act);
      else
        move.put('notes', `${ACTS}/${act}`, ACTS, at, { act, at, made: { ...made, people: left } });
    }
  }
  /**
   * What was pressed is used up once the keys say it, and says nothing of the next time. Whoever is out of them was
   * taken out by somebody, or has left: no earlier press lets them in again. `roster`: who came, changed or left.
   */
  async rolesMoved(
    move: Move,
    chat: Uuid,
    roster: readonly { account: Uuid; role: Role | null }[],
  ): Promise<void> {
    const roles = new Map(roster.map(({ account, role }) => [account, role]));
    const gone = roster.flatMap(({ account, role }) => (role === null ? [account] : []));
    this.#isOutNoMore(move, chat, gone);
    await this.#leaveActs(move, chat, (made, person) => {
      const role = roles.get(person);
      if (role === undefined) return true;
      if (role === null || made.do === 'invite') return false;
      if (made.do === 'remove') return true;
      return role !== (made.do === 'role' ? made.role : 'owner');
    });
  }
  /** Another device of this person: something was pressed about these people there. */
  async pressedElsewhere(
    move: Move,
    chat: Uuid,
    { pressed, people, isDone }: PressedElsewhere,
  ): Promise<void> {
    if (move.chat(chat)?.kind !== 'group') return;
    if (isDone) {
      if (pressed !== 'remove') return;
      this.#isTakenOut(move, chat, people);
      this.#with.lookAt(chat);
      return;
    }
    await this.#endActs(move, chat, people, pressed);
    if (pressed !== 'remove') return;
    this.#note(move, this.#with.newId(), { do: 'remove', chat: { kind: 'group', chat }, people });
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
    const row =
      noted !== null && noted.made.do === 'decline' ? this.#chatOf(noted.made.room) : null;
    const isRefused = (row?.refusedAt ?? null) !== null;
    if (!isTaken || isRefused) {
      await this.#kept.move(async (move) => {
        this.#forget(move, act);
        if (row === null || !isRefused) return;
        if (isTaken) await this.#letGo(move, row.chat);
        else move.changeChat(row.chat, { refusedAt: null });
      });
      if (!isTaken) return;
    }
    if (noted !== null && 'chat' in noted.made) {
      const { made } = noted;
      const chat = this.#with.shownAs(made.chat);
      this.#with.lookAt(chat);
      if (made.do === 'remove') {
        const { people } = made;
        await this.#kept.move(async (move) => {
          this.#isTakenOut(move, chat, people);
          await this.#with.tellOthers(
            move,
            pressNote(chat, { pressed: 'remove', people, isDone: true }),
          );
        });
      }
    }
    this.#with.sync();
  }

  /**
   * "Not now" has arrived: the keys go, and with them everything that came since this device was let in. What the
   * person read while they were in the group before stays.
   */
  async #letGo(move: Move, chat: Uuid): Promise<void> {
    const row = move.chat(chat);
    if (row === null || !isShutGroup(row)) return;
    const { status, enteredAt = 0, last } = row;
    for (const { key, order, line } of await move.lines(chat)) {
      if (line.place !== null && order >= enteredAt) move.put('texts', key, chat, order, null);
    }
    await this.#with.forgetKeys(move, chat);
    const { period = 0, place = 0 } = status ?? {};
    move.changeChat(chat, {
      ...{ status: null, pending: null, outside: { period, place }, trouble: null },
      ...{ isOutside: true, refusedAt: null, asked: null, declined: [], unread: 0 },
      roomName: row.hasBeenIn === true ? (row.roomName ?? null) : null,
      last: last !== null && last.place < enteredAt ? last : null,
    });
  }
  /**
   * A "Not now" whose answer was lost. The room says by now that this person is out of it, or the press counts no
   * more and the page of the invitation stands there again.
   */
  async #endRefusals(move: Move): Promise<void> {
    for (const { chat, refusedAt = null, isOutside } of [...this.#kept.chats.values()]) {
      if (refusedAt === null) continue;
      if (isOutside === true) await this.#letGo(move, chat);
      else if (refusedAt <= this.#now() - DAY) move.changeChat(chat, { refusedAt: null });
    }
  }

  /** The answer to the question that was on the screen, and to no other. A yes can follow a no. */
  async answer(ask: { chat: ChatOnScreen; key: string; isYes: boolean }): Promise<void> {
    const { key, isYes } = ask;
    const chat = this.#with.shownAs(ask.chat);
    const isPeriod = await this.#kept.move(async (move) => {
      const row = move.chat(chat);
      if (row?.kind !== 'group') throw new ProtectedError('unknown_chat');
      const { asked = null, declined = [], takenOut = [] } = row;
      if (asked?.question.key === key && asked.period !== null) {
        move.changeChat(chat, { asked: { ...asked, answer: isYes ? 'yes' : 'no' } });
        return true;
      }
      const isOpen = asked?.question.key === key;
      const question = isOpen ? asked.question : declined.find((one) => one.key === key);
      if (question === undefined) throw new AskedError('question_changed');
      if (isYes) {
        for (const made of actsOf(question, { kind: 'group', chat })) {
          await this.#press(move, this.#with.newId(), chat, made);
        }
        move.changeChat(chat, {
          ...(isOpen ? { asked: null } : {}),
          declined: declined.filter((one) => one !== question),
          wantsChange: true,
        });
      } else if (isOpen) {
        // The server begins no group without somebody who is in its room: there nothing goes on. And whoever was
        // taken out and is in the keys still would read what is written.
        const isHeld = row.isNew || question.comeIn.some((one) => takenOut.includes(one));
        move.changeChat(
          chat,
          isHeld
            ? { asked: { ...asked, answer: 'no' } }
            : { asked: null, declined: [...declined, question] },
        );
      }
      return false;
    });
    if (isPeriod && isYes) void this.#with.takePeriod(chat);
    else if (!isPeriod) void this.#with.work(chat);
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
      if (!row.waitsForYes) {
        const { place } = row.status;
        move.changeChat(chat, { leftAt: place });
        await this.#with.tellOthers(move, leftNote(chat, place, row.roomName ?? null));
      }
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
      move.changeChat(chat, { isLeaving: false, leftAt: null });
      return Promise.resolve();
    });
    throw new PostError('no_answer');
  }

  /** What the room of a group is called. Kept for when the server does not say it any more. */
  async called({ room, name }: { room: Uuid; name: string }): Promise<void> {
    await this.#kept.move((move) => {
      const row = this.#chatOf(room);
      const isNew = row !== null && row.roomName !== name && !isPassedGroup(row);
      if (isNew) move.changeChat(row.chat, { roomName: name });
      return Promise.resolve();
    });
  }
  view({ room, isOwner }: { room: Uuid; isOwner: boolean }): GroupView {
    const row = this.#chatOf(room);
    if (row !== null) return groupView(row, this.#self);
    return {
      stand: { is: isOwner ? 'notBegun' : 'joining' },
      ...{ role: null, leads: null, count: null, name: null },
    };
  }
  async people(shown: ChatOnScreen): Promise<GroupPeople | null> {
    const chat = this.#with.shownAs(shown);
    return this.#kept.look(async () => {
      const row = this.#kept.chats.get(chat);
      if (row?.kind !== 'group' || row.waitsForYes) return null;
      const room = await this.roomOf(chat);
      if (row.status === null || row.group === undefined) {
        return { isWhole: false, people: [], invited: [] };
      }
      await this.#kept.open(chat);
      const { binding, devices, wantToLeave } = await this.#core.chats.status(chat, this.#now());
      const leads = roleIn(row.group, this.#self) !== 'member';
      const inside = new Set(devices.map(({ account }) => account));
      const byRoom = new Map(room?.people.map((one) => [one.account, one]) ?? []);
      const isNo = new Set((row.declined ?? []).flatMap(({ comeIn }) => comeIn));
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
          isDeclined: isNo.has(account),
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
    if (status.request !== null) status = (await this.#asSaid(move, row.chat)) ?? status;
    const waitsForYes = status.request !== null;
    await this.rolesMoved(move, row.chat, binding.roster);
    const group = rolesIn(binding.roster);
    const now = { group, waitsForYes, isAccepted: !waitsForYes, isLeaving: false };
    const hasBeenIn = row.hasBeenIn === true || !waitsForYes;
    const isHere = { isOutside: false, refusedAt: null, asked: null, isCleared: false };
    // A later period shows nothing of the one before either, as long as nobody has said yes.
    const enteredAt = isShutGroup(row) ? (row.enteredAt ?? status.place) : status.place;
    return { row: { ...row, ...now, ...isHere, hasBeenIn, enteredAt }, status };
  }
  /**
   * A period was refused for its people. Within the move, with the chat open. True: the person has said yes to
   * exactly this one, and the core takes it now. Else it is asked, when there is anything to ask.
   */
  async isTaken(move: Move, row: ChatRow, place: number, isLast: boolean): Promise<boolean> {
    const { chat, asked = null } = row;
    const now = this.#now();
    const { offered, binding } = await this.#core.chats.status(chat, now);
    if (offered === null) return false;
    const { hash, period } = offered;
    if (asked?.answer === 'yes' && asked.period?.hash === hash) {
      move.took(await this.#core.chats.askAgain(chat, now, hash));
      return true;
    }
    // The newest lists may say that nothing is to be asked.
    if (!isLast) return false;
    const names = await this.#with.deviceNames();
    const question = questionOfPeriod(offered, binding.roster, this.#self, names);
    const isSame = asked?.period?.hash === hash;
    move.changeChat(chat, {
      trouble: 'not_in',
      asked:
        question === null
          ? null
          : { question, period: { hash, place, period }, answer: isSame ? asked.answer : null },
    });
    return false;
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
  /** They have left on another device. One that has been let in since knows better. */
  leftElsewhere(
    move: Move,
    chat: Uuid,
    { leftAt, name }: { leftAt: number; name: string | null },
  ): void {
    const row = move.chat(chat);
    if (row?.kind !== 'group' || row.status === null || (row.enteredAt ?? 0) > leftAt) return;
    move.changeChat(chat, { leftAt, roomName: name ?? row.roomName ?? null });
  }
  /** What another device of this person has said yes to. It may be here before the group is, and stays. */
  saidElsewhere(move: Move, chat: Uuid, request: ChatRequest): void {
    move.put('notes', `${SAID}/${chat}`, SAID, 0, request);
  }
  /**
   * Takes that yes, when it is one to the invitation that is open here. The core compares the two: another one,
   * also an older one of the same group, changes nothing, and the page goes on asking.
   */
  async #asSaid(move: Move, chat: Uuid): Promise<ChatBrief | null> {
    const said = (await this.#kept.get('notes', `${SAID}/${chat}`)) as ChatRequest | null;
    if (said === null) return null;
    try {
      const taken = await this.#core.chats.acceptRequest(chat, said, this.#now());
      // That device knows.
      move.changeChat(chat, { toldYes: said.moment ?? null });
      return move.took(taken).status;
    } catch (error) {
      if (error instanceof ProtectedError && error.code === 'request_changed') return null;
      throw error;
    }
  }
  /** The groups whose yes came from another device, and those whose yes the other devices do not know yet. */
  async hearAndTell(move: Move): Promise<ProtectedContent[]> {
    await this.#endRefusals(move);
    const words: ProtectedContent[] = [];
    for (const { chat, kind, waitsForYes, status } of [...this.#kept.chats.values()]) {
      if (kind !== 'group' || status === null) continue;
      if (waitsForYes && (await this.#kept.get('notes', `${SAID}/${chat}`)) !== null) {
        await this.#kept.open(chat);
        const taken = await this.#asSaid(move, chat);
        if (taken !== null) this.#isIn(move, taken);
      }
      const row = move.chat(chat);
      const said = row?.waitsForYes === false ? (row.status?.said ?? null) : null;
      if (row === null || said?.moment === undefined || row.toldYes === said.moment) continue;
      move.changeChat(chat, { toldYes: said.moment });
      // Who is in it the group says itself, and a thousand of them would not fit.
      words.push(yesNote({ ...row, people: [] }, null, said));
    }
    return words;
  }
  #isIn(move: Move, status: ChatBrief): void {
    move.stands(status.chat, status);
    const isSaid = { waitsForYes: false, isAccepted: true, isRequest: false, hasBeenIn: true };
    move.changeChat(status.chat, isSaid);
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
    this.#isIn(move, status);
  }

  // What the group lacks

  /**
   * Whom a new group begins with: those who are in the room already, and the others who were chosen. Null while it
   * cannot begin: the server takes none without everybody who is in the room, and somebody in there was not chosen
   * here.
   */
  async toBegin({
    chat,
    isRoomOther = false,
  }: ChatRow): Promise<{ inside: readonly Uuid[]; invited: readonly Uuid[] } | null> {
    if (isRoomOther) return null;
    return this.#kept.move(async (move) => {
      const chosen = await this.#chosenFor(chat);
      const room = await this.roomOf(chat);
      const inside = (room?.people ?? [])
        .map(({ account }) => account)
        .filter((one) => one !== this.#self);
      const question = questionOf({ comeIn: inside.filter((one) => !chosen.has(one)) });
      await this.#asks(move, chat, question, []);
      if (question !== null) return null;
      return { inside, invited: [...chosen].filter((one) => !inside.includes(one)) };
    });
  }
  /** What the room asks as it stands now. One that was asked before and is the same keeps its answer. */
  async #asks(
    move: Move,
    chat: Uuid,
    question: GroupQuestion | null,
    declined: readonly GroupQuestion[],
  ): Promise<void> {
    const { asked = null, declined: before = [] } = move.chat(chat) ?? {};
    const keysOf = (all: readonly GroupQuestion[]): string => JSON.stringify(all.map((q) => q.key));
    if (keysOf(before) !== keysOf(declined)) move.changeChat(chat, { declined });
    // What a period asks comes first, and ends with a period.
    if (asked?.period != null) return;
    if (question === null && move.chat(chat)?.toAsk != null) move.changeChat(chat, { toAsk: null });
    if (asked?.question.key === question?.key) return;
    if (question !== null && (await this.#othersFirst(move, chat, question))) return;
    const open: GroupAsked | null = question && { question, period: null, answer: null };
    move.changeChat(chat, { asked: open, toAsk: null });
  }

  /** Whoever has pressed something on another device is not asked about it here while that one is at it. */
  async #othersFirst(move: Move, chat: Uuid, { key }: GroupQuestion): Promise<boolean> {
    const row = move.chat(chat);
    const now = this.#now();
    const own = await this.#core.lists.own(now);
    if (row === null || row.isNew || (own?.devices.length ?? 0) < 2) return false;
    const since = row.toAsk?.key === key ? row.toAsk.since : now;
    if (since <= now - OTHERS_FIRST_SECONDS) return false;
    move.changeChat(chat, { asked: null, toAsk: { key, since } });
    this.#with.syncIn(OTHERS_FIRST_SECONDS);
    return true;
  }
  isToAsk({ toAsk = null }: ChatRow): boolean {
    return toAsk !== null && toAsk.since <= this.#now() - OTHERS_FIRST_SECONDS;
  }

  /**
   * What the keys do not say yet of those in the room, and the owner alone may change. `given`: the person has done
   * it here. The rest may be asked about.
   */
  async #rolesToGive(
    chat: Uuid,
    people: Room['people'],
    known: ReadonlyMap<Uuid, Role>,
  ): Promise<{ given: { account: Uuid; role: Role }[]; asks: Omit<Differs, 'comeIn'> }> {
    const acts = (await this.#acts()).flatMap(({ made, at }) =>
      (made.do === 'role' || made.do === 'handOver') && this.#kept.chatOf(made.chat.chat) === chat
        ? [{ person: made.person, role: made.do === 'role' ? made.role : ('owner' as const), at }]
        : [],
    );
    const self = this.#self;
    const given: { account: Uuid; role: Role }[] = [];
    const admins: Uuid[] = [];
    const noAdmins: Uuid[] = [];
    let lead: Differs['lead'] = null;
    for (const { account, role, stopped } of people) {
      const now = known.get(account) ?? null;
      const isSame = now === null || now === 'invited' || now === role;
      if (account === self || stopped !== null || isSame) continue;
      if (acts.some((one) => one.person === account && one.role === role)) {
        given.push({ account, role });
        // Whoever led is an admin from then on.
        if (role === 'owner') given.push({ account: self, role: 'admin' });
      } else if (role === 'owner') lead = { now: self, next: account };
      else (role === 'admin' ? admins : noAdmins).push(account);
    }
    return { given, asks: { lead, admins, noAdmins } };
  }

  /**
   * How a group stands, and what this device has to change in it: what the core asks for by itself, and who by the
   * word of the room belongs in or out. Nobody comes in by that word alone: either the keys have them as invited
   * already, or the person of this device has chosen them. Somebody else who could come in now is asked about, by
   * whoever may let them in. Whoever is out of the room goes without a question.
   */
  async needs(move: Move, chat: Uuid): Promise<{ status: ChatStatus; need: GroupNeed | null }> {
    const now = this.#now();
    const self = this.#self;
    const room = await this.roomOf(chat);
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

    const row = move.chat(chat);
    // Whoever leads no more can neither take them out of the keys nor be asked. And whoever is out of them is out.
    const noted = row?.takenOut ?? [];
    const takenOut = isLed ? noted.filter((one) => known.has(one)) : [];
    if (takenOut.length < noted.length) move.changeChat(chat, { takenOut });
    for (const { account, role } of roster) {
      // An invitation this person has taken back is over, whatever the room says.
      const isIn =
        role === 'invited'
          ? inRoom.has(account) || room.invited.includes(account)
          : inRoom.has(account);
      const isOver = role === 'invited' && takenOut.includes(account);
      if (account === self || (isIn && !isOver) || people.has(account)) continue;
      if (!mayPlace(role)) continue;
      people.set(account, null);
      for (const one of status.devices) {
        if (one.account === account)
          remove.set(keyOf(one), { account: one.account, device: one.device });
      }
    }

    // Whoever goes because their account is suspended comes in again by itself when that is over: they belonged
    // in here by the keys, and nobody has taken them out of the room.
    const before = row?.rested ?? [];
    const isTakenOut = new Set(
      (await this.#acts()).flatMap(({ made }) =>
        made.do === 'remove' && this.#kept.chatOf(made.chat.chat) === chat ? made.people : [],
      ),
    );
    const rested = room.people.flatMap(({ account, stopped }) => {
      const role = known.get(account) ?? null;
      const isIn = role !== null && role !== 'invited';
      const isResting = isIn ? stopped === 'suspended' : role === null && before.includes(account);
      return isResting && account !== self && !isTakenOut.has(account) ? [account] : [];
    });
    if (rested.join() !== before.join()) move.changeChat(chat, { rested });
    const chosen = new Set(isLed ? [...(await this.#chosenFor(chat)), ...rested] : []);
    const invites: Uuid[] = [];
    // Whoever reads on although this person has taken them out comes first.
    const unknown: Uuid[] = takenOut.filter((one) => inRoom.has(one) && !people.has(one));
    const absent = new Set(status.absent.map(keyOf));
    for (const { account, stopped } of room.people) {
      const role = known.get(account) ?? null;
      const mayCome = role === 'invited' || (role === null && chosen.has(account));
      const isAsked = role === null && !mayCome && isLed;
      if (account === self || stopped !== null || !(mayCome || isAsked)) continue;
      if (takenOut.includes(account)) {
        if (!unknown.includes(account)) unknown.push(account);
        continue;
      }
      const { list } = await this.#core.lists.contact(account, now);
      const devices = (list?.devices ?? [])
        .map(({ device }) => ({ account, device }))
        .filter((one) => !absent.has(keyOf(one)));
      // Nobody can bring them in yet. The first keys they leave are news of the room again.
      if (devices.length === 0) continue;
      if (isAsked) {
        unknown.push(account);
        continue;
      }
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

    const nobody: Omit<Differs, 'comeIn'> = { lead: null, admins: [], noAdmins: [] };
    const roles =
      own === 'owner'
        ? await this.#rolesToGive(
            chat,
            room.people.filter(({ account }) => !people.has(account)),
            known,
          )
        : { given: [], asks: nobody };
    const rolesGiven = roles.given;
    for (const { account, role } of rolesGiven) people.set(account, role);
    const differs = { ...roles.asks, comeIn: unknown };
    const declined = (move.chat(chat)?.declined ?? []).flatMap(
      (one) => stillAsked(one, differs) ?? [],
    );
    await this.#asks(move, chat, questionOfRoom(differs, declined), declined);

    const need: GroupNeed = {
      ...{ add, remove: [...remove.values()] },
      roster: [...people].map(([account, role]) => ({ account, role })),
      ...{ invites, rolesGiven },
    };
    const isAny = add.length + need.remove.length + need.roster.length > 0;
    return { status, need: isAny ? need : null };
  }
}
