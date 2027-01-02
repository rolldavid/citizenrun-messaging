import { Buffer } from 'node:buffer';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import type { Proof } from '../../../../key-log/src/server/reader.ts';
import {
  Databases,
  keysOf,
  readerOf,
  there,
  world as beginLog,
} from '../../../../key-log/src/server/testing/world.ts';
import type { World as Log } from '../../../../key-log/src/server/testing/world.ts';
import { runLog } from '../../../../key-log/src/server/writer.ts';
import { builtChecks, realKit } from '../../server/protected/testing/real-core.ts';
import { chatsOf } from '../client/chats.ts';
import { ServerRefusal } from '../client/http-post.ts';
import type { PostRequest } from '../client/http-post.ts';
import { useKit } from '../testing/kit.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { LogKeys, LogName, Uuid } from '../types.ts';

// The client, the real core and the real log, which lies in Postgres. Only the routes between them are of the tests.

useKit(realKit);
const MINUTE = 60;
const HOUR = 3_600;
const DAY = 86_400;
const databases = new Databases();
let world: World;
let log: Log;
let keys: LogKeys;
let isLogOn = true;
/** It gives the newest entry of an own name and says nothing of the others. The proof holds. */
let isCutShort = false;
/** Accounts whose list the server shows as it was. */
const shownAs = new Map<Uuid, number>();

const sent = (proof: Proof | null): object | null =>
  proof === null
    ? null
    : {
        ...proof,
        bytes: Buffer.from(proof.bytes).toString('base64url'),
        signature: Buffer.from(proof.signature).toString('base64url'),
      };
const ofAccount = (account: Uuid): LogName => ({ type: 'account', account });
const ofHandle = (account: Uuid): LogName => ({
  type: 'handle',
  handle: there(world.office.handles.get(account)),
});

const logged = new Map<string, string>();
/** The job of the log, each minute. */
async function write(): Promise<void> {
  const { office } = world;
  if (!isLogOn || office.now - log.clock.now < MINUTE) return;
  log.clock.now = office.now;
  const note = (name: LogName, value: Parameters<Log['app']['set']>[1]): void => {
    const [mark, is] = [JSON.stringify(name), JSON.stringify(value)];
    if (logged.get(mark) === is) return;
    logged.set(mark, is);
    log.app.set(name, value);
  };
  for (const [account, { entries }] of office.people) {
    const bytes = entries.map((entry) => new Uint8Array(Buffer.from(entry, 'base64url')));
    const { identity, number, hash } = builtChecks.checkList(account, bytes, office.now + DAY);
    note(ofAccount(account), { type: 'account', identity, number, listHash: hash });
  }
  for (const [account, handle] of office.handles)
    note({ type: 'handle', handle }, { type: 'handle', account });
  await runLog(log);
}
async function answerOf(
  { method, path, query, body }: PostRequest,
  account: Uuid,
  own: () => Promise<unknown>,
): Promise<unknown> {
  await write();
  const reader = readerOf(log);
  const route = `${method} ${path}`;
  if (route.startsWith('GET /chat-log/') && !isLogOn) throw new ServerRefusal(503, 'unavailable');
  if (route === 'GET /chat-log/state') {
    const state = await reader.state(query['epoch'] === undefined ? null : Number(query['epoch']));
    if (state === null) throw new ServerRefusal(404, 'not_found');
    return { ...state, signature: Buffer.from(state.signature).toString('base64url') };
  }
  const known = (of: string): number | null => {
    if (isCutShort) return Number.MAX_SAFE_INTEGER;
    return query[of] === undefined ? null : Number(query[of]);
  };
  if (route === 'GET /chat-log/own') {
    const proof = await reader.history(ofAccount(account), known('account'));
    if (proof === null) throw new ServerRefusal(404, 'not_found');
    const handle = await reader.history(ofHandle(account), known('handle'));
    return { account: sent(proof), handle: sent(handle) };
  }
  const answer = await own();
  if (route !== 'POST /chat-identities' || !isLogOn) return answer;
  const { proofs = false, handles } = body as { proofs?: boolean; handles: boolean };
  const { lists } = answer as { lists: { account: Uuid; entries: string[] }[] };
  for (const one of proofs ? lists : []) {
    const all = world.office.people.get(one.account)?.entries.length ?? 0;
    const hidden = all - (shownAs.get(one.account) ?? all);
    one.entries = one.entries.slice(0, Math.max(0, one.entries.length - hidden));
    Object.assign(one, { proof: sent(await reader.lookup(ofAccount(one.account))) });
    if (!handles) continue;
    const handleProof = sent(await reader.lookup(ofHandle(one.account)));
    Object.assign(one, { handleProof, provenHandle: world.office.handles.get(one.account) });
  }
  return answer;
}

