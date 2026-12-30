import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import * as client from './client/index.ts';
import * as hooks from './client/react/index.ts';
import * as messages from './messages/index.ts';
import * as protectedClient from './protected/client/index.ts';
import * as protectedChats from './protected/index.ts';
import * as rooms from './rooms/index.ts';
import * as schemas from './schemas/index.ts';
import * as ids from './server/ids.ts';
import * as server from './server/index.ts';
import * as rules from './server/rules.ts';
import * as store from './server/store/index.ts';

/** The files an entry loads when it runs. A type costs nothing. */
function loaded(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) {
    return seen;
  }
  seen.add(file);
  const text = readFileSync(new URL(file, import.meta.url), 'utf8');
  const imports = /^(?:import|export) (?!type )(?:[^;']*? from )?'([^']+)'/gm;
  for (const [, specifier = ''] of text.matchAll(imports)) {
    if (specifier.startsWith('.')) {
      const path = new URL(specifier, new URL(file, 'file:///')).pathname;
      loaded(`.${path}`, seen);
    } else {
      seen.add(specifier);
    }
  }
  return seen;
}

describe('the entries', () => {
  it('a page that needs a number or a rule does not load the library of schemas', () => {
    expect([...loaded('./messages/constants.ts')]).toEqual(['./messages/constants.ts']);
    expect(loaded('./messages/index.ts')).not.toContain('zod');
    expect(loaded('./rooms/index.ts')).not.toContain('zod');
    // The names and the numbers a server alone needs are not in what a chat loads.
    expect(loaded('./rooms/index.ts')).not.toContain('./rooms/constants.ts');
    expect(loaded('./rooms/index.ts')).not.toContain('./rooms/file-name.ts');
  });

  it('an app that shows its chats loads no library', () => {
    const files = [...loaded('./client/index.ts')];
    expect(files.filter((name) => !name.startsWith('.'))).toEqual([]);
    expect(files.filter((name) => /^\.\/(schemas|server)\//.test(name))).toEqual([]);
  });

  it('only the hooks load the libraries of an app, and nothing of a server', () => {
    const libraries = ['@tanstack/react-query', 'react'];
    const files = [...loaded('./client/react/index.ts')];
    expect(files.filter((name) => !name.startsWith('.')).sort()).toEqual(libraries);
    expect(files.filter((name) => /^\.\/(schemas|server)\//.test(name))).toEqual([]);
    const { exports } = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { exports: Record<string, { default: string }> };
    const others = Object.entries(exports).filter(([entry]) => entry !== './client/react');
    expect(others.length).toBeGreaterThan(9);
    for (const [entry, { default: file }] of others) {
      const source = file.replace(/^\.\/dist\//, './').replace(/\.js$/, '.ts');
      for (const library of libraries) {
        expect(loaded(source), `${entry} loads ${library}`).not.toContain(library);
      }
    }
  });

  it('the shape an account answer holds loads nothing else of messaging', () => {
    expect([...loaded('./schemas/dm-policy.ts')]).toEqual(['./schemas/dm-policy.ts', 'zod']);
  });

  it('the rules of a server load no library, and only the ids need Node', () => {
    const packages = (file: string) => [...loaded(file)].filter((name) => !name.startsWith('.'));
    expect(packages('./server/rules.ts')).toEqual([]);
    expect(packages('./server/ids.ts')).toEqual(['node:crypto']);
  });

  it('only the store loads the library of the database, and no driver', () => {
    for (const file of ['./messages', './rooms', './schemas', './server']) {
      expect(loaded(`${file}/index.ts`)).not.toContain('drizzle-orm');
    }
    const packages = [...loaded('./server/store/index.ts')].filter((name) => !name.startsWith('.'));
    expect(packages).toContain('drizzle-orm');
    expect(packages).not.toContain('pg');
    expect(packages).not.toContain('drizzle-orm/node-postgres');
  });

  it('the interface of protected chats loads no library, and no entry reaches the core of tests', () => {
    expect([...loaded('./protected/index.ts')]).toEqual([
      './protected/index.ts',
      './protected/types.ts',
    ]);
    const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const { exports } = JSON.parse(manifest) as { exports: Record<string, { default: string }> };
    const entries = Object.values(exports).map((entry) =>
      entry.default.replace('./dist/', './').replace(/\.js$/, '.ts'),
    );
    expect(entries).toContain('./protected/index.ts');
    for (const entry of entries) {
      expect([...loaded(entry)].filter((name) => name.includes('/testing/'))).toEqual([]);
    }
  });

  it('the engine of protected chats loads no library and nothing of a server', () => {
    const files = [...loaded('./protected/client/index.ts')];
    expect(files).toContain('./protected/client/engine.ts');
    expect(files.filter((name) => !name.startsWith('./protected/'))).toEqual([]);
  });

  it('no name means two things', () => {
    const all = [
      client,
      hooks,
      messages,
      protectedChats,
      protectedClient,
      rooms,
      schemas,
      server,
      rules,
      ids,
      store,
    ];
    const names = all.flatMap((entry) => Object.keys(entry));
    expect(names.filter((name, at) => names.indexOf(name) !== at)).toEqual([]);
  });

  it('every shape of a request or an answer has a name of its own', () => {
    const inner = ['MessageIdSchema', 'SubjectKindSchema'];
    const ids: string[] = [];
    for (const [name, schema] of Object.entries(schemas)) {
      if (schema instanceof z.ZodType && !inner.includes(name)) {
        const id = z.globalRegistry.get(schema)?.id;
        expect(`${id ?? 'none'}Schema`, name).toBe(name);
        ids.push(id ?? '');
      }
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(53);
  });
});
