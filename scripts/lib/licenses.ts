/** Licences of what the package brings into an application. Each allows sale without a fee. */
export const SHIPPED: ReadonlySet<string> = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
]);

/**
 * Licences of the Rust libraries that are compiled into the parts we ship. MPL-2.0 only for files as
 * they were published, with the address of their source; Unicode-3.0 asks for its notice. The one
 * exception is that of the runtime Rust puts into every program.
 */
export const COMPILED: ReadonlySet<string> = new Set([
  ...SHIPPED,
  'MPL-2.0',
  'Unicode-3.0',
  'Apache-2.0 WITH LLVM-exception',
]);

/** Licences of the tools that build and test it. None of their code is in the package. */
export const TOOLS: ReadonlySet<string> = new Set([
  ...SHIPPED,
  'MPL-2.0',
  'BlueOak-1.0.0',
  'Python-2.0',
  'CC0-1.0',
  'CC-BY-4.0',
  'Unlicense',
  'Zlib',
]);

/**
 * True when the allowed licences satisfy an SPDX expression: one side of `OR`, both of `AND`. A licence
 * with an exception (`WITH`) has to be allowed as that whole term. An unknown name or anything
 * unreadable is refused and needs a person.
 */
export function satisfies(expression: string, allowed: ReadonlySet<string>): boolean {
  const tokens = expression.match(/[()]|[^\s()]+/g) ?? [];
  let at = 0;
  const one = (): boolean => {
    const token = tokens[at++];
    if (token !== '(') {
      if (tokens[at] !== 'WITH') {
        return token !== undefined && allowed.has(token);
      }
      at += 2;
      return allowed.has(`${token ?? ''} WITH ${tokens[at - 1] ?? ''}`);
    }
    const inner = either();
    return tokens[at++] === ')' && inner;
  };
  const both = (): boolean => {
    let result = one();
    while (tokens[at] === 'AND') {
      at += 1;
      result = one() && result;
    }
    return result;
  };
  function either(): boolean {
    let result = both();
    while (tokens[at] === 'OR') {
      at += 1;
      result = both() || result;
    }
    return result;
  }
  const result = either();
  return result && at === tokens.length;
}

export type Listed = { name: string; versions: string[]; license?: string };

/** The rows of `pnpm licenses list --json`, which groups packages by their licence. */
export function rowsOf(json: string): Listed[] {
  const groups = JSON.parse(json) as Record<string, Listed[]>;
  return Object.entries(groups).flatMap(([license, rows]) =>
    rows.map((row) => ({
      name: row.name,
      versions: row.versions,
      license: row.license ?? license,
    })),
  );
}

export function refused(rows: readonly Listed[], allowed: ReadonlySet<string>): string[] {
  return rows
    .filter((row) => !satisfies(row.license ?? '', allowed))
    .map((row) => `${row.name} ${row.versions.join(', ')}: ${row.license ?? 'no licence'}`);
}
