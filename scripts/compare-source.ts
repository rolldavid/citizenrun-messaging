import { output, report } from './lib/repo.ts';
import { COMPARED, SOURCES } from './lib/sources.ts';

// What has changed in the application, since it was last compared, in the files that code here was taken
// from. A change is taken over, or needs nothing here; then COMPARED moves on and PROVENANCE.md with it.
//
//     pnpm compare:source <a clone of the application> [commit or branch, main by default]

const [checkout, ref = 'main'] = process.argv.slice(2);
if (checkout === undefined) {
  report('compare:source', ['name a clone of the application']);
} else {
  const commit = output('git', ['rev-parse', '--verify', `${ref}^{commit}`], checkout).trim();
  const known = output('git', ['ls-tree', '-r', '--name-only', COMPARED], checkout).split('\n');
  const lost = SOURCES.filter((path) => !known.includes(path));
  const changed = output(
    'git',
    ['diff', '--stat=120', COMPARED, commit, '--', ...SOURCES],
    checkout,
  );
  console.log(`compare:source: ${String(SOURCES.length)} files, ${COMPARED} to ${commit}`);
  report('compare:source', [
    ...lost.map((path) => `${path} is not in the commit that was compared last`),
    ...(changed === '' ? [] : [`changed since:\n${changed.trimEnd()}`]),
  ]);
}
