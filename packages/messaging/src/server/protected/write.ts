import { Buffer } from 'node:buffer';
import { sql } from 'drizzle-orm';
import { decideExisting, startMode } from '../../messages/policy.ts';
import type { ExistingResult } from '../../messages/policy.ts';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DeviceRef, Hash, Uuid } from '../../protected/types.ts';
import type { StartMode } from '../../schemas/messages.ts';
import { messageIdProblem } from '../direct.ts';
import type { SendPlan } from '../direct.ts';
import { refusalOf } from '../standing.ts';
import type { SendRefusal } from '../standing.ts';
import type { Tx } from '../store/database.ts';
import { directReads } from '../store/direct-reads.ts';
import { directWrites } from '../store/direct-writes.ts';
import { timestamptz as at, toDate } from '../store/params.ts';
import type { PgInstant } from '../store/params.ts';
import { roomWrites } from '../store/send.ts';
import { idArray } from '../store/sql.ts';
import type { ActiveDevice } from './sessions.ts';
import { after, bytesOfHex, bytesParam } from './bytes.ts';
import type { ProtectedHost, RosterPerson } from './host.ts';
import {
  emitQueue,
  holdQueue,
  isNamed,
  notePeopleMoved,
  peopleOf,
  readPlaces,
  readQueue,
  settleChangeDue,
} from './queues.ts';
import type { ChangeDue, Queue } from './queues.ts';
import { checkedPackage } from './packages.ts';
import type { PackageRefusal } from './packages.ts';
import { noteFetched } from './read.ts';
import { MARK_HASH } from './restore.ts';
import { bookAfter, keepRoster } from './rosters.ts';
import { holdPieces, treeBytesMax } from './trees.ts';

// What a device puts into a chat: a text, a change of the group's keys, the start of a chat or period.
// Everything that may refuse it is looked at before the first thing is written, under the locks that
// everything else takes too. The order is that of the answers: a message that is there already is
// answered as before, whoever has blocked whom since; then whether this person may write here at all;
// and only then what the device has missed, for that tells about the others.

export type TextIn = {
  message: Uuid;
  period: number;
  epoch: number;
  /** The version of the chat's lists this device has read. */
  lists: number;
  envelope: Uint8Array;
  sendNumber: number;
  removeHash: Hash;
  files: readonly Uuid[];
  /** By the word of the device that wrote it: nobody is woken for it. */
  isQuiet?: boolean | undefined;
};

export type InvitationIn = {
  /** The part that all devices need. */
  welcome: Uint8Array;
  /** What each one needs beside it, and gets alone. */
  devices: readonly (DeviceRef & { secrets: Uint8Array })[];
  /** All pieces in their order. They were stored before. */
  tree: readonly Hash[];
  roster: Uint8Array;
};

export type ChangeIn = {
  period: number;
  /** The epoch it ends. */
  epoch: number;
  lists: number;
  change: Uint8Array;
  sendNumber: number;
  /** One that is among the invited too is taken in again. */
  removed: readonly DeviceRef[];
  /** Nothing but new keys. Without it, one that moves nobody changes people or roles. */
  isRenewal: boolean;
  invitation: InvitationIn | null;
  /** In a group: whom it leads to when people or roles change and no invitation brings it. */
  roster: Uint8Array | null;
};

/** The first group of a chat, or of its next period. */
export type StartIn = {
  period: number;
  /** The epoch it begins with. */
  epoch: number;
  /** Null for the first period. */
  previousPlace: number | null;
  /** Null when there is no other device. */
  invitation: InvitationIn | null;
  /** In a group without one: who is in it. A period of a group without either is refused. */
  roster: Uint8Array | null;
  /** Stored with it, or neither of them. */
  text: TextIn | null;
};

export type WriteRefusal =
  /** These pieces have to be sent as well. */
  | { ok: false; code: 'tree_missing'; missing: Hash[] }
  | { ok: false; code: 'cannot_write'; refusal: SendRefusal }
  /** Another device begins a new period of this group. Worth another try after so many seconds. */
  | { ok: false; code: 'later'; afterSeconds: number }
  | {
      ok: false;
      code:
        | Extract<ExistingResult, { ok: false }>['code']
        | 'protected_paused'
        | 'id_out_of_window'
        | 'too_large'
        | 'file_missing'
        /** This device is not in the group. */
        | 'device_not_active'
        | 'period_over'
        | 'epoch_over'
        /** It sent a higher number before: what it holds is out of date. */
        | 'state_old'
        /** Somebody came or went, or has another device, since it looked. */
        | 'list_changed'
        /** A change has to go first, or this one does not do what is due. */
        | 'members_changed'
        /** The keys were renewed often enough today. */
        | 'later'
        | 'too_many_changes';
    };

export type Stored = { ok: true; place: number; createdAt: Date };

const no = (
  code: Exclude<WriteRefusal['code'], 'cannot_write' | 'tree_missing'>,
): WriteRefusal => ({
  ok: false,
  code,
});

/** `role`: of somebody in a group. */
type May = { ok: true; isRequest: boolean; role: 'owner' | 'admin' | 'member' | null };

type Cursor = { status: 'active' | 'out'; sendNumber: number; isAsking: boolean };

/** So many periods may be passed over at once: far more than a chat has begun since a backup. */
const PERIODS_AHEAD = 1_000;

/**
 * What one person may do in a group, with all their devices, of what is counted for the whole group: so
 * nobody uses it up for the others. Renewals of a day; and of an hour other changes that move no device,
 * those that take a device in again, and the periods somebody begins.
 */
export const SHARE_OF_ONE = { renewals: 4, changes: 10 } as const;

/** So long a group is held for a new period, and so long after that began it can be held again. */
const HELD_SECONDS = 2 * 60;
const HELD_AGAIN_SECONDS = 10 * 60;

/**
 * Whether more devices come into a group than have a place there: the rule by which the core picks those
 * that fit. `people`: those with a device that stays. Somebody's first device takes any place that is
 * left, and each further one leaves one free for everybody who can still come.
 */
export function takesTooMany(input: {
  stays: number;
  people: ReadonlySet<Uuid>;
  comers: readonly Pick<DeviceRef, 'account'>[];
}): boolean {
  const { stays, people, comers } = input;
  const { groupDevices, groupPeople } = PROTECTED_LIMITS;
  const room = groupDevices - stays - comers.length;
  const fresh = new Set(comers.map(({ account }) => account).filter((who) => !people.has(who)));
  const keptFree = Math.max(0, groupPeople - people.size - fresh.size);
  return room < (fresh.size === comers.length ? 0 : keptFree);
}

