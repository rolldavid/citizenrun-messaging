import { describe, expect, it } from 'vitest';

import { PROTECTED_LIMITS } from '../types.ts';
import type { PasskeySecret, ProtectedCore, SealedText, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { toBase64Url } from './bytes.ts';

// What a device knows of a list stays, whatever a server puts together. Both cores keep to it: the one of
// the tests here, the real one in `test:checks`.

const ADA = '00000000-0000-4000-8000-000000616461';
const BEN = '00000000-0000-4000-8000-00000062656e';
const OWN = '00000000-0000-4000-8000-00000000006f';
const DAY = 86_400;
const now = kit().start();
let made = 0;
const refused = (code: string) => ({ code });

async function device(account: Uuid): Promise<ProtectedCore> {
  made += 1;
  const open = kit().cores(500 + made);
  const core = await open({ account, deviceClass: 'web', keep: 'session', records: [], log: null });
  await core.begin(now);
  return core;
}
async function first(account: Uuid) {
  const core = await device(account);
  const { entry } = await core.lists.first(now);
  await core.lists.accepted(entry);
  return { core, entry };
}
const learn = async (core: ProtectedCore, account: Uuid, entries: Uint8Array[], at = now) =>
  (await core.lists.learn({ account, entries, proof: null, handle: null, now: at })).contact;

/** Ben's first entry, two true ones under the number 2, and first ones that a server made itself. */
async function told() {
  const { core: ada } = await first(ADA);
  const { core: ben, entry: one } = await first(BEN);
  const two = (await ben.lists.replace(now)).entry;
  const other = (await ben.lists.replace(now + 5)).entry;
  await learn(ada, BEN, [one, two]);
  const { code } = await ada.numbers.make(BEN, now);
  expect((await ada.numbers.confirm(BEN, code, now)).matches).toBe(true);
  const false1 = (await first(BEN)).entry;
  const false2 = (await first(BEN)).entry;
  return { ada, ben, one, two, other, false1, false2 };
}

describe('what a device knows of a list', () => {
  it('is not forgotten because of a first entry that stands in front of an older list', async () => {
    const { ada, one, two, false1, false2 } = await told();
    const known = await ada.lists.contact(BEN, now);
    for (const answer of [
      [false1, one],
      [false1, one, two],
      [false1, false2, one],
    ]) {
      await expect(learn(ada, BEN, answer)).rejects.toMatchObject(refused('list_older'));
      expect(await ada.lists.contact(BEN, now)).toEqual(known);
    }
    // Said again it is nothing new.
    for (const answer of [[one], [one, two], [two], []]) {
      expect(await learn(ada, BEN, answer)).toEqual(known);
    }
    expect(known.list?.number).toBe(2);
    expect(known.compared?.stillTrue).toBe(true);
  });

  it('shows another entry under a known number for good, whatever stands in front of it', async () => {
    for (const way of ['plain', 'one in front', 'two in front']) {
      const { ada, one, two, other, false1, false2 } = await told();
      const front = way === 'plain' ? [] : way === 'one in front' ? [false1] : [false1, false2];
      expect((await learn(ada, BEN, [...front, one, other])).state).toBe('fraud');
      await expect(learn(ada, BEN, [false1, one, two])).rejects.toMatchObject(
        refused('list_older'),
      );
      const seen = await learn(ada, BEN, [one, two]);
      expect(seen).toMatchObject({ state: 'fraud', identityChangedAt: null });
      expect(seen.compared?.stillTrue).toBe(false);
    }
  });

  it('takes back a former identity as a change, with everything that was known of it', async () => {
    const { ada, one, two, other, false1, false2 } = await told();
    const known = await ada.lists.contact(BEN, now);
    const seen = await learn(ada, BEN, [false1]);
    expect(seen.identityChangedAt).toBe(now);
    expect(seen.compared?.stillTrue).toBe(false);
    // Not together with one that nobody has heard of.
    await expect(learn(ada, BEN, [false2, one, two])).rejects.toMatchObject(refused('list_older'));
    // Cut off by the server, whole on this device.
    const after = await learn(ada, BEN, [one], now + 60);
    expect(after).toMatchObject({ list: known.list, identityChangedAt: now + 60 });
    expect(after.compared?.stillTrue).toBe(false);
    // Two lists of it: from then on it stays away.
    expect((await learn(ada, BEN, [one, other])).state).toBe('fraud');
    await learn(ada, BEN, [false2]);
    await expect(learn(ada, BEN, [one, two])).rejects.toMatchObject(refused('list_older'));
    expect((await ada.lists.contact(BEN, now)).list?.identity).not.toBe(known.list?.identity);
  });

  it('holds for the own list as well', async () => {
    const { ben, one, two, other, false1 } = await told();
    const own = await ben.lists.own(now);
    await expect(learn(ben, BEN, [false1, one])).rejects.toMatchObject(refused('list_older'));
    // The first entry, said to be taken once more.
    await ben.lists.accepted(one);
    expect(await ben.lists.own(now)).toEqual(own);
    const seen = await learn(ben, BEN, [one, two, other]);
    expect(seen.state).toBe('fraud');
    expect((await learn(ben, BEN, [one])).state).toBe('fraud');
  });

  it('lets nothing new be built on an own list there are two of', async () => {
    const { core: ben, entry: one } = await first(BEN);
    const other = (await ben.lists.replace(now)).entry;
    await ben.lists.accepted((await ben.recovery.create(passkey(1), now)).entry);
    expect((await learn(ben, BEN, [one, other])).state).toBe('fraud');
    expect((await ben.begin(now)).state).toBe('active');
    const code = await (await device(BEN)).link.show(now);
    for (const refusal of [
      ben.recovery.create(passkey(2), now),
      ben.link.read(code.text, code.offer, now),
    ]) {
      await expect(refusal).rejects.toMatchObject(refused('own_list_fraud'));
    }
  });

  it('gets no entry from days ahead, and accuses nobody of one', async () => {
    const { core: ada } = await first(ADA);
    const { core: ben, entry: one } = await first(BEN);
    await learn(ada, BEN, [one]);
    const known = await ada.lists.contact(BEN, now);
    const late = (await ben.lists.replace(now + 5 * DAY)).entry;
    for (const at of [now, now + 3 * DAY - 1]) {
      await expect(learn(ada, BEN, [one, late], at)).rejects.toMatchObject(refused('list_ahead'));
    }
    expect(await ada.lists.contact(BEN, now)).toEqual(known);
    const seen = await learn(ada, BEN, [one, late], now + 3 * DAY);
    expect(seen).toMatchObject({ state: 'known', identityChangedAt: null });
    expect(seen.list?.number).toBe(2);
    expect((await learn(ada, BEN, [one, late])).list?.number).toBe(2);
  });
});

/** A first device of Ada with her own group. */
async function begun() {
  const { core, entry } = await first(ADA);
  await core.chats.start({
    chat: OWN,
    kind: 'own',
    period: 1,
    roster: [{ account: ADA, role: 'owner' }],
    packages: [],
    previousPlace: null,
    now,
  });
  await core.chats.started(OWN, now);
  return { core, entry };
}
/** Two devices of Ada, the newer one told everything. */
async function two() {
  const { core: old, entry } = await begun();
  const fresh = await device(ADA);
  const code = await fresh.link.show(now);
  await old.link.read(code.text, code.offer, now);
  const { entry: added, answer, ownChange } = await old.link.approve(code.request, now);
  await old.lists.accepted(added);
  const { invitation, change } = ownChange;
  if (invitation === null) throw new Error('nobody was let in');
  const { welcome, tree, roster, devices } = invitation;
  const expected = { chat: OWN, kind: 'own', period: 1, people: [ADA] } as const;
  const join = {
    welcome,
    secrets: devices[0]?.secrets ?? new Uint8Array(),
    tree: tree.map(({ bytes }) => bytes),
    roster,
    place: 2,
    expected,
  };
  const envelope = { chat: OWN, period: 1, place: 2, kind: 'change', message: null } as const;
  await old.chats.open({ ...envelope, bytes: change }, now);
  const given = { entries: [entry, added], answer, join };
  return { old, fresh, code, given, entries: [entry, added] };
}
const passkey = (byte: number): PasskeySecret => ({
  type: 'prf',
  credential: 'YQ',
  output: new Uint8Array(32).fill(byte),
});

describe('two devices of one person', () => {
  it('have twenty minutes from the code to the answer', async () => {
    const { linkSeconds, linkAnswerSeconds } = PROTECTED_LIMITS;
    expect(linkAnswerSeconds).toBe(2 * linkSeconds);
    const { fresh, given } = await two();
    const late = fresh.link.finish(given, now + linkAnswerSeconds + 1);
    await expect(late).rejects.toMatchObject(refused('link_expired'));
    await fresh.link.finish(given, now + linkAnswerSeconds);
  });

  it('forget a code that nobody can use any more', async () => {
    const { fresh, given } = await two();
    await fresh.begin(now + PROTECTED_LIMITS.linkAnswerSeconds + 1);
    await expect(fresh.link.finish(given, now)).rejects.toMatchObject(refused('link_expired'));
  });

  it('stay with the list they came onto, wherever else their word is used', async () => {
    const { old, fresh, code, given, entries } = await two();
    // Another list of the same account that took the same offer, as a server can make one by itself.
    const { core: server, entry } = await begun();
    await server.link.read(code.text, code.offer, now);
    const added = (await server.link.approve(code.request, now)).entry;
    await fresh.link.finish(given, now);
    const message = '00000000-0000-4000-8000-000000000013';
    const content = { t: 'own_summary', contacts: 0, chats: 0 } as const;
    const text = { chat: OWN, message, time: now, replyTo: null, content, files: [] };
    const bytes = (await old.chats.seal(text)).envelope;
    for (const state of ['waiting', 'active']) {
      if (state === 'active') {
        await fresh.chats.open(
          { chat: OWN, period: 1, place: 3, kind: 'text', message, bytes },
          now,
        );
      }
      await learn(fresh, ADA, [entry, added]);
      expect((await fresh.begin(now)).state).toBe('replaced');
      for (const signing of [
        fresh.lists.replace(now),
        fresh.lists.remove((await server.lists.own(now))?.devices[0]?.device ?? OWN, now),
        fresh.recovery.create(passkey(1), now),
      ]) {
        await expect(signing).rejects.toMatchObject(refused('device_not_active'));
      }
      await learn(fresh, ADA, entries);
      expect((await fresh.begin(now)).state).toBe(state);
    }
  });

  it('write the archive for the recovery key that stands on the list, and for no other', async () => {
    const { old, fresh, given, entries } = await two();
    await fresh.link.finish(given, now);
    let place = 2;
    const seal = async (content: Parameters<ProtectedCore['chats']['seal']>[0]['content']) => {
      place += 1;
      const message = `00000000-0000-4000-8000-0000000000${String(10 + place)}`;
      const text = { chat: OWN, message, time: now, replyTo: null, content, files: [] };
      return { sealed: await old.chats.seal(text), place, message };
    };
    const open = ({ sealed, ...at }: { sealed: SealedText; place: number; message: Uuid }) =>
      fresh.chats.open({ chat: OWN, period: 1, kind: 'text', bytes: sealed.envelope, ...at }, now);
    await open(await seal({ t: 'own_summary', contacts: 0, chats: 0 }));
    const word = ({ device: of, key, credential }: Awaited<ReturnType<typeof create>>) =>
      seal({ t: 'own_archive', device: of, key: toBase64Url(key), credential });
    const create = async (byte: number) => {
      const setup = await old.recovery.create(passkey(byte), now);
      await old.lists.accepted(setup.entry);
      entries.push(setup.entry);
      return setup;
    };
    const one = await create(1);
    const said = await word(one);
    const away = (await old.recovery.remove(now)).entry;
    await old.lists.accepted(away);
    entries.push(away);
    const second = await create(2);
    const saidAgain = await word(second);

    // The tablet was off all the time: first it learns the list, then it reads the two words.
    await learn(fresh, ADA, entries);
    await open(said);
    expect(await fresh.recovery.state(now)).toBe('unavailable_here');
    await expect(fresh.recovery.add([], 1, now)).rejects.toMatchObject(refused('archive_damaged'));
    await open(saidAgain);
    expect(await fresh.recovery.state(now)).toBe('ready');
    const line = { a: 'removed', chat: OWN, message: OWN } as const;
    const { bytes } = await fresh.recovery.add([line], 1, now);
    const back = await device(ADA);
    const cut = { entries: entries.slice(0, -1), sealed: second.sealed, newest: bytes };
    await expect(back.recovery.restore(passkey(2), cut, now)).rejects.toThrow();
    await back.recovery.restore(passkey(2), { entries, sealed: second.sealed, newest: bytes }, now);
    expect((await back.recovery.read(bytes)).lines).toEqual([line]);
  });
});
