import { expect, it, describe } from 'vitest';

import { kit } from '../testing/kit.ts';
import { World } from '../testing/world.ts';

describe('a server that lies once', () => {
  it('puts a false Ben in his place, and is honest again: both read each other', async () => {
    const world = new World();
    const { office } = world;
    const ada = await world.device('ada');
    const ben = await world.device('ben');
    const chat = await ada.engine.begin(ben.account);
    const round = async () => {
      for (const one of [ada, ben, ada, ben]) {
        await one.engine.sync();
        await world.settled();
      }
    };
    await ada.write(chat, 'one');
    await round();
    await ben.engine.accept(chat);
    await ben.write(chat, 'two');
    await round();
    const { entries = [] } = office.people.get(ben.account) ?? {};
    const say = (given: readonly string[], version: number) => {
      office.people.set(ben.account, { entries: [...given], version });
      for (const one of office.chats.values()) {
        if (one.people.has(ben.account)) one.people.set(ben.account, version);
      }
    };
    const input = { account: ben.account, deviceClass: 'web', keep: 'session' } as const;
    const stranger = await kit().cores(900)({ ...input, records: [], log: null });
    await stranger.begin(office.now);
    const false1 = Buffer.from((await stranger.lists.first(office.now)).entry);
    say([false1.toString('base64url')], 9_000);
    await ada.write(chat, 'three');
    await world.pass(60);
    const seen = await ada.engine.core.lists.contact(ben.account, office.now);
    expect(seen.identityChangedAt).not.toBeNull();
    say(entries, 9_001);
    await world.pass(60);
    await ada.write(chat, 'four');
    await world.pass(300);
    await round();
    // Ben could not follow the change that took him out, so one of them begins the chat anew.
    await ada.write(chat, 'five');
    await world.pass(300);
    await round();
    await ben.write(chat, 'six');
    await world.pass(300);
    await round();
    const now = await ada.engine.core.lists.contact(ben.account, office.now);
    expect(now.list?.devices.map(({ device }) => device)).toEqual([ben.id]);
    expect((await ben.reads(chat)).slice(-2)).toEqual(['other: five', 'me: six']);
    expect((await ada.reads(chat)).slice(-2)).toEqual(['me: five', 'other: six']);
    expect(world.unforeseen).toEqual([]);
  });
});
