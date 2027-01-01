import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import { ServerRefusal } from './http-post.ts';

// A device leaves packages of keys at the server. The core keeps the keys of each one it has made.

const GIVE = 'POST /chat-devices/packages';
let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

describe('packages the server does not take', () => {
  it('are given again, and no others are made', async () => {
    world.office.fault = (route) => (route === GIVE ? 'lost' : null);
    const ann = await world.device('ann');
    await world.pass(8 * 3_600);
    const asked = world.office.asked().filter((route) => route === GIVE).length;
    expect(asked).toBeGreaterThan(20);
    expect(ann.calls.get('make')).toBe(1);
    world.office.fault = () => null;
    await world.pass(600);
    const left = world.office.packages.get(ann.id) ?? [];
    expect(new Set(left.map((one) => one.package)).size).toBe(left.length);
    expect(left.length).toBeGreaterThan(0);
    expect(ann.calls.get('make')).toBe(1);
    // Somebody new can write.
    const ben = await world.device('ben');
    const chat = await ben.engine.begin(ann.account);
    await ben.write(chat, 'hello');
    await world.pass(60);
    expect(await ann.reads(chat)).toEqual(['other: hello']);
  });

  it('are not given twice when only the answer was lost', async () => {
    let isFirst = true;
    world.office.fault = (route) => {
      if (route !== GIVE || !isFirst) return null;
      isFirst = false;
      return 'unanswered';
    };
    const ann = await world.device('ann');
    await world.pass(900);
    await ann.restart();
    await world.pass(900);
    const left = world.office.packages.get(ann.id) ?? [];
    expect(new Set(left.map((one) => one.package)).size).toBe(left.length);
    expect(world.office.asked().filter((route) => route === GIVE)).toHaveLength(1);
    expect(ann.calls.get('make')).toBe(1);
  });

  it('are made anew after a no, and after a day', async () => {
    let no: ServerRefusal | 'lost' | null = new ServerRefusal(422, 'clock_wrong');
    world.office.fault = (route) => (route === GIVE ? no : null);
    const ann = await world.device('ann');
    await world.pass(3_600);
    const before = ann.calls.get('make') ?? 0;
    expect(before).toBeGreaterThan(1);
    no = 'lost';
    await world.pass(600);
    const made = ann.calls.get('make') ?? 0;
    await world.pass(3_600);
    expect(ann.calls.get('make')).toBe(made);
    await world.pass(24 * 3_600);
    expect(ann.calls.get('make')).toBe(made + 1);
    no = null;
    await world.pass(600);
    expect((world.office.packages.get(ann.id) ?? []).length).toBeGreaterThan(0);
  });
});
