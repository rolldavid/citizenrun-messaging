import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';

// The server was set back, and both begin the chat anew while nothing that one of them begins gets through.
// A text of the other one may then stand at the very place this device meant for its own beginning. It is no
// beginning of anybody, and least of all this device's: two with different keys for one period would read
// nothing of each other, and both would be told "sent".

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const cases = [1, 2].flatMap((lost) =>
  (['lost', 'unanswered'] as const).flatMap((line) =>
    [true, false].flatMap((isListLost) =>
      [0, 1, 2].flatMap((more) =>
        [true, false].map((isRestarted) => ({ lost, line, isListLost, more, isRestarted })),
      ),
    ),
  ),
);

async function hours(count: number, all: readonly Device[]): Promise<void> {
  for (let hour = 0; hour < count; hour += 1) {
    for (const who of all) {
      await who.engine.look();
      await world.settled();
    }
    await world.pass(3_600);
  }
}
/** Ann and Ben know each other, and the server has lost so many texts of his. */
async function setBack(lost: number): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(5);
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await world.pass(60);
  for (const who of [ann, ben]) await who.engine.look();
  await world.settled();
  const older = structuredClone(world.office.chats.get(chat));
  if (older === undefined) throw new Error('The server has no such chat.');
  for (let at = 0; at < lost; at += 1) await ben.write(chat, `lost ${String(at)}`);
  await world.pass(5);
  await ann.engine.look();
  await world.settled();
  world.office.chats.set(chat, older);
  return { ann, ben, chat };
}

describe('a period that begins while a line is bad', () => {
  it.each(cases)(
    'is the same for both: $lost lost, what he begins is $line, his list too $isListLost, $more more, opened again $isRestarted',
    async ({ lost, line, isListLost, more, isRestarted }) => {
      const { ann, ben, chat } = await setBack(lost);
      world.office.fault = (route, device) => {
        if (device !== ben.id) return null;
        if (route.endsWith('/periods')) return line;
        return isListLost && route === 'GET /chat-queues' ? 'lost' : null;
      };
      for (let at = 0; at <= lost; at += 1) {
        await ann.write(chat, `hers ${String(at)}`);
        await world.settled();
      }
      await world.pass(5);
      await ben.write(chat, 'his');
      await world.pass(20);
      for (let at = 0; at < more; at += 1) {
        await ann.write(chat, `more ${String(at)}`);
        await world.pass(20);
      }
      if (isRestarted) await ben.restart();
      await world.pass(120);
      world.office.fault = () => null;
      await hours(12, [ann, ben]);
      await ann.write(await ann.engine.begin(ben.account), 'from Ann');
      await ben.write(await ben.engine.begin(ann.account), 'from Ben');
      await world.settled();
      await hours(24, [ann, ben]);
      const [hers, his] = [
        await ann.reads(await ann.engine.begin(ben.account)),
        await ben.reads(await ben.engine.begin(ann.account)),
      ];
      expect(hers).toContain('other: from Ben');
      expect(his).toContain('other: from Ann');
      expect(hers).toContain('other: his');
    },
  );
});
