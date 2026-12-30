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

/** A moment as a parameter, to the millisecond. */
export function timestamptz(date: Date): SQL {
  return sql`${date.toISOString()}::timestamptz`;
}
