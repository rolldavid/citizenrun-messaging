import { randomUUID } from 'node:crypto';
import { fakeHash, fakeLogProof } from '../../../protected/testing/fake-core.ts';
import { ProtectedError } from '../../../protected/types.ts';
import type {
  DeviceClass,
  DeviceRef,
  Invitation,
  Opened,
  PreparedChange,
  Uuid,
} from '../../../protected/types.ts';
import type { Db } from '../../store/database.ts';
import { NOW } from '../../store/testing/world.ts';
import { deviceLists, readDeviceList } from '../devices.ts';
import { claimPackages, keyPackages } from '../packages.ts';
import { pairings, readPairing } from '../pairings.ts';
import { readPeople, readQueue } from '../queues.ts';
import {
  noteFetched,
  noteInvitationTaken,
  readEnvelopes,
  readInvitation,
  readQueues,
} from '../read.ts';
import { storePieces, treePieces } from '../trees.ts';
import type { ChangeIn, ChatOf, InvitationIn, StartIn, TextIn } from '../write.ts';
import { messageId, writes } from './chats.ts';
import { readFake } from './fake-checks.ts';
import { SECONDS, deviceOf, firstPhone, host, phone } from './world.ts';
import type { Phone } from './world.ts';

// An application for tests: it calls the core and the rules of the server in the order in which a
// client does, and stands for the routes between them.

const { storePackages } = keyPackages(host);
const { openPairing, approvePairing } = pairings(host);
const { addEntry } = deviceLists(host);

export class App {
  readonly db: Db;
  readonly me: Phone;
  /** The bodies of the texts that were read, by chat, in the order of their places. */
  readonly read = new Map<Uuid, string[]>();
  private readonly joined = new Set<Uuid>();

  private constructor(db: Db, me: Phone) {
    this.db = db;
    this.me = me;
  }

  /** A new account with its first device: list, own group, packages. */
  static async first(db: Db): Promise<App> {
    const app = new App(db, await firstPhone(db));
    await app.start({ kind: 'own' }, [app.account], null);
    await app.fill();
    return app;
  }

  get account(): Uuid {
    return this.me.account;
  }

  private at() {
    return { accountId: this.account, deviceId: this.me.core.device.device };
  }

  async fill(): Promise<void> {
    const made = await this.me.core.packages.make(5, true, SECONDS);
    const packages = made.packages.map((each) => ({
      ...each,
      expiresAt: new Date(each.expiresAt * 1000),
    }));
    const device = await deviceOf(this.db, this.me);
    await this.db.transaction((tx) => storePackages(tx, { device, packages, now: NOW }));
  }

  /** Fetches the list of somebody and hands what is new to the core. */
  async learn(account: Uuid): Promise<DeviceRef[]> {
    const { core } = this.me;
    const { list } = await core.lists.contact(account, SECONDS);
    const all = await readDeviceList(this.db, { accountId: account });
    const known = list === null ? null : { number: list.number, identity: list.identity };
    const stored = await readDeviceList(this.db, { accountId: account, known });
    if (all === null || stored === null) {
      return [];
    }
    const values = all.entries.map((entry, at) => ({
      value: {
        type: 'account' as const,
        identity: all.identity,
        number: at + 1,
        listHash: fakeHash(JSON.stringify(readFake(entry, 'entry'))),
      },
      epoch: at + 1,
    }));
    const state = { epoch: 1, root: fakeHash('root 1') };
    const proof = fakeLogProof({ type: 'account', account }, values, state, SECONDS);
    const { contact } = await core.lists.learn({
      account,
      entries: stored.entries,
      proof,
      handle: null,
      now: SECONDS,
    });
    return (contact.list?.devices ?? [])
      .filter(({ deviceClass }) => deviceClass !== 'recovery')
      .map(({ device }) => ({ account, device }));
  }

