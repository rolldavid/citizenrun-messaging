import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DevicePackage, Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ServerRefusal } from './http-post.ts';

// A change of a chat that the server refuses, however often it is asked. It is not hurried, the packages of
// the other person's device are not used up, and in the end the person hears that the text did not go.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const DAY = 86_400;
const REFUSED = new ServerRefusal(409, 'list_changed');
const countOf = (asked: readonly string[], end: string): number =>
  asked.filter((route) => route.endsWith(end)).length;
const outgoing = (who: Device, chat: Uuid) => who.engine.kept.outgoing(chat);

/** Ben writes with another device than the one Ann has a chat with. */
async function moved() {
  const [ann, old] = [await world.device('ann'), await world.device('ben', 'Old laptop')];
  const chat = await ann.engine.begin(old.account);
  await ann.write(chat, 'first');
  await old.engine.sync();
  await old.engine.accept(chat);
  await world.pass(60);
  const fresh = await world.device('ben', 'New phone');
  await fresh.engine.startFresh();
  await world.pass(60);
  world.office.asked();
  return { ann, fresh, chat };
}

describe('a change the server refuses each time', () => {
  it('is tried three times with the same package, and then the text is "not sent"', async () => {
    const { ann, fresh, chat } = await moved();
    world.office.fault = (route) => (route.endsWith('/changes') ? REFUSED : null);
    const message = await ann.write(chat, 'one');
    expect(await outgoing(ann, chat)).toMatchObject([{ waitsFor: { reason: 'later' } }]);
    await world.pass(600);
    expect(await outgoing(ann, chat)).toMatchObject([
      { message, state: 'refused', refusal: 'change_lost' },
    ]);
    const asked = world.office.asked(ann.account);
    expect([countOf(asked, '/changes'), countOf(asked, '/chat-packages')]).toEqual([3, 1]);

    // "Retry" is another try, with the package that is here.
    world.office.fault = () => null;
    await ann.engine.sendAgain(message);
    await world.pass(60);
    expect(countOf(world.office.asked(ann.account), '/chat-packages')).toBe(0);
    await fresh.engine.sync();
    expect(await fresh.reads(chat)).toEqual(['other: one']);
    expect(ann.chat(chat)).toMatchObject({ refusals: null, spare: null });
  });

  it('is counted on after the application was closed', async () => {
    const { ann, chat } = await moved();
    world.office.fault = (route) => (route.endsWith('/changes') ? REFUSED : null);
    await ann.write(chat, 'one');
    for (let at = 0; at < 6; at += 1) {
      await ann.restart();
      await world.pass(1);
    }
    await world.pass(600);
    expect(await outgoing(ann, chat)).toMatchObject([{ state: 'refused' }]);
    const asked = world.office.asked(ann.account);
    expect([countOf(asked, '/changes'), countOf(asked, '/chat-packages')]).toEqual([3, 1]);
  });

  it('leaves the next text one try, after a pause, and a new day begins anew', async () => {
    const { ann, chat } = await moved();
    world.office.fault = (route) => (route.endsWith('/changes') ? REFUSED : null);
    await ann.write(chat, 'one');
    await world.pass(600);
    world.office.asked();
    await ann.write(chat, 'two');
    await world.pass(600);
    expect(await outgoing(ann, chat)).toMatchObject([{ state: 'refused' }, { state: 'refused' }]);
    expect(countOf(world.office.asked(ann.account), '/changes')).toBe(1);
    await world.pass(2 * DAY);
    world.office.asked();
    await ann.write(chat, 'three');
    await world.pass(600);
    expect(countOf(world.office.asked(ann.account), '/changes')).toBe(3);
  });

  it('is waiting, and nothing else, while nobody answers', async () => {
    const { ann, fresh, chat } = await moved();
    world.office.fault = (route) => (route.endsWith('/changes') ? 'lost' : null);
    await ann.write(chat, 'one');
    world.office.asked();
    await world.pass(DAY - 3_600);
    expect(await outgoing(ann, chat)).toMatchObject([{ waitsFor: { reason: 'offline' } }]);
    // Everything else is answered, so it is about this chat: asked for with pauses that grow to half an hour.
    const asked = countOf(world.office.asked(ann.account), '/changes');
    expect(asked).toBeLessThan(60);
    expect(asked).toBeGreaterThan(30);
    world.office.fault = () => null;
    await world.pass(1_800);
    await fresh.engine.sync();
    expect(await fresh.reads(chat)).toEqual(['other: one']);
  });

  it('asks for another package when the core cannot use the one it has', async () => {
    const { ann, fresh, chat } = await moved();
    world.office.fault = (route) => (route.endsWith('/changes') ? REFUSED : null);
    const message = await ann.write(chat, 'one');
    await world.pass(600);
    await ann.engine.kept.move((move) => {
      const packages = (move.chat(chat)?.spare?.packages ?? []).map((one): DevicePackage => ({
        ...one,
        package: new Uint8Array(40),
      }));
      move.changeChat(chat, { spare: { packages, since: world.office.now } });
      return Promise.resolve();
    });
    world.office.fault = () => null;
    world.office.asked();
    await ann.engine.sendAgain(message);
    await world.pass(60);
    expect(countOf(world.office.asked(ann.account), '/chat-packages')).toBe(1);
    await fresh.engine.sync();
    expect(await fresh.reads(chat)).toEqual(['other: one']);
  });
});

describe('a chat the server does not let begin', () => {
  it.each([
    ['the first of two people', false],
    ['one after a request that was declined', true],
  ])('ends as "not sent" as well: %s', async (_name, isAnew) => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    if (isAnew) {
      await ann.write(chat, 'hello');
      await ben.engine.sync();
      await ben.engine.deleteChat(chat);
      await world.pass(31 * DAY);
    }
    world.office.fault = (route) => (route === 'POST /protected-chats' ? REFUSED : null);
    world.office.asked();
    const message = await ann.write(chat, 'one');
    await world.pass(DAY / 2);
    const kept = ann.engine.kept.chatOf(chat);
    expect(await outgoing(ann, kept)).toMatchObject([{ message, state: 'refused' }]);
    const asked = world.office.asked(ann.account);
    expect(countOf(asked, '/protected-chats')).toBe(3);
    expect(countOf(asked, '/chat-packages')).toBe(1);
    world.office.fault = () => null;
    await ann.engine.sendAgain(message);
    await world.pass(60);
    await ben.engine.sync();
    const [last] = [...ben.engine.kept.chats.values()]
      .filter(({ kind }) => kind === 'dm')
      .slice(-1);
    expect((await ben.reads(last?.chat ?? chat)).at(-1)).toBe('other: one');
  });
});
