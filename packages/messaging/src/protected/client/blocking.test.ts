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

/**
 * Orders in which a word is said here (`press`), said on another device (`phone`), told by a report of the
 * chats themselves, and heard from a list. `+` blocks and `-` unblocks. Of a press the server and the chats
 * can hear at two times: `server` and `yes`. At the end the server is asked for the list once more.
 */
const ORDERS: readonly (readonly [steps: string, isBlocked: boolean])[] = [
  ['press+', true],
  ['press+ press-', false],
  ['press+ press- press+', true],
  ['ask answer press+ arrives', true],
  ['press+ ask answer press- arrives', false],
  ['ask server+ answer arrives yes+', true],
  ['ask server+ answer yes+ arrives', true],
  ['press+ ask server- answer arrives yes-', false],
  ['ask answer press+ press- arrives', false],
  ['press+ server- phone+ yes-', true],
  ['press+ ask server- phone+ answer yes- arrives', true],
  ['server+ phone- yes+', false],
  ['lost report press-', false],
  ['unanswered report press-', false],
  ['held report press- go', false],
  ['lost report press- phone+', true],
  ['lost press+ press- phone+', true],
  ['lost press+ phone-', false],
  ['lost report server+ ask answer press- arrives', false],
  ['unanswered report ask answer arrives phone-', false],
  ['lost report ask answer arrives', true],
  ['unanswered report ask answer arrives phone- press+', true],
  ['held report server+ ask answer arrives press- go', false],
  // The list is older than the word that waits, and agrees with it by chance.
  ['press+ ask answer press- lost report arrives', true],
];

describe('the last word about somebody holds', () => {
  it.each(ORDERS)('%s', async (steps, isBlocked) => {
    const { ann, ben, chats, stands } = await pair();
    const person = ben.account;
    const name = `${ann.account} ${person}`;
    const server = (is: boolean): void => {
      if (is) world.office.blocks.add(name);
      else world.office.blocks.delete(name);
    };
    let asked = '';
    let people: string[] = [];
    let go = (): void => undefined;
    for (const step of steps.split(' ')) {
      const is = step.endsWith('+');
      if (step === 'lost' || step === 'unanswered') {
        world.office.fault = (route) => (route === BLOCK ? step : null);
      } else if (step === 'held') {
        const held = new Promise<void>((done) => {
          go = done;
        });
        world.office.onItsWay = (route, _device, isAnswer) =>
          route === BLOCK && !isAnswer ? held : Promise.resolve();
      } else if (step === 'go') go();
      else if (step === 'report') await chats.report({ id: world.newId(), person });
      else if (step === 'ask') asked = await chats.beforeBlocked(null);
      else if (step === 'answer') people = world.office.blocks.has(name) ? [person] : [];
      else if (step === 'arrives') await chats.setBlocked({ asked, people });
      else {
        if (!step.startsWith('yes')) server(is);
        if (/^(press|yes)/.test(step)) await chats.heardBlock({ person, isBlocked: is });
      }
      await world.settled();
    }
    world.office.fault = () => null;
    await later(ann);
    const last = await chats.beforeBlocked(null);
    await chats.setBlocked({ asked: last, people: world.office.blocks.has(name) ? [person] : [] });
    await later(ann);
    expect(stands()).toEqual([isBlocked, isBlocked]);
  });

  it.each(['lost', 'unanswered'] as const)(
    'stands when an older "Unblock" is answered after it, and its own answer was %s',
    async (fault) => {
      const { ann, chats, here, stands } = await pair();
      await here(true);
      await world.settled();
      // "Unblock" on the page of the person. Its answer takes long.
      const person = world.account('ben');
      const pressed = await chats.beforeBlock(null);
      const name = `${ann.account} ${person}`;
      world.office.blocks.delete(name);
      world.office.fault = (route) => (route === BLOCK ? fault : null);
      await chats.report({ id: world.newId(), person });
      await world.settled();
      world.office.fault = () => null;
      await chats.heardBlock({ person, isBlocked: false, pressed });
      await later(ann);
      expect(stands()).toEqual([true, true]);
      // One that is pressed after it counts.
      const again = await chats.beforeBlock(null);
      world.office.blocks.delete(name);
      await chats.heardBlock({ person, isBlocked: false, pressed: again });
      await later(ann);
      expect(stands()).toEqual([false, false]);
    },
  );
});
