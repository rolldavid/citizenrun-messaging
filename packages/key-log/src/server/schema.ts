import { createHash } from 'node:crypto';
import type { LogPool, Query } from './database.ts';
import { writing } from './database.ts';
import { LogError } from './error.ts';

// The database of the log. Forward only: a step that was released is never changed. The rules that a
// log lives by stand in the database as well: nothing is taken out, and epochs follow one another.

type Step = { name: string; sql: string };

const STEPS: readonly Step[] = [
  {
    name: '0001_key_log',
    sql: `
-- One row. Whoever makes an epoch holds it locked, so there is one writer at a time.
CREATE TABLE log_head (
  one boolean PRIMARY KEY DEFAULT true CHECK (one),
  vrf bytea NOT NULL CHECK (octet_length(vrf) = 32),
  epoch bigint NOT NULL CHECK (epoch >= 0),
  nodes bigint NOT NULL,
  stopped text CHECK (stopped IN ('split', 'journal_gap')),
  stopped_at timestamptz,
  CHECK ((stopped IS NULL) = (stopped_at IS NULL))
);

-- The tree: a node as it is and as it was one change before.
CREATE TABLE log_nodes (
  key bytea PRIMARY KEY,
  node bytea NOT NULL
) WITH (fillfactor = 80);

-- Every value of a name. The name is hidden. An empty value stood under a name that was given up.
CREATE TABLE log_values (
  name bytea NOT NULL CHECK (octet_length(name) = 32),
  epoch bigint NOT NULL,
  version bigint NOT NULL CHECK (version BETWEEN 1 AND epoch),
  value bytea NOT NULL,
  place bytea NOT NULL,
  PRIMARY KEY (name, epoch)
);

CREATE TABLE log_epochs (
  epoch bigint PRIMARY KEY,
  root bytea NOT NULL CHECK (octet_length(root) = 32),
  entries integer NOT NULL,
  made_at bigint NOT NULL,
  -- The proof that it follows from the epoch before.
  step bytea NOT NULL,
  -- The newest signature: the same state is signed again while nothing changes.
  signed_at bigint NOT NULL,
  signer bytea NOT NULL,
  signature bytea NOT NULL,
  -- Its page is in the store outside before the row is here, and stays there until its time is over.
  journal_state text NOT NULL CHECK (journal_state IN ('stored', 'dropped'))
);
CREATE INDEX log_epochs_journal ON log_epochs (journal_state, epoch) WHERE journal_state <> 'dropped';

CREATE FUNCTION log_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'nothing is taken out of the log';
END $$;
CREATE TRIGGER log_head_stays BEFORE DELETE OR TRUNCATE ON log_head
  FOR EACH STATEMENT EXECUTE FUNCTION log_refuse();
CREATE TRIGGER log_nodes_stay BEFORE DELETE OR TRUNCATE ON log_nodes
  FOR EACH STATEMENT EXECUTE FUNCTION log_refuse();
CREATE TRIGGER log_values_stay BEFORE DELETE OR TRUNCATE ON log_values
  FOR EACH STATEMENT EXECUTE FUNCTION log_refuse();
CREATE TRIGGER log_epochs_stay BEFORE DELETE OR TRUNCATE ON log_epochs
  FOR EACH STATEMENT EXECUTE FUNCTION log_refuse();

CREATE FUNCTION log_head_forward() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.vrf <> OLD.vrf OR NEW.epoch NOT IN (OLD.epoch, OLD.epoch + 1) THEN
    RAISE EXCEPTION 'the log only goes forward';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER log_head_forward BEFORE UPDATE ON log_head
  FOR EACH ROW EXECUTE FUNCTION log_head_forward();

CREATE FUNCTION log_values_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.name, NEW.epoch, NEW.version, NEW.place) IS DISTINCT FROM
     (OLD.name, OLD.epoch, OLD.version, OLD.place) OR octet_length(NEW.value) <> 0 THEN
    RAISE EXCEPTION 'a value is never changed, only emptied';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER log_values_fixed BEFORE UPDATE ON log_values
  FOR EACH ROW EXECUTE FUNCTION log_values_fixed();

CREATE FUNCTION log_epochs_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.epoch, NEW.root, NEW.entries, NEW.made_at, NEW.step) IS DISTINCT FROM
     (OLD.epoch, OLD.root, OLD.entries, OLD.made_at, OLD.step) OR NEW.signed_at < OLD.signed_at THEN
    RAISE EXCEPTION 'an epoch is never changed';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER log_epochs_fixed BEFORE UPDATE ON log_epochs
  FOR EACH ROW EXECUTE FUNCTION log_epochs_fixed();
`,
  },
  {
    name: '0002_stops_that_heal',
    sql: `
ALTER TABLE log_head DROP CONSTRAINT log_head_stopped_check;
ALTER TABLE log_head ADD CONSTRAINT log_head_stopped_check
  CHECK (stopped IN ('split', 'journal_gap', 'wrong_key', 'unproven'));
`,
  },
];

const digest = (sql: string): string => createHash('sha256').update(sql).digest('hex');

/** Brings the database up to date. Several servers may start at once; one of them does it. */
export async function migrateLog(pool: LogPool): Promise<void> {
  await writing(pool, async (query) => {
    await query('SELECT pg_advisory_xact_lock(7164501)');
    await query(
      'CREATE TABLE IF NOT EXISTS log_migrations (name text PRIMARY KEY, sha256 text NOT NULL)',
    );
    const done = new Map(
      (await query('SELECT name, sha256 FROM log_migrations')).map((row) => [row['name'], row]),
    );
    for (const { name, sql } of STEPS) {
      const before = done.get(name);
      if (before === undefined) {
        await query(sql);
        await query('INSERT INTO log_migrations VALUES ($1, $2)', [name, digest(sql)]);
      } else if (before['sha256'] !== digest(sql)) {
        throw new LogError('damaged');
      }
    }
  });
}

/**
 * Lets a role read the log and nothing more. The servers that give out proofs use such a role: who
 * takes one over can stop the log from being shown, and cannot write a line into it.
 */
export async function allowReading(pool: LogPool, role: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) {
    throw new LogError('malformed');
  }
  const grant = (query: Query): Promise<unknown> =>
    query(`GRANT SELECT ON log_head, log_nodes, log_values, log_epochs TO "${role}"`);
  await writing(pool, grant);
}
