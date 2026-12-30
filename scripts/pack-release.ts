import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, checksums } from './lib/build.ts';
import { ROOT } from './lib/repo.ts';

// Writes the tarball to out/ and its checksums to releases/. The checksums of a version that is
// there already are never replaced: the package needs a new version instead.

const built = build();
const sums = checksums(built);
const text = `${JSON.stringify(sums, null, 2)}\n`;
const record = join(ROOT, 'releases', `${sums.version}.json`);

mkdirSync(join(ROOT, 'out'), { recursive: true });
writeFileSync(join(ROOT, 'out', built.fileName), built.bytes);
if (!existsSync(record)) {
  writeFileSync(record, text);
}
console.log(`out/${built.fileName}\nsha256 ${sums.sha256}\n${sums.integrity}`);
