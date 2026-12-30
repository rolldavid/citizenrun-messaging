import { describe, expect, it } from 'vitest';
import { groupIdOf, newDiscussionId, uuidFloor } from './ids.ts';

const USER = '0195a7e0-0000-7000-8000-000000000001';
const KEY = '0195a7e0-0000-7000-8000-0000000000aa';

describe('the ids of rooms', () => {
  it('a group keeps the id that stored groups were given for the same person and key', () => {
    // Made with the uuid library: groups are stored under such ids.
    expect(groupIdOf(USER, KEY)).toBe('9c9d4ac8-30e7-5853-ba38-109adca27748');
    expect(
      groupIdOf('0195a7e0-0000-7000-8000-000000000002', '7d444840-9dc0-41d1-b245-5ffdce74fad2'),
    ).toBe('0c64a7dd-4fba-51c2-ba1b-50a5f1f02b4f');
  });

  it('the case of a letter makes no second group, another person or key does', () => {
    expect(groupIdOf(USER.toUpperCase(), KEY.toUpperCase())).toBe(groupIdOf(USER, KEY));
    expect(groupIdOf(KEY, USER)).not.toBe(groupIdOf(USER, KEY));
  });

  it('the id of a discussion is random and tells no time', () => {
    const id = newDiscussionId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newDiscussionId()).not.toBe(id);
  });
});

describe('the smallest id of a time', () => {
  it('is below every id of its millisecond and above every id before it', () => {
    const at = new Date('2027-01-02T03:04:05.678Z');
    expect(parseInt(uuidFloor(at).replaceAll('-', '').slice(0, 12), 16)).toBe(at.getTime());
    expect(uuidFloor(at)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7000-8000-000000000000$/);
    expect(uuidFloor(new Date(at.getTime() - 1)) < uuidFloor(at)).toBe(true);
    expect(uuidFloor(new Date(0))).toBe('00000000-0000-7000-8000-000000000000');
  });

  it('is not given for no time', () => {
    expect(() => uuidFloor(new Date(Number.NaN))).toThrow(RangeError);
    expect(() => uuidFloor(new Date(-1))).toThrow(RangeError);
  });
});
