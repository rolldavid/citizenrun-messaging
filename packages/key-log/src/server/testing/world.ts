import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cwd, env } from 'node:process';
import pg from 'pg';
import type { CheckKeys } from '../check.ts';
import type { LogStore } from '../journal.ts';
import { NameSecret, newSecrets, StateSigner } from '../keys.ts';
import type { LogName, LogState, LogValue } from '../names.ts';
import { KeyLog } from '../reader.ts';
import { migrateLog } from '../schema.ts';
import type { LogSource, LogWriter, Pending, Refusal } from '../writer.ts';
import { beginLog, publicKeyOf } from '../writer.ts';

// Databases of their own on the server named by MESSAGING_TEST_SERVER, dropped after each test.

function serverUrl(database: string): string {
  const given = env['MESSAGING_TEST_SERVER'];
  if (given === undefined || given === '') {
    throw new Error('MESSAGING_TEST_SERVER must name a Postgres server these tests may use.');
  }
  const url = new URL(given);
  url.pathname = `/${database}`;
  return url.href;
}

async function onServer(line: string): Promise<void> {
  const client = new pg.Client({ connectionString: serverUrl('postgres') });
  await client.connect();
  try {
    await client.query(line);
  } finally {
    await client.end();
  }
}

/** Whose run left a database behind, when one was stopped: the last word of the folder it ran in. */
const FOLDER = (/[a-z0-9]{1,16}$/u.exec(cwd().toLowerCase()) ?? ['tests'])[0];

export class Databases {
  readonly #made: string[] = [];
  readonly #open = new Map<pg.Pool, Set<pg.PoolClient>>();

  /** An empty database, or a copy of another one as a backup would hold it. */
  async make(copyOf?: string): Promise<{ name: string; pool: pg.Pool }> {
    const name = `keylog_test_${FOLDER}_${String(Date.now())}_${randomBytes(4).toString('hex')}`;
    // Noted before it is there: one whose making was cut off is dropped too.
    this.#made.push(name);
    await onServer(`CREATE DATABASE ${name}${copyOf === undefined ? '' : ` TEMPLATE ${copyOf}`}`);
    return { name, pool: this.connect(name) };
  }

  connect(name: string): pg.Pool {
    const pool = new pg.Pool({ connectionString: serverUrl(name), max: 6 });
    const clients = new Set<pg.PoolClient>();
    pool.on('connect', (client) => clients.add(client));
    pool.on('remove', (client) => clients.delete(client));
    this.#open.set(pool, clients);
    return pool;
  }

  /** Nobody is connected any more, so that the database can be copied. */
  async close(pool: pg.Pool): Promise<void> {
    const clients = this.#open.get(pool);
    this.#open.delete(pool);
    await pool.end();
    while ((clients?.size ?? 0) > 0) {
      await once(pool, 'remove');
    }
  }

  /** All at the same time: each drop waits for the disk. One that fails keeps no other from its end. */
  async end(): Promise<void> {
    const made = this.#made.splice(0);
    const closed = await Promise.allSettled([...this.#open.keys()].map((pool) => this.close(pool)));
    const dropped = await Promise.allSettled(
      made.map((name) => onServer(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)),
    );
    for (const one of [...closed, ...dropped]) {
      if (one.status === 'rejected') throw one.reason;
    }
  }
}

/** A store in memory. */
export class Shelf implements LogStore {
  readonly pages = new Map<string, Buffer>();
  isAway = false;

  #check(): Promise<void> {
    return this.isAway ? Promise.reject(new Error('the store is away')) : Promise.resolve();
  }
  async put(key: string, content: Uint8Array): Promise<'stored' | 'exists'> {
    await this.#check();
    if (this.pages.has(key)) {
      return 'exists';
    }
    this.pages.set(key, Buffer.from(content));
    return 'stored';
  }
  async get(key: string): Promise<Uint8Array | null> {
    await this.#check();
    return this.pages.get(key) ?? null;
  }
  async first(): Promise<string | null> {
    await this.#check();
    return [...this.pages.keys()].sort()[0] ?? null;
  }
}

/** The application: what is true of each name now, and which names changed. */
export class Application implements LogSource {
  readonly #values = new Map<string, { name: LogName; value: LogValue | null }>();
  #changed: string[] = [];
  refused: { mark: string; why: Refusal }[] = [];
  /** The newest state anybody may have been shown. */
  newest: LogState | null = null;
  /** The process ends before it can note what stands in the log. */
  forgets = false;

  set(name: LogName, value: LogValue | null): void {
    const mark = JSON.stringify(name);
    this.#values.set(mark, { name, value });
    this.#changed.push(mark);
  }
  pending(most: number): Promise<readonly Pending[]> {
    const marks = [...new Set(this.#changed)].slice(0, most);
    return Promise.resolve(
      marks.flatMap((mark) => {
        const held = this.#values.get(mark);
        return held === undefined ? [] : [{ ...held, mark }];
      }),
    );
  }
  seen(): Promise<LogState | null> {
    return Promise.resolve(this.newest);
  }
  saw(state: LogState): Promise<void> {
    this.newest = state;
    return Promise.resolve();
  }
  done(
    logged: readonly string[],
    refused: readonly { mark: string; why: Refusal }[],
  ): Promise<void> {
    if (this.forgets) {
      return Promise.reject(new Error('the process ended'));
    }
    this.refused.push(...refused);
    const gone = new Set([...logged, ...refused.map(({ mark }) => mark)]);
    this.#changed = this.#changed.filter((mark) => !gone.has(mark));
    return Promise.resolve();
  }
}

export const account = (number: number): string =>
  `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
export const accountName = (number: number): LogName => ({
  type: 'account',
  account: account(number),
});
export const handleName = (handle: string): LogName => ({ type: 'handle', handle });
export const holds = (number: number): LogValue => ({ type: 'handle', account: account(number) });

const hash = (text: string): string => Buffer.from(text.padEnd(48, '.')).toString('hex');
/** The list `number` of a person. `who` names the identity, `kind` tells two lists apart. */
export const listOf = (who: string, number: number, kind = 'list'): LogValue => ({
  type: 'account',
  identity: hash(`identity of ${who}`),
  number,
  listHash: hash(`${kind} ${String(number)} of ${who}`),
});

export type World = LogWriter & { app: Application; shelf: Shelf; clock: { now: number } };

export const START = 1_800_000_000;

/** A log that was begun and holds nothing. */
export async function world(
  pool: LogWriter['pool'],
  secrets = newSecrets(),
  shelf = new Shelf(),
  start = START,
): Promise<World> {
  const app = new Application();
  const clock = { now: start };
  const made: World = {
    pool,
    names: new NameSecret(secrets.names),
    signer: new StateSigner(secrets.signer),
    store: shelf,
    source: app,
    now: () => clock.now,
    app,
    shelf,
    clock,
  };
  await migrateLog(pool);
  await beginLog(made);
  return made;
}

export const readerOf = ({ pool, names }: World): KeyLog => new KeyLog({ pool, names });

/** What an app carries with it. */
export async function keysOf(world: World, first?: LogState): Promise<CheckKeys> {
  const vrf = await publicKeyOf(world.names);
  const zero = await readerOf(world).state(0);
  if (zero === null) {
    throw new Error('a log that was begun has a state');
  }
  return { vrf, first: first ?? zero.state, signers: [world.signer.publicKey] };
}

export function there<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) {
    throw new Error('it is not there');
  }
  return value;
}
