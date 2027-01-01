import { COMPILED, satisfies } from './licenses.ts';

// The notices of the Rust libraries that are compiled into what we ship: which they are, what is wrong
// with them, and the text. Nothing here reads a file or runs a program.

export const REGISTRY = 'registry+https://github.com/rust-lang/crates.io-index';

/** What is built, as the scripts that build it say it. */
export type Part = {
  name: string;
  /** The folder of the workspace. It and the manifest are named from the root of the repository. */
  folder: string;
  crate: string;
  manifest: string;
  targets: readonly string[];
  features: readonly string[];
};

const WASM = 'wasm32-unknown-unknown';
export const PARTS: readonly Part[] = [
  {
    name: 'the core for browsers',
    folder: 'packages/protected-core',
    crate: 'protected-core-web',
    manifest: 'packages/protected-core/web/Cargo.toml',
    targets: [WASM],
    features: [],
  },
  {
    name: 'the core for iPhones',
    folder: 'packages/protected-core',
    crate: 'protected-core-phone',
    manifest: 'packages/protected-core/phone/Cargo.toml',
    targets: ['aarch64-apple-ios', 'aarch64-apple-ios-sim'],
    features: [],
  },
  {
    name: 'the core for Android',
    folder: 'packages/protected-core',
    crate: 'protected-core-phone',
    manifest: 'packages/protected-core/phone/Cargo.toml',
    targets: ['aarch64-linux-android', 'armv7-linux-androideabi', 'x86_64-linux-android'],
    features: ['android'],
  },
  {
    name: 'the checks of a server',
    folder: 'packages/protected-core',
    crate: 'protected-core-check',
    manifest: 'packages/protected-core/check/Cargo.toml',
    targets: [WASM],
    features: [],
  },
  {
    name: 'the key log of a server',
    folder: 'packages/key-log/rust',
    crate: 'key-log-server',
    manifest: 'packages/key-log/rust/server/Cargo.toml',
    targets: [WASM],
    features: [],
  },
];

/** A text somebody put here by hand, and where it was taken from. */
export type Given = { name: string; version: string; texts: { file: string; from: string }[] };
/** What Rust itself puts into every program, for one version of it. */
export type GivenRust = {
  version: string;
  license: string;
  texts: string[];
  libraries: { name: string; version: string; license: string; file: string }[];
};

export type Text = { text: string; from?: string };
export type Crate = {
  name: string;
  version: string;
  license: string;
  /** `null`: a folder of this repository. */
  source: string | null;
  /** The checksum of the lockfile. */
  checksum: string | null;
  texts: Text[];
  parts: string[];
};

export const keyOf = (crate: { name: string; version: string }): string =>
  `${crate.name} ${crate.version}`;

/** The crates of `cargo tree --prefix none --format {p}`, each once. */
export function cratesOfTree(tree: string): string[] {
  const keys = [...tree.matchAll(/^(\S+) v(\S+)/gm)].map(
    ([, name = '', version = '']) => `${name} ${version}`,
  );
  return [...new Set(keys)];
}

/** The checksums of a Cargo.lock. */
export function checksumsOf(lock: string): Map<string, string> {
  const rows = lock.matchAll(
    /^name = "([^"]+)"\nversion = "([^"]+)"\nsource = "[^"]+"\nchecksum = "([0-9a-f]{64})"$/gm,
  );
  return new Map(
    [...rows].map(([, name = '', version = '', sum = '']) => [`${name} ${version}`, sum]),
  );
}

