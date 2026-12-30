import { Buffer } from 'node:buffer';
import { LogError } from './error.ts';

/** What is used of a pool of `pg`. The database is one of its own and holds nothing but the log. */
export type LogPool = {
  connect(): Promise<LogClient>;
};
export type LogClient = {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  release(error?: boolean): void;
};

export type Row = Record<string, unknown>;
export type Query = (text: string, values?: unknown[]) => Promise<Row[]>;

async function within<T>(
  pool: LogPool,
  begin: string,
  work: (query: Query) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let broken = true;
  try {
    const query: Query = async (text, values) => (await client.query(text, values)).rows as Row[];
    await query(begin);
    let result: T;
    try {
      result = await work(query);
    } catch (error) {
      await query('ROLLBACK');
      broken = false;
      throw error;
    }
    await query('COMMIT');
    broken = false;
    return result;
  } finally {
    // A connection that is in an unknown state is closed and not given to the next one.
    client.release(broken);
  }
}

/** Sees one state of the database from the first line to the last. */
export const reading = <T>(pool: LogPool, work: (query: Query) => Promise<T>): Promise<T> =>
  within(pool, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', work);

export const writing = <T>(pool: LogPool, work: (query: Query) => Promise<T>): Promise<T> =>
  within(pool, 'BEGIN', work);

export function bytes(row: Row | undefined, column: string): Buffer {
  const value = row?.[column];
  if (!Buffer.isBuffer(value)) {
    throw new LogError('damaged');
  }
  return value;
}

/** A `bigint`, which `pg` gives as text. */
export function whole(row: Row | undefined, column: string): number {
  const value = Number(row?.[column] ?? Number.NaN);
  if (!Number.isSafeInteger(value)) {
    throw new LogError('damaged');
  }
  return value;
}