  private async invitation(made: Invitation | null): Promise<InvitationIn | null> {
    if (made === null) {
      return null;
    }
    const { welcome, roster, devices, tree } = made;
    const pieces = treePieces(host).namePieces(tree.map(({ bytes }) => bytes)) ?? [];
    await this.db.transaction((tx) =>
      storePieces(tx, {
        pieces: pieces.map((piece) => ({ ...piece, objectKey: null })),
        now: NOW,
      }),
    );
    return { welcome, roster, devices, tree: tree.map(({ hash }) => hash) };
  }

  private async seal(chat: Uuid, body: string): Promise<TextIn> {
    const sealed = await this.me.core.chats.seal({
      chat,
      message: messageId(),
      time: SECONDS,
      replyTo: null,
      content: { t: 'text', body, files: [] },
      files: [],
    });
    const { message, period, epoch, envelope, sendNumber, removeHash } = sealed;
    return { message, period, epoch, envelope, sendNumber, removeHash, files: [], lists: 0 };
  }

  /** Begins a chat with a first text, both in one request. */
  async start(of: ChatOf, people: readonly Uuid[], body: string | null): Promise<Uuid> {
    const { core } = this.me;
    const others: DeviceRef[] = [];
    for (const account of people.filter((one) => one !== this.account)) {
      others.push(...(await this.learn(account)));
    }
    const packages = await this.db.transaction((tx) =>
      claimPackages(tx, { devices: others, now: NOW }),
    );
    const chat = randomUUID();
    const roles = people.map((account) => ({
      account,
      role: of.kind === 'own' ? ('owner' as const) : ('member' as const),
    }));
    const { prepared } = await core.chats.start({
      chat,
      kind: of.kind,
      period: 1,
      roster: roles,
      packages,
      previousPlace: null,
      now: SECONDS,
    });
    const start: StartIn = {
      period: prepared.period,
      epoch: prepared.epoch,
      previousPlace: null,
      invitation: await this.invitation(prepared.invitation),
      roster: prepared.roster,
      text: body === null ? null : await this.seal(chat, body),
    };
    const device = await deviceOf(this.db, this.me);
    const made = await this.db.transaction((tx) =>
      writes.startChat(tx, { chat, of, device, start, now: NOW }),
    );
    if (!made.ok) {
      throw new Error(`The start was refused: ${made.code}`);
    }
    await core.chats.started(chat, prepared.attempt, SECONDS);
    this.joined.add(chat);
    return chat;
  }

  private async changeIn(chat: Uuid, prepared: PreparedChange): Promise<ChangeIn> {
    const { period, epoch, change, removed, sendNumber, isRenewal } = prepared;
    const invitation = await this.invitation(prepared.invitation);
    const lists = (await readQueue(this.db, chat))?.lists ?? 0;
    const { roster } = prepared;
    return { period, epoch, change, removed, sendNumber, isRenewal, invitation, roster, lists };
  }

  /** Learns who is in the chat and makes the change that is needed, if there is one. */
  async settle(chat: Uuid): Promise<void> {
    const { core } = this.me;
    const now = await readPeople(this.db, chat, null);
    const people = now?.people ?? [];
    for (const { account } of people.filter((one) => one.account !== this.account)) {
      await this.learn(account);
    }
    const absent = people.flatMap(({ account, absent: devices }) =>
      devices.map((device) => ({ account, device })),
    );
    await core.chats.absent(chat, absent, SECONDS);
    const { needed } = await core.chats.status(chat, SECONDS);
    if (needed === null) {
      return;
    }
    const add = await this.db.transaction((tx) =>
      claimPackages(tx, { devices: needed.add, now: NOW }),
    );
    const { prepared } = await core.chats.change({
      chat,
      add,
      remove: needed.remove,
      roster: [],
      now: SECONDS,
    });
    const change = await this.changeIn(chat, prepared);
    const device = await deviceOf(this.db, this.me);
    const stored = await this.db.transaction((tx) =>
      writes.storeChange(tx, { queueId: chat, device, change, now: NOW }),
    );
    if (!stored.ok) {
      await core.chats.dropped(chat, prepared.attempt);
      throw new Error(`The change was refused: ${stored.code}`);
    }
    await this.sync();
  }

