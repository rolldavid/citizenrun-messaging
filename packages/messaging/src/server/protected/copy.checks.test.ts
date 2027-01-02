import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { kit, useKit } from '../../protected/testing/kit.ts';
import { addPasskey, hold, keyFor, touch } from '../../protected/testing/passkeys.ts';
import { PROTECTED_BYTES_MAX, PROTECTED_LIMITS } from '../../protected/types.ts';
import type { ArchivePiece, CopyKeys, SignedEntry } from '../../protected/types.ts';
import { user } from '../store/testing/world.ts';
import {
  COPY_SMALL_BYTES,
  COPY_WRITE_BYTES,
  readCopies,
  readCopyFronts,
  readCopyPieces,
  readListOfCopy,
  readSigningKeys,
  writeCopyPieces,
} from './copy.ts';
import type { PasskeyIn } from './copy.ts';
import { deviceLists, readDeviceList, readDevices } from './devices.ts';
import type { SignatureChecks } from './host.ts';
import { builtChecks, realKit } from './testing/real-core.ts';
import { host as testHost, protectedDatabase } from './testing/world.ts';

// The copy from its first key until another device has it back, with real signatures and the real checks.

useKit(realKit);
const checks: SignatureChecks = { ...builtChecks, hashOf: realKit.hashOf };
const db = protectedDatabase();
const { addEntry, startCopy } = deviceLists({ ...testHost, checks });

/** As it goes over the wire: the core takes no `Buffer` of the database. */
const sent = (bytes: Uint8Array | null | undefined): Uint8Array => Uint8Array.from(bytes ?? []);
const listOf = async (copyId: string) => (await readListOfCopy(db(), copyId)).map(sent);

it('is taken from the real core, and nothing that no device sealed for its place', async () => {
  const at = kit().start();
  const now = new Date(at * 1_000);
  const accountId = await user(db());
  const open = kit().cores(1);
  const device = () =>
    open({ account: accountId, deviceClass: 'ios', keep: 'trusted', records: [], log: null });
  const core = await device();
  const deviceId = core.device.device;
  const session = randomUUID();
  const put = (pieces: readonly ArchivePiece[]) =>
    db().transaction((tx) =>
      writeCopyPieces(tx, {
        checks,
        accountId,
        deviceId,
        pieces: pieces.map(({ bytes: data, ...of }) => ({ ...of, data })),
        now,
      }),
    );
  let expected = 0;
  const enter = async (
    { entry, copy = null }: SignedEntry & { copy?: CopyKeys | null },
    passkey: PasskeyIn | null = null,
    sessionId = session,
  ) => {
    const given = { accountId, sessionId, entry, expected, copy, passkey, now };
    const added = await db().transaction((tx) => addEntry(tx, given));
    expected = added.ok ? added.number : expected;
    return added;
  };

  const first = await core.lists.first(at);
  expect(await enter(first)).toMatchObject({ ok: true });
  await core.lists.accepted(first.entry);
  const setup = await addPasskey(core, 1, at);
  const passkey = { credential: Uint8Array.of(1), sealed: setup.passkey.sealed };
  const [mine, theirs] = setup.copy?.keys ?? [];
  if (setup.copy === null || mine === undefined || theirs === undefined) {
    throw new Error('No keys came with the passkey.');
  }
  const swapped = [
    { to: mine.to, sealed: theirs.sealed },
    { to: theirs.to, sealed: mine.sealed },
  ];
  const broken = theirs.sealed.with(-1, theirs.sealed.at(-1) === 1 ? 2 : 1);
  for (const keys of [swapped, [mine, { ...theirs, sealed: broken }]]) {
    const copy = { ...setup.copy, keys };
    expect(await enter({ ...setup, copy }, passkey)).toEqual({ ok: false, code: 'copy_invalid' });
  }
  expect(await enter(setup, passkey)).toEqual({ ok: true, number: 2 });
  await core.lists.accepted(setup.entry);

  await core.recovery.seen(null, at);
  const lines = [{ a: 'text', line: 'a word' }] as never;
  const piece = await core.recovery.piece({ number: 1, revision: 1, lines }, at);
  const front = await core.recovery.front('names', at);
  const wrong = { ...piece, bytes: piece.bytes.with(-1, piece.bytes.at(-1) === 1 ? 2 : 1) };
  expect(await put([wrong, front])).toMatchObject({ ok: false, code: 'copy_invalid' });
  expect(await put([piece, front])).toMatchObject({ ok: true });
  await core.recovery.taken(front.revision);

  // The next key names the front that is there, and nobody has to come or go for it.
  const { copy } = await core.recovery.turn({ from: 1, front: front.bytes });
  const turned = await db().transaction((tx) =>
    startCopy(tx, { accountId, deviceId, ...copy, now }),
  );
  expect(turned).toEqual({ ok: true });
  await core.recovery.open(keyFor(copy, deviceId), at);
  const next = await core.recovery.front('more names', at);
  expect(await put([next])).toMatchObject({ ok: true });
  await core.recovery.taken(next.revision);

  // Another device brings everything back with the passkey alone.
  const back = await device();
  const reader = { credential: passkey.credential, isRemoved: false };
  const [stored] = await readCopies(db(), { accountId, reader, now });
  const { credential } = passkey;
  const [signing] = await readSigningKeys(db(), { accountId, credential, now });
  if (stored === undefined || signing === undefined) {
    throw new Error('The passkey has no copy.');
  }
  const { id: copyId, version: upTo, keys } = stored;
  const all = { copyId, upTo, before: null, bytes: 1_000_000, now };
  const { fronts } = await readCopyFronts(db(), all);
  const restored = await back.recovery.restore(
    await hold(back, 1, at),
    {
      passkey: sent(signing.sealed),
      entries: await listOf(copyId),
      copies: keys.map(({ version, sealed }) => ({ version, sealed: sent(sealed) })),
      fronts: fronts.map(({ data }) => sent(data)),
    },
    at,
  );
  expect(restored.front?.data).toBe('more names');
  const comes = { ...restored, view: undefined as never };
  expect(await enter(comes, null, randomUUID())).toEqual({ ok: true, number: 3 });
  await back.lists.accepted(restored.entry);
  const { pieces } = await readCopyPieces(db(), { copyId, upTo, before: 9, limit: 9, bytes: 1 });
  const read = await back.recovery.read(1, sent(pieces[0]?.data));
  expect(read.lines).toEqual(lines);

  // What the first device seals before it has seen the newcomer is sealed again.
  const early = await core.recovery.front('too early', at);
  expect(await put([early])).toMatchObject({ ok: false, code: 'list_changed' });

  // Its passkey goes with a touch.
  const list = await listOf(copyId);
  await core.lists.learn({
    account: accountId,
    entries: list.slice(2),
    proof: null,
    handle: null,
    now: at,
  });
  const by = await touch(core, 1, setup.passkey, at);
  const off = await core.recovery.remove(setup.passkey.device, at, by);
  expect(await enter(off)).toEqual({ ok: true, number: 4 });
  expect(await readCopies(db(), { accountId, reader: { device: deviceId }, now })).toEqual([]);
});

