import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { tarball } from './tarball.ts';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true });
  }
});

const long = Buffer.alloc(200_000, 'abcdefg');
const files: [string, Buffer][] = [
  ['package.json', Buffer.from('{"name":"x"}\n')],
  ['dist/a.js', long],
  ['dist/empty.js', Buffer.alloc(0)],
  ['dist/block.js', Buffer.alloc(512, 'x')],
];

describe('tarball', () => {
  it('is the same whatever the order of the files', () => {
    const one = tarball(new Map(files));
    const other = tarball(new Map([...files].reverse()));
    expect(other.equals(one)).toBe(true);
  });

  it('is read by an ordinary tar with every byte in place', () => {
    const folder = mkdtempSync(join(tmpdir(), 'tarball-'));
    folders.push(folder);
    const path = join(folder, 'x.tgz');
    writeFileSync(path, tarball(new Map(files)));
    execFileSync('tar', ['-xzf', path, '-C', folder]);
    for (const [name, content] of files) {
      expect(readFileSync(join(folder, 'package', name)).equals(content), name).toBe(true);
    }
  });

  it('holds nothing of the computer it was made on', () => {
    const tar = gunzipSync(tarball(new Map([['a.txt', Buffer.from('a')]])));
    // Owner and group are 0, and the time is the fixed one.
    expect(tar.subarray(108, 124).toString('latin1')).toBe('0000000\x000000000\x00');
    expect(parseInt(tar.subarray(136, 147).toString('latin1'), 8)).toBe(499_162_500);
  });

  it('refuses a name another tar would read differently', () => {
    expect(() => tarball(new Map([['é.js', Buffer.alloc(1)]]))).toThrow('plain characters');
    expect(() => tarball(new Map([['a'.repeat(101), Buffer.alloc(1)]]))).toThrow();
  });
});
