// What must never be in the repository or in a package built from it.

type Rule = { what: string; pattern: RegExp };

// Every repetition below has an end, so that a long line costs no more than a short one.

/** Of every text file: nothing secret, nothing of one person's computer, nobody's address. */
const PRIVATE: readonly Rule[] = [
  { what: 'a private key', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY/ },
  { what: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/ },
  { what: 'an npm token', pattern: /\bnpm_[A-Za-z0-9]{36}\b|_authToken\s*=\s*[^\s$]/ },
  { what: 'an AWS key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/ },
  { what: 'a Google key', pattern: /\bAIza[\w-]{35}/ },
  { what: 'a Slack token', pattern: /\bxox[abeoprs]-[\w-]{10,}/ },
  {
    what: 'a secret key of a service',
    pattern: /\b(?:sk|rk|whsec)[-_](?:[a-z0-9]{1,12}[-_]){0,3}\w{20,200}/,
  },
  { what: 'a signed token', pattern: /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\./ },
  {
    what: 'an address with a password',
    pattern: /\b[a-z][a-z0-9+]*:\/\/[^\s/:@'"`]+:[^\s/@'"`]+@/,
  },
  // `someone` is the made-up person of the tests, `runner` the user of a CI machine.
  { what: 'a path on a computer', pattern: /\/(?:Users|home)\/(?!someone\/|runner\/)[\w.-]+/ },
  { what: 'a path on a computer', pattern: /\b[A-Z]:\\{1,2}Users\\{1,2}(?!someone\\)[\w.-]+/ },
  { what: 'a path on a computer', pattern: /\/private\/(?:tmp|var)\/\w/ },
  // Only the domains that belong to nobody (RFC 2606).
  {
    what: 'an email address',
    pattern:
      /[\w.+-]{1,64}@(?!(?:[\w-]{1,63}\.){0,5}(?:example(?:\.(?:com|org|net))?|test|invalid)\b)(?:[\w-]{1,63}\.){1,5}[a-z]{2,24}\b/i,
  },
];

/** Of the package as well: nothing that points into the application or into unreleased work. */
const FOREIGN: readonly Rule[] = [
  { what: 'a private workspace', pattern: /@citizenrun\/(?!messaging\b)[\w-]+/ },
  {
    what: 'a folder of the application',
    pattern: /(?:^|['"`/\s])(?:apps|pipeline|plans|admin|ml)\//,
  },
  { what: 'the prototype', pattern: /\bprototype\// },
  { what: 'an import of the app', pattern: /['"]@\// },
  { what: 'a link to a source map', pattern: /sourceMappingURL=/ },
  // Until the repository is public, a package names no address of it.
  {
    what: 'the address of this repository',
    pattern: /github\.com[/:][\w-]+\/citizenrun-messaging/,
  },
  {
    what: 'an unreleased dependency',
    pattern: /"(?:workspace|link|file|portal|git\+ssh|catalog):/,
  },
];

function found(rules: readonly Rule[], name: string, text: string): string[] {
  return rules.flatMap(({ what, pattern }) => {
    const at = pattern.exec(text)?.index;
    // The line is named and not repeated: it may hold a secret.
    return at === undefined
      ? []
      : [`${name}:${text.slice(0, at).split('\n').length} holds ${what}`];
  });
}

/** The licences of other people's libraries. */
export const NOTICES = 'THIRD_PARTY_NOTICES.txt';

/** What a tracked file of the repository holds that it must not. */
export function privateIn(name: string, text: string): string[] {
  return found(PRIVATE, name, text);
}

/** The modules a file imports, exports from or names in a type. */
export function importsOf(text: string): string[] {
  const forms = [
    /\b(?:import|export)\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*['"]([^'"]+)['"]/g,
    /\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]/g,
  ];
  return [...new Set(forms.flatMap((form) => [...text.matchAll(form)].map((m) => m[1] ?? '')))];
}

/** `zod` of `zod/v4`, `@scope/name` of `@scope/name/part`. */
export function packageOf(specifier: string): string {
  return specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');
}

/** Dependencies that only the server's part may use, beside what the runtime of a server brings. */
const OF_THE_SERVER: ReadonlySet<string> = new Set(['drizzle-orm']);

/** Imports that are neither a file beside it nor a dependency the package declares for this part. */
export function undeclared(name: string, text: string, declared: ReadonlySet<string>): string[] {
  const server = /(?:^|\/)server\//.test(name);
  return importsOf(text)
    .filter((specifier) => !/^\.{1,2}\//.test(specifier))
    .filter((specifier) => {
      if (specifier.startsWith('node:')) {
        return !server;
      }
      const from = packageOf(specifier);
      return !declared.has(from) || (OF_THE_SERVER.has(from) && !server);
    })
    .map((specifier) => `${name} imports ${specifier}, which the package does not declare`);
}

const PACKED =
  /^(?:package\.json|README\.md|LICENSE|NOTICE|THIRD_PARTY_NOTICES\.txt|dist\/[\w/-]+(?:\.d)?\.(?:js|ts))$/;
const FILE_MAX = 240_000;
const NOTICES_MAX = 600_000;
const PACKAGE_MAX = 2_000_000;

/** What a built package holds that it must not. */
export function problemsOfPackage(
  files: ReadonlyMap<string, Buffer>,
  declared: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  let total = 0;
  if (!files.has(NOTICES)) {
    problems.push(`${NOTICES} is not in the package`);
  }
  for (const [name, content] of files) {
    if (name !== NOTICES) total += content.length;
    // A data file has no place here, whatever is in it.
    if (!PACKED.test(name) || (name.endsWith('.ts') && !name.endsWith('.d.ts'))) {
      problems.push(`${name} is not a kind of file the package may hold`);
    }
    if (content.length > (name === NOTICES ? NOTICES_MAX : FILE_MAX)) {
      problems.push(`${name} is larger than code of this package should be`);
    }
    const text = content.toString('utf8');
    problems.push(...privateIn(name, text));
    // The core of tests protects nothing. Neither it nor a name of its folder is ever in a release.
    if (/(?:^|\/)testing\//.test(name) || /FAKE CORE|\/testing\//.test(text)) {
      problems.push(`${name} holds a part of the tests`);
    }
    if (name !== 'LICENSE') {
      problems.push(...found(FOREIGN, name, text));
    }
    if (name.startsWith('dist/')) {
      problems.push(...undeclared(name, text, declared));
    }
  }
  if (total > PACKAGE_MAX) {
    problems.push('the package is larger than code alone should be');
  }
  return problems;
}
