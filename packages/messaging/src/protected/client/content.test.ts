import { describe, expect, it } from 'vitest';
import { readContent } from './content.ts';

const ID = '00000000-0000-4000-8000-0000000000c1';
const PHOTO = {
  kind: 'photo',
  file: 0,
  thumb: 1,
  name: 'lake.jpg',
  contentType: 'image/jpeg',
  bytes: 5,
  width: 2,
  height: 3,
  durationMs: null,
};

describe('what another device wrote', () => {
  it('is taken over with the fields that are known, and no others', () => {
    const more = { extra: 1, __proto__: { bad: true } };
    expect(
      readContent({ t: 'text', body: 'hello', files: [{ ...PHOTO, ...more }], ...more }, 2),
    ).toEqual({ t: 'text', body: 'hello', files: [PHOTO] });
    expect(readContent({ t: 'text', body: null, files: [PHOTO] }, 2)).not.toBeNull();
    for (const content of [
      { t: 'shared', body: null, kind: 'office', id: ID },
      { t: 'shared', body: 'look', kind: 'user', id: ID },
      { t: 'help', body: 'I can help' },
      { t: 'remove', message: ID },
      { t: 'group_name', name: 'Neighbors' },
      { t: 'leave' },
    ]) {
      expect(readContent({ ...content, ...more }, 0)).toEqual(content);
    }
  });

  it('is refused when anything in it is not what it should be', () => {
    const text = (change: object) => ({ t: 'text', body: 'hello', files: [], ...change });
    const file = (change: object) => text({ files: [{ ...PHOTO, ...change }] });
    for (const content of [
      null,
      'text',
      [],
      { t: 'other' },
      text({ body: 5 }),
      text({ body: { toString: 'x' } }),
      text({ body: 'x'.repeat(2_001) }),
      text({ body: null }),
      text({ files: null }),
      text({ files: Array.from({ length: 11 }, () => PHOTO) }),
      file({ file: 2 }),
      file({ file: -1 }),
      file({ thumb: 1.5 }),
      file({ kind: 'program' }),
      file({ name: 7 }),
      file({ bytes: Infinity }),
      file({ width: '2' }),
      file({ durationMs: Number.NaN }),
      { t: 'shared', body: null, kind: 'other', id: ID },
      { t: 'shared', body: null, kind: 'person', id: '../x' },
      { t: 'remove', message: 'x' },
      { t: 'group_name', name: '  ' },
      { t: 'help', body: null },
      // Of the own devices, and read elsewhere.
      { t: 'own_summary', contacts: 0, chats: 0 },
    ]) {
      expect(readContent(content, 2)).toBeNull();
    }
  });
});
