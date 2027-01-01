import { describe, expect, it } from 'vitest';
import {
  NOTICES,
  importsOf,
  packageOf,
  privateIn,
  problemsOfPackage,
  undeclared,
} from './content.ts';

// Written in two parts, so that this file does not hold what it looks for.
const join = (...parts: string[]): string => parts.join('');

describe('what no file may hold', () => {
  it.each([
    ['a private key', join('-----BEGIN EC PRIV', 'ATE KEY-----')],
    ['a GitHub token', join('gh', 'p_', 'a1'.repeat(18))],
    ['an npm token', join('//registry.example/:_auth', 'Token=abc')],
    ['an AWS key', join('AK', 'IA', 'ABCDEFGH12345678')],
    ['a secret key of a service', join('sk', '-ant-api03-', 'a'.repeat(24))],
    ['a signed token', join('ey', 'JhbGciOiJIUzI1', '.ey', 'JzdWIiOiIxMjM0', '.x')],
    ['an address with a password', join('postgres://app:', 'pw@localhost/x')],
    ['a path on a computer', join('/Us', 'ers/jo/work/x.ts')],
    ['a path on a computer', join('/ho', 'me/jo/x.ts')],
    ['a path on a computer', join('C:', '\\Users\\jo\\x.ts')],
    ['an email address', join('jo', '@', 'mail.city')],
  ])('%s', (what, text) => {
    expect(privateIn('a.ts', `const x = 1;\n${text}\n`)).toEqual([`a.ts:2 holds ${what}`]);
  });

  it('lets made-up names and domains of nobody pass', () => {
    for (const text of ['/home/someone/plan.pdf', 'name@example.org', 'press@jane.example.test']) {
      expect(privateIn('a.ts', text), text).toEqual([]);
    }
  });

  it('names the line and does not repeat it', () => {
    const secret = join('gh', 'p_', 'b2'.repeat(18));
    expect(privateIn('a.ts', secret).join()).not.toContain(secret);
  });
});

describe('imports', () => {
  it('are read from every form', () => {
    const text = `import { z } from 'zod';
import type {
  A,
} from './a.ts';
export * from "./b.js";
import './c.js';
const d = await import('d/part');
type E = import('./e.js').E;`;
    expect(importsOf(text).sort()).toEqual([
      './a.ts',
      './b.js',
      './c.js',
      './e.js',
      'd/part',
      'zod',
    ]);
    expect(packageOf('d/part')).toBe('d');
    expect(packageOf('@scope/name/part')).toBe('@scope/name');
  });

  it('must be declared, and Node belongs to the server part', () => {
    const declared = new Set(['zod']);
    expect(undeclared('dist/a.js', "import { z } from 'zod';\nimport './b.js';", declared)).toEqual(
      [],
    );
    expect(undeclared('dist/a.js', "import x from 'left';", declared)).toHaveLength(1);
    expect(undeclared('dist/a.js', "import x from 'node:fs';", declared)).toHaveLength(1);
    expect(undeclared('dist/server/a.js', "import x from 'node:fs';", declared)).toEqual([]);
  });

  it('the library of the database is for the server alone', () => {
    const declared = new Set(['drizzle-orm']);
    const text = "import { sql } from 'drizzle-orm';\nimport { alias } from 'drizzle-orm/pg-core';";
    expect(undeclared('dist/server/store/a.js', text, declared)).toEqual([]);
    expect(undeclared('dist/rooms/a.js', text, declared)).toHaveLength(2);
    expect(undeclared('dist/server/store/a.js', text, new Set())).toHaveLength(2);
  });
});

describe('a built package', () => {
  const check = (name: string, text: string): string[] =>
    problemsOfPackage(
      new Map([
        [NOTICES, Buffer.from('MIT')],
        [name, Buffer.from(text)],
      ]),
      new Set(['zod']),
    );

  it('holds code and its papers alone', () => {
    expect(check('dist/rooms/limits.js', 'export const A = 1;\n')).toEqual([]);
    for (const name of ['dist/people.json', 'dist/a.js.map', 'dist/a.ts', 'src/a.ts', '.env']) {
      expect(check(name, ''), name).toHaveLength(1);
    }
  });

  it.each([
    "import { x } from '@citizenrun/shared';",
    "import { x } from '@/lib/now';",
    "const x = 'pipeline/stages';",
    '// see prototype/notes',
    '//# sourceMappingURL=a.js.map',
    '{"dependencies":{"a":"workspace:*"}}',
    '{"url":"git+https://github.com/someone/citizenrun-messaging.git"}',
  ])('points nowhere outside: %s', (text) => {
    expect(check('dist/a.js', text)).not.toEqual([]);
  });

  it('never holds the core that protects nothing', () => {
    expect(check('dist/protected/testing/fake-core.js', '')).toHaveLength(1);
    expect(check('dist/a.js', "import { x } from './testing/x.js';")).toHaveLength(1);
    expect(check('dist/a.js', "const MARK = 'FAKE CORE, NOT PROTECTED';")).toHaveLength(1);
  });

  it('is no place for data', () => {
    expect(check('dist/a.js', 'x'.repeat(240_001))).toHaveLength(1);
  });

  it('carries the notices of other people, which are longer than code', () => {
    expect(check(NOTICES, 'x'.repeat(240_001))).toEqual([]);
    expect(problemsOfPackage(new Map(), new Set())).toEqual([`${NOTICES} is not in the package`]);
  });
});
