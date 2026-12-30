import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

/** An instant as ISO 8601 text with milliseconds, so the driver's own text form is never parsed. */
export function isoInstant(column: SQL): SQL {
  return sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}

/** An instant with microseconds, as lists order by it. */
export function microInstant(column: SQL): SQL {
  return sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/** Ids as one parameter, each of them once. */
export function idArray(ids: readonly string[]): SQL {
  return sql`${sql.param([...new Set(ids)])}::uuid[]`;
}

/** The time a caller gives, or that of the database. */
export function timeOf(now: Date | undefined): SQL {
  return now === undefined ? sql`now()` : sql`${now.toISOString()}::timestamptz`;
}
