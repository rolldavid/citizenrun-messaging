import { Buffer } from 'node:buffer';
import { expect, it } from 'vitest';
import { build, missingFiles } from './build.ts';

it('packs every file that another one of the package needs, in a preview too', () => {
  // A build that lacks one throws.
  const { files } = build('9999');
  expect(files.has('dist/protected/testing/fake-core.js')).toBe(true);
  expect([...files.keys()].filter((name) => name.includes('.test.'))).toEqual([]);
});

it('names a file that is missing', () => {
  const files = new Map([
    ['dist/a.js', Buffer.from("import { b } from './b.js';\nimport { c } from 'c';")],
    ['dist/a.d.ts', Buffer.from("export type { B } from './b.ts';")],
  ]);
  expect(missingFiles(files)).toEqual(['dist/a.js: ./b.js', 'dist/a.d.ts: ./b.ts']);
  files.set('dist/b.js', Buffer.from(''));
  expect(missingFiles(files)).toEqual(['dist/a.d.ts: ./b.ts']);
  files.set('dist/b.d.ts', Buffer.from(''));
  expect(missingFiles(files)).toEqual([]);
});
