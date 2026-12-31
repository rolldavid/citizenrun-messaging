import { afterEach, describe, expect, it } from 'vitest';
import { BLOCK } from '../testing/office.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// Somebody is blocked in a chat, and unblocked in another place of the application, or the other way round.
// What this person said last holds, here and on the server.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function pair() {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ben.engine.begin(ann.account);
  await ben.write(chat, 'one');
  await ann.engine.sync();
  await ann.engine.accept(chat);
  await world.settled();
  const chats = chatsOf(ann.engine);
  const name = `${ann.account} ${ben.account}`;
  return {
    ann,
    ben,
    chats,
    /** The application's own page: the server takes it, and then the chats hear of it. */
    elsewhere: async (isBlocked: boolean): Promise<void> => {
      if (isBlocked) world.office.blocks.add(name);
      else world.office.blocks.delete(name);
      await chats.heardBlock({ person: ben.account, isBlocked });
    },
    here: (isBlocked: boolean) => chats.block({ person: ben.account, isBlocked }),
    /** What the server says, and what this device does. */
    stands: () => [world.office.blocks.has(name), ann.engine.kept.blocked.has(ben.account)],
  };
}
const later = async (ann: Device): Promise<void> => {
  for (let at = 0; at < 6; at += 1) {
    await ann.engine.look();
    await world.pass(600);
  }
};

describe('a block that was said in two places', () => {
  it.each([true, false])(
    'is as it was said last, when the word of the chat still waits: %s in the chat',
    async (first) => {
      const { ann, elsewhere, here, stands } = await pair();
      if (!first) await elsewhere(true);
      world.office.fault = (route) => (route === BLOCK ? 'lost' : null);
      await here(first);
      await world.settled();
      await elsewhere(!first);
      world.office.fault = () => null;
      await later(ann);
      expect(stands()).toEqual([!first, !first]);
    },
  );
  it.each([true, false])(
    'is as it was said last, when the word of the chat arrives behind it: %s in the chat',
    async (first) => {
      const { ann, elsewhere, here, stands } = await pair();
      if (!first) await elsewhere(true);
      let go = (): void => undefined;
      const held = new Promise<void>((done) => {
        go = done;
      });
      let isHeld = false;
      world.office.onItsWay = async (route, _device, isAnswer) => {
        if (route !== BLOCK || isAnswer || isHeld) return;
        isHeld = true;
        await held;
      };
      await here(first);
      await world.settled();
      expect(isHeld).toBe(true);
      await elsewhere(!first);
      await world.settled();
      go();
      await world.settled();
      await later(ann);
      expect(stands()).toEqual([!first, !first]);
    },
  );
  it.each([true, false])(
    'is not undone by a list the server made before: %s now',
    async (isBlocked) => {
      const { ann, ben, chats, elsewhere, stands } = await pair();
      if (!isBlocked) await elsewhere(true);
      const asked = await chats.beforeBlocked(null);
      const people = isBlocked ? [] : [ben.account];
      await elsewhere(isBlocked);
      await chats.setBlocked({ asked, people });
      await later(ann);
      expect(stands()).toEqual([isBlocked, isBlocked]);
    },
  );
  it('twice in the chat ends as it was said last, though the first word was slower', async () => {
    const { ann, here, stands } = await pair();
    let go = (): void => undefined;
    const held = new Promise<void>((done) => {
      go = done;
    });
    let count = 0;
    world.office.onItsWay = async (route, _device, isAnswer) => {
      if (route !== BLOCK || isAnswer) return;
      count += 1;
      if (count === 1) await held;
    };
    await here(true);
    await world.settled();
    await here(false);
    await world.settled();
    go();
    await later(ann);
    expect(stands()).toEqual([false, false]);
  });
  it('is told by nobody here when nothing waited', async () => {
    const { ann, elsewhere, stands } = await pair();
    world.office.asked(null);
    let told = 0;
    world.office.onItsWay = (route) => {
      if (route === BLOCK) told += 1;
      return Promise.resolve();
    };
    await elsewhere(true);
    await later(ann);
    expect(told).toBe(0);
    expect(stands()).toEqual([true, true]);
  });
});
