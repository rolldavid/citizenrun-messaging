import { sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';

// Values on their way into a statement and out of it again.

// The driver hands timestamps back as Postgres text; that text goes back into SQL unchanged, so no
// microsecond is lost, and becomes a Date only on the way out.
export type PgInstant = Date | string;

export function instantParam(value: PgInstant | null): SQL {
  if (value === null) {
    return sql`${null}::timestamptz`;
  }
  return sql`${typeof value === 'string' ? value : value.toISOString()}::timestamptz`;
}

export function toDate(value: PgInstant): Date {
  return value instanceof Date ? value : new Date(value);
}

export function toDateOrNull(value: PgInstant | null): Date | null {
  return value === null ? null : toDate(value);
}

/** Ids as one parameter, in their order and as often as they are given. */
export function idList(ids: readonly string[]): SQL {
  return sql`${sql.param([...ids])}::uuid[]`;
}

/** A moment as a parameter, to the millisecond. */
export function timestamptz(date: Date): SQL {
  return sql`${date.toISOString()}::timestamptz`;
}
