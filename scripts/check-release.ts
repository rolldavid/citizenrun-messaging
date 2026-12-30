import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, checksums } from './lib/build.ts';
import type { Checksums } from './lib/build.ts';
import { ROOT, report } from './lib/repo.ts';

// Builds the package twice and compares both with each other and with the checksums of its version.

const problems: string[] = [];
const first = checksums(build());
const second = checksums(build());
if (first.sha256 !== second.sha256) {
  problems.push('two builds of the same source differ');
}
const record = join(ROOT, 'releases', `${first.version}.json`);
if (existsSync(record)) {
  const released = JSON.parse(readFileSync(record, 'utf8')) as Checksums;
  if (JSON.stringify(released) !== JSON.stringify(first)) {
    const names = new Set([...Object.keys(released.files), ...Object.keys(first.files)]);
    const changed = [...names].filter((name) => released.files[name] !== first.files[name]);
    problems.push(
      `version ${first.version} is released and the package has changed since; give it a new version (${changed.join(', ') || 'the tarball alone'})`,
    );
  }
} else {
  console.log(`check:release: version ${first.version} is not released yet`);
}
report('check:release', problems);
