import { describe, expect, it } from 'vitest';
import { ServerRefusal } from '../client/http-post.ts';
import { Office } from './office.ts';

// Whatever a client asks this server for can fail, or be late, or never be answered. A call that went past
// the one place where that is decided would be one no test ever holds up.

const ID = '00000000-0000-4000-8000-000000000001';
const me = { account: ID, session: ID, device: () => ID, onFrame: () => undefined };
/** One of each, with what it is called with. A new one is asked for by the type and by the test. */
const calls = (office: Office) => {
  const all = office.host(me);
  const given: Record<Exclude<keyof typeof all, 'now'>, () => Promise<unknown>> = {
    request: () =>
      all.request({ method: 'GET', path: '/chat-queues', query: {}, body: null, mostBytes: 1_000 }),
    block: () => all.block(ID, true),
    download: () => all.download('https://files.test/one', 1_000),
    accept: () => all.accept(ID, ID),
  };
  expect([...Object.keys(given), 'now'].sort()).toEqual(Object.keys(all).sort());
  return Object.entries(given);
};

describe('the server of the tests', () => {
  it('answers nothing past the place where a request can fail or be late', async () => {
    const names = calls(new Office(1_800_000_000)).map(([name]) => name);
    for (const name of names) {
      const office = new Office(1_800_000_000);
      const call = calls(office).find(([one]) => one === name)?.[1];
      const passed: string[] = [];
      office.onItsWay = (route) => {
        passed.push(route);
        return Promise.resolve();
      };
      office.fault = () => new ServerRefusal(418, 'held', null);
      await expect(call?.()).rejects.toMatchObject({ code: 'held' });
      expect(passed).toHaveLength(1);
      office.fault = () => 'lost';
      await expect(call?.()).rejects.toThrow('no answer');
      expect([...office.blocks]).toEqual([]);
    }
  });
});