beforeEach(async () => {
  world = new World();
  isLogOn = true;
  isCutShort = false;
  shownAs.clear();
  logged.clear();
  const { pool } = await databases.make();
  log = await beginLog(pool, undefined, undefined, world.office.now);
  const { vrf, first, signers } = await keysOf(log);
  keys = {
    vrf: new Uint8Array(vrf),
    first,
    signers: signers.map((key) => new Uint8Array(Buffer.from(key, 'base64'))),
  };
  const { office } = world;
  let underWay = 0;
  // Between two requests of one piece of work nothing is under way for a moment.
  let quiet = 0;
  const isAtRest = (): boolean => {
    quiet = underWay === 0 ? (quiet + 1) % 8 : 0;
    return underWay === 0 && quiet === 0;
  };
  Object.defineProperty(office, 'isAtRest', { get: isAtRest });
  const host = office.host.bind(office);
  office.host = (session) => {
    const own = host(session);
    return {
      ...own,
      request: async (request) => {
        underWay += 1;
        try {
          return await answerOf(request, session.account, () => own.request(request));
        } finally {
          underWay -= 1;
        }
      },
    };
  };
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
afterAll(() => databases.end());

const device = (name: string, called?: string): Promise<Device> => {
  world.office.handles.set(world.account(name), name);
  return world.device(name, called, (one) => {
    one.logKeys = keys;
  });
};
async function talk(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await device('ann'), await device('ben')];
  await world.pass(5 * MINUTE);
  for (const [one, other, handle] of [
    [ann, ben, 'Ben'],
    [ben, ann, 'Ann'],
  ] as const) {
    const people = [{ account: other.account, handle, name: handle }];
    await chatsOf(one.engine).sawNames({ people });
  }
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(MINUTE);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(HOUR);
  return { ann, ben, chat };
}
async function goesBy(seconds: number, ...devices: readonly Device[]): Promise<void> {
  const end = world.office.now + seconds;
  while (world.office.now < end) {
    await world.pass(Math.min(2 * HOUR, end - world.office.now));
    for (const one of devices) await one.engine.sync();
    await world.settled();
  }
}
const says = async (reader: Device, of: Device): Promise<string | undefined> =>
  (await reader.engine.core.lists.contact(of.account, world.office.now)).log?.says;
const stands = async (reader: Device): Promise<boolean> =>
  (await chatsOf(reader.engine).list(null)).some(({ waitsFor }) =>
    waitsFor.some(({ reason }) => reason === 'log_differs'),
  );

it('confirms honest people, their handles and their own lists, and shows nothing', async () => {
  const { ann, ben, chat } = await talk();
  await goesBy(2 * DAY, ann, ben);
  expect([await says(ann, ben), await says(ben, ann)]).toEqual(['agrees', 'agrees']);
  expect((await chatsOf(ann.engine).device(null)).ownInLog).toBe('fine');
  expect(await ann.engine.core.log.unsettled()).toEqual([]);
  isLogOn = false;
  await goesBy(2 * DAY, ann, ben);
  await ann.write(chat, 'three');
  await world.pass(MINUTE);
  expect(await ben.reads(chat)).toContain('other: three');
  expect([await stands(ann), await stands(ben)]).toEqual([false, false]);
});

it('stops a chat of two while the server hides a change of the list', async () => {
  const { ann, ben, chat } = await talk();
  shownAs.set(ben.account, there(world.office.people.get(ben.account)).entries.length);
  await ben.engine.places.addPasskey(ben.touch(1));
  await goesBy(DAY + 2 * HOUR, ann, ben);
  expect(await stands(ann)).toBe(true);
  await ann.write(chat, 'not yet');
  shownAs.clear();
  await goesBy(4 * HOUR, ann, ben);
  expect(await stands(ann)).toBe(false);
  expect(await ben.reads(chat)).toContain('other: not yet');
});

it.each([false, true])(
  'finds an older list of the own name though the server hides it (the name was given up: %s)',
  async (isGivenUp) => {
    const { ben } = await talk();
    await ben.engine.places.addPasskey(ben.touch(1));
    await world.pass(HOUR);
    // Both entries of the list are in the log.
    await write();
    ben.kill();
    world.office.people.delete(ben.account);
    if (isGivenUp) {
      log.app.set(ofAccount(ben.account), null);
      await world.pass(HOUR);
    }
    isCutShort = true;
    const fresh = await device('ben', 'New phone');
    await goesBy(30 * HOUR, fresh);
    const before = await chatsOf(fresh.engine).device(null);
    expect([before.hadListAt, before.ownInLog]).toEqual([null, null]);
    isCutShort = false;
    await goesBy(30 * HOUR, fresh);
    const { hadListAt, ownInLog } = await chatsOf(fresh.engine).device(null);
    expect([hadListAt !== null, ownInLog]).toEqual([true, 'fine']);
  },
);

it('lets nobody back on a list that is older than the log', async () => {
  const { ann } = await talk();
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(HOUR);
  const copy = structuredClone(there(world.office.copies.current(ann.account)));
  await ann.engine.places.addPasskey(ann.touch(2));
  await world.pass(HOUR);
  ann.kill();
  const person = there(world.office.people.get(ann.account));
  const all = person.entries;
  // The list and the copy were cut off together: nothing but the log tells.
  person.entries = all.slice(0, -1);
  Object.assign(there(world.office.copies.current(ann.account)), copy);
  // The log stays as it is.
  log.app.set = () => undefined;
  const fresh = await device('ann', 'New browser');
  const back = fresh.engine.places.comeBack(fresh.touch(1), null);
  await expect(back).rejects.toMatchObject({ code: 'list_older' });
  expect(person.entries.length).toBe(all.length - 1);
});
