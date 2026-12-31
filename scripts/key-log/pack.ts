import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { Manifest } from '../lib/build.ts';
import { checksums, publishedManifest } from '../lib/build.ts';
import { privateIn, undeclared } from '../lib/content.ts';
import { output, report, ROOT } from '../lib/repo.ts';
import { tarball } from '../lib/tarball.ts';

// Packs the key log into out/, for a server that takes it as a file. It has a version of its own.

const PACKAGE = join(ROOT, 'packages/key-log');
const folder = mkdtempSync(join(tmpdir(), 'key-log-'));
try {
  const compiler = join(ROOT, 'node_modules/typescript/bin/tsc');
  output(process.execPath, [
    compiler,
    ...['-p', join(PACKAGE, 'tsconfig.build.json'), '--outDir', folder],
  ]);
  const manifest = JSON.parse(readFileSync(join(PACKAGE, 'package.json'), 'utf8')) as Manifest;
  const files = new Map<string, Buffer>([
    ['package.json', Buffer.from(`${JSON.stringify(publishedManifest(manifest), null, 2)}\n`)],
    ['README.md', readFileSync(join(PACKAGE, 'README.md'))],
    ['LICENSE', readFileSync(join(ROOT, 'LICENSE'))],
    ['NOTICE', readFileSync(join(ROOT, 'NOTICE'))],
  ]);
  for (const entry of readdirSync(folder, { recursive: true, encoding: 'utf8' })) {
    const path = join(folder, entry);
    if (statSync(path).isFile()) {
      files.set(`dist/${relative(folder, path).split(sep).join('/')}`, readFileSync(path));
    }
  }
  // The rules of the messaging package on its size and its own name are not for this one: it brings the
  // module along as a source file.
  const problems = [...files].flatMap(([name, content]) => {
    const text = content.toString('utf8');
    return [
      ...privateIn(name, text),
      ...(name.endsWith('.js') ? undeclared(name, text, new Set()) : []),
    ];
  });
  report('pack:key-log', problems);
  if (problems.length === 0) {
    const fileName = `citizenrun-key-log-${manifest.version}.tgz`;
    const built = { manifest, files, fileName, bytes: tarball(files) };
    mkdirSync(join(ROOT, 'out'), { recursive: true });
    writeFileSync(join(ROOT, 'out', fileName), built.bytes);
    const { sha256, integrity } = checksums(built);
    console.log(`out/${fileName}\nsha256 ${sha256}\n${integrity}`);
  }
} finally {
  rmSync(folder, { recursive: true });
}
