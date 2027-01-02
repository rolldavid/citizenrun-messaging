import { afterEach, expect } from 'vitest';
import { sql } from 'drizzle-orm';
import { copyScenes } from '../../protected/testing/copy-scenes.ts';
import { kit } from '../../protected/testing/kit.ts';
import { WorldAt } from '../../protected/testing/world.ts';
import { checksOfTests } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { protectedDatabase } from './testing/world.ts';

// With the rules of the real server on a database.

const db = protectedDatabase();
let count = 0;
let worlds: WorldAt<Desk>[] = [];
afterEach(() => {
  for (const { unforeseen, office } of worlds)
    expect([unforeseen, office.broken]).toEqual([[], []]);
  worlds = [];
});
copyScenes(
  () => {
    count += 1;
    const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), count);
    worlds.push(world);
    return world;
  },
  (_world, chat) =>
    db().execute(
      sql`update chat_envelopes set bytes = null where queue_id = ${chat}::uuid and kind = 'text'`,
    ),
);
