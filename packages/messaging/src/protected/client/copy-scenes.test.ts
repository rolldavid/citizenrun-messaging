import { afterEach, expect } from 'vitest';
import { copyScenes } from '../testing/copy-scenes.ts';
import { World } from '../testing/world.ts';

// With the server of tests in memory.

let worlds: World[] = [];
afterEach(() => {
  for (const { unforeseen } of worlds) expect(unforeseen).toEqual([]);
  worlds = [];
});
copyScenes(
  () => {
    const world = new World();
    worlds.push(world);
    return world;
  },
  (_world, chat) => worlds.at(-1)?.office.chats.get(chat)?.envelopes.splice(0),
);