/** What could put other files in the place of published ones, in a Cargo.toml or a config of cargo. */
export function replacements(name: string, toml: string): string[] {
  return [...toml.matchAll(/^\s*\[+\s*(patch|replace|source|paths)\b|^\s*(paths)\s*=/gm)].map(
    ([, table, key]) => `${name} has \`${table ?? key ?? ''}\`, which can replace published files`,
  );
}

/** `MIT/Apache-2.0` is how older crates write a choice. */
export const expressionOf = (license: string): string => license.replaceAll('/', ' OR ');

/** A file of a crate that holds its licence or a notice. */
export const isLicenceFile = (path: string): boolean =>
  /(?:^|\/)(?:licen[cs]e|copying|copyright|notice|unlicense)(?:[-_.][\w.-]*)?$/i.test(path) &&
  !/(?:^|\/)target\/|\.rs$/.test(path);

const refusal = (key: string, license: string): string[] =>
  satisfies(expressionOf(license), COMPILED)
    ? []
    : [`${key} has a licence that is not allowed: ${license || 'none'}`];

/** What keeps the notices from being written. */
export function problemsOf(
  crates: readonly Crate[],
  given: readonly Given[],
  rust: GivenRust,
): string[] {
  const problems = [
    ...refusal(`The Rust standard library ${rust.version}`, rust.license),
    ...rust.libraries.flatMap((library) => refusal(keyOf(library), library.license)),
  ];
  for (const crate of crates) {
    const key = keyOf(crate);
    problems.push(...refusal(key, crate.license));
    if (crate.source === null) {
      if (crate.license !== 'Apache-2.0') {
        problems.push(`${key} lies in this repository under another licence than ours`);
      }
      continue;
    }
    if (crate.source !== REGISTRY || crate.checksum === null) {
      problems.push(`${key} does not come from crates.io with a checksum: ${crate.source}`);
    }
    if (crate.texts.length === 0) {
      problems.push(`${key} brings no licence text, and none is given in scripts/notices`);
    }
  }
  const used = new Set(crates.map(keyOf));
  for (const entry of given) {
    if (!used.has(keyOf(entry))) {
      problems.push(`scripts/notices gives a text for ${keyOf(entry)}, which is not compiled in`);
    }
  }
  return problems;
}

const clean = (text: string): string =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');

/** Texts that differ in their line breaks alone are one. */
const sameness = (text: string): string => text.replace(/\s+/g, ' ').trim();

const byName = (a: { name: string; version: string }, b: { name: string; version: string }) =>
  a.name === b.name ? (a.version < b.version ? -1 : 1) : a.name < b.name ? -1 : 1;

const RULE = '-'.repeat(72);

/** The file itself: what is in it, then every text once, with the libraries it belongs to. */
export function noticesOf(
  crates: readonly Crate[],
  rust: GivenRust,
  textOf: (file: string) => string,
): string {
  const numbers = new Map<string, number>();
  const texts: { text: string; names: string[] }[] = [];
  const numberOf = (text: string, name: string): string => {
    const key = sameness(text);
    const known = numbers.get(key) ?? texts.push({ text: clean(text), names: [] });
    numbers.set(key, known);
    const { names = [] } = texts[known - 1] ?? {};
    if (!names.includes(name)) names.push(name);
    return `[${known}]`;
  };
  const numbersOf = (all: readonly string[], name: string): string =>
    [...new Set(all.map((text) => numberOf(text, name)))].join(' ');

  const foreign = crates.filter((crate) => crate.source !== null).sort(byName);
  const libraries = foreign.map((crate) => {
    const { name, version, license } = crate;
    const expression = expressionOf(license);
    const from = [...new Set(crate.texts.flatMap((text) => text.from ?? []))];
    return [
      `${name} ${version}`,
      `  Licence: ${expression}`,
      `  In: ${crate.parts.join(', ')}`,
      `  Source: https://crates.io/crates/${name}/${version}`,
      ...(expression.includes('MPL-2.0')
        ? [
            '  The Source Code Form of exactly this version, free of charge:',
            `    https://static.crates.io/crates/${name}/${name}-${version}.crate`,
            `    SHA-256 ${crate.checksum ?? ''}`,
            '  Its files are used as they were published. We changed nothing in them.',
          ]
        : []),
      ...(from.length === 0
        ? []
        : [
            '  The crate brings no text of its licence. Ours comes from:',
            ...from.map((address) => `    ${address}`),
          ]),
      `  Text: ${numbersOf(
        crate.texts.map(({ text }) => text),
        keyOf(crate),
      )}`,
    ].join('\n');
  });

  const ofRust = [
    `The Rust standard library ${rust.version}`,
    `  Licence: ${rust.license}`,
    '  In: every part',
    `  Source: https://github.com/rust-lang/rust/tree/${rust.version}/library`,
    '  Its tables of characters are under Unicode-3.0, and parts of its compiler runtime come from',
    '  LLVM, under Apache-2.0 WITH LLVM-exception.',
    `  Text: ${numbersOf(rust.texts.map(textOf), `The Rust standard library ${rust.version}`)}`,
    ...[...rust.libraries]
      .sort(byName)
      .flatMap(({ name, version, license, file }) => [
        '',
        `${name} ${version}, a part of the Rust standard library`,
        `  Licence: ${license}`,
        `  Source: https://crates.io/crates/${name}/${version}`,
        `  Text: ${numbersOf([textOf(file)], `${name} ${version}`)}`,
      ]),
  ].join('\n');

  const parts = PARTS.map((part) => `  - ${part.name}`).join('\n');
  return [
    'THIRD-PARTY NOTICES',
    'The compiled parts of CitizenRun Messaging contain the libraries of other people that are named' +
      '\nbelow. CitizenRun Messaging itself is under the Apache License 2.0. Each library keeps its own' +
      '\nlicence, and nothing here changes what that licence gives you.',
    `The compiled parts are:\n\n${parts}`,
    'Where a licence is a choice ("OR"), you may take the one you like. The number behind "Text" names' +
      '\nthe texts in the last section. Written by scripts/notices.ts, never by hand.',
    `${RULE}\nLIBRARIES\n${RULE}`,
    ...libraries,
    `${RULE}\nWHAT RUST ITSELF BRINGS\n${RULE}`,
    ofRust,
    `${RULE}\nTEXTS\n${RULE}`,
    ...texts.map(
      ({ text, names }, index) => `[${index + 1}] Of ${names.join(', ')}\n\n${text}\n\n${RULE}`,
    ),
  ]
    .join('\n\n')
    .concat('\n');
}
