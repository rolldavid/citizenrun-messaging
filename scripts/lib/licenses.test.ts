import { describe, expect, it } from 'vitest';
import { SHIPPED, TOOLS, refused, rowsOf, satisfies } from './licenses.ts';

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
