import { sql } from 'drizzle-orm';
import { getTableConfig } from 'drizzle-orm/pg-core';
import type { PgTable, PrimaryKey } from 'drizzle-orm/pg-core';
import type { Db, Tx } from './database.ts';
import { READ_TABLES, STORE_TABLES } from './tables.ts';

// Whether a database has what the statements of the store rely on. A server asks once, when it starts,
// so that a column that is not there stops it then and not in the middle of a send. The unique keys
// count as much as the columns: with one missing every statement still runs, and two rooms are made for
// one record.

type Column = { name: string; type: string; required: boolean; filled: boolean };
type Key = { columns: string; partial: boolean };
type Shape = { name: string; written: boolean; columns: Column[]; keys: Key[] };

const nameOf = (column: unknown): string => (column as { name: string }).name;

function keyOf(columns: readonly unknown[], partial = false): Key {
  return { columns: columns.map(nameOf).join(', '), partial };
}

/** What each table is relied on for, read from its definition. */
function shapes(tables: readonly PgTable[]): Shape[] {
  return tables.map((table) => {
    const config = getTableConfig(table);
    const primary = config.columns.filter((column) => column.primary);
    return {
      name: config.name,
      written: !READ_TABLES.some((read) => read === table),
      columns: config.columns.map((column) => ({
        name: column.name,
        type: column.getSQLType(),
        required: column.notNull,
        filled: column.hasDefault,
      })),
      keys: [
        ...(primary.length === 0 ? [] : [keyOf(primary)]),
        ...config.primaryKeys.map((key: PrimaryKey) => keyOf(key.columns)),
        ...config.uniqueConstraints.map((key) => keyOf(key.columns)),
        ...config.indexes
          .filter((index) => index.config.unique)
          .map((index) => keyOf(index.config.columns, index.config.where !== undefined)),
      ],
    };
  });
}

type Found = { table: string; columns: Column[] | null; keys: Key[] | null };

function problemsOf(shape: Shape, found: Found | undefined): string[] {
  const { name } = shape;
  if (found?.columns == null) {
    return [`${name} is not there`];
  }
  const problems: string[] = [];
  const there = new Map(found.columns.map((column) => [column.name, column]));
  for (const { name: column, type, required, filled } of shape.columns) {
    const real = there.get(column);
    if (real === undefined) {
      problems.push(`${name}.${column} is not there`);
      continue;
    }
    if (real.type !== type) {
      problems.push(`${name}.${column} is ${real.type} and should be ${type}`);
    }
    if (real.required !== required) {
      problems.push(`${name}.${column} ${required ? 'can' : 'cannot'} be null`);
    }
    if (filled && !real.filled) {
      problems.push(`${name}.${column} has no default`);
    }
  }
  if (shape.written) {
    const known = new Set(shape.columns.map((column) => column.name));
    for (const column of found.columns) {
      if (column.required && !column.filled && !known.has(column.name)) {
        problems.push(`${name}.${column.name} must be given a value and is not known here`);
      }
    }
  }
  for (const key of shape.keys) {
    const real = found.keys ?? [];
    if (!real.some(({ columns, partial }) => columns === key.columns && partial === key.partial)) {
      problems.push(`${name} has no unique key of ${key.columns}${key.partial ? ' in part' : ''}`);
    }
  }
  return problems;
}

/**
 * What the database lacks or has in another form, a line each; none when the store can run on it.
 * `tables`: those that are looked at, when it is not the store's.
 */
export async function databaseProblems(
  db: Db | Tx,
  tables: readonly PgTable[] = STORE_TABLES,
): Promise<string[]> {
  const wanted = shapes(tables);
  const found = await db.execute<Found>(
    sql`select w.name as "table",
               (select json_agg(json_build_object(
                          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
                          'required', a.attnotnull,
                          'filled', a.atthasdef or a.attidentity <> '') order by a.attnum)
                from pg_attribute a
                where a.attrelid = to_regclass(w.name) and a.attnum > 0 and not a.attisdropped)
                 as columns,
               (select json_agg(json_build_object(
                          'columns', (select string_agg(a.attname, ', ' order by k.place)
                                      from unnest(i.indkey::int2[]) with ordinality as k (num, place)
                                      join pg_attribute a
                                        on a.attrelid = i.indrelid and a.attnum = k.num),
                          'partial', i.indpred is not null))
                from pg_index i
                where i.indrelid = to_regclass(w.name) and i.indisunique and i.indisvalid)
                 as keys
        from unnest(${sql.param(wanted.map(({ name }) => name))}::text[]) as w (name)`,
    'objects',
  );
  const byTable = new Map([...found].map((row) => [row.table, row]));
  return wanted.flatMap((shape) => problemsOf(shape, byTable.get(shape.name)));
}

export class DatabaseShapeError extends Error {
  override readonly name = 'DatabaseShapeError';
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(`The database does not fit this version of messaging:\n${problems.join('\n')}`);
    this.problems = problems;
  }
}

/** Throws a DatabaseShapeError that names everything that does not fit. For the start of a server. */
export async function requireDatabase(
  db: Db | Tx,
  tables: readonly PgTable[] = STORE_TABLES,
): Promise<void> {
  const problems = await databaseProblems(db, tables);
  if (problems.length > 0) {
    throw new DatabaseShapeError(problems);
  }
}
