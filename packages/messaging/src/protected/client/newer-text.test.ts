import { afterEach, describe, expect, it } from 'vitest';
import { fakeCores } from '../testing/fake-core.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// One of the two has a newer application, whose texts the older one cannot read. The older one must not pass
// them: what it has passed no application of that device ever reads again.

const HOUR = 3_600;
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

const [older, newer] = [1, 2].map((textVersion) => fakeCores({ textVersion }));
const has = async (who: Device, version: typeof older): Promise<void> => {
  who.openCore = version ?? null;
  await who.restart();
};
/** They have written to each other. Ann has the newer application since, and Ben has not. */
async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const old = (device: Device): void => {
    device.openCore = older ?? null;
  };
  const ann = await world.device('ann', undefined, old);
  const ben = await world.device('ben', undefined, old);
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await ann.write(chat, 'three');
  await world.pass(60);
  await has(ann, newer);
  return { ann, ben, chat };
}
const standsStill = async (who: Device): Promise<boolean> =>
  (await chatsOf(who.engine).list(null)).some(({ isTooOld }) => isTooOld);
const hours = async (count: number, ...all: Device[]): Promise<void> => {
  for (let hour = 0; hour < count; hour += 1) {
    for (const one of all) await one.engine.look();
    await world.pass(HOUR);
  }
};

