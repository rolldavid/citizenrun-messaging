import { expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { chatsOf } from '../../protected/client/chats.ts';
import { PROTECTED_LIMITS } from '../../protected/types.ts';
import { kit, useKit } from '../../protected/testing/kit.ts';
import { WorldAt } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import { checksOfTests, useChecks } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { builtChecks, realKit } from './testing/real-core.ts';
import { protectedDatabase } from './testing/world.ts';
import { TREE_PIECE_INLINE_BYTES } from './trees.ts';

// Only the real core makes a tree of the real size: the devices of two people are one piece of it.

useKit(realKit);
useChecks({ ...builtChecks, hashOf: realKit.hashOf });
const db = protectedDatabase();

it('takes every device two people can have into their chat', { timeout: 120_000 }, async () => {
  const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), 1);
  kit().goesBy?.(() => world.office.now);
  const link = async (old: Device, name: string): Promise<Device> => {
    const fresh = await world.device(name, 'Browser');
    const { text } = await chatsOf(fresh.engine).showCode(null);
    const { request } = await chatsOf(old.engine).readCode({ text });
    await chatsOf(old.engine).connect({ request });
    await world.pass(60);
    return fresh;
  };
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'first');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  const all = [ann, ben];
  for (let more = 1; more < PROTECTED_LIMITS.devicesPerAccount; more += 1) {
    all.push(await link(ann, 'ann'));
    await ann.write(chat, `ann with ${more + 1}`);
    all.push(await link(ben, 'ben'));
    await ben.write(chat, `ben with ${more + 1}`);
    // Far from the most changes of an hour.
    await world.pass(3_600);
  }
  await ann.write(chat, 'to all');
  await world.pass(60);
  expect(all).toHaveLength(2 * PROTECTED_LIMITS.devicesPerAccount);
  for (const one of all) {
    expect((await one.reads(chat)).at(-1)).toMatch(/: to all$/);
  }
  const [largest] = await db().execute<{ bytes: number }>(
    sql`select max(bytes)::int as bytes from chat_tree_pieces`,
    'objects',
  );
  expect(largest?.bytes).toBeGreaterThan(48 * 1024);
  expect(largest?.bytes).toBeLessThan(TREE_PIECE_INLINE_BYTES * 0.6);
  expect(world.office.broken).toEqual([]);
  expect(world.unforeseen).toEqual([]);
});