  /** Sends a text after everything that waits was read and every change that is due was made. */
  async say(chat: Uuid, body: string): Promise<number> {
    await this.sync();
    await this.settle(chat);
    const text = await this.seal(chat, body);
    const lists = (await readQueue(this.db, chat))?.lists ?? 0;
    const device = await deviceOf(this.db, this.me);
    const stored = await this.db.transaction((tx) =>
      writes.storeText(tx, { queueId: chat, device, text: { ...text, lists }, now: NOW }),
    );
    if (!stored.ok) {
      throw new Error(`The text was refused: ${stored.code}`);
    }
    return stored.place;
  }

  async accept(chat: Uuid): Promise<void> {
    const { request } = await this.me.core.chats.status(chat, SECONDS);
    await this.me.core.chats.acceptRequest(chat, request, SECONDS);
  }

  private async join(chat: Uuid, place: number) {
    const invitation = await readInvitation(this.db, { ...this.at(), queueId: chat, place });
    const queue = await readQueue(this.db, chat);
    const people = await readPeople(this.db, chat, null);
    if (invitation === null || queue === null || people === null) {
      throw new Error('There is no invitation.');
    }
    for (const { account } of people.people.filter((one) => one.account !== this.account)) {
      await this.learn(account);
    }
    const { welcome, secrets, roster, tree } = invitation;
    return {
      welcome,
      secrets,
      roster,
      tree: tree.map(({ body }) => body ?? new Uint8Array()),
      place,
      expected: {
        chat,
        kind: queue.kind,
        period: queue.period,
        people: people.people.map(({ account }) => account),
      },
    };
  }

  private async taken(chat: Uuid, place: number): Promise<void> {
    const { deviceId } = this.at();
    await this.db.transaction((tx) => noteInvitationTaken(tx, { deviceId, queueId: chat, place }));
    this.joined.add(chat);
  }

  /** Joins what waits, reads every chat to its end and says so. The answer: what was read now. */
  async sync(): Promise<Opened['item'][]> {
    const { core } = this.me;
    const items: Opened['item'][] = [];
    const { queues } = await readQueues(this.db, {
      ...this.at(),
      after: null,
      sees: host.store.visibleTo,
    });
    for (const { id: chat, invitedAt, isRequest } of queues) {
      if (invitedAt !== null) {
        const join = await this.join(chat, invitedAt);
        await core.chats.join({ ...join, now: SECONDS });
        if (!isRequest) {
          await this.accept(chat);
        }
        await this.taken(chat, invitedAt);
      }
    }
    const asked = [];
    for (const { id: chat } of queues.filter(({ id }) => this.joined.has(id))) {
      asked.push({ chat, after: (await core.chats.status(chat, SECONDS)).place });
    }
    const waiting = await readEnvelopes(this.db, { ...this.at(), queues: asked });
    for (const { chat, envelopes } of waiting.queues) {
      for (const { place, period, kind, message, bytes } of envelopes) {
        if (kind === 'start' || bytes === null) {
          await core.chats.skip(chat, place, false, SECONDS);
          continue;
        }
        const open = () => core.chats.open({ chat, period, place, kind, message, bytes }, SECONDS);
        const { item } = await open().catch(async (error: unknown) => {
          if (!(error instanceof ProtectedError) || error.code !== 'list_older') throw error;
          // It goes by a list that is new here. With that the same place opens.
          const now = await readPeople(this.db, chat, null);
          for (const { account } of now?.people ?? []) {
            if (account !== this.account) await this.learn(account);
          }
          return open();
        });
        items.push(item);
        if (item.type === 'text' && item.content.t === 'text') {
          this.read.set(chat, [...(this.read.get(chat) ?? []), item.content.body ?? '']);
        }
      }
    }
    const { deviceId } = this.at();
    const queuesRead = waiting.queues.map(({ chat, head }) => ({ chat, place: head }));
    await this.db.transaction((tx) => noteFetched(tx, { deviceId, queues: queuesRead }));
    return items;
  }

