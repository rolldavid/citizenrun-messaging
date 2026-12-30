import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/** The application's own pool and its own transaction: this package opens neither. */
export type Db = NodePgDatabase;
export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
