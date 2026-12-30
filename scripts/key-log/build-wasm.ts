import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

// Builds the module of packages/key-log out of its rust/ and writes it into src/server/wasm.ts, where every bundler and image
// takes it along without a word. Needs the toolchain of rust/rust-toolchain.toml.
//
// The paths of this computer are taken out: they would stand in the messages of the library.

const folder = join(import.meta.dirname, '../../packages/key-log');
const rust = join(folder, 'rust');
const target = process.env['CARGO_TARGET_DIR'] ?? join(rust, 'target');
const cargoHome = process.env['CARGO_HOME'] ?? join(homedir(), '.cargo');
const sysroot = execFileSync('rustc', ['--print', 'sysroot'], { cwd: rust, encoding: 'utf8' });
const flags = [
  [cargoHome, 'cargo'],
  [sysroot.trim(), 'rust'],
  [rust, 'key-log'],
].map(([from = '', to = '']) => `--remap-path-prefix=${from}=${to}`);

execFileSync(
  'cargo',
  [
    ...['build', '--release', '--locked', '--package', 'key-log-server'],
    ...['--target', 'wasm32-unknown-unknown'],
  ],
  {
    cwd: rust,
    stdio: 'inherit',
    env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join('\u001f') },
  },
);

const wasm = readFileSync(join(target, 'wasm32-unknown-unknown/release/key_log_server.wasm'));
for (const path of [homedir(), cargoHome, rust]) {
  if (wasm.includes(path)) {
    throw new Error('the module holds a path of this computer');
  }
}
const packed = gzipSync(wasm, { level: 9 }).toString('base64');
const sha256 = createHash('sha256').update(wasm).digest('hex');
writeFileSync(
  join(folder, 'src/server/wasm.ts'),
  [
    '// Written by scripts/key-log/build-wasm.ts out of rust/. Never changed by hand.',
    `export const WASM_SHA256 = '${sha256}';`,
    '/** The module, packed with gzip, as base64. */',
    `export const WASM =\n  '${packed}';`,
    '',
  ].join('\n'),
);
console.log(`${wasm.length} bytes, ${packed.length} packed, sha256 ${sha256}`);
