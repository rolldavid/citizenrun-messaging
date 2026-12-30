import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ROOT } from './repo.ts';
import { COMPARED, SOURCES } from './sources.ts';

describe('where code was taken from', () => {
  it('is written in PROVENANCE.md with the commit that was compared last', () => {
    expect(readFileSync(`${ROOT}PROVENANCE.md`, 'utf8')).toContain(`\`${COMPARED}\``);
  });

  it('names each file once', () => {
    expect(new Set(SOURCES).size).toBe(SOURCES.length);
  });
});
