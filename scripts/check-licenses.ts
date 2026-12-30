import { readManifest } from './lib/build.ts';
import { SHIPPED, TOOLS, refused, rowsOf } from './lib/licenses.ts';
import { output, report } from './lib/repo.ts';

// Reads the licence of every installed package. A new one is allowed by a change of the lists in
// scripts/lib/licenses.ts, never by an exception here.

const { dependencies = {}, peerDependencies = {} } = readManifest();
const brought = new Set([...Object.keys(dependencies), ...Object.keys(peerDependencies)]);

const all = rowsOf(output('pnpm', ['licenses', 'list', '--json', '--recursive']));
const shipped = rowsOf(output('pnpm', ['licenses', 'list', '--json', '--recursive', '--prod']));
const names = new Set(shipped.map((row) => row.name));
// A peer dependency is installed here as a tool and reaches the application all the same.
shipped.push(...all.filter((row) => brought.has(row.name) && !names.has(row.name)));

const problems = [...refused(shipped, SHIPPED), ...refused(all, TOOLS)];
for (const name of brought) {
  if (!shipped.some((row) => row.name === name)) {
    problems.push(`${name} is declared and its licence was not read`);
  }
}
if (all.length === 0) {
  problems.push('no installed package was read; run pnpm install first');
}
console.log(`check:licenses: ${shipped.length} shipped, ${all.length} in all`);
report('check:licenses', problems);