export function protectedWrites(
  host: Pick<ProtectedHost, 'checks' | 'emit' | 'isOpen' | 'store' | 'wake'>,
) {
  const { loadConversationForViewer } = directReads(host.store);
  const { planStart } = directWrites(host.store);
  const { readWriteFacts } = roomWrites(host.store);

  async function isOpen(tx: Tx, part: Parameters<ProtectedHost['isOpen']>[0]): Promise<boolean> {
    const [row] = await tx.execute<{ open: boolean }>(
      sql`select ${host.isOpen(part)} as open`,
      'objects',
    );
    return row?.open === true;
  }

  /** The place a message has, when this device is or was in its chat. */
  async function findText(
    tx: Tx,
    queueId: string,
    deviceId: string,
    message: string,
  ): Promise<Stored | null> {
    // index: chat_envelopes_message, chat_cursors_pkey
    const [row] = await tx.execute<{ place: string; createdAt: PgInstant }>(
      sql`select e.place, e.created_at as "createdAt" from chat_envelopes e
          where e.queue_id = ${queueId}::uuid and e.message_id = ${message}::uuid
            and exists (select 1 from chat_cursors k
                        where k.queue_id = e.queue_id and k.device_id = ${deviceId}::uuid)`,
      'objects',
    );
    return row === undefined
      ? null
      : { ok: true, place: Number(row.place), createdAt: toDate(row.createdAt) };
  }

  /**
   * The texts in a queue, but for the marks of a restore. While a request waits none of them ends, so this
   * is how many were sent.
   */
  async function countTexts(tx: Tx, queueId: string): Promise<number> {
    // index: chat_envelopes_pkey
    const [row] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from chat_envelopes
          where queue_id = ${queueId}::uuid and kind = 'text'
            and not (bytes is null and remove_hash = ${bytesParam(MARK_HASH)})`,
      'objects',
    );
    return row?.n ?? 0;
  }

  /**
   * Whether this person may write here, and whether it is a request. It holds the conversation of two
   * people, and comes before the queue is held. `isChange`: of the keys alone, which goes on while the
   * application has switched sending off, for it takes a lost device out.
   */
  async function mayWrite(
    tx: Tx,
    input: { queue: Queue; accountId: string; isText: boolean; isChange?: boolean; now: Date },
  ): Promise<May | WriteRefusal> {
    const { queue, accountId, isText, isChange = false, now } = input;
    if (queue.conversationId !== null) {
      const row = await loadConversationForViewer(tx, {
        viewerId: accountId,
        conversationId: queue.conversationId,
        forUpdate: true,
      });
      if (row === null) {
        return no('not_found');
      }
      const { other } = row;
      const isActive = row.status === 'active';
      // Who asked is answered after a decline as before it, and nobody hears of what they still write.
      const isDeclined = row.status === 'declined' && row.requestedBy === accountId;
      const helpGate =
        isText &&
        isActive &&
        (await host.store.awaitsReply(tx, {
          viewerId: accountId,
          conversationId: row.id,
          otherId: other.userId,
        }));
      const decided = decideExisting({
        dmsOpen: true,
        visible: true,
        status: isDeclined ? 'request' : row.status,
        viewerIsRequester: row.requestedBy === accountId,
        declinedAt: null,
        now,
        requesterMessagesSinceStart: isText && !isActive ? await countTexts(tx, queue.id) : 0,
        startModeForViewer: startMode(other.dmPolicy, other.followsViewer),
        helpGate,
        viaStart: false,
      });
      if (!decided.ok) {
        return no(decided.code);
      }
      // For whoever declined it is over: they begin a new chat, or none.
      return decided.effect === 'append_active' || decided.effect === 'append_request'
        ? { ok: true, isRequest: !isActive, role: null }
        : no('not_found');
    }
    if (queue.roomId !== null) {
      const facts = await readWriteFacts(tx, { roomId: queue.roomId, userId: accountId, now });
      if (facts === null || facts.state === 'hidden') {
        return no('not_found');
      }
      const refusal = refusalOf(
        {
          ...facts,
          sendsOpen: await isOpen(
            tx,
            isChange ? 'protected_changes_open' : 'protected_groups_open',
          ),
        },
        { record: null, movedTo: null },
      );
      return refusal === null
        ? { ok: true, isRequest: false, role: facts.role }
        : { ok: false, code: 'cannot_write', refusal };
    }
    return queue.accountId === accountId
      ? { ok: true, isRequest: false, role: null }
      : no('not_found');
  }

  async function readCursor(tx: Tx, queueId: string, deviceId: string): Promise<Cursor | null> {
    // index: chat_cursors_pkey
    const [row] = await tx.execute<Omit<Cursor, 'sendNumber'> & { sendNumber: string }>(
      sql`select status, send_number as "sendNumber", rejoin_package is not null as "isAsking"
          from chat_cursors
          where queue_id = ${queueId}::uuid and device_id = ${deviceId}::uuid`,
      'objects',
    );
    return row === undefined ? null : { ...row, sendNumber: Number(row.sendNumber) };
  }

  /** Why a device has to wait in a held group: another one begins a new period there. Null: it has not to. */
  async function waitsFor(
    tx: Tx,
    { queue, deviceId, now }: { queue: Queue; deviceId: string; now: Date },
  ): Promise<WriteRefusal | null> {
    if (queue.kind !== 'group') {
      return null;
    }
    // index: chat_queues_pkey
    const [held] = await tx.execute<{ since: PgInstant }>(
      sql`select held_since as since from chat_queues
          where id = ${queue.id}::uuid and held_for <> ${deviceId}::uuid
            and held_since > ${at(after(now, -HELD_SECONDS))}`,
      'objects',
    );
    if (held === undefined) {
      return null;
    }
    const left = HELD_SECONDS - (now.getTime() - toDate(held.since).getTime()) / 1000;
    return { ok: false, code: 'later', afterSeconds: Math.ceil(left) };
  }

  /** What a device has missed in a held queue; null when it has missed nothing. */
  function missed(
    queue: Queue,
    cursor: Cursor | null,
    sent: Pick<TextIn, 'period' | 'epoch' | 'lists' | 'sendNumber'>,
  ): WriteRefusal | null {
    if (sent.period !== queue.period) {
      return no('period_over');
    }
    if (cursor?.status !== 'active') {
      return no('device_not_active');
    }
    if (sent.epoch !== queue.epoch) {
      return no('epoch_over');
    }
    if (sent.sendNumber <= cursor.sendNumber) {
      return no('state_old');
    }
    return sent.lists === queue.lists ? null : no('list_changed');
  }

  /** Whether these uploads are there, are this account's and were not used yet. Holds them. */
  async function hasFiles(
    tx: Tx,
    input: { ids: readonly string[]; queueId: string; accountId: string },
  ): Promise<boolean> {
    const { ids, queueId, accountId } = input;
    if (ids.length === 0) {
      return true;
    }
    // index: chat_sealed_files_pkey
    const rows = await tx.execute<{ id: string }>(
      sql`select id from chat_sealed_files
          where id = any(${idArray(ids)}) and account_id = ${accountId}::uuid and state = 'ready'
            and (queue_id is null or queue_id = ${queueId}::uuid)
          order by id for update`,
      'objects',
    );
    return rows.length === new Set(ids).size && rows.length === ids.length;
  }

  /** From here on nobody knows whose upload it was. */
  async function useFiles(
    tx: Tx,
    input: { ids: readonly string[]; queueId: string; message: string | null },
  ): Promise<void> {
    if (input.ids.length > 0) {
      await tx.execute<never>(
        sql`update chat_sealed_files
            set state = 'used', account_id = null, queue_id = ${input.queueId}::uuid,
                message_id = ${input.message}::uuid
            where id = any(${idArray(input.ids)})`,
      );
    }
  }

  const isTextTooLarge = (text: TextIn): boolean =>
    text.envelope.length > PROTECTED_BYTES_MAX.text ||
    // Each file may have a small picture of its own.
    text.files.length > 2 * PROTECTED_LIMITS.filesPerText;

  /** Writes a text into a held queue, after everything that may refuse it. */
  async function writeText(
    tx: Tx,
    input: { queue: Queue; device: ActiveDevice; role: May['role']; text: TextIn; now: Date },
  ): Promise<Stored | WriteRefusal> {
    const { queue, device, role, text, now } = input;
    const cursor = await readCursor(tx, queue.id, device.id);
    const refused = missed(queue, cursor, text);
    if (refused !== null) {
      return refused;
    }
    const holdsUp = (due: ChangeDue): boolean =>
      due === 'all' || (due === 'led' && (role === 'owner' || role === 'admin'));
    // What was due may be so no more: a device that could be brought in then cannot be now.
    if (holdsUp(queue.changeDue) && holdsUp(await settleChangeDue(tx, queue.id))) {
      return no('members_changed');
    }
    const files = { ids: text.files, queueId: queue.id, message: text.message };
    if (!(await hasFiles(tx, { ...files, accountId: device.accountId }))) {
      return no('file_missing');
    }
    const place = queue.head + 1;
    await tx.execute<never>(
      sql`insert into chat_envelopes
            (queue_id, place, period, epoch, kind, message_id, remove_hash, bytes, created_at)
          values (${queue.id}::uuid, ${place}, ${queue.period}, ${queue.epoch}, 'text',
                  ${text.message}::uuid, ${bytesParam(bytesOfHex(text.removeHash))},
                  ${bytesParam(text.envelope)}, ${at(now)})`,
    );
    await useFiles(tx, files);
    // index: chat_queues_pkey, chat_cursors_pkey
    await tx.execute<never>(
      sql`update chat_queues set head_place = ${place}, last_text = ${place}
          where id = ${queue.id}::uuid`,
    );
    await tx.execute<never>(
      sql`update chat_cursors set send_number = ${text.sendNumber}
          where queue_id = ${queue.id}::uuid and device_id = ${device.id}::uuid`,
    );
    return { ok: true, place, createdAt: now };
  }

  async function storeText(
    tx: Tx,
    input: { queueId: string; device: ActiveDevice; text: TextIn; now: Date },
  ): Promise<Stored | WriteRefusal> {
    const { queueId, device, text, now } = input;
    if (isTextTooLarge(text)) {
      return no('too_large');
    }
    const before = await findText(tx, queueId, device.id, text.message);
    if (before !== null) {
      return before;
    }
    if (messageIdProblem(text.message, now) !== null) {
      return no('id_out_of_window');
    }
    const seen = await readQueue(tx, queueId);
    if (seen === null) {
      return no('not_found');
    }
    if (!(await isOpen(tx, 'protected_send_open'))) {
      return no('protected_paused');
    }
    const may = await mayWrite(tx, {
      queue: seen,
      accountId: device.accountId,
      isText: true,
      now,
    });
    const queue = await holdQueue(tx, queueId);
    // The same text, sent twice at once: the second one waited for the first.
    const twin = await findText(tx, queueId, device.id, text.message);
    if (twin !== null) {
      return twin;
    }
    if (!may.ok) {
      return may;
    }
    if (queue === null) {
      return no('not_found');
    }
    const wait = await waitsFor(tx, { queue, deviceId: device.id, now });
    if (wait !== null) {
      return wait;
    }
    const stored = await writeText(tx, { queue, device, role: may.role, text, now });
    if (stored.ok) {
      await emitQueue(tx, host, queue, { place: stored.place, isText: true });
      if (!may.isRequest) {
        const { id, kind } = queue;
        if (text.isQuiet !== true) {
          await host.wake(tx, { queueId: id, kind, place: stored.place, from: device.accountId });
        }
      }
    }
    return stored;
  }

  /** Holds the devices that are to come in, so that none is taken off its list meanwhile. */
  async function holdDevices(tx: Tx, invitation: InvitationIn | null): Promise<void> {
    if (invitation !== null) {
      // index: chat_devices_pkey
      await tx.execute<never>(
        sql`select 1 from chat_devices
            where id = any(${idArray(invitation.devices.map(({ device }) => device))})
            order by id for share`,
      );
    }
  }

  const isInvitationTooLarge = (invitation: InvitationIn | null, most: number): boolean =>
    invitation !== null &&
    (invitation.welcome.length > PROTECTED_BYTES_MAX.welcome ||
      invitation.roster.length > PROTECTED_BYTES_MAX.roster ||
      invitation.devices.length === 0 ||
      invitation.devices.length > most ||
      invitation.tree.length === 0 ||
      invitation.devices.some(
        ({ secrets }) => secrets.length > PROTECTED_BYTES_MAX.welcomeSecrets,
      ));

  /**
   * Whether these devices are those that may come and go: in come devices that belong into the group,
   * out go those that do not. One that is inside and asks for it goes out and in with one change.
   * `isStart`: nobody is inside before.
   *
   * Who is inside is what the senders of changes said, and a change itself cannot be read here. So in a
   * group a book that was told something wrong can be put right: in comes also one that is inside by the
   * book, and out goes also one that is not, unless it belongs there and stays out.
   */
  async function isFitting(
    tx: Tx,
    input: {
      queueId: string;
      device: ActiveDevice;
      added: readonly DeviceRef[];
      removed: readonly DeviceRef[];
      isStart: boolean;
      isGroup: boolean;
    },
  ): Promise<'no' | 'moves' | 'takes_again' | 'moves_nobody'> {
    const { queueId, device, added, removed, isStart, isGroup } = input;
    const [comers, goers] = [added, removed].map(
      (refs) => new Set(refs.map((each) => each.device)),
    ) as [Set<string>, Set<string>];
    if (
      comers.size !== added.length ||
      goers.size !== removed.length ||
      comers.has(device.id) ||
      goers.has(device.id)
    ) {
      return 'no';
    }
    const places = await readPlaces(tx, queueId, [...new Set([...comers, ...goers, device.id])]);
    const isGood =
      places.get(device.id)?.isWanted === true &&
      added.every(({ account, device: id }) => {
        const place = places.get(id);
        return (
          place?.isWanted === true &&
          place.accountId === account &&
          (isStart ||
            !place.isInside ||
            (place.asksAgain && goers.has(id)) ||
            (isGroup && !goers.has(id)))
        );
      }) &&
      removed.every(({ device: id }) => {
        const place = places.get(id);
        return place?.isInside === true
          ? !place.isWanted || (place.asksAgain && comers.has(id))
          : isGroup && (place?.isWanted !== true || comers.has(id));
      });
    if (!isGood) {
      return 'no';
    }
    const isInside = (id: string): boolean => places.get(id)?.isInside === true;
    const asks = (id: string): boolean => places.get(id)?.asksAgain === true;
    if (!isStart && [...comers].some((id) => isInside(id) && asks(id))) {
      return 'takes_again';
    }
    return [...comers].some((id) => !isInside(id)) || [...goers].some(isInside)
      ? 'moves'
      : 'moves_nobody';
  }

  /** Null for one that cannot be read. */
  function readPeopleIn(roster: Uint8Array): readonly RosterPerson[] | null {
    try {
      return host.checks.readRoster(roster).people;
    } catch {
      return null;
    }
  }

  /** How many devices a held group has by the book. */
  async function countInside(tx: Tx, queueId: string): Promise<number> {
    // index: chat_cursors_pkey
    const [row] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from chat_cursors
          where queue_id = ${queueId}::uuid and status = 'active'`,
      'objects',
    );
    return row?.n ?? 0;
  }

  /**
   * Whether a change brings more devices into a group than there are places. One place stays free for
   * everybody who can still come: a second or later device of somebody takes none of those.
   */
  async function isOverfull(
    tx: Tx,
    {
      queueId,
      added,
      removed,
    }: { queueId: string } & Record<'added' | 'removed', readonly DeviceRef[]>,
  ): Promise<boolean> {
    const { groupDevices, groupPeople } = PROTECTED_LIMITS;
    if (added.length === 0) {
      return false;
    }
    const inside = await countInside(tx, queueId);
    if (inside + added.length + groupPeople <= groupDevices) {
      return false;
    }
    const places = await readPlaces(
      tx,
      queueId,
      [...added, ...removed].map(({ device }) => device),
    );
    const isInside = ({ device }: DeviceRef): boolean => places.get(device)?.isInside === true;
    const back = new Set(added.map(({ device }) => device));
    // One that comes back with the change that takes it out keeps its place.
    const goers = removed.filter((each) => isInside(each) && !back.has(each.device));
    // index: chat_cursors_pkey, chat_devices_pkey
    const people = await tx.execute<{ account: string }>(
      sql`select distinct d.account_id as account
          from chat_cursors k join chat_devices d on d.id = k.device_id
          where k.queue_id = ${queueId}::uuid and k.status = 'active'
            and k.device_id <> all(${idArray(goers.map(({ device }) => device))})`,
      'objects',
    );
    return takesTooMany({
      stays: inside - goers.length,
      people: new Set(people.map(({ account }) => account)),
      comers: added.filter((each) => !isInside(each)),
    });
  }

  /**
   * Whether the pieces of a tree are here, and are not too much together. Holds them. In a chat of few
   * no piece stands twice; the tree of a large group may have two parts that are the same.
   */
  async function refusedTree(
    tx: Tx,
    { kind }: Pick<Queue, 'kind'>,
    invitation: InvitationIn | null,
    now: Date,
  ): Promise<WriteRefusal | null> {
    if (invitation === null) {
      return null;
    }
    const { tree } = invitation;
    if (kind !== 'group' && new Set(tree).size !== tree.length) {
      return no('too_large');
    }
    const { missing, bytes } = await holdPieces(tx, tree, now);
    if (missing.length > 0) {
      return { ok: false, code: 'tree_missing', missing };
    }
    return bytes > treeBytesMax(kind) ? no('too_large') : null;
  }

  /** Counts a change that only renews keys. False when there were enough. */
  async function countRenewal(tx: Tx, queueId: string, now: Date): Promise<boolean> {
    const day = sql`${now.toISOString().slice(0, 10)}::date`;
    const isFirst = sql`renewals_first < ${PROTECTED_LIMITS.renewOnEntering}`;
    const today = sql`case when renewals_on = ${day} then renewals else 0 end`;
    // index: chat_queues_pkey
    const counted = await tx.execute<never>(
      sql`update chat_queues
          set renewals_first = renewals_first + case when ${isFirst} then 1 else 0 end,
              renewals = case when ${isFirst} then renewals else ${today} + 1 end,
              renewals_on = case when ${isFirst} then renewals_on else ${day} end
          where id = ${queueId}::uuid and (${isFirst} or ${today} < ${PROTECTED_LIMITS.renewalsPerDay})`,
    );
    return counted.rowCount === 1;
  }

  /** Counts another change that moves no device. False when there were enough in this hour. */
  async function countChange(tx: Tx, queueId: string, now: Date): Promise<boolean> {
    const start = new Date(now);
    start.setUTCMinutes(0, 0, 0);
    const hour = at(start);
    const before = sql`case when changes_hour = ${hour} then changes else 0 end`;
    // index: chat_queues_pkey
    const counted = await tx.execute<never>(
      sql`update chat_queues set changes = ${before} + 1, changes_hour = ${hour}
          where id = ${queueId}::uuid and ${before} < ${PROTECTED_LIMITS.changesPerHour}`,
    );
    return counted.rowCount === 1;
  }

  /** Counts a change of a group for the person who sent it. False when there were enough. */
  async function countForOne(
    tx: Tx,
    given: { queueId: string; account: string; isRenewal: boolean; now: Date },
  ): Promise<boolean> {
    const { queueId, account, isRenewal, now } = given;
    const since = new Date(now);
    since.setUTCMinutes(0, 0, 0);
    if (isRenewal) since.setUTCHours(0);
    const [count, from, most] = isRenewal
      ? [sql.raw('renewals'), sql.raw('renewals_since'), SHARE_OF_ONE.renewals]
      : [sql.raw('changes'), sql.raw('changes_since'), SHARE_OF_ONE.changes];
    const start = at(since);
    // index: chat_people_pkey
    const counted = await tx.execute<never>(
      sql`insert into chat_people as mine (queue_id, account_id, ${count}, ${from})
          values (${queueId}::uuid, ${account}::uuid, 1, ${start})
          on conflict (queue_id, account_id) do update
            set ${count} = case when mine.${from} = ${start} then mine.${count} + 1 else 1 end,
                ${from} = ${start}
            where mine.${from} is distinct from ${start} or mine.${count} < ${most}`,
    );
    return counted.rowCount === 1;
  }

  /** Lets devices in at a place, and leaves there what they need to follow. */
  async function letIn(
    tx: Tx,
    input: {
      queueId: string;
      place: number;
      invitation: InvitationIn | null;
      /** The device that begins the group. It needs no invitation. */
      starter: string | null;
      now: Date;
    },
  ): Promise<void> {
    const { queueId, place, invitation, starter, now } = input;
    const q = sql`${queueId}::uuid`;
    const added = invitation?.devices ?? [];
    const comers = [...(starter === null ? [] : [starter]), ...added.map(({ device }) => device)];
    // Who was there before may still fetch what came until now. Its numbers begin again with its keys.
    // index: chat_cursors_pkey
    await tx.execute<never>(
      sql`insert into chat_cursors (queue_id, device_id, status, fetched_place, came_place)
          select ${q}, id, 'active', ${place}, ${place} from unnest(${idArray(comers)}) comer (id)
          on conflict (queue_id, device_id) do update
            set status = 'active', send_number = 0, rejoin_package = null`,
    );
    if (invitation === null) {
      return;
    }
    const tree = sql.param(invitation.tree.map((hash) => bytesOfHex(hash)));
    await tx.execute<never>(
      sql`insert into chat_invitations (queue_id, place, welcome, roster, tree, created_at)
          values (${q}, ${place}, ${bytesParam(invitation.welcome)},
                  ${bytesParam(invitation.roster)}, ${tree}::bytea[], ${at(now)})`,
    );
    // An older invitation is of no use to a device that is brought in once more.
    // index: chat_welcomes_device
    await tx.execute<never>(
      sql`delete from chat_welcomes
          where queue_id = ${q} and device_id = any(${idArray(added.map(({ device }) => device))})`,
    );
    const secrets = sql.param(added.map((each) => Buffer.from(each.secrets)));
    await tx.execute<never>(
      sql`insert into chat_welcomes (queue_id, place, device_id, secrets)
          select ${q}, ${place}, own.device_id, own.secrets
          from unnest(${idArray(added.map(({ device }) => device))}, ${secrets}::bytea[])
            own (device_id, secrets)`,
    );
    await dropTakenInvitations(tx, queueId);
  }

  /** A change of a group that is there. The first of two for one epoch counts. */
  async function storeChange(
    tx: Tx,
    input: { queueId: string; device: ActiveDevice; change: ChangeIn; now: Date },
  ): Promise<Stored | WriteRefusal> {
    const { queueId, device, change, now } = input;
    const { invitation, removed } = change;
    if (
      change.change.length > PROTECTED_BYTES_MAX.change ||
      (change.roster !== null && change.roster.length > PROTECTED_BYTES_MAX.roster) ||
      isInvitationTooLarge(invitation, PROTECTED_LIMITS.addPerChange)
    ) {
      return no('too_large');
    }
    await holdDevices(tx, invitation);
    const seen = await readQueue(tx, queueId);
    if (seen === null) {
      return no('not_found');
    }
    if (!(await isOpen(tx, 'protected_changes_open'))) {
      return no('protected_paused');
    }
    const { accountId } = device;
    const may = await mayWrite(tx, { queue: seen, accountId, isText: false, isChange: true, now });
    if (!may.ok) {
      return may;
    }
    const queue = await holdQueue(tx, queueId);
    if (queue === null) {
      return no('not_found');
    }
    const wait = await waitsFor(tx, { queue, deviceId: device.id, now });
    if (wait !== null) {
      return wait;
    }
    const late = missed(queue, await readCursor(tx, queueId, device.id), change);
    if (late !== null) {
      return late;
    }
    const added = invitation?.devices ?? [];
    const isGroup = queue.kind === 'group';
    const given = { queueId, device, added, removed };
    const fits = await isFitting(tx, { ...given, isStart: false, isGroup });
    if (fits === 'no') {
      return no('members_changed');
    }
    if (isGroup && (await isOverfull(tx, given))) {
      return no('too_large');
    }
    // None: nobody comes and no role changes. A member's device may so take out a phone of somebody who left.
    const roster = isGroup ? (invitation?.roster ?? change.roster) : null;
    const by = { queue, account: accountId, sender: may.role, added, removed, now };
    const said = roster === null ? null : readPeopleIn(roster);
    const people = await bookAfter(tx, { ...by, isStart: false, people: said });
    if (roster !== null && people === null) {
      return no('members_changed');
    }
    const lacking = await refusedTree(tx, queue, invitation, now);
    if (lacking !== null) {
      return lacking;
    }
    // What brings somebody in or takes somebody out is not counted, for whoever is in or out by then is so
    // once. A device that is taken in again can ask for it as often as it likes.
    const again = { queueId, account: accountId, isRenewal: false, now };
    if (isGroup && fits === 'takes_again' && !(await countForOne(tx, again))) {
      return no('too_many_changes');
    }
    if (fits === 'moves_nobody') {
      const isRepair = added.length > 0 || removed.length > 0;
      const isRenewal = change.isRenewal && !isRepair;
      const one = { queueId, account: accountId, isRenewal, now };
      if (isGroup && !(await countForOne(tx, one))) {
        return no(isRenewal ? 'later' : 'too_many_changes');
      }
      if (isRenewal && !(await countRenewal(tx, queueId, now))) {
        return no('later');
      }
      // One that puts the book right costs its sender alone, for the others have to be able to do it too. So
      // does one of roles: nobody in the group may use up what it takes to take a role away.
      const isOfRoles = roster !== null && may.role !== 'member';
      const isOfOne = isGroup && (isRepair || isOfRoles);
      if (!isRenewal && !isOfOne && !(await countChange(tx, queueId, now))) {
        return no('too_many_changes');
      }
    }
    const place = queue.head + 1;
    const q = sql`${queueId}::uuid`;
    await tx.execute<never>(
      sql`insert into chat_envelopes (queue_id, place, period, epoch, kind, bytes, sender_id, created_at)
          values (${q}, ${place}, ${queue.period}, ${queue.epoch}, 'change',
                  ${bytesParam(change.change)}, ${isGroup ? device.id : null}::uuid, ${at(now)})`,
    );
    // index: chat_queues_pkey, chat_cursors_pkey, chat_welcomes_device
    await tx.execute<never>(
      sql`update chat_queues set epoch = epoch + 1, head_place = ${place} where id = ${q}`,
    );
    await tx.execute<never>(
      sql`update chat_cursors set send_number = ${change.sendNumber}
          where queue_id = ${q} and device_id = ${device.id}::uuid`,
    );
    const comers = new Set(added.map((each) => each.device));
    const gone = removed.map((each) => each.device).filter((id) => !comers.has(id));
    if (gone.length > 0) {
      await tx.execute<never>(
        sql`delete from chat_cursors where queue_id = ${q} and device_id = any(${idArray(gone)})`,
      );
      await tx.execute<never>(
        sql`delete from chat_welcomes where queue_id = ${q} and device_id = any(${idArray(gone)})`,
      );
      await dropTakenInvitations(tx, queueId);
    }
    if (invitation !== null) {
      await letIn(tx, { queueId, place, invitation, starter: null, now });
    }
    if (people !== null) {
      await keepRoster(tx, queueId, people);
    }
    if (added.length + removed.length > 0) {
      const who = [...added, ...removed].map(({ account }) => account);
      await notePeopleMoved(tx, [queueId], [...new Set(who)]);
    }
    await settleChangeDue(tx, queueId);
    await emitQueue(tx, host, queue, { place, isText: false });
    return { ok: true, place, createdAt: now };
  }

  /**
   * Begins a group in a held queue: a place without bytes, everybody outside who is not brought in, and
   * the first text if there is one.
   */
  async function writeStart(
    tx: Tx,
    input: {
      queue: Queue;
      device: ActiveDevice;
      role: May['role'];
      start: StartIn;
      person: string | null;
      now: Date;
    },
  ): Promise<{ ok: true; head: number } | WriteRefusal> {
    const { queue, device, role, start, person, now } = input;
    const { invitation, text } = start;
    const queueId = queue.id;
    const added = invitation?.devices ?? [];
    const given = { queueId, device, added, removed: [] };
    // A chat with somebody who could not read it is none.
    if (
      (person !== null && !added.some(({ account }) => account === person)) ||
      (await isFitting(tx, { ...given, isStart: true, isGroup: queue.kind === 'group' })) === 'no'
    ) {
      return no('members_changed');
    }
    const isGroup = queue.kind === 'group';
    const roster = isGroup ? (invitation?.roster ?? start.roster) : null;
    const by = { queue, account: device.accountId, sender: role, added, removed: [], now };
    const said = roster === null ? null : readPeopleIn(roster);
    const people = isGroup ? await bookAfter(tx, { ...by, isStart: true, people: said }) : null;
    // A period says who is in it, also when a device begins it alone.
    if (isGroup && people === null) {
      return no('members_changed');
    }
    const lacking = await refusedTree(tx, queue, invitation, now);
    if (lacking !== null) {
      return lacking;
    }
    const place = queue.head + 1;
    const q = sql`${queueId}::uuid`;
    await tx.execute<never>(
      sql`insert into chat_envelopes (queue_id, place, period, epoch, kind, sender_id, created_at)
          values (${q}, ${place}, ${start.period}, ${start.epoch}, 'start',
                  ${isGroup ? device.id : null}::uuid, ${at(now)})`,
    );
    // The tree of a group is new with it, and changes are large until its first devices have renewed.
    // Only the owner begins one. A chat of two has a small tree and gets no new count, for either of
    // them could begin periods for the sake of it.
    // index: chat_queues_pkey, chat_cursors_pkey, chat_invitations_pkey
    await tx.execute<never>(
      sql`update chat_queues
          set period = ${start.period}, next_period = null, epoch = ${start.epoch}, head_place = ${place},
              renewals_first = case when kind = 'group' then 0 else renewals_first end, held_for = null
          where id = ${q}`,
    );
    // What waited for the old group is of no use. Who belongs into the chat may still fetch from it.
    await tx.execute<never>(sql`delete from chat_invitations where queue_id = ${q}`);
    await tx.execute<never>(
      sql`delete from chat_cursors k using chat_queues q
          where k.queue_id = ${q} and q.id = k.queue_id
            and not exists (select 1 from chat_devices d
                            join ${peopleOf(sql`q`)} p on p.account_id = d.account_id
                            where d.id = k.device_id and d.status = 'active')`,
    );
    await tx.execute<never>(
      sql`update chat_cursors set status = 'out', rejoin_package = null where queue_id = ${q}`,
    );
    await letIn(tx, { queueId, place, invitation, starter: device.id, now });
    if (people !== null) {
      await keepRoster(tx, queueId, people);
    }
    await notePeopleMoved(tx, [queueId], null);
    await settleChangeDue(tx, queueId);
    if (text === null) {
      return { ok: true, head: place };
    }
    // Nobody could know the number before: the text goes with the lists the start was made from.
    const fresh = await settled(tx, queueId);
    const own = { ...text, lists: fresh.lists };
    const stored = await writeText(tx, { queue: fresh, device, role, text: own, now });
    return stored.ok ? { ok: true, head: stored.place } : stored;
  }

  /** A new group has the epoch 0, and 1 once it has brought others in. */
  const hasFirstEpoch = ({ epoch, invitation }: StartIn): boolean =>
    epoch === (invitation === null ? 0 : 1);

  const isStartTooLarge = ({ invitation, roster, text }: StartIn): boolean =>
    (roster !== null && roster.length > PROTECTED_BYTES_MAX.roster) ||
    // The device that begins it is one of them.
    isInvitationTooLarge(invitation, PROTECTED_LIMITS.groupDevices - 1) ||
    (text !== null && isTextTooLarge(text));

  /** After a restore the devices may be some periods ahead of what the server has. */
  const isNextPeriod = ({ nextPeriod }: Queue, { period }: StartIn): boolean =>
    period >= nextPeriod && period < nextPeriod + PERIODS_AHEAD;

  /** The device that begins it is in already. */
  const isStartOverfull = ({ invitation }: StartIn, accountId: string): boolean =>
    invitation !== null &&
    takesTooMany({ stays: 1, people: new Set([accountId]), comers: invitation.devices });

  /**
   * A new group for a chat whose old one nobody can follow any more; in a group somebody who leads it begins it.
   * The first of two for one period counts.
   */
  async function startPeriod(
    tx: Tx,
    input: { queueId: string; device: ActiveDevice; start: StartIn; now: Date },
  ): Promise<{ ok: true; queue: Queue } | WriteRefusal> {
    const { queueId, device, start, now } = input;
    const { accountId } = device;
    if (isStartTooLarge(start)) {
      return no('too_large');
    }
    if (start.text !== null && messageIdProblem(start.text.message, now) !== null) {
      return no('id_out_of_window');
    }
    await holdDevices(tx, start.invitation);
    const seen = await readQueue(tx, queueId);
    if (seen === null) {
      return no('not_found');
    }
    if (!(await isOpen(tx, 'protected_start_open'))) {
      return no('protected_paused');
    }
    const may = await mayWrite(tx, {
      queue: seen,
      accountId,
      isText: start.text !== null,
      now,
    });
    if (!may.ok) {
      return may;
    }
    if (may.role === 'member') {
      return no('members_changed');
    }
    const queue = await holdQueue(tx, queueId);
    if (queue === null) {
      return no('not_found');
    }
    const wait = await waitsFor(tx, { queue, deviceId: device.id, now });
    if (wait !== null) {
      return wait;
    }
    if (!isNextPeriod(queue, start)) {
      return no('period_over');
    }
    if (start.previousPlace !== queue.head || !hasFirstEpoch(start)) {
      return no('epoch_over');
    }
    // A period puts everybody out whom it does not bring in, so nobody begins one after the other.
    const one = { queueId, account: accountId, isRenewal: false, now };
    if (queue.kind === 'group' && isStartOverfull(start, accountId)) {
      return no('too_large');
    }
    if (queue.kind === 'group' && !(await countForOne(tx, one))) {
      return no('too_many_changes');
    }
    const person = queue.kind === 'dm' ? await otherIn(tx, queueId, accountId) : null;
    const begun = await writeStart(tx, { queue, device, role: may.role, start, person, now });
    if (!begun.ok) {
      throw new ChatRefusedError(begun);
    }
    // Whoever begins anew has read up to here, so nothing of before is kept for this device.
    await noteFetched(tx, {
      deviceId: device.id,
      queues: [{ chat: queueId, place: start.previousPlace }],
    });
    await emitQueue(tx, host, queue, { place: begun.head, isText: start.text !== null });
    if (start.text !== null && !may.isRequest) {
      const { id, kind } = queue;
      await host.wake(tx, { queueId: id, kind, place: begun.head, from: accountId });
    }
    return { ok: true, queue: await settled(tx, queueId) };
  }

  /**
   * Keeps a group still for a device that began a period too late: a text or a change came in between, and a
   * group in which much is written would never let it. For two minutes the others get `later`, and their
   * texts wait with them; once in ten minutes at most. Whoever asks for it has to lead the group, and that
   * has to be all that was wrong with the start. Call it after `startPeriod` said `epoch_over`, in a
   * transaction of its own where the first one is taken back.
   */
  async function holdForStart(
    tx: Tx,
    input: { queueId: string; device: ActiveDevice; start: StartIn; now: Date },
  ): Promise<boolean> {
    const { queueId, device, start, now } = input;
    const { accountId } = device;
    const seen = await readQueue(tx, queueId);
    if (seen?.kind !== 'group' || !(await isOpen(tx, 'protected_start_open'))) {
      return false;
    }
    const may = await mayWrite(tx, { queue: seen, accountId, isText: false, now });
    if (!may.ok || may.role === 'member') {
      return false;
    }
    const queue = await holdQueue(tx, queueId);
    if (
      queue === null ||
      start.previousPlace === null ||
      start.previousPlace >= queue.head ||
      !isNextPeriod(queue, start) ||
      !hasFirstEpoch(start) ||
      isStartTooLarge(start) ||
      isStartOverfull(start, accountId)
    ) {
      return false;
    }
    // index: chat_queues_pkey
    const held = await tx.execute<never>(
      sql`update chat_queues set held_for = ${device.id}::uuid, held_since = ${at(now)}
          where id = ${queueId}::uuid
            and (held_since is null or held_since <= ${at(after(now, -HELD_AGAIN_SECONDS))})`,
    );
    return held.rowCount === 1;
  }

  async function otherIn(tx: Tx, queueId: string, accountId: string): Promise<string | null> {
    const [row] = await tx.execute<{ id: string }>(
      sql`select p.account_id as id from chat_queues q cross join lateral ${peopleOf(sql`q`)} p
          where q.id = ${queueId}::uuid and p.account_id <> ${accountId}::uuid`,
      'objects',
    );
    return row?.id ?? null;
  }

  async function settled(tx: Tx, queueId: string): Promise<Queue> {
    const queue = await readQueue(tx, queueId);
    if (queue === null) {
      throw new Error('A chat that was written to is gone.');
    }
    return queue;
  }

  /**
   * A new chat with its first group, and with the first text if there is one: all of it, or nothing.
   * `exists`: somebody, or another own device, was first; the answer names the chat that is there.
   * It throws `ChatRefusedError` when something was written already, and `ChatRaceError` when another
   * one was made in the same moment.
   */
  async function startChat(
    tx: Tx,
    input: { chat: Uuid; of: ChatOf; device: ActiveDevice; start: StartIn; now: Date },
  ): Promise<
    { ok: true; queue: Queue } | { ok: false; code: 'exists'; queue: Queue } | WriteRefusal
  > {
    const { chat, of, device, start, now } = input;
    const { accountId } = device;
    if (isStartTooLarge(start) || (of.kind === 'group' && isStartOverfull(start, accountId))) {
      return no('too_large');
    }
    const again = await readQueue(tx, chat);
    if (again !== null) {
      // The same start, whose answer was lost. A chat of somebody else is not named.
      const cursor = await readCursor(tx, chat, device.id);
      return cursor === null ? no('not_found') : { ok: true, queue: again };
    }
    if (start.text !== null && messageIdProblem(start.text.message, now) !== null) {
      return no('id_out_of_window');
    }
    if (!(await isOpen(tx, 'protected_start_open'))) {
      return no('protected_paused');
    }
    if (start.period !== 1 || start.previousPlace !== null) {
      return no('period_over');
    }
    if (!hasFirstEpoch(start)) {
      return no('epoch_over');
    }
    await holdDevices(tx, start.invitation);
    const waiting = of.kind === 'dm' ? await holdDeclined(tx, accountId, of.person) : null;
    if (waiting !== null && of.kind === 'dm') {
      return of.mode === 'not_allowed'
        ? no('awaiting_reply')
        : { ok: false, code: 'exists', queue: await settled(tx, waiting) };
    }
    const behind = await holdSubject(tx, { of, accountId, chat, now });
    if (!behind.ok) {
      return behind;
    }
    const { conversationId, roomId, plan } = behind;
    // index: chat_queues_conversation, chat_queues_room, chat_queues_account
    const [there] = await tx.execute<{ id: string }>(
      sql`select id from chat_queues
          where conversation_id = ${conversationId}::uuid or room_id = ${roomId}::uuid
             or (${of.kind === 'own'}::boolean and account_id = ${accountId}::uuid)
          for update`,
      'objects',
    );
    if (there !== undefined) {
      if (plan === null || plan.stateChange === null) {
        return { ok: false, code: 'exists', queue: await settled(tx, there.id) };
      }
      // Whoever declined a request begins a chat after all: a new one.
      await tx.execute<never>(sql`delete from chat_queues where id = ${there.id}::uuid`);
    } else if (of.kind === 'dm' && plan?.created === false && plan.resulting === 'request') {
      // There was a conversation without a chat: a request in it counts like one to somebody new.
      await of.mayStart();
    }
    // index: chat_queues_pkey
    const made = await tx.execute<never>(
      sql`insert into chat_queues (id, kind, conversation_id, room_id, account_id, created_at)
          values (${chat}::uuid, ${of.kind}, ${conversationId}::uuid, ${roomId}::uuid,
                  ${of.kind === 'own' ? accountId : null}::uuid, ${at(now)})
          on conflict do nothing`,
    );
    const queue = made.rowCount === 1 ? await holdQueue(tx, chat) : null;
    if (queue === null) {
      throw new ChatRaceError();
    }
    if (plan?.stateChange != null) {
      const { status, requestedBy } = plan.stateChange;
      // index: conversations_pkey
      await tx.execute<never>(
        sql`update conversations
            set status = ${status}, declined_at = null, requested_by = ${requestedBy}::uuid
            where id = ${conversationId}::uuid`,
      );
    }
    const person = of.kind === 'dm' ? of.person : null;
    // Only its owner begins a group.
    const role = of.kind === 'group' ? 'owner' : null;
    const begun = await writeStart(tx, { queue, device, role, start, person, now });
    if (!begun.ok) {
      throw new ChatRefusedError(begun);
    }
    await emitQueue(tx, host, queue, { place: begun.head, isText: start.text !== null });
    if (of.kind === 'dm' && conversationId !== null) {
      if (plan?.resulting === 'request') {
        if (await isNamed(tx, host, queue.id, of.person)) {
          await host.store.emit(tx, { t: 'request', u: of.person, c: conversationId });
        }
      } else {
        const notice = { event: 'chat_started', conversationId, userId: of.person } as const;
        await host.store.notify(notice, { tx });
      }
    } else if (start.text !== null) {
      await host.wake(tx, { queueId: chat, kind: of.kind, place: begun.head, from: accountId });
    }
    return { ok: true, queue: await settled(tx, chat) };
  }

  /**
   * The chat this person asked for and the other one declined, with its conversation held. It is answered
   * like one that still waits, for as long as that would be there.
   */
  async function holdDeclined(tx: Tx, accountId: string, person: string): Promise<string | null> {
    // index: conversations_pair_key, chat_queues_conversation
    const [row] = await tx.execute<{ id: string }>(
      sql`select q.id from conversations c join chat_queues q on q.conversation_id = c.id
          where c.user_a = least(${accountId}::uuid, ${person}::uuid)
            and c.user_b = greatest(${accountId}::uuid, ${person}::uuid)
            and c.status = 'declined' and c.requested_by = ${accountId}::uuid
          for no key update of c`,
      'objects',
    );
    return row?.id ?? null;
  }

  /** Whether this person may write into a chat now: for what they may ask about the others in it. */
  async function mayWriteInto(
    tx: Tx,
    input: { queueId: string; accountId: string; now: Date },
  ): Promise<{ ok: true } | WriteRefusal> {
    const { queueId, accountId, now } = input;
    const queue = await readQueue(tx, queueId);
    if (queue === null) {
      return no('not_found');
    }
    const may = await mayWrite(tx, { queue, accountId, isText: false, now });
    return may.ok ? { ok: true } : may;
  }

  /** Holds what a new chat is about, and looks whether this person may begin it. */
  async function holdSubject(
    tx: Tx,
    input: { of: ChatOf; accountId: string; chat: string; now: Date },
  ): Promise<Behind | WriteRefusal> {
    const { of, accountId, chat, now } = input;
    if (of.kind === 'own') {
      return { ok: true, conversationId: null, roomId: null, plan: null };
    }
    if (of.kind === 'dm') {
      const { person, mode, inTurn, mayStart } = of;
      const planned = await planStart(tx, {
        viewerId: accountId,
        recipientId: person,
        messageId: chat,
        mode,
        now,
        inTurn,
        mayStart,
      });
      return planned.ok
        ? { ok: true, conversationId: planned.conversationId, roomId: null, plan: planned.plan }
        : no(planned.code);
    }
    // index: rooms_pkey
    await tx.execute<never>(
      sql`select 1 from rooms where id = ${of.room}::uuid and kind = 'group' for no key update`,
    );
    const facts = await readWriteFacts(tx, { roomId: of.room, userId: accountId, now });
    if (facts?.kind !== 'group' || facts.state === 'hidden') {
      return no('not_found');
    }
    if (facts.role !== 'owner') {
      return no('members_changed');
    }
    const refusal = refusalOf(
      { ...facts, sendsOpen: await isOpen(tx, 'protected_groups_open') },
      { record: null, movedTo: null },
    );
    return refusal === null
      ? { ok: true, conversationId: null, roomId: of.room, plan: null }
      : { ok: false, code: 'cannot_write', refusal };
  }

  /**
   * A device that cannot follow any more asks to be taken in again, with a package it signed. Whoever
   * makes the next change does it.
   */
  async function askAgain(
    tx: Tx,
    input: { queueId: string; device: ActiveDevice; package: Uint8Array; now: Date },
  ): Promise<{ ok: true } | { ok: false; code: PackageRefusal } | WriteRefusal> {
    const { queueId, device, package: bytes, now } = input;
    const { id, accountId: account, signatureKey } = device;
    const owner = { account, device: id, signatureKey };
    const checked = checkedPackage(host.checks, owner, bytes, now);
    if (!checked.ok) {
      return checked;
    }
    if (bytes.length > PROTECTED_BYTES_MAX.package) {
      return { ok: false, code: 'package_invalid' };
    }
    // Between two people only who may write there may stir the other one's devices.
    const seen = await readQueue(tx, queueId);
    if (seen?.kind === 'dm') {
      const may = await mayWrite(tx, { queue: seen, accountId: account, isText: false, now });
      if (!may.ok) {
        return may;
      }
      // Nobody can take a device in before the request is answered.
      if (may.isRequest) {
        return no('awaiting_reply');
      }
    }
    const queue = await holdQueue(tx, queueId);
    const isAsking = (await readCursor(tx, queueId, id))?.isAsking === true;
    // index: chat_cursors_pkey
    const asked = await tx.execute<never>(
      sql`update chat_cursors k set rejoin_package = ${bytesParam(bytes)}
          from chat_queues q
          where q.id = k.queue_id and k.queue_id = ${queueId}::uuid
            and k.device_id = ${id}::uuid and k.status = 'active'
            and exists (select 1 from ${peopleOf(sql`q`)} p where p.account_id = ${account}::uuid)`,
    );
    if (queue === null || asked.rowCount !== 1) {
      return { ok: false, code: 'device_not_active' };
    }
    // Told once: whoever asks again and again stirs nobody.
    if (!isAsking) {
      await emitQueue(tx, host, queue, { place: queue.head, isText: false });
    }
    return { ok: true };
  }

  return { storeText, storeChange, startPeriod, holdForStart, startChat, mayWriteInto, askAgain };
}

