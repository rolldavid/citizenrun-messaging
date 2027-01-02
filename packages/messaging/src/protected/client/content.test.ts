import { describe, expect, it } from 'vitest';
import { readContent } from './content.ts';

const ID = '00000000-0000-4000-8000-0000000000c1';
const MARK = 'A'.repeat(43);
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
      { t: 'shared', body: null, kind: 'office', id: ID, title: 'Mayor', slug: 'mayor-of-x' },
      { t: 'shared', body: 'look', kind: 'user', id: ID, title: 'Ann 🏛', slug: 'ann_b.c' },
      { t: 'shared', body: 'look', kind: 'person', id: ID, title: null, slug: null },
      { t: 'help', body: 'I can help' },
      { t: 'remove', message: ID, mark: null },
      { t: 'remove', message: ID, mark: MARK },
      { t: 'group_name', name: 'Neighbors' },
      { t: 'group_name', name: 'Neighbors', isNew: true },
      { t: 'leave' },
    ]) {
      expect(readContent({ ...content, ...more }, 0)).toEqual(content);
    }
    // Devices of before say which text by its id alone.
    const old = { t: 'remove', message: ID };
    expect(readContent(old, 0)).toEqual({ ...old, mark: null });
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

  it('has as many signs as an ordinary message, however many bytes each takes', () => {
    for (const sign of ['a', '語', '🏛']) {
      const texts = (count: number) => [
        { t: 'text', body: sign.repeat(count), files: [] },
        { t: 'help', body: sign.repeat(count) },
        { t: 'shared', body: sign.repeat(count), kind: 'user', id: ID, title: null, slug: null },
      ];
      for (const content of texts(2_000)) expect(readContent(content, 0)).toEqual(content);
      for (const content of texts(2_001)) expect(readContent(content, 0)).toBeNull();
    }
  });

  it('shares a title that is one line of text, and no address', () => {
    const shared = { t: 'shared', body: null, kind: 'office', id: ID };
    const read = (more: object) => readContent({ ...shared, ...more }, 0);
    expect(read({})).toEqual({ ...shared, title: null, slug: null });
    for (const title of ['M', 'שלום', '<b>Mayor</b>', '🏛'.repeat(200)]) {
      expect(read({ title })).toMatchObject({ title });
    }
    const turns = Array.from('\u061c\u200e\u200f\u202a\u202e\u2066\u2069', (sign) => `a${sign}b`);
    for (const title of ['', '🏛'.repeat(201), 'a\nb', 'a\u0000', 'a\u009b', 7, ...turns]) {
      expect(read({ title })).toBeNull();
    }
    for (const slug of ['mayor-of-springfield', '9', 'ann_b.c', 'a'.repeat(200)]) {
      expect(read({ title: 'Mayor', slug })).toMatchObject({ slug });
    }
    for (const slug of ['', '.', '..', 'a/b', 'A', 'a b', 'a%2fb', 'a?b', 'a\n', 'a'.repeat(201)]) {
      expect(read({ title: 'Mayor', slug })).toBeNull();
    }
  });
});
