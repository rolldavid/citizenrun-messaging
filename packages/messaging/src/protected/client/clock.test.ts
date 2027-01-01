import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// A clock that is wrong by days: nobody is accused for it, the person hears of it, and everything goes on
// once it is right.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});
const DAY = 86_400;
const deviceOf = (who: Device) => chatsOf(who.engine).device(null);

describe('a device whose clock is days ahead', () => {
  it('signs its first entry again once the clock is right', async () => {
    const ann = await world.device('ann', 'iPhone', (device) => {
      device.clockOff = 5 * DAY;
    });
    expect(await deviceOf(ann)).toMatchObject({ isClockWrong: true });
    expect(world.office.people.get(ann.account)?.entries ?? []).toEqual([]);
    ann.clockOff = 0;
    await ann.restart();
    await world.pass(600);
    expect(await deviceOf(ann)).toMatchObject({ state: 'active', isClockWrong: false });
    expect(ann.engine.state).toBe('ready');
  });

  it('starts fresh once the clock is right', async () => {
    const ann = await world.device('ann');
    ann.kill();
    const again = await world.device('ann', 'New phone');
    again.clockOff = 5 * DAY;
    await again.engine.startFresh().catch(() => undefined);
    expect(await deviceOf(again)).toMatchObject({ isClockWrong: true });
    again.clockOff = 0;
    await again.engine.startFresh();
    await world.pass(60);
    expect(await deviceOf(again)).toMatchObject({ state: 'active', isClockWrong: false });
  });
});

describe('a device whose clock is days behind', () => {
  it('waits, says that its clock may be wrong, and goes on once it is right', async () => {
    const ann = await world.device('ann');
    const ben = await world.device('ben');
    ann.clockOff = -5 * DAY;
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'hello');
    await world.pass(60);
    // One list alone may be wrong itself, or false.
    expect(await deviceOf(ann)).toMatchObject({ isClockWrong: false });
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({
      state: 'waiting',
      waitsFor: { reason: 'lists_missing' },
    });
    const cleo = await world.device('cleo');
    await ann.write(await ann.engine.begin(cleo.account), 'hello');
    await world.pass(3_600);
    expect(await deviceOf(ann)).toMatchObject({ isClockWrong: true });
    expect((await ann.engine.kept.outgoing(chat))[0]).toMatchObject({
      state: 'waiting',
      waitsFor: { reason: 'clock_wrong' },
    });
    expect(ann.engine.state).toBe('ready');
    ann.clockOff = 0;
    await world.pass(1_800);
    await ann.engine.sync();
    // By the right clock the text is days old: its author is asked before it goes.
    const [text] = await ann.engine.kept.outgoing(chat);
    expect(text).toMatchObject({ state: 'ask_again' });
    await ann.engine.sendAgain(text?.message ?? '');
    await world.pass(60);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: hello']);
    expect(await deviceOf(ann)).toMatchObject({ isClockWrong: false });
  });
});

describe('a code that ran out', () => {
  it('is no false code, and another one can be shown', async () => {
    const ann = await world.device('ann');
    const web = await world.device('ann', 'Browser');
    await chatsOf(web.engine).showCode(null);
    await world.pass(1_300);
    expect(await deviceOf(web)).toMatchObject({ state: 'linking', hasCodeFailed: false });
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(60);
    expect(await deviceOf(web)).toMatchObject({ state: 'active', hasCodeFailed: false });
  });
});
