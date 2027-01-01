import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Fault } from '../testing/office.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// Whatever a server answers, or when nobody does: a device that has just written and has a sealed copy asks no more
// often than so. One wrong answer to every device at once must not become a storm.

const FIRST_MINUTE = 20;
const AN_HOUR = 70;
/** "Somebody else was faster" is an answer after which it looks again at once, a few times. */
const BESIDE_OTHERS = { first: 40, hour: 150 };

let world = new World();
afterEach(() => {
  world = new World();
});

async function talk(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(3_600);
  return { ann, ben, chat };
}
const no =
  (status: number, code: string, after: number | null = null) =>
  (): Fault =>
    new ServerRefusal(status, code, after);
const ANSWERS: Record<string, () => Fault> = {
  'no connection': () => 'lost',
  'an answer that never arrives': () => 'unanswered',
  'signed out': no(401, 'unauthorized'),
  'too old': no(426, 'upgrade_required'),
  'too many requests, and no time': no(429, 'rate_limited'),
  'too many requests, for a second': no(429, 'rate_limited', 1),
  paused: no(503, 'protected_paused'),
  broken: no(500, 'internal'),
  'a bad gateway': no(502, 'bad_gateway'),
  forbidden: no(403, 'forbidden'),
  'not found': no(404, 'not_found'),
  'a conflict': no(409, 'list_changed'),
  refused: no(400, 'invalid_request'),
};
/** A server that says so has read the text, and does not want it. */
const NOES = ['forbidden', 'not found', 'a conflict', 'refused'];
const MOMENTS: Record<string, (ann: Device, chat: Uuid) => Promise<unknown>> = {
  'a text that was just sent': async (ann, chat) => {
    await ann.write(chat, 'three');
    await world.pass(2);
  },
  'a text that is not sent yet': (ann, chat) => {
    void ann.write(chat, 'three').catch(() => undefined);
    return Promise.resolve();
  },
  'a wish to leave': async (ann, chat) => {
    void chatsOf(ann.engine)
      .leave({ withoutCopy: false })
      .catch(() => undefined);
    await world.settled();
    void ann.write(chat, 'three').catch(() => undefined);
  },
};

/** Of both of them together, whatever they are for. */
const TIMERS_AN_HOUR = 400;
describe.each(Object.keys(MOMENTS))('a device with %s', (moment) => {
  it.each(Object.keys(ANSWERS))('asks no more often than so for an hour: %s', async (answer) => {
    const { ann, ben, chat } = await talk();
    const isBeside = answer === 'a conflict';
    const most = isBeside ? BESIDE_OTHERS : { first: FIRST_MINUTE, hour: AN_HOUR };
    let asked = 0;
    let timers = 0;
    const later = world.later.bind(world);
    world.later = (seconds, work) => {
      timers += 1;
      // What only waits for nothing at all, again and again, asks nobody and never ends either.
      if (timers > 2 * TIMERS_AN_HOUR) ann.kill();
      return later(seconds, work);
    };
    const isSent = moment === 'a text that was just sent';
    const fails = (): void => {
      world.office.fault = (_, device) => {
        if (device !== ann.id) return null;
        asked += 1;
        // A storm ends the device: a loop without a pause would never let the test end.
        if (asked > 2 * most.hour) {
          ann.kill();
          return 'lost';
        }
        return ANSWERS[answer]?.() ?? null;
      };
    };
    if (!isSent) fails();
    await MOMENTS[moment]?.(ann, chat);
    if (isSent) fails();
    await world.pass(60);
    const first = asked;
    await world.pass(3_600);
    expect([first <= most.first, asked <= most.hour, first, asked]).toEqual([
      true,
      true,
      first,
      asked,
    ]);
    expect(timers).toBeLessThanOrEqual(TIMERS_AN_HOUR);
    // And all of it goes on by itself when the server is well again. What was refused stays with its author.
    world.office.fault = () => null;
    await world.pass(3 * 3_600);
    const isThere = (await ben.reads(chat)).includes('other: three');
    const isRefused = !isSent && NOES.includes(answer);
    expect([answer, isThere || isRefused]).toEqual([answer, true]);
    if (moment !== 'a wish to leave' && !isThere) {
      expect(await ann.reads(chat)).toContainEqual(expect.stringContaining('three'));
    }
  });
});

describe('a passkey that was added and never checked', () => {
  it('leaves nothing to do when the other one goes, and brings all of it after its touch', async () => {
    const { ann, ben, chat } = await talk();
    const [old] = (await ann.engine.places.copy()).recovery.passkeys;
    world.office.fault = (route) => (route === 'GET /chat-copy' ? 'lost' : null);
    await expect(ann.engine.places.addPasskey(ann.touch(2))).rejects.toThrow();
    world.office.fault = () => null;
    await ann.engine.places.checkPasskey(ann.touch(1));
    await ann.engine.places.removePasskey(old?.device ?? '');
    expect((await ann.engine.places.copy()).recovery.state).toBe('unfinished');
    let timers = 0;
    const later = world.later.bind(world);
    world.later = (seconds, work) => {
      timers += 1;
      if (timers > 1_000) ann.kill();
      return later(seconds, work);
    };
    await ben.write(chat, 'meanwhile');
    await world.pass(120);
    expect(timers).toBeLessThan(100);
    expect(await ann.reads(chat)).toContain('other: meanwhile');
    await ann.engine.places.checkPasskey(ann.touch(2));
    await world.pass(600);
    const { id } = ann;
    ann.kill();
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(2), id);
    await world.pass(600);
    expect(await fresh.reads(chat)).toContain('other: meanwhile');
  });
});
