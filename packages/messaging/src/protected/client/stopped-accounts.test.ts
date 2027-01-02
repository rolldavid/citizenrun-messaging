import { afterEach, expect, it, vi } from 'vitest';
import { World } from '../testing/world.ts';

// A closed account is gone for good, and a suspended one may come back. What the server says of somebody goes
// to the core as that, for in a group somebody else leads after a closed owner, and after a suspended one nobody.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

it.each([
  ['closed', { isClosed: true, isSuspended: false }, [true]],
  ['suspended', { isClosed: false, isSuspended: true }, [false]],
  ['neither', { isClosed: false, isSuspended: false }, []],
  ['one of the two, by a server of before', { isClosed: true }, [false]],
  ['neither, by a server of before', { isClosed: false }, []],
])('an account that is %s', async (_name, said, told) => {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'first');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  const { chats } = ann.engine.core;
  const absent = vi.spyOn(chats, 'absent');
  world.office.stopped.set(ben.account, said);
  const person = world.office.people.get(ben.account);
  // The server has one count for all of it, and the one of a chat is never below the day somebody came into it.
  if (person !== undefined) person.version = ann.chat(chat).newestLists + 1;
  await ann.engine.sync();
  await ann.write(chat, 'second');
  await world.settled();
  expect(absent).toHaveBeenCalled();
  const stopped = absent.mock.lastCall?.[3] ?? [];
  expect(stopped).toEqual(told.map((isClosed) => ({ account: ben.account, isClosed })));
});
