import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, relative, sep } from 'node:path';
import { NOTICES } from './content.ts';
import { PACKAGE_DIR, ROOT, output } from './repo.ts';
import { tarball } from './tarball.ts';

export type Manifest = {
  name: string;
  version: string;
  description?: string;
  license?: string;
  repository?: unknown;
  type?: string;
  sideEffects?: boolean;
  exports?: Record<string, { types: string; default: string }>;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional: boolean }>;
};

export type Build = {
  manifest: Manifest;
  /** The files of the package by their paths inside it. */
  files: ReadonlyMap<string, Buffer>;
  fileName: string;
  bytes: Buffer;
};

function previewManifest(preview: string): Manifest {
  const manifest = readManifest();
  const file = './dist/protected/testing/index';
  return {
    ...manifest,
    version: `${manifest.version}-preview.${preview}`,
    exports: {
      ...manifest.exports,
      [PREVIEW_ENTRY]: { types: `${file}.d.ts`, default: `${file}.js` },
    },
  };
}

/** The manifest as it is written in the workspace. */
export function readManifest(): Manifest {
  return JSON.parse(readFileSync(join(PACKAGE_DIR, 'package.json'), 'utf8')) as Manifest;
}

/** What of the manifest is published: no script and nothing only a developer needs. */
export function publishedManifest(manifest: Manifest): Manifest {
  const { name, version, description, license, repository, type, sideEffects } = manifest;
  const { exports, dependencies, peerDependencies, peerDependenciesMeta } = manifest;
  return {
    name,
    version,
    ...(description === undefined ? {} : { description }),
    ...(license === undefined ? {} : { license }),
    ...(repository === undefined ? {} : { repository }),
    ...(type === undefined ? {} : { type }),
    ...(sideEffects === undefined ? {} : { sideEffects }),
    ...(exports === undefined ? {} : { exports }),
    ...(dependencies === undefined ? {} : { dependencies }),
    ...(peerDependencies === undefined ? {} : { peerDependencies }),
    ...(peerDependenciesMeta === undefined ? {} : { peerDependenciesMeta }),
  };
}

/** The entry that only a preview has, and the one folder of tests it brings. */
export const PREVIEW_ENTRY = './protected/testing';
const PREVIEW_FILES = /^dist\/protected\/testing\/(?:index|fake-[a-z-]+)\.(?:d\.ts|js)$/;
const isOfTests = (name: string): boolean => /(?:^|\/)testing\//.test(name);

/** What a packed file imports of the package itself and does not find there. Types name their source. */
export function missingFiles(files: ReadonlyMap<string, Buffer>): string[] {
  const missing: string[] = [];
  for (const [name, bytes] of files) {
    if (!/\.(?:js|d\.ts)$/.test(name)) continue;
    const text = bytes.toString('utf8');
    for (const [, path = ''] of text.matchAll(/\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      const target = posix.join(posix.dirname(name), path);
      const wanted = name.endsWith('.js') ? target : target.replace(/(?:\.d)?\.[jt]s$/, '.d.ts');
      if (!files.has(wanted)) missing.push(`${name}: ${path}`);
    }
  }
  return missing;
}

/**
 * Compiles the package into a folder of its own and packs it. `preview`: the number of a build that is no
 * release and has the core of tests beside the rest, under an entry of its own.
 */
export function build(preview: string | null = null): Build {
  const folder = mkdtempSync(join(tmpdir(), 'messaging-'));
  try {
    if (existsSync(join(PACKAGE_DIR, 'src'))) {
      const compiler = join(ROOT, 'node_modules/typescript/bin/tsc');
      const config = join(
        PACKAGE_DIR,
        preview === null ? 'tsconfig.build.json' : 'tsconfig.preview.json',
      );
      output(process.execPath, [compiler, '-p', config, '--outDir', folder]);
    }
    const manifest = preview === null ? readManifest() : previewManifest(preview);
    const files = new Map<string, Buffer>([
      ['package.json', Buffer.from(`${JSON.stringify(publishedManifest(manifest), null, 2)}\n`)],
      ['README.md', readFileSync(join(PACKAGE_DIR, 'README.md'))],
      ['LICENSE', readFileSync(join(ROOT, 'LICENSE'))],
      ['NOTICE', readFileSync(join(ROOT, 'NOTICE'))],
      [NOTICES, readFileSync(join(ROOT, NOTICES))],
    ]);
    for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) {
        const path = join(entry.parentPath, entry.name);
        const inside = relative(folder, path).split(sep).join('/');
        const name = `dist/${inside}`;
        if (!isOfTests(name) || PREVIEW_FILES.test(name)) files.set(name, readFileSync(path));
      }
    }
    const missing = missingFiles(files);
    if (missing.length > 0) throw new Error(`Not in the package:\n${missing.join('\n')}`);
    const fileName = `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`;
    return { manifest, files, fileName, bytes: tarball(files) };
  } finally {
    rmSync(folder, { recursive: true });
  }
}

export type Checksums = {
  version: string;
  file: string;
  sha256: string;
  /** As a lockfile writes it. */
  integrity: string;
  files: Record<string, string>;
};

const digest = (kind: 'sha256' | 'sha512', bytes: Buffer, as: 'hex' | 'base64'): string =>
  createHash(kind).update(bytes).digest(as);

export function checksums(built: Build): Checksums {
  const names = [...built.files.keys()].sort((a, b) => (a < b ? -1 : 1));
  return {
    version: built.manifest.version,
    file: built.fileName,
    sha256: digest('sha256', built.bytes, 'hex'),
    integrity: `sha512-${digest('sha512', built.bytes, 'base64')}`,
    files: Object.fromEntries(
      names.map((name) => [
        name,
        digest('sha256', built.files.get(name) ?? Buffer.alloc(0), 'hex'),
      ]),
    ),
  };
}
