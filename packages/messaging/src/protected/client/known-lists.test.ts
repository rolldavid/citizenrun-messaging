import { describe, expect, it } from 'vitest';

import { PROTECTED_LIMITS } from '../types.ts';
import type { ProtectedCore, StateWrite, Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { addPasskey, checkPasskey, hold, keyFor, touch } from '../testing/passkeys.ts';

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
  await ben.lists.release(two);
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
    await ben.lists.release(other);
    await ben.lists.accepted((await addPasskey(ben, 1, now)).entry);
    expect((await learn(ben, BEN, [one, other])).state).toBe('fraud');
    expect((await ben.begin(now)).state).toBe('active');
    const code = await (await device(BEN)).link.show(now, [one]);
    for (const refusal of [addPasskey(ben, 2, now), ben.link.read(code.text, code.offer, now)]) {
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
  const { prepared } = await core.chats.start({
    chat: OWN,
    kind: 'own',
    period: 1,
    roster: [{ account: ADA, role: 'owner' }],
    packages: [],
    previousPlace: null,
    now,
  });
  await core.chats.started(OWN, prepared.attempt, now);
  return { core, entry };
}
/** Two devices of Ada, the newer one told everything. */
async function two() {
  const { core: old, entry } = await begun();
  const fresh = await device(ADA);
  const code = await fresh.link.show(now, [entry]);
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

  it('stay with the list they came onto, whatever else is shown', async () => {
    const { old, fresh, code, given, entries } = await two();
    // Another list of the same account, as a server can make one by itself. The word of the new device
    // counts for nothing there.
    const { core: server, entry } = await begun();
    const used = server.link.read(code.text, code.offer, now);
    await expect(used).rejects.toMatchObject(refused('link_mismatch'));
    const added = (await addPasskey(server, 2, now)).entry;
    await server.lists.accepted(added);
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
        addPasskey(fresh, 1, now),
      ]) {
        await expect(signing).rejects.toMatchObject(refused('device_not_active'));
      }
      await learn(fresh, ADA, entries);
      expect((await fresh.begin(now)).state).toBe(state);
    }
  });
});

/** Two devices of Ada that may both sign. */
async function both() {
  const { given, ...devices } = await two();
  await devices.fresh.link.finish(given, now);
  const message = '00000000-0000-4000-8000-000000000013';
  const said = await devices.old.chats.seal({
    ...{ chat: OWN, message, time: now, replyTo: null, files: [] },
    content: { t: 'own_summary', contacts: 0, chats: 0 },
  });
  const at = { chat: OWN, period: 1, place: 3, kind: 'text', message } as const;
  await devices.fresh.chats.open({ ...at, bytes: said.envelope }, now);
  return devices;
}

describe('a recovery key whose entry was sent when the application was closed', () => {
  it('is unfinished after the start, and goes for a new one of the same passkey', async () => {
    made += 1;
    const open = kit().cores(500 + made);
    const store = new Map<string, Uint8Array>();
    const input = { account: ADA, deviceClass: 'web', keep: 'session', log: null } as const;
    const start = () =>
      open({ ...input, records: [...store].map(([key, value]) => ({ key, value })) });
    /** One transaction, before anything leaves the device. */
    const kept = <T extends { writes: readonly StateWrite[] }>(moved: T): T => {
      for (const { key, value } of moved.writes) {
        if (value === null) store.delete(key);
        else store.set(key, value);
      }
      return moved;
    };
    const core = await start();
    kept(await core.begin(now));
    const { entry } = kept(await core.lists.first(now));
    kept(await core.lists.accepted(entry));
    const half = kept(await addPasskey(core, 1, now));

    // The server has taken it, and its answer came too late for this process.
    const again = await start();
    const { contact } = kept(
      await again.lists.learn({
        account: ADA,
        entries: [entry, half.entry],
        proof: null,
        handle: null,
        now,
      }),
    );
    expect(contact.list?.hasRecoveryKey).toBe(true);
    expect(await again.recovery.state(now)).toMatchObject({ state: 'unfinished' });
    const by = await touch(again, 1, half.passkey, now);
    const away = kept(await again.recovery.remove(half.passkey.device, now, by));
    kept(await again.lists.accepted(away.entry));
    const whole = kept(await addPasskey(again, 1, now));
    expect(whole.passkey.device).not.toBe(half.passkey.device);
    kept(await again.lists.accepted(whole.entry));
    expect(kept(await checkPasskey(again, 1, whole, now)).opens).toBe(true);
    expect(await (await start()).recovery.state(now)).toMatchObject({ state: 'ready' });
  });

  it('is never confused with a whole one of another own device', async () => {
    const { old, fresh, entries } = await both();
    const { entry: half, passkey: one } = await addPasskey(old, 1, now);
    await old.lists.accepted(half);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'unfinished' });
    // The tablet does not know whether it was finished, and takes it away for its own person.
    await learn(fresh, ADA, [...entries, half]);
    expect(await fresh.recovery.state(now)).toMatchObject({ state: 'unavailable_here' });
    const by = await touch(fresh, 1, one, now);
    const away = (await fresh.recovery.remove(one.device, now, by)).entry;
    await fresh.lists.accepted(away);
    // The first device, or a passkey, or some days: the tablet has none of them.
    await expect(addPasskey(fresh, 2, now)).rejects.toMatchObject(refused('passkey_needed'));
    const whole = await addPasskey(fresh, 2, now + 7 * 86_400);
    await fresh.lists.accepted(whole.entry);
    expect((await checkPasskey(fresh, 2, whole, now)).opens).toBe(true);
    expect(await fresh.recovery.state(now)).toMatchObject({ state: 'ready' });
    await learn(old, ADA, [...entries, half, away, whole.entry], now + 7 * 86_400);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'unavailable_here' });
  });
});

