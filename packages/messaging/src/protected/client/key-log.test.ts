import { afterEach, describe, expect, it } from 'vitest';
import type { LogState } from '../types.ts';
import { fakeHash, fakeLogProof } from '../testing/fake-core.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';

// The server keeps the log of keys, and this client does not read it yet: it carries no key of the log, so
// nothing in a proof can be checked. The chats go on beside it as if it was not there.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const state: LogState = { epoch: 1, root: fakeHash('the first epoch') };
function logIsOn(proves: 'when_asked' | 'always'): void {
  world.office.proves = proves;
  world.office.prove = (account, views, now) => {
    const values = views.map(({ identity, number }) => ({
      value: { type: 'account' as const, identity, number, listHash: fakeHash('a list') },
      epoch: 1,
    }));
    return fakeLogProof({ type: 'account', account }, values, state, now);
  };
}
async function write(ann: Device, ben: Device, words: string): Promise<void> {
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, words);
  await ben.engine.sync();
  if (ben.chat(chat).waitsForYes) await ben.engine.accept(chat);
  await ben.write(chat, `${words}, too`);
  await ann.engine.sync();
  await world.settled();
  expect(await ben.reads(chat)).toContain(`other: ${words}`);
  expect(await ann.reads(chat)).toContain(`other: ${words}, too`);
  expect(ann.engine.state).toBe('ready');
  expect(ben.engine.state).toBe('ready');
}

describe('a log of keys that this client does not read', () => {
  it.each(['when_asked', 'always'] as const)(
    'stops no chat of two when it is on from the first minute, and proofs come %s',
    async (proves) => {
      logIsOn(proves);
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      await write(ann, ben, 'one');
      await world.pass(25 * 3_600);
      await write(ann, ben, 'two');
    },
  );
  it.each(['when_asked', 'always'] as const)(
    'stops none that is there when it is switched on, and off again, and proofs come %s',
    async (proves) => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      await write(ann, ben, 'one');
      logIsOn(proves);
      await ben.engine.startFresh();
      await write(ann, ben, 'two');
      await write(ben, await world.device('cat'), 'three');
      await ann.restart();
      await write(ann, ben, 'four');
      world.office.proves = 'never';
      await write(ann, ben, 'five');
    },
  );
});
