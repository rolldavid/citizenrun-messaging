import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../../store/database.ts';

// A backup of a database of tests, and its restore: every row as it was, and nothing that came since. It
// belongs to a database that one file of tests has made for itself, and never to one that is shared.

/** Copies every table. The answer puts them back as they are now, as often as it is called. */
export async function backupOf(db: Db): Promise<() => Promise<void>> {
  const schema = `backup_${randomBytes(4).toString('hex')}`;
  const tables = (
    await db.execute<{ name: string }>(
      sql`select tablename as name from pg_tables where schemaname = 'public' order by 1`,
      'objects',
    )
  ).map(({ name }) => ({ here: sql.identifier(name), name }));
  const there = (name: string) => sql`${sql.identifier(schema)}.${sql.identifier(name)}`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`create schema ${sql.identifier(schema)}`);
    for (const { here, name } of tables) {
      await tx.execute(sql`create table ${there(name)} as table public.${here}`);
    }
  });
  return () =>
    db.transaction(async (tx) => {
      // The rows come in the order of the names, so what one table asks of another waits.
      await tx.execute(sql`set local session_replication_role = replica`);
      for (const { here } of tables) {
        await tx.execute(sql`delete from public.${here}`);
      }
      for (const { here, name } of tables) {
        await tx.execute(
          sql`insert into public.${here} overriding system value select * from ${there(name)}`,
        );
      }
    });
}
