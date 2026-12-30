import { randomBytes } from 'node:crypto';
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

/** Gives the tests of a file their database. `make: false` leaves it without a table. */
export function testDatabase({ make = true } = {}): () => Db {
  const name = `${PREFIX}${String(Date.now())}_${randomBytes(4).toString('hex')}`;
  let pool: pg.Pool | null = null;
  let db: Db | null = null;

  beforeAll(async () => {
    await onServer(async (client) => {
      await dropLeftBehind(client);
      await client.query(`create database ${name} template template0`);
    });
    pool = new pg.Pool({ connectionString: urlOf(name), max: 12 });
    if (make) {
      await pool.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    }
    db = drizzle({ client: pool });
  });

  afterAll(async () => {
    await pool?.end();
    await onServer(async (client) => {
      await client.query(`drop database if exists ${name} with (force)`);
    });
  });

  return () => {
    if (db === null) {
      throw new Error('The database is there once the tests run.');
    }
    return db;
  };
}
