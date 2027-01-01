import { describe, expect, it } from 'vitest';
import { COMPILED, SHIPPED, TOOLS, refused, rowsOf, satisfies } from './licenses.ts';

describe('satisfies', () => {
  it.each([
    ['MIT', true],
    ['(MIT OR GPL-3.0-only)', true],
    ['MIT AND GPL-3.0-only', false],
    ['(MIT AND BSD-3-Clause) OR AGPL-3.0-only', true],
    ['MIT AND (GPL-3.0-only OR ISC)', true],
    ['AGPL-3.0-only', false],
    ['MPL-2.0', false],
    ['Apache-2.0 WITH LLVM-exception', false],
    ['CC0-1.0 OR Apache-2.0 OR Apache-2.0 WITH LLVM-exception', true],
    ['MIT AND Apache-2.0 WITH LLVM-exception', false],
    ['MIT WITH', false],
    ['BUSL-1.1', false],
    ['SEE LICENSE IN LICENSE.md', false],
    ['UNLICENSED', false],
    ['Unknown', false],
    ['(MIT', false],
    ['MIT OR', false],
    ['', false],
  ])('%s: %s', (expression, allowed) => {
    expect(satisfies(expression, SHIPPED)).toBe(allowed);
  });

  it('a tool may have more licences than what is shipped, and none that spreads to our code', () => {
    expect(satisfies('MPL-2.0', TOOLS)).toBe(true);
    for (const name of ['GPL-3.0-only', 'AGPL-3.0-only', 'LGPL-3.0-only', 'BUSL-1.1']) {
      expect(satisfies(name, TOOLS), name).toBe(false);
    }
  });

  it('what is compiled in may have three more licences than the rest of what is shipped', () => {
    expect([...COMPILED].filter((name) => !SHIPPED.has(name))).toEqual([
      'MPL-2.0',
      'Unicode-3.0',
      'Apache-2.0 WITH LLVM-exception',
    ]);
  });

  it('one exception is allowed for what is compiled in, and no other', () => {
    expect(satisfies('MIT AND Apache-2.0 WITH LLVM-exception', COMPILED)).toBe(true);
    for (const name of [
      'Apache-2.0 WITH Swift-exception',
      'MPL-2.0 WITH LLVM-exception',
      'GPL-3.0-only WITH GCC-exception-3.1',
    ]) {
      expect(satisfies(name, COMPILED), name).toBe(false);
    }
  });
});

describe('the list of pnpm', () => {
  it('names what is refused with its versions', () => {
    const rows = rowsOf(
      JSON.stringify({
        MIT: [{ name: 'a', versions: ['1.0.0'], license: 'MIT' }],
        Unknown: [{ name: 'b', versions: ['2.0.0', '3.0.0'] }],
      }),
    );
    expect(refused(rows, TOOLS)).toEqual(['b 2.0.0, 3.0.0: Unknown']);
  });
});
