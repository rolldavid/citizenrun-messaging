import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PREVIEW_ENTRY, build, checksums, publishedManifest } from './lib/build.ts';
import { privateIn, problemsOfPackage } from './lib/content.ts';
import { ROOT, report } from './lib/repo.ts';

// Packs a preview into out/: no release, and nothing is written to releases/. It has the core of tests,
// which protects nothing, under an entry of its own. The rest is checked as a release is: no other file
// may name that core.

const number = process.argv[2] ?? '';
if (!/^[1-9][0-9]*(\.[1-9][0-9]*)?$/u.test(number)) {
  throw new Error('Say which preview it is: 1, 2, 2.1, 3 ...');
}
const built = build(number);
const { manifest } = built;
const declared = new Set([
  ...Object.keys(manifest.dependencies ?? {}),
  ...Object.keys(manifest.peerDependencies ?? {}),
]);
const isOfEntry = (name: string): boolean => name.startsWith(`dist${PREVIEW_ENTRY.slice(1)}/`);
const others = new Map([...built.files].filter(([name]) => !isOfEntry(name)));
// The manifest names the entry, as it has to.
const plain = JSON.stringify({ ...publishedManifest(manifest), exports: {} });
others.set('package.json', Buffer.from(plain));
const problems = [
  ...problemsOfPackage(others, declared),
  ...[...built.files].flatMap(([name, content]) => privateIn(name, content.toString('utf8'))),
];
report('pack:preview', problems);
if (problems.length === 0) {
  mkdirSync(join(ROOT, 'out'), { recursive: true });
  writeFileSync(join(ROOT, 'out', built.fileName), built.bytes);
  const { sha256, integrity } = checksums(built);
  console.log(`out/${built.fileName}\nsha256 ${sha256}\n${integrity}`);
}