  /** Lets another device in: it shows a code, this one scans it. */
  async link(deviceClass: Exclude<DeviceClass, 'recovery'> = 'web'): Promise<App> {
    const { core } = this.me;
    const other = await phone(this.account, deviceClass);
    const list = await readDeviceList(this.db, { accountId: this.account });
    const code = await other.core.link.show(SECONDS, list?.entries ?? []);
    const { request, offer } = code;
    const pairing = { accountId: this.account, request, now: NOW };
    await this.db.transaction((tx) =>
      openPairing(tx, { ...pairing, sessionId: other.session, offer }),
    );
    const shown = await readPairing(this.db, { ...pairing, sessionId: this.me.session });
    await core.link.read(code.text, shown?.offer ?? new Uint8Array(), SECONDS);
    const { entry, answer, ownChange } = await core.link.approve(request, SECONDS);
    const change = await this.changeIn(ownChange.chat, ownChange);
    const expected = (await readDeviceList(this.db, { accountId: this.account }))?.number ?? 0;
    const device = await deviceOf(this.db, this.me);
    const approved = await this.db.transaction((tx) =>
      approvePairing(tx, {
        ...pairing,
        sessionId: this.me.session,
        entry,
        answer,
        expected,
        lists: change.lists,
        alongside: async (own) => {
          const { id: queueId = '', lists = 0 } = own ?? {};
          const input = { queueId, device, change: { ...change, lists }, now: NOW };
          const stored = await writes.storeChange(tx, input);
          if (!stored.ok) {
            throw new Error(`The own change was refused: ${stored.code}`);
          }
          return stored.place;
        },
      }),
    );
    if (!approved.ok) {
      throw new Error(`The device was refused: ${approved.code}`);
    }
    await core.lists.accepted(entry);
    await this.sync();
    const app = new App(this.db, other);
    const got = await readPairing(this.db, { ...pairing, sessionId: other.session });
    const place = got?.place ?? 0;
    const join = await app.join(ownChange.chat, place);
    await other.core.link.finish(
      { entries: got?.entries ?? [], answer: got?.answer ?? new Uint8Array(), join },
      SECONDS,
    );
    await app.taken(ownChange.chat, place);
    await this.note(ownChange.chat);
    await app.sync();
    await app.fill();
    return app;
  }

  /** Tells the new own device that it has everything. */
  private async note(chat: Uuid): Promise<void> {
    const sealed = await this.me.core.chats.seal({
      chat,
      message: messageId(),
      time: SECONDS,
      replyTo: null,
      content: { t: 'own_summary', contacts: 0, chats: 0 },
      files: [],
    });
    const { message, period, epoch, envelope, sendNumber, removeHash } = sealed;
    const lists = (await readQueue(this.db, chat))?.lists ?? 0;
    const text = { message, period, epoch, envelope, sendNumber, removeHash, files: [], lists };
    const device = await deviceOf(this.db, this.me);
    await this.db.transaction((tx) =>
      writes.storeText(tx, { queueId: chat, device, text, now: NOW }),
    );
  }

  /** Takes another own device off the list. */
  async remove(other: App): Promise<void> {
    const { entry } = await this.me.core.lists.remove(other.me.core.device.device, SECONDS);
    const expected = (await readDeviceList(this.db, { accountId: this.account }))?.number ?? 0;
    const added = await this.db.transaction((tx) =>
      addEntry(tx, {
        accountId: this.account,
        sessionId: this.me.session,
        entry,
        expected,
        now: NOW,
      }),
    );
    if (!added.ok) {
      throw new Error(`The entry was refused: ${added.code}`);
    }
    await this.me.core.lists.accepted(entry);
  }
}