it('leaves room in one write for the largest piece and the largest front there can be', async () => {
  const at = kit().start();
  const account = await user(db());
  const core = await kit().cores(1)({
    ...{ account, deviceClass: 'ios', keep: 'trusted', records: [], log: null },
  });
  await core.lists.accepted((await core.lists.first(at)).entry);
  await core.lists.accepted((await addPasskey(core, 1, at)).entry);
  await core.recovery.seen(null, at);

  // However many pieces it names and whatever the client puts into it, a front ends here.
  const front = async (length: number) =>
    (await core.recovery.front('a'.repeat(length), at).catch(() => null))?.bytes.length ?? null;
  let [fits, over] = [0, PROTECTED_LIMITS.archiveFrontBytes];
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if ((await front(middle)) === null) over = middle;
    else fits = middle;
  }
  const { archiveFrontBytes, archivePieceBytes } = PROTECTED_LIMITS;
  expect(await front(fits)).toBe(archiveFrontBytes);
  expect(await front(over)).toBeNull();

  const piece = async (length: number) => {
    const lines = [{ a: 'text', line: 'a'.repeat(length) }] as never;
    return (await core.recovery.piece({ number: 1, revision: 1, lines }, at)).bytes.length;
  };
  const sealing = (await piece(60_000)) - 60_000;
  expect(sealing).toBeLessThan(4 * 1_024);
  expect(await piece(COPY_SMALL_BYTES - sealing)).toBe(COPY_SMALL_BYTES);
  expect(archivePieceBytes).toBeGreaterThan(COPY_SMALL_BYTES);

  const margin = 32 * 1_024;
  expect(COPY_SMALL_BYTES + archiveFrontBytes + margin).toBeLessThan(COPY_WRITE_BYTES);
  // The schema takes a front as large as a piece. That would fit as well.
  expect(COPY_SMALL_BYTES + PROTECTED_BYTES_MAX.copyPiece + margin).toBe(COPY_WRITE_BYTES);
  // What a client plans: 128 KB of plain lines and the front of before, in at most two pieces.
  const grown = 2 * 56;
  expect(128 * 1_024 + 2 * sealing + grown).toBeLessThan(COPY_WRITE_BYTES);
});

