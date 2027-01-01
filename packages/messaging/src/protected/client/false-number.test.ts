import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lyingServer, World } from '../testing/world.ts';
import type { QueueAnswer, Uuid } from '../types.ts';

// A server that lost the last texts has a new period of somebody else, with a good invitation, and says
// another number of it. When it says the right one again, both write to each other again.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const WHERE = ['nowhere', 'in the list', 'at the envelopes', 'in both'] as const;
const cases = WHERE.flatMap((where) =>
  [2, 3, 40].flatMap((says) => [false, true].map((isHers) => [where, says, isHers] as const)),
);
type Answers = {
  queues?: (Pick<QueueAnswer, 'chat' | 'period'> & {
    envelopes?: { period: number }[];
  })[];
};

describe('a period that the server names by a false number', () => {
  it.each(cases)(
    'keeps nobody out for good: %s, as %i, and she has prepared one herself: %s',
    async (where, says, isHers) => {
      const [ann, ben] = [await world.device('ann'), await world.device('ben')];
      const { office } = world;
      const chat = await ann.engine.begin(ben.account);
      await ann.write(chat, 'one');
      await ben.engine.sync();
      await ben.engine.accept(chat);
      await ben.write(chat, 'two');
      await world.pass(60);
      const before = structuredClone(office.chats.get(chat));
      if (before === undefined) throw new Error('There is no chat.');
      const cuts = (device: Uuid): 'lost' | null => (device === ann.id ? 'lost' : null);
      office.fault = (_route, device) => (isHers ? null : cuts(device));
      await ben.write(chat, 'lost of his');
      if (isHers) await ann.write(chat, 'lost of hers');
      await world.pass(10);
      office.chats.set(chat, before);
      if (isHers) {
        // She begins anew and it does not arrive. Meanwhile his does.
        office.fault = (route, device) =>
          device !== ann.id || route.endsWith('/periods') ? 'lost' : null;
        await ann.engine.look();
        await world.pass(30);
      }
      office.fault = (_route, device) => cuts(device);
      await ben.engine.look();
      await world.pass(30);
      expect(office.chats.get(chat)?.period).toBe(2);

      let isLying = true;
      lyingServer(world, (account, route, answer: never) => {
        if (!isLying || account !== ann.account) return answer;
        const said = structuredClone(answer) as Answers;
        for (const queue of said.queues ?? []) {
          if (queue.chat !== chat) continue;
          const isList = where === 'in the list' || where === 'in both';
          if (route === 'GET /chat-queues' && isList) queue.period = says;
          const isInside = where === 'at the envelopes' || where === 'in both';
          for (const one of (isInside ? queue.envelopes : undefined) ?? [])
            if (one.period === 2) one.period = says;
        }
        return said;
      });
      await ann.restart();
      office.fault = () => null;
      for (let at = 0; at < 3; at += 1) {
        await ann.engine.look();
        await world.pass(600);
      }
      isLying = false;

      const hours = async (count: number): Promise<void> => {
        for (let hour = 0; hour < count; hour += 1) {
          for (const who of [ann, ben]) {
            await who.engine.look();
            await world.settled();
          }
          await world.pass(3_600);
        }
      };
      await hours(3);
      await ann.write(chat, 'from her');
      await ben.write(chat, 'from him');
      await hours(48);
      await ann.write(chat, 'last of hers');
      await ben.write(chat, 'last of his');
      await hours(3);
      expect(await ann.reads(chat)).toContain('other: last of his');
      expect(await ben.reads(chat)).toContain('other: last of hers');
    },
  );
});
