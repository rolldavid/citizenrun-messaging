import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PARTS,
  checksumsOf,
  cratesOfTree,
  isLicenceFile,
  keyOf,
  noticesOf,
  problemsOf,
  replacements,
} from './lib/notices.ts';
import type { Crate, Given, GivenRust, Part, Text } from './lib/notices.ts';
import { ROOT, output, report } from './lib/repo.ts';

// Writes THIRD_PARTY_NOTICES.txt out of what cargo says is compiled in; with `--check` it writes nothing
// and compares. Cargo only reads and downloads here, it builds nothing. Needs the toolchain of
// rust-toolchain.toml, which rustup gets by itself.

type Package = {
  name: string;
  version: string;
  license: string | null;
  source: string | null;
  manifest_path: string;
};

const FILE = join(ROOT, 'THIRD_PARTY_NOTICES.txt');
const FOLDER = join(ROOT, 'scripts/notices');
const given = JSON.parse(readFileSync(join(FOLDER, 'given.json'), 'utf8')) as {
  rust: GivenRust;
  crates: Given[];
};
const textOf = (file: string): string => readFileSync(join(FOLDER, 'texts', file), 'utf8');

const problems: string[] = [];

const folderOf = (part: Part): string => join(ROOT, part.folder);
const options = (part: Part): string[] =>
  part.features.length === 0 ? [] : ['--features', part.features.join(',')];

/** What is linked into a part. Programs that run only while it is built are not in it. */
function namesIn(part: Part): Set<string> {
  const trees = part.targets.map((target) =>
    output(
      'cargo',
      [
        ...['tree', '--locked', '--quiet', '--package', part.crate, '--target', target],
        ...['--edges', 'normal,no-proc-macro', '--prefix', 'none', '--format', '{p}'],
        ...options(part),
      ],
      folderOf(part),
    ),
  );
  return new Set(trees.flatMap(cratesOfTree));
}

function packagesOf(part: Part): Package[] {
  const json = output(
    'cargo',
    [
      ...['metadata', '--locked', '--quiet', '--format-version', '1'],
      ...['--manifest-path', join(ROOT, part.manifest)],
      ...part.targets.flatMap((target) => ['--filter-platform', target]),
      ...options(part),
    ],
    folderOf(part),
  );
  return (JSON.parse(json) as { packages: Package[] }).packages;
}

function textsOf(found: Package): Text[] {
  const folder = dirname(found.manifest_path);
  const files = readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter(isLicenceFile)
    .sort();
  const own = files.map((file) => ({ text: readFileSync(join(folder, file), 'utf8') }));
  const entry = given.crates.find((one) => keyOf(one) === keyOf(found));
  if (entry === undefined) return own;
  if (own.length > 0) {
    problems.push(`${keyOf(found)} brings a text of its own; take the given one out`);
  }
  return entry.texts.map(({ file, from }) => ({ text: textOf(file), from }));
}

const crates = new Map<string, Crate>();
for (const part of PARTS) {
  const checksums = checksumsOf(readFileSync(join(folderOf(part), 'Cargo.lock'), 'utf8'));
  const packages = new Map(packagesOf(part).map((one) => [keyOf(one), one]));
  for (const key of namesIn(part)) {
    const found = packages.get(key);
    if (found === undefined) {
      problems.push(`${key} is compiled into ${part.name}, and cargo does not describe it`);
      continue;
    }
    const known = crates.get(key) ?? {
      name: found.name,
      version: found.version,
      license: found.license ?? '',
      source: found.source,
      checksum: checksums.get(key) ?? null,
      texts: found.source === null ? [] : textsOf(found),
      parts: [],
    };
    known.parts.push(part.name);
    crates.set(key, known);
  }
}
problems.push(...problemsOf([...crates.values()], given.crates, given.rust));

const folders = [...new Set(PARTS.map((part) => part.folder))];
for (const name of output('git', ['ls-files', '--', ...folders]).split('\n')) {
  if (/(?:^|\/)(?:Cargo\.toml|\.cargo\/config(?:\.toml)?)$/.test(name)) {
    problems.push(...replacements(name, readFileSync(join(ROOT, name), 'utf8')));
  }
}
for (const folder of folders) {
  const toolchain = readFileSync(join(ROOT, folder, 'rust-toolchain.toml'), 'utf8');
  const channel = /^channel = "([^"]+)"$/m.exec(toolchain)?.[1];
  if (channel !== given.rust.version) {
    problems.push(
      `${folder} is built with Rust ${channel ?? '?'}; the texts of its library are of ${given.rust.version}`,
    );
  }
}

const text = noticesOf([...crates.values()], given.rust, textOf);
if (process.argv.includes('--check')) {
  if (problems.length === 0 && (!existsSync(FILE) || readFileSync(FILE, 'utf8') !== text)) {
    problems.push('THIRD_PARTY_NOTICES.txt is out of date: run `pnpm gen:notices`');
  }
} else if (problems.length === 0) {
  writeFileSync(FILE, text);
}
report(process.argv.includes('--check') ? 'check:notices' : 'gen:notices', problems);