describe('a text of a newer version', () => {
  it('is waited before, and is read once after the update, with what came behind it', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'four');
    await ann.write(chat, 'five');
    await hours(3, ben, ann);
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'other: three']);
    expect(await standsStill(ben)).toBe(true);
    // The same application, opened again and again, finds the same text there.
    for (let time = 0; time < 3; time += 1) await ben.restart();
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'other: three']);
    expect(await standsStill(ben)).toBe(true);
    await has(ben, newer);
    await hours(1, ben, ann);
    const all = ['other: one', 'me: two', 'other: three', 'other: four', 'other: five'];
    expect(await ben.reads(chat)).toEqual(all);
    expect(await standsStill(ben)).toBe(false);
    await ben.write(chat, 'six');
    await hours(1, ben, ann);
    expect(await ann.reads(chat)).toContain('other: six');
  });

  it('stands in one answer with texts that are read', async () => {
    const { ann, ben, chat } = await pair();
    await has(ann, older);
    ben.kill();
    await ann.write(chat, 'four');
    await has(ann, newer);
    await ann.write(chat, 'five');
    await ben.open();
    await ben.engine.sync();
    await world.settled();
    const before = ['other: one', 'me: two', 'other: three', 'other: four'];
    expect(await ben.reads(chat)).toEqual(before);
    await has(ben, newer);
    expect(await ben.reads(chat)).toEqual([...before, 'other: five']);
  });

  it('is not lost by what this person writes meanwhile, and that goes after the update', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'four');
    await ben.engine.sync();
    world.office.asked(null);
    await ben.write(chat, 'mine');
    await hours(3, ben, ann);
    expect(await ann.reads(chat)).not.toContain('other: mine');
    const asked = world.office.asked(ben.account);
    expect(asked.filter((route) => route.endsWith('/texts'))).toEqual([]);
    await has(ben, newer);
    await hours(1, ben, ann);
    expect((await ben.reads(chat)).filter((line) => line === 'other: four')).toHaveLength(1);
    expect((await ann.reads(chat)).filter((line) => line === 'other: mine')).toHaveLength(1);
  });

  it('in a request is not lost when this person says yes before the update', async () => {
    const old = (device: Device): void => {
      device.openCore = older ?? null;
    };
    const ann = await world.device('ann', undefined, old);
    const ben = await world.device('ben', undefined, old);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await has(ann, newer);
    await ann.write(chat, 'two');
    await ben.engine.sync();
    // The core stores the chat with the yes, and must not have gone on in it.
    await ben.engine.accept(chat);
    await hours(1, ben);
    await has(ben, newer);
    expect(await ben.reads(chat)).toEqual(['other: one', 'other: two']);
  });

  it('is asked for once by the same application', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'four');
    await ben.engine.sync();
    world.office.asked(null);
    await hours(12, ben);
    const asked = world.office.asked(ben.account);
    expect(asked.filter((route) => route === 'POST /chat-queues/envelopes')).toEqual([]);
  });

  it('that was taken back before the update holds up nothing', async () => {
    const { ann, ben, chat } = await pair();
    const four = await ann.write(chat, 'four');
    await ben.engine.sync();
    await ann.engine.remove(chat, four);
    await ann.write(chat, 'five');
    await has(ben, newer);
    await hours(1, ben, ann);
    expect(await ben.reads(chat)).toContain('other: five');
    expect(await standsStill(ben)).toBe(false);
  });

  it.each([false, true])(
    'in a deleted chat shows that something is there once more comes, opened again: %s',
    async (isRestarted) => {
      const { ann, ben, chat } = await pair();
      await ann.write(chat, 'four');
      await hours(1, ben, ann);
      expect(await standsStill(ben)).toBe(true);
      await chatsOf(ben.engine).deleteChat({ chat: ben.shown(chat) });
      await hours(2, ben, ann);
      // What he has deleted stays away.
      expect(await chatsOf(ben.engine).list(null)).toEqual([]);
      if (isRestarted) await ben.restart();
      await hours(1, ben, ann);
      expect(await chatsOf(ben.engine).list(null)).toEqual([]);
      await ann.write(chat, 'five');
      await hours(1, ben, ann);
      expect(await chatsOf(ben.engine).list(null)).toMatchObject([
        { other: ann.account, isTooOld: true, last: null },
      ]);
      await has(ben, newer);
      await hours(1, ben, ann);
      expect(await ben.reads(chat)).toContain('other: five');
      expect(await ben.reads(chat)).not.toContain('other: three');
      expect(await standsStill(ben)).toBe(false);
    },
  );

  it.each([
    ['', null],
    [', whose answer is lost', 'unanswered' as const],
  ])('before a change of this device%s: the change counts after the update', async (_, fault) => {
    const old = (device: Device): void => {
      device.openCore = older ?? null;
    };
    const ann = await world.device('ann', undefined, old);
    const ben = await world.device('ben', undefined, old);
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await ben.engine.sync();
    await ben.engine.accept(chat);
    await has(ann, newer);
    const moment = { came: false };
    world.office.onItsWay = async (route, device, isAnswer) => {
      if (moment.came || isAnswer || device !== ben.id || !route.endsWith('/changes')) return;
      moment.came = true;
      await ann.write(chat, 'two');
      if (fault !== null) world.office.fault = (of) => (of === route ? fault : null);
    };
    await ben.write(chat, 'three');
    // Its keys are renewed once the first text is away.
    for (let hour = 0; hour < 48 && !moment.came; hour += 1) await hours(1, ben);
    world.office.fault = () => null;
    expect(moment.came).toBe(true);
    await hours(1, ben, ann);
    await ann.write(chat, 'four');
    await hours(2, ann, ben);
    expect(await standsStill(ben)).toBe(true);
    await has(ben, newer);
    await hours(3, ben, ann);
    const all = ['other: one', 'me: three', 'other: two', 'other: four'];
    expect(await ben.reads(chat)).toEqual(all);
    expect(await ann.reads(chat)).toEqual(['me: one', 'other: three', 'me: two', 'me: four']);
  });

  it('in one chat does not hold up another one', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'four');
    const carl = await world.device('carl', undefined, (device) => {
      device.openCore = older ?? null;
    });
    await carl.write(await carl.engine.begin(ben.account), 'hello');
    await hours(2, ben);
    const list = await chatsOf(ben.engine).list(null);
    expect(list.map(({ other, isTooOld }) => [other, isTooOld])).toEqual(
      expect.arrayContaining([
        [ann.account, true],
        [carl.account, false],
      ]),
    );
  });
});
