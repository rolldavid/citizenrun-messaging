import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { httpPost } from '../../protected/client/http-post.ts';
import type { PostRequest } from '../../protected/client/http-post.ts';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { DevicePackage, Invitation, PreparedChange, Uuid } from '../../protected/types.ts';
import { REQUEST_BYTES } from './requests.ts';
import { realKit } from './testing/real-core.ts';

// The core of the other tests makes small bytes. This one lets the real core make the largest group there
// may be, sends it as the client does, and holds each thing against its limit. A limit that is too low is
// a chat that stops for good.

type Json = { $b: string };
type People = {
  groupOf: (
    size: number,
    devices: number,
    of: { renewing: number; writing: number; spare: number },
  ) => Promise<{
    people: () => {
      account: Uuid;
      entries: Json[];
      packages: { account: Uuid; device: Uuid; package: Json }[];
    }[];
  }>;
  bytesOf: (value: Json) => Uint8Array;
};
const path = '../../../../protected-core/web/measure/people.mjs';
const { groupOf, bytesOf } = (await import(new URL(path, import.meta.url).href)) as People;
const plain = (value: Json) => Uint8Array.from(bytesOf(value));

const { groupPeople, groupDevices, addPerChange } = PROTECTED_LIMITS;
const EACH = groupDevices / groupPeople;
/** They come in later, with the first change after the start, which is the largest there is. */
const LATER = Math.floor(addPerChange / EACH);

const most = (sizes: readonly number[]) => Math.max(0, ...sizes);

it('makes nothing for the largest group that a limit refuses', { timeout: 600_000 }, async () => {
  const now = () => realKit.start();
  const group = await groupOf(groupPeople - LATER, EACH, {
    renewing: 1,
    writing: 0,
    spare: LATER,
  });
  const others = group.people().map(({ account, entries, packages }) => ({
    account,
    entries: entries.map(plain),
    packages: packages.map((one): DevicePackage => ({ ...one, package: plain(one.package) })),
  }));
  const packages = others.flatMap((one) => one.packages);
  expect(most(packages.map((one) => one.package.length))).toBeLessThan(PROTECTED_BYTES_MAX.package);
  const entries = others.flatMap((one) => one.entries);
  expect(most(entries.map(({ length }) => length))).toBeLessThan(PROTECTED_BYTES_MAX.listEntry);

  const account = randomUUID();
  const core = await realKit.cores(1)({
    account,
    deviceClass: 'ios',
    keep: 'trusted',
    records: [],
    log: null,
  });
  await core.begin(now());
  const { entry } = await core.lists.first(now());
  await core.lists.accepted(entry);
  for (const one of others) {
    const { account: person, entries: known } = one;
    const list = { account: person, entries: known, proof: null, handle: null };
    await core.lists.learn({ ...list, now: now() });
  }

  const sent: { route: string; bytes: number }[] = [];
  const post = httpPost(
    {
      now,
      later: () => () => undefined,
      request: ({ method, path: route, body }: PostRequest) => {
        sent.push({ route: `${method} ${route}`, bytes: Buffer.byteLength(JSON.stringify(body)) });
        return Promise.resolve({ place: 1 });
      },
      download: () => Promise.reject(new Error('Nothing is fetched here.')),
      accept: () => Promise.resolve(),
      block: () => Promise.resolve(),
    },
    () => ({ account, device: core.device.device }),
  );
  const holds = (invitation: Invitation | null): void => {
    const { welcome, roster, devices, tree } = invitation ?? { devices: [], tree: [] };
    const pieces = tree.map(({ bytes }) => bytes.length);
    expect(welcome?.length ?? 0).toBeLessThan(PROTECTED_BYTES_MAX.welcome);
    expect(roster?.length ?? 0).toBeLessThan(PROTECTED_BYTES_MAX.roster);
    expect(most(devices.map(({ secrets }) => secrets.length))).toBeLessThan(
      PROTECTED_BYTES_MAX.welcomeSecrets,
    );
    expect(most(pieces)).toBeLessThan(PROTECTED_BYTES_MAX.treePiece);
    expect(pieces.reduce((sum, size) => sum + size, 0)).toBeLessThan(PROTECTED_BYTES_MAX.tree);
  };

  const chat = randomUUID();
  const [first, later] = [others.slice(0, -LATER), others.slice(-LATER)];
  const started = await core.chats.start({
    chat,
    kind: 'group',
    period: 1,
    roster: [
      { account, role: 'owner' },
      ...first.map((one) => ({ account: one.account, role: 'member' as const })),
    ],
    packages: first.flatMap((one) => one.packages),
    invites: first.map((one) => one.account),
    previousPlace: null,
    now: now(),
  });
  const { prepared } = started;
  expect(prepared.invitation?.devices).toHaveLength(first.length * EACH);
  holds(prepared.invitation);
  const room = randomUUID();
  const start = { way: 'start', prepared, previousPlace: null, kind: 'group' } as const;
  // Only what is sent matters: the answer is none.
  await post
    .start(chat, { ...start, person: null, room, text: null, isUnanswered: false })
    .catch(() => undefined);
  await core.chats.started(chat, prepared.attempt, now());

  const change = async (
    of: Pick<Parameters<typeof core.chats.change>[0], 'add' | 'remove' | 'roster' | 'invites'>,
  ): Promise<PreparedChange> => {
    const made = await core.chats.change({ ...of, chat, now: now() });
    expect(made.prepared.change.length).toBeLessThan(PROTECTED_BYTES_MAX.change);
    expect(made.prepared.roster?.length ?? 0).toBeLessThan(PROTECTED_BYTES_MAX.roster);
    holds(made.prepared.invitation);
    await post.change(chat, made.prepared, 1);
    await core.chats.dropped(chat, made.prepared.attempt);
    return made.prepared;
  };
  await change({ add: [], remove: [], roster: [] });
  const coming = await change({
    add: later.flatMap((one) => one.packages),
    remove: [],
    roster: later.map((one) => ({ account: one.account, role: 'member' })),
    invites: later.map((one) => one.account),
  });
  expect(coming.invitation?.devices).toHaveLength(LATER * EACH);
  const leaving = first.slice(0, 400);
  const going = await change({
    add: [],
    remove: leaving.flatMap((one) =>
      one.packages.map(({ device }) => ({ account: one.account, device })),
    ),
    roster: leaving.map((one) => ({ account: one.account, role: null })),
  });
  expect(going.removed).toHaveLength(leaving.length * EACH);

  const largest = (part: string) =>
    most(sent.filter(({ route }) => route.includes(part)).map(({ bytes }) => bytes));
  expect(largest('chat-trees')).toBeGreaterThan(1024 * 1024);
  expect(largest('chat-trees')).toBeLessThan(REQUEST_BYTES.trees);
  // The last megabyte of the tree comes with them, and it was not full here.
  const more = REQUEST_BYTES.largest - 1.4 * 1024 * 1024;
  expect(largest('protected-chats')).toBeGreaterThan(4 * 1024 * 1024);
  expect(largest('protected-chats')).toBeLessThan(more);
  expect(largest('changes')).toBeGreaterThan(4 * 1024 * 1024);
  expect(largest('changes')).toBeLessThan(REQUEST_BYTES.largest);
  await core.close();
});
