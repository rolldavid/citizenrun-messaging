import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from './lib/build.ts';
import { privateIn, problemsOfPackage, undeclared } from './lib/content.ts';
import { textOutside } from './lib/message-text.ts';
import { ROOT, output, report } from './lib/repo.ts';

// Reads every file git knows or would add, the sources of the package and the package as it is built.
// Nothing private is in them, and only one file of the store touches what people wrote.

const problems: string[] = [];
const files = output('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
  .split('\0')
  .filter((name) => name !== '');
const built = build();
const declared = new Set([
  ...Object.keys(built.manifest.dependencies ?? {}),
  ...Object.keys(built.manifest.peerDependencies ?? {}),
]);

for (const name of files) {
  const bytes = readFileSync(join(ROOT, name));
  if (bytes.includes(0)) {
    // A test vector of the prototype may be binary; nothing else is.
    if (!name.startsWith('prototype/')) {
      problems.push(`${name} is not a text file`);
    }
    continue;
  }
  const text = bytes.toString('utf8');
  problems.push(...privateIn(name, text), ...textOutside(name, text));
  if (/^packages\/[^/]+\/src\/(?!.*\/testing\/).*(?<!\.test)\.ts$/.test(name)) {
    problems.push(...undeclared(name, text, declared));
  }
}
problems.push(...problemsOfPackage(built.files, declared));
for (const [entry, { types, default: code }] of Object.entries(built.manifest.exports ?? {})) {
  for (const path of [types, code]) {
    if (!built.files.has(path.replace(/^\.\//, ''))) {
      problems.push(`the entry ${entry} names ${path}, which is not in the package`);
    }
  }
}
report('check:content', problems);