describe('the recovery key of a device', () => {
  it('is not forgotten while the server shows a foreign list', async () => {
    const { old, entries } = await both();
    const setup = await addPasskey(old, 1, now);
    const { entry: foreign } = await first(ADA);
    const awayAndBack = async (list: Uint8Array[]) => {
      await learn(old, ADA, [foreign]);
      expect((await old.begin(now)).state).toBe('replaced');
      for (const asked of [
        old.recovery.piece({ number: 1, revision: 1, lines: [] }, now),
        checkPasskey(old, 1, setup, now),
      ]) {
        await expect(asked).rejects.toMatchObject(refused('device_not_active'));
      }
      expect(await old.recovery.state(now)).toMatchObject({ passkeys: [] });
      await learn(old, ADA, list);
    };
    await awayAndBack(entries);
    await old.lists.accepted(setup.entry);
    const list = [...entries, setup.entry];
    await awayAndBack(list);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'unfinished' });
    expect((await checkPasskey(old, 1, setup, now)).opens).toBe(true);
    await awayAndBack(list);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'ready' });
    expect(await old.recovery.piece({ number: 1, revision: 1, lines: [] }, now)).toMatchObject({
      number: 1,
      revision: 1,
      key: 1,
    });
  });

  it('is whole once it has brought another device back', async () => {
    const { old, entries } = await both();
    const setup = await addPasskey(old, 1, now);
    const { entry, passkey: given } = setup;
    await old.lists.accepted(entry);
    const list = [...entries, entry];
    const back = await device(ADA);
    const copy = keyFor(setup.copy, given.device);
    const own = (
      await back.recovery.restore(
        await hold(back, 1, now),
        {
          entries: list,
          passkey: given.sealed,
          copies: [{ version: 1, sealed: copy }],
          fronts: [],
        },
        now,
      )
    ).entry;
    // The server keeps the sealed key from the device that made it.
    await learn(old, ADA, list);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'unfinished' });
    await learn(old, ADA, [...list, own]);
    expect(await old.recovery.state(now)).toMatchObject({ state: 'ready' });
  });
});

describe('an entry a device has signed', () => {
  /** With a store of its own, and started again from it whenever the test says so. */
  async function kept() {
    made += 1;
    const open = kit().cores(500 + made);
    const store = new Map<string, Uint8Array>();
    const input = { account: ADA, deviceClass: 'web', keep: 'session', log: null } as const;
    const start = () =>
      open({ ...input, records: [...store].map(([key, value]) => ({ key, value })) });
    const keep = <T extends { writes: readonly StateWrite[] }>(moved: T): T => {
      for (const { key, value } of moved.writes) {
        if (value === null) store.delete(key);
        else store.set(key, value);
      }
      return moved;
    };
    const core = await start();
    keep(await core.begin(now));
    const { entry } = keep(await core.lists.first(now));
    keep(await core.lists.accepted(entry));
    return { core, entry, start, keep };
  }

  it('is the only one for its number, also after the application was closed', async () => {
    const { core, start, keep } = await kept();
    const one = keep(await addPasskey(core, 1, now));
    const again = await start();
    for (const next of [
      () => addPasskey(again, 1, now + 9),
      () => again.lists.replace(now + 9),
      () => again.lists.remove(again.device.device, now + 9),
    ]) {
      await expect(next()).rejects.toMatchObject(refused('entry_pending'));
    }
    // What was stored goes out again, and counts.
    keep(await again.lists.accepted(one.entry));
    expect(keep(await checkPasskey(again, 1, one, now)).opens).toBe(true);
    const by = await touch(again, 1, one.passkey, now);
    expect((await again.recovery.remove(one.passkey.device, now, by)).view.number).toBe(3);
  });

  it('is given up by name when the server has refused it and the person asks again', async () => {
    const { core, entry, start, keep } = await kept();
    const one = keep(await addPasskey(core, 1, now));
    await expect(core.lists.release(entry)).rejects.toMatchObject(refused('list_invalid'));
    keep(await core.lists.release(one.entry));
    const again = await start();
    keep(await again.lists.release(one.entry));
    const two = keep(await addPasskey(again, 1, now + 9));
    expect(two.entry).not.toEqual(one.entry);
    keep(await again.lists.accepted(two.entry));
    expect(await again.lists.contact(ADA, now)).toMatchObject({ isOwnSecond: false });

    // The server had kept it all the same. The device knows it again and can say so.
    const twice = { state: 'fraud', isOwnSecond: true };
    const input = { account: ADA, entries: [entry, one.entry], proof: null, handle: null, now };
    expect(keep(await again.lists.learn(input)).contact).toMatchObject(twice);
    expect(await (await start()).lists.contact(ADA, now)).toMatchObject(twice);
  });

  it('is over when another device was faster', async () => {
    const { old, fresh, entries } = await both();
    const mine = await addPasskey(old, 1, now);
    const theirs = (await fresh.lists.replace(now)).entry;
    await learn(old, ADA, [...entries, theirs]);
    await expect(old.lists.accepted(mine.entry)).rejects.toThrow();
    const next = (await addPasskey(old, 1, now)).entry;
    expect((await old.lists.accepted(next)).list.number).toBe(4);
  });
});