it('lets one stolen device keep nobody away who comes back with the passkey, with a second one or without', async () => {
  const at = kit().start();
  const accountId = await user(db());
  const open = kit().cores(1);
  const device = async () => ({
    core: await open({
      account: accountId,
      deviceClass: 'ios',
      keep: 'trusted',
      records: [],
      log: null,
    }),
    session: randomUUID(),
    /** How many entries of the list it has. */
    known: 0,
  });
  type One = Awaited<ReturnType<typeof device>>;
  const idOf = ({ core }: One) => core.device.device;
  const entries = async () =>
    ((await readDeviceList(db(), { accountId }))?.entries ?? []).map(sent);
  const learn = async (one: One, now: number) => {
    const all = await entries();
    const news = all.slice(one.known);
    const from = { account: accountId, proof: null, handle: null, now };
    await one.core.lists.learn({ ...from, entries: news });
    one.known = all.length;
  };
  const enter = async (
    one: One,
    signed: Pick<SignedEntry, 'entry'> & { copy?: CopyKeys | null },
    now: number,
    more: { passkey?: PasskeyIn; letIn?: { request: string; sessionId: string } } = {},
  ) => {
    const expected = (await entries()).length;
    const { entry, copy = null } = signed;
    const by = { accountId, sessionId: one.session, now: new Date(now * 1_000) };
    const added = await db().transaction((tx) =>
      addEntry(tx, { ...by, entry, expected, copy, ...more }),
    );
    await (added.ok ? one.core.lists.accepted(entry) : one.core.lists.release(entry));
    one.known = added.ok ? added.number : one.known;
    return added;
  };

  const stolen = await device();
  await enter(stolen, await stolen.core.lists.first(at), at);
  const setup = await addPasskey(stolen.core, 1, at);
  const passkey = { credential: Uint8Array.of(1), sealed: setup.passkey.sealed };
  expect(await enter(stolen, setup, at, { passkey })).toMatchObject({ ok: true });

  // The thief links a helper.
  const chat = randomUUID();
  const group = await stolen.core.chats.start({
    ...{ chat, kind: 'own', period: 1, packages: [], previousPlace: null, now: at },
    roster: [{ account: accountId, role: 'owner' }],
  });
  await stolen.core.chats.started(chat, group.prepared.attempt, at);
  const link = async (one: One, now: number) => {
    const comer = await device();
    const code = await comer.core.link.show(now, await entries());
    await one.core.link.read(code.text, code.offer, now);
    const approval = await one.core.link.approve(code.request, now, null);
    const letIn = { request: code.request, sessionId: comer.session };
    const done = await enter(one, approval, now, { letIn });
    const { ownChange, answer } = approval;
    if (done.ok && ownChange.invitation !== null) {
      // Both follow the change of the own group, at its place after the start.
      const { change, invitation } = ownChange;
      const { welcome, devices, tree, roster } = invitation;
      const envelope = { chat, period: 1, place: 2, kind: 'change', message: null } as const;
      await one.core.chats.open({ ...envelope, bytes: change }, now);
      const secrets = devices[0]?.secrets ?? new Uint8Array();
      const join = {
        ...{ welcome, secrets, roster, place: 2, tree: tree.map(({ bytes }) => bytes) },
        expected: { chat, kind: 'own', period: 1, people: [accountId] } as const,
      };
      const all = await entries();
      await comer.core.link.finish({ entries: all, answer, join }, now);
      comer.known = all.length;
      // It is active once it has read what the other one closes the linking with.
      const sealed = await one.core.chats.seal({
        ...{ chat, message: randomUUID(), time: now, replyTo: null, files: [] },
        content: { t: 'own_summary', contacts: 0, chats: 0 },
      });
      const { message } = sealed;
      const text = { chat, period: 1, place: 3, kind: 'text', message } as const;
      await comer.core.chats.open({ ...text, bytes: sealed.envelope }, now);
    }
    return { comer, done };
  };
  const helper = await link(stolen, at);
  expect(helper.done).toMatchObject({ ok: true });

  // The owner comes back, once.
  const mine = await device();
  const reader = { credential: passkey.credential, isRemoved: false };
  const now = new Date(at * 1_000);
  const [stored] = await readCopies(db(), { accountId, reader, now });
  const restored = await mine.core.recovery.restore(
    await hold(mine.core, 1, at),
    {
      passkey: setup.passkey.sealed,
      entries: await entries(),
      copies: (stored?.keys ?? []).map(({ version, sealed }) => ({
        ...{ version, sealed: sent(sealed) },
      })),
      fronts: [],
    },
    at,
  );
  expect(await enter(mine, restored, at)).toMatchObject({ ok: true });

  const waits = (seconds: number) => ({ ok: false, code: 'wait_after_return', seconds });
  for (const thief of [stolen, helper.comer]) {
    await learn(thief, at + 10);
    const off = await thief.core.lists.remove(idOf(mine), at + 10);
    expect(await enter(thief, off, at + 10)).toEqual(waits(3_590));
  }
  expect((await link(stolen, at + 20)).done).toEqual(waits(3_580));

  // Both go, each with a touch of the passkey, and nobody else is left but the owner.
  for (const thief of [stolen, helper.comer]) {
    const by = await touch(mine.core, 1, setup.passkey, at + 30);
    const off = await mine.core.lists.remove(idOf(thief), at + 30, by);
    expect(await enter(mine, off, at + 30)).toMatchObject({ ok: true });
  }
  const left = await readDevices(db(), { accountId, sessionId: mine.session });
  expect(left.map((one) => one.device)).toEqual([idOf(mine)]);
});
