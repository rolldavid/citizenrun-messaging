import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { env } from 'node:process';
import { drizzle } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { afterAll, beforeAll } from 'vitest';
import type { Db } from '../database.ts';

// A database of its own for each file of tests: made empty before the first and dropped after the last.
// Beside the server's own `postgres`, where that is done, nothing here opens a database it has not made.

const PREFIX = 'messaging_test_';
/** One that a stopped run left behind goes with the next run. */
const LEFT_BEHIND_MS = 60 * 60_000;

function serverUrl(): URL {
  const given = env['MESSAGING_TEST_SERVER'];
  if (given === undefined || given === '') {
    throw new Error('MESSAGING_TEST_SERVER must name a Postgres server these tests may use.');
  }
  return new URL(given);
}

function urlOf(database: string): string {
  const url = serverUrl();
  url.pathname = `/${database}`;
  return url.href;
}

/** Runs statements about databases, which know no transaction, from the server's own one. */
async function onServer(work: (client: pg.Client) => Promise<void>): Promise<void> {
  const client = new pg.Client({ connectionString: urlOf('postgres') });
  await client.connect();
  try {
    await work(client);
  } finally {
    await client.end();
  }
}

async function dropLeftBehind(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ name: string }>(
    `select datname as name from pg_database where starts_with(datname, $1)`,
    [PREFIX],
  );
  for (const { name } of rows) {
    const made = /^messaging_test_(\d{13})_[0-9a-f]{8}$/.exec(name)?.[1];
    if (made !== undefined && Date.now() - Number(made) > LEFT_BEHIND_MS) {
      await client.query(`drop database if exists ${name} with (force)`);
    }
  }
}

/**
 * A pool, and how to end it. `end()` of a pool gives back its promise when it has asked its connections
 * to close and not once they are closed; a database that is dropped then ends them from its side, which
 * each reports as an error.
 */
function poolOf(connectionString: string): { pool: pg.Pool; close: () => Promise<void> } {
  const pool = new pg.Pool({ connectionString, max: 12 });
  const open = new Set<pg.PoolClient>();
  pool.on('connect', (client) => open.add(client));
  pool.on('remove', (client) => open.delete(client));
  const close = async (): Promise<void> => {
    await pool.end();
    while (open.size > 0) {
      await once(pool, 'remove');
    }
  };
  return { pool, close };
}

/**
 * Gives the tests of a file their database. `make: false` leaves it without a table; `also` names files
 * with further tables.
 */
export function testDatabase({ make = true, also = [] as readonly URL[] } = {}): () => Db {
  const name = `${PREFIX}${String(Date.now())}_${randomBytes(4).toString('hex')}`;
  let close: (() => Promise<void>) | null = null;
  let db: Db | null = null;

  beforeAll(async () => {
    await onServer(async (client) => {
      await dropLeftBehind(client);
      await client.query(`create database ${name} template template0`);
    });
    const { pool, close: closePool } = poolOf(urlOf(name));
    close = closePool;
    if (make) {
      for (const file of [new URL('./schema.sql', import.meta.url), ...also]) {
        await pool.query(readFileSync(file, 'utf8'));
      }
    }
    db = drizzle({ client: pool });
  });

  afterAll(async () => {
    await close?.();
    await onServer(async (client) => {
      // Not by force: a connection that a test has left open is a mistake to be seen here.
      await client.query(`drop database if exists ${name}`);
    });
  });

  return () => {
    if (db === null) {
      throw new Error('The database is there once the tests run.');
    }
    return db;
  };
}