/** What a chat is made of: the other person, a group that is there, or the own devices. */
export type ChatOf =
  | {
      kind: 'dm';
      person: Uuid;
      /** What this person lets the sender start, and the limits of a first contact. */
      mode: StartMode;
      inTurn: () => Promise<void>;
      mayStart: () => Promise<'active' | 'request'>;
    }
  | { kind: 'group'; room: Uuid }
  | { kind: 'own' };

type Behind = {
  ok: true;
  conversationId: Uuid | null;
  roomId: Uuid | null;
  plan: SendPlan | null;
};

/** Takes away the invitations of a chat that every device has taken. Under its lock. */
export async function dropTakenInvitations(tx: Tx, queueId: string): Promise<void> {
  // index: chat_invitations_pkey, chat_welcomes_pkey
  await tx.execute<never>(
    sql`delete from chat_invitations i
        where i.queue_id = ${queueId}::uuid
          and not exists (select 1 from chat_welcomes w
                          where w.queue_id = i.queue_id and w.place = i.place)`,
  );
}

/** Two devices began one chat at once, and the other one was first. Nothing is written: ask again. */
export class ChatRaceError extends Error {
  override readonly name = 'ChatRaceError';

  constructor() {
    super('Another device began this chat.');
  }
}

/** A new chat is refused after something of it was written, so all of it has to go back. */
export class ChatRefusedError extends Error {
  override readonly name = 'ChatRefusedError';
  readonly refusal: WriteRefusal;

  constructor(refusal: WriteRefusal) {
    super(`The chat was refused: ${refusal.code}`);
    this.refusal = refusal;
  }
}
