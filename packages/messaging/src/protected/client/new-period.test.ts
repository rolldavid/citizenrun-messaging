import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { lyingServer, World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { ServerRefusal } from './http-post.ts';

// A chat that lost a change goes on in a new period. Whatever becomes of the request for it, this device
// is never left between the two.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

/** Ben has lost a change of the chat, and is about to begin its second period. */
async function lost(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await ann.engine.sync();
  ben.kill();
  world.office.now += 15 * 86_400;
  await ann.restart();
  await ann.write(chat, 'three');
  const envelopes = world.office.chats.get(chat)?.envelopes ?? [];
  world.office.end(chat, envelopes.findLast(({ kind }) => kind === 'change')?.place ?? 0);
  return { ann, ben, chat };
}
async function bothWrite({ ann, ben, chat }: Awaited<ReturnType<typeof lost>>): Promise<void> {
  expect(ben.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
  await ben.write(chat, 'from ben');
  await ann.engine.sync();
  await ann.write(chat, 'from ann');
  await world.pass(600);
  await ben.engine.sync();
  expect(await ann.reads(chat)).toContain('other: from ben');
  expect(await ben.reads(chat)).toContain('other: from ann');
}

describe('a new period', () => {
  it('is begun again after the server has refused it', async () => {
    const all = await lost();
    let refusals = 0;
    world.office.fault = (route) => {
      if (!route.endsWith('/periods') || refusals > 0) return null;
      refusals += 1;
      return new ServerRefusal(409, 'epoch_over');
    };
    await all.ben.restart();
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    expect(refusals).toBe(1);
    await bothWrite(all);
  });

  it('is known as its own when the answer was lost', async () => {
    const all = await lost();
    let losses = 0;
    world.office.fault = (route) => {
      if (!route.endsWith('/periods') || losses > 0) return null;
      losses += 1;
      return 'unanswered';
    };
    await all.ben.restart();
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    expect(losses).toBe(1);
    await bothWrite(all);
  });
});

describe('a place the server tells for a text', () => {
  it('hides no other text without a line', async () => {
    let isLying = false;
    lyingServer(world, (_account, route, answer: { place?: number }) =>
      isLying && route.endsWith('/texts') ? { ...answer, place: (answer.place ?? 0) - 1 } : answer,
    );
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await ann.engine.sync();
    world.office.hasFrames = false;
    await ben.write(chat, 'two');
    // It stands behind the text of Ben, and the server names the place of that one.
    isLying = true;
    await ann.write(chat, 'three');
    isLying = false;
    await ann.engine.sync();
    const read = await ann.reads(chat);
    expect(read).toContain('me: three');
    expect(read.includes('other: two') || read.includes('(missing)')).toBe(true);
  });
});
