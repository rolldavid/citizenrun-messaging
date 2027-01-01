import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';

// The server's database was put back from a backup, and the devices of two people are ahead of it. The next
// period has a number above every one that ever was, which the server names. Then both write again.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

type Pair = { ann: Device; ben: Device; chat: Uuid };
async function pair(): Promise<Pair> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  return { ann, ben, chat };
}
const periodOf = (chat: Uuid): number => world.office.chats.get(chat)?.period ?? 0;
/** The next period, for the server says that a change is gone which one of them has not read. */
async function goesOn({ ann, ben, chat }: Pair, word: string): Promise<void> {
  ben.kill();
  await world.pass(86_400);
  await ann.write(chat, `${word} of ann`);
  await world.pass(60);
  const found = world.office.chats.get(chat);
  const head = found?.envelopes.at(-1)?.place ?? 0;
  world.office.end(chat, head);
  found?.lostChanges.push(head);
  await ben.restart();
  await world.pass(60);
  await ben.write(chat, `${word} of ben`);
  await world.pass(60);
}
async function bothWrite({ ann, ben, chat }: Pair, words: [string, string]): Promise<void> {
  await ann.write(chat, words[0]);
  await world.pass(3_600);
  await ben.write(chat, words[1]);
  await world.pass(3_600);
  for (const one of [ann, ben]) {
    const lines = (await one.reads(chat)).filter((line) => !line.startsWith('('));
    expect(lines.slice(-2).map((line) => line.replace(/^\w+: /, ''))).toEqual(words);
    expect(one.chat(chat).pending).toBeNull();
  }
}
async function putBack({ ann, ben }: Pair, restore: () => void): Promise<void> {
  for (const one of [ann, ben]) one.kill();
  restore();
  for (const one of [ann, ben]) await one.restart();
}

describe('after a backup was put back', () => {
  it('both write again where they were two periods further than the backup', async () => {
    const all = await pair();
    for (const word of ['two', 'three']) await goesOn(all, word);
    const before = periodOf(all.chat);
    const restore = world.office.backupOf(all.chat);
    for (const word of ['four', 'five']) await goesOn(all, word);
    const last = periodOf(all.chat);
    expect(last).toBe(before + 2);

    await putBack(all, restore);
    await bothWrite(all, ['six', 'seven']);
    expect(periodOf(all.chat)).toBeGreaterThan(last);
  });

  it('they begin the next period where the backup was of the one they are in', async () => {
    const all = await pair();
    const restore = world.office.backupOf(all.chat);
    await bothWrite(all, ['lost', 'lost too']);
    const last = periodOf(all.chat);

    await putBack(all, restore);
    await bothWrite(all, ['two', 'three']);
    await goesOn(all, 'four');
    await bothWrite(all, ['five', 'six']);
    expect(periodOf(all.chat)).toBeGreaterThan(last);
  });

  it('no number of a lying server ends the chat', async () => {
    const all = await pair();
    const { ann, chat } = all;
    const found = world.office.chats.get(chat);
    if (found === undefined) throw new Error('The server has no such chat.');
    await putBack(all, world.office.backupOf(chat));
    const honest = found.nextPeriod;
    const last = Number.MAX_SAFE_INTEGER - 1;
    const now = world.office.chats.get(chat);
    if (now === undefined) throw new Error('The server has no such chat.');
    now.nextPeriod = last;
    await ann.write(chat, 'two');
    await world.pass(3_600);
    expect(periodOf(chat)).toBeLessThan(last);
    expect(ann.chat(chat).pending).toBeNull();
    now.nextPeriod = honest;
    await world.pass(3_600);
    await bothWrite(all, ['three', 'four']);
  });
});
