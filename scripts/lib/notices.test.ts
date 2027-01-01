import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PARTS,
  REGISTRY,
  checksumsOf,
  cratesOfTree,
  isLicenceFile,
  noticesOf,
  problemsOf,
  replacements,
} from './notices.ts';
import type { Crate, GivenRust } from './notices.ts';
import { ROOT } from './repo.ts';

const rust: GivenRust = { version: '1.0.0', license: 'MIT', texts: ['rust'], libraries: [] };

const crate = (change: Partial<Crate> = {}): Crate => ({
  name: 'a',
  version: '1.0.0',
  license: 'MIT',
  source: REGISTRY,
  checksum: 'c'.repeat(64),
  texts: [{ text: 'Copyright A' }],
  parts: ['the core for browsers'],
  ...change,
});

describe('what cargo says', () => {
  it('names each crate of a tree once, with both versions of one', () => {
    const tree = 'web v0.0.0 (/x/web)\na v1.0.0\n\nb v2.0.0+c1 (*)\na v1.0.0 (*)\na v2.0.0\n';
    expect(cratesOfTree(tree)).toEqual(['web 0.0.0', 'a 1.0.0', 'b 2.0.0+c1', 'a 2.0.0']);
  });

  it('reads the checksums of a lockfile, and none for our own crates', () => {
    const sum = 'ab'.repeat(32);
    const lock = `[[package]]\nname = "a"\nversion = "1.0.0"\nsource = "${REGISTRY}"\nchecksum = "${sum}"\n\n[[package]]\nname = "ours"\nversion = "0.0.0"\n`;
    expect([...checksumsOf(lock)]).toEqual([['a 1.0.0', sum]]);
  });

  it.each(['[patch.crates-io]', '[replace]', '[source.crates-io]', 'paths = ["/x"]'])(
    'finds what can put other files in the place of published ones: %s',
    (line) => {
      expect(replacements('Cargo.toml', `[package]\nname = "a"\n${line}\n`)).toHaveLength(1);
    },
  );

  it('lets a plain manifest pass', () => {
    expect(replacements('Cargo.toml', '[dependencies]\na = { path = "../a" }\n')).toEqual([]);
  });

  it.each([
    ['LICENSE', true],
    ['LICENSE-MIT', true],
    ['LICENSE_A2LLVM', true],
    ['LICENCE.txt', true],
    ['COPYING', true],
    ['COPYRIGHT', true],
    ['c/NOTICE.md', true],
    ['UNLICENSE', true],
    ['src/license.rs', false],
    ['src/notices.rs', false],
    ['README.md', false],
  ])('%s is a file with a licence: %s', (path, is) => {
    expect(isLicenceFile(path)).toBe(is);
  });
});

describe('what keeps the notices from being written', () => {
  it.each<[string, Partial<Crate>]>([
    ['a licence that is not allowed: GPL-3.0-only', { license: 'GPL-3.0-only' }],
    ['a licence that is not allowed: none', { license: '' }],
    ['brings no licence text', { texts: [] }],
    ['does not come from crates.io', { source: 'git+https://example.org/a#1' }],
    ['does not come from crates.io', { checksum: null }],
    ['lies in this repository', { source: null, license: 'MPL-2.0' }],
  ])('%s', (what, change) => {
    const problems = problemsOf([crate(change)], [], rust);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(what);
  });

  it('allows the licences of what is compiled in, and our own crates', () => {
    const licenses = ['MPL-2.0', '(MIT OR Apache-2.0) AND Unicode-3.0', 'MIT/Apache-2.0'];
    const crates = licenses.map((license) => crate({ license }));
    const own = crate({ source: null, checksum: null, license: 'Apache-2.0', texts: [] });
    expect(problemsOf([...crates, own], [], rust)).toEqual([]);
  });

  it('covers what Rust itself brings', () => {
    const library = { name: 'b', version: '2.0.0', license: 'GPL-2.0-only', file: 'b' };
    const license = 'MIT AND Apache-2.0 WITH LLVM-exception';
    expect(problemsOf([], [], { ...rust, license })).toEqual([]);
    expect(
      problemsOf([], [], { ...rust, license: 'GPL-2.0-only', libraries: [library] }),
    ).toHaveLength(2);
  });

  it('names a given text that nothing needs any more', () => {
    const given = { name: 'a', version: '0.9.0', texts: [] };
    expect(problemsOf([crate()], [given], rust)).toEqual([
      'scripts/notices gives a text for a 0.9.0, which is not compiled in',
    ]);
  });
});

describe('the notices', () => {
  const write = (crates: readonly Crate[]) => noticesOf(crates, rust, () => 'Copyright Rust');

  it('hold a text once, for all it belongs to, however its lines are broken', () => {
    const text = write([
      crate({ name: 'b', texts: [{ text: 'Copyright\r\nA\r\n' }] }),
      crate({ texts: [{ text: '\nCopyright A  \n' }, { text: 'NOTICE of a' }] }),
    ]);
    expect(text).toContain('[1] Of a 1.0.0, b 1.0.0\n\nCopyright A\n\n---');
    expect(text).toContain('[2] Of a 1.0.0\n\nNOTICE of a\n\n---');
    expect(text).toContain('[3] Of The Rust standard library 1.0.0\n\nCopyright Rust\n\n---');
    expect(text).not.toContain('\r');
  });

  it('name the exact source of files under MPL-2.0, and only of those', () => {
    const text = write([crate({ name: 'm', license: 'MPL-2.0' }), crate()]);
    expect(text).toContain('https://static.crates.io/crates/m/m-1.0.0.crate');
    expect(text).toContain(`SHA-256 ${'c'.repeat(64)}`);
    expect(text.match(/We changed nothing in them\./g)).toHaveLength(1);
  });

  it('leave our own crates out', () => {
    expect(write([crate({ name: 'ours', source: null })])).not.toContain('ours 1.0.0');
  });
});

describe('the parts', () => {
  const triplesOf = (file: string): string[] => [
    ...new Set(
      readFileSync(join(ROOT, 'packages', file), 'utf8').match(
        /(?<![\w-])(?:aarch64|armv7|x86_64|wasm32)-(?:apple|linux|unknown)-[a-z-]+(?![\w-])/g,
      ),
    ),
  ];

  it.each([
    ['the core for browsers', 'protected-core/build.sh'],
    ['the checks of a server', 'protected-core/build.sh'],
    ['the core for iPhones', 'protected-core/phone/build-ios.sh'],
    ['the core for Android', 'protected-core/phone/build-android.sh'],
  ])('%s is read for the targets it is built for', (name, file) => {
    const part = PARTS.find((one) => one.name === name);
    expect(triplesOf(file).sort()).toEqual([...(part?.targets ?? [])].sort());
  });
});
