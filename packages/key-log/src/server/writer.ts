import { Buffer } from 'node:buffer';
import { list, long, Reader, u8 } from './bytes.ts';
import type { LogPool, Query } from './database.ts';
import { bytes, reading, whole, writing } from './database.ts';
import { LogError } from './error.ts';
import type { JournalPage, LogStore } from './journal.ts';
import { epochOfKey, journalKey, openPage, sealPage } from './journal.ts';
import { isSigned, keyName } from './keys.ts';
import type { NameSecret, SignedState, StateKey, StateSigner } from './keys.ts';
import { certain, KeyLogModule } from './module.ts';
import type { LogName, LogState, LogValue } from './names.ts';
import { nameBytes, readName, readValue, released, valueBytes } from './names.ts';
import { answers } from './rows.ts';

export const LOG_LIMITS = {
  /** Names in one epoch. More wait for the next one, which follows at once. */
  namesPerEpoch: 500,
  /**
   * Without a change the newest state is signed again after this time. A server that holds a change
   * back can show the state before it no longer than a device accepts an old signature.
   */
  signAgainSeconds: 3600,
  /** What one call of `runLog` does at most. */
  steps: 50,
} as const;

export type Pending = {
  name: LogName;
  /** What is true now, read when it is asked for. Null: the account is gone, nobody has the handle. */
  value: LogValue | null;
  /** Whatever the source needs to know which wish this was. */
  mark: string;
};
export type Refusal =
  /** The log has a newer list of this identity. The database of the lists was set back. */
  | 'list_behind'
  /** Another list with the same number stands in the log. */
  | 'list_forked'
  /** An identity that another one took the place of already. */
  | 'identity_returned'
  /** No name or value of a log. It is put aside, so that it holds up nobody else. */
  | 'malformed';

/** Where the entries come from: the database of the application. */
export type LogSource = {
  /** The oldest wishes, each name once. The same wish may come again until `done` had it. */
  pending(most: number): Promise<readonly Pending[]>;
  /** They stand in the log, or never will. */
  done(
    logged: readonly string[],
    refused: readonly { mark: string; why: Refusal }[],
  ): Promise<void>;
  /**
   * The newest state that anybody may have been shown, kept beside the lists and not beside the log: so a
   * log whose database and pages went back together is noticed, and makes no second state under a number.
   */
  seen(): Promise<LogState | null>;
  /** Called before an epoch can be seen. It may take a newer one alone, so that it never goes back. */
  saw(state: LogState): Promise<void>;
};

export type LogWriter = {
  pool: LogPool;
  names: NameSecret;
  signer: StateSigner;
  /** Public keys that signed before this one. What none of them signed is `wrong_key`. */
  olderSigners?: readonly StateKey[];
  store: LogStore;
  source: LogSource;
  /** Seconds since 1970. */
  now: () => number;
};

export type LogRun = {
  /**
   * `quiet`: everything is in. `more`: there is more to do, call again. `busy`: another process is
   * at it. The others are a `Stop`: the log stands still and gives out nothing.
   */
  end: 'quiet' | 'more' | 'busy' | Stop;
  epochs: number;
  entries: number;
  /** Epochs a database that was set back made again out of the journal. */
  caughtUp: number;
  refused: number;
};

/**
 * Why a log stands still. Only a `split` is for good. All else is looked at again with every run, and the
 * log goes on by itself when it holds: so a mistake of the host never ends it.
 */
export type Stop =
  /** The same entries give another root than the one that was written down or shown. */
  | 'split'
  /** A page is missing, or a state that was shown. For a page a person can say that it is lost. */
  | 'journal_gap'
  /** Another key signed the newest state, or the next page: the writer was started with a wrong one. */
  | 'wrong_key'
  /** The signature on it does not hold, or the application says that another state was shown. */
  | 'unproven';
class Stopped extends Error {
  readonly why: Stop;
  constructor(why: Stop) {
    super(why);
    this.why = why;
  }
}

/** A page of this epoch arrived outside after it was looked for. The next step makes its epoch. */
class Overtaken extends Error {}

type Head = { epoch: number; vrf: Buffer; stopped: Stop | null };

const isLocked = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === '55P03';

/** The one place where a process becomes the writer: whoever holds this row, until it commits. */
async function lock(query: Query, names: NameSecret, module: KeyLogModule): Promise<Head> {
  const [row] = await query('SELECT epoch, vrf, stopped FROM log_head FOR UPDATE NOWAIT');
  if (row === undefined) {
    throw new LogError('no_log');
  }
  const vrf = bytes(row, 'vrf');
  if (!vrf.equals(await publicName(names, module))) {
    throw new LogError('wrong_key');
  }
  return { epoch: whole(row, 'epoch'), vrf, stopped: row['stopped'] as Stop | null };
}

async function publicName(names: NameSecret, module: KeyLogModule): Promise<Buffer> {
  return certain(await module.run(Buffer.concat([u8(4), names.bytes])));
}

/** The public key of the names, 32 bytes. An application carries it, and a witness is given it. */
export const publicKeyOf = (names: NameSecret): Promise<Uint8Array> =>
  publicName(names, new KeyLogModule());

/** Makes the empty log. On a database that has one it does nothing but check the secret. */
export async function beginLog(
  writer: Pick<LogWriter, 'pool' | 'names' | 'signer' | 'store' | 'source' | 'now'>,
): Promise<void> {
  const module = new KeyLogModule();
  const { pool, names, signer, store, source, now } = writer;
  const vrf = await publicName(names, module);
  // Looked at first: a new log beside the journal of an older one would be a second truth.
  const newest = await store.first();
  const seen = await source.seen();
  await writing(pool, async (query) => {
    await query('LOCK TABLE log_head IN EXCLUSIVE MODE');
    const [head] = await query('SELECT vrf FROM log_head');
    if (head !== undefined) {
      if (!bytes(head, 'vrf').equals(vrf)) {
        throw new LogError('wrong_key');
      }
      return;
    }
    if (newest !== null) {
      const epoch = epochOfKey(newest);
      openPage(names, vrf, epoch, (await store.get(newest)) ?? Buffer.alloc(0));
    }
    // Without its pages it cannot be made again, and a new one under its keys would be a second truth.
    if (newest === null && seen !== null && seen.epoch > 0) {
      throw new LogError('no_log');
    }
    await query('INSERT INTO log_head (vrf, epoch, nodes) VALUES ($1, 0, 1)', [vrf]);
    const answer = answers(query, names);
    const HEAD = 2;
    const root = certain(
      await module.run(u8(0), (question) =>
        question[0] === HEAD ? Promise.resolve(Buffer.alloc(0)) : answer(question),
      ),
    );
    const time = now();
    const state = { epoch: 0, root: root.toString('hex') };
    await query(
      `INSERT INTO log_epochs
         (epoch, root, entries, made_at, step, signed_at, signer, signature, journal_state)
       VALUES (0, $1, 0, $2, '', $2, $3, $4, 'dropped')`,
      [root, time, signer.name, signer.sign(vrf, state, time)],
    );
  });
}

type Made = { epoch: number; page: JournalPage };

/**
 * Puts entries into the tree as the next epoch. Null when every value stood there already. Its page goes
 * outside before anybody can see the epoch: a database that is set back comes forward to all that was
 * shown. When the epoch is not committed after that, the next step makes it out of the page.
 */
async function publish(
  query: Query,
  writer: LogWriter,
  head: Head,
  entries: readonly { name: Buffer; value: Buffer }[],
  again: JournalPage | null,
): Promise<Made | null> {
  const { names, signer, store, source, now } = writer;
  const [last] = await query('SELECT root, signed_at FROM log_epochs WHERE epoch = $1', [
    head.epoch,
  ]);
  // One instance for each epoch: its memory goes back with it.
  const out = new Reader(
    certain(
      await new KeyLogModule().run(
        Buffer.concat([
          u8(1),
          names.bytes,
          bytes(last, 'root'),
          list(entries.map(({ name, value }) => Buffer.concat([long(name), long(value)]))),
        ]),
        answers(query, names),
      ),
    ),
  );
  const epoch = out.u64();
  const root = out.take(32);
  const step = out.long();
  if (epoch === head.epoch) {
    return null;
  }
  const time = again?.time ?? Math.max(now(), whole(last, 'signed_at'));
  const state = { epoch, root: root.toString('hex') };
  const page: JournalPage = again ?? {
    epoch,
    root,
    time,
    signer: signer.name,
    signature: signer.sign(head.vrf, state, time),
    entries,
  };
  if (!page.root.equals(root) || page.epoch !== epoch) {
    throw new Stopped('split');
  }
  await query(
    `INSERT INTO log_epochs (epoch, root, entries, made_at, step, signed_at, signer, signature,
       journal_state)
     VALUES ($1, $2, $3, $4, $5, $4, $6, $7, 'stored')`,
    [epoch, root, entries.length, time, step, page.signer, page.signature],
  );
  const gone = entries.filter(({ value }) =>
    [released('account'), released('handle')].some((empty) => empty.equals(value)),
  );
  if (gone.length > 0) {
    // The newest stays, whatever its epoch: a name that was given up before is not written again, and a
    // check takes an empty value only when it finds after it that the name was given up.
    await query(
      `UPDATE log_values SET value = '' WHERE name = ANY($1) AND epoch < $2 AND value <> ''
         AND epoch < (SELECT max(newer.epoch) FROM log_values newer WHERE newer.name = log_values.name)`,
      [gone.map(({ name }) => names.row(name)), epoch],
    );
  }
  // The last thing before the commit.
  if (again === null) {
    const put = await store.put(journalKey(epoch), sealPage(names, head.vrf, page));
    if (put === 'exists') {
      throw new Overtaken();
    }
    await source.saw(state);
  }
  return { epoch, page };
}

/** Refuses what neither this log's own key signed nor one before it. */
function mustBeOurs(
  { signer, olderSigners = [] }: LogWriter,
  { vrf }: Head,
  one: { epoch: number; root: string; time: number; signer: Buffer; signature: Uint8Array },
): void {
  const signed: SignedState = {
    state: { epoch: one.epoch, root: one.root },
    ...{ time: one.time, signer: one.signer.toString('hex'), signature: one.signature },
  };
  const keys = [signer.publicKey, ...olderSigners];
  if (!isSigned(signed, vrf, keys)) {
    const isKnown = keys.some((key) => keyName(Buffer.from(key, 'base64')).equals(one.signer));
    throw new Stopped(isKnown ? 'unproven' : 'wrong_key');
  }
}

/**
 * The newest state of the database, which everything goes on from. Whoever may write there and has no key
 * that signs could put another in its place: that one is neither gone on from nor signed again.
 */
async function newestState(
  query: Query,
  writer: LogWriter,
  head: Head,
): Promise<{ state: LogState; time: number }> {
  const [row] = await query(
    'SELECT root, signed_at, signer, signature FROM log_epochs WHERE epoch = $1',
    [head.epoch],
  );
  const one = {
    ...{ epoch: head.epoch, root: bytes(row, 'root').toString('hex') },
    ...{ time: whole(row, 'signed_at'), signer: bytes(row, 'signer') },
    signature: bytes(row, 'signature'),
  };
  mustBeOurs(writer, head, one);
  return { state: { epoch: one.epoch, root: one.root }, time: one.time };
}

/** Compares a database that has all its pages with what the application says was shown. */
async function compareSeen(
  query: Query,
  source: LogSource,
  { state }: { state: LogState },
): Promise<void> {
  const seen = await source.seen();
  if (seen !== null && seen.epoch > state.epoch) {
    throw new Stopped('journal_gap');
  }
  if (seen !== null) {
    const [row] = await query('SELECT root FROM log_epochs WHERE epoch = $1', [seen.epoch]);
    if (bytes(row, 'root').toString('hex') !== seen.root) {
      throw new Stopped('unproven');
    }
  }
  if (seen === null || seen.epoch < state.epoch) {
    await source.saw(state);
  }
}

/**
 * Compares the database with the journal outside, and makes them the same again. True when one step
 * was made and there may be more.
 */
async function settle(query: Query, writer: LogWriter, head: Head): Promise<boolean> {
  const { store, names } = writer;
  const key = await store.first();
  const outside = key === null ? 0 : epochOfKey(key);

  if (outside > head.epoch) {
    // The database is older than what people were shown. The same entries give the same states.
    const next = head.epoch + 1;
    const sealed = await store.get(journalKey(next));
    if (sealed === null) {
      throw new Stopped('journal_gap');
    }
    const page = openPage(names, head.vrf, next, sealed);
    mustBeOurs(writer, head, { ...page, root: page.root.toString('hex') });
    if ((await publish(query, writer, head, page.entries, page)) === null) {
      throw new Stopped('split');
    }
    return true;
  }

  // A listing may come late or lack a page. What counts is what the store gives under its name.
  const [stored] = await query(
    `SELECT coalesce(max(epoch), 0) AS epoch FROM log_epochs WHERE journal_state = 'stored'`,
  );
  const newest = Math.max(outside, whole(stored, 'epoch'));
  if (newest > 0) {
    const sealed = await store.get(journalKey(newest));
    if (sealed === null) {
      throw new Stopped('journal_gap');
    }
    const [row] = await query('SELECT root FROM log_epochs WHERE epoch = $1', [newest]);
    if (!openPage(names, head.vrf, newest, sealed).root.equals(bytes(row, 'root'))) {
      throw new Stopped('split');
    }
  }
  return false;
}

/** Whether a value may follow those that stand under this name. */
function refusal(value: LogValue | null, before: readonly LogValue[]): Refusal | null {
  const newest = before.at(-1);
  if (value?.type !== 'account' || newest?.type !== 'account') {
    return null;
  }
  if (value.identity !== newest.identity) {
    return before.some((one) => one.type === 'account' && one.identity === value.identity)
      ? 'identity_returned'
      : null;
  }
  if (value.number === newest.number) {
    return value.listHash === newest.listHash ? null : 'list_forked';
  }
  return value.number < newest.number ? 'list_behind' : null;
}

type Wish = { mark: string; value: LogValue | null; name: LogName; bytes: Buffer; next: Buffer };

/** Null when it cannot be written down. */
function wish({ mark, name, value }: Pending): Wish | null {
  try {
    if (value !== null && value.type !== name.type) {
      return null;
    }
    const next = value === null ? released(name.type) : valueBytes(value);
    return { mark, value, name, bytes: nameBytes(name), next };
  } catch (error) {
    if (error instanceof LogError && error.code === 'malformed') {
      return null;
    }
    throw error;
  }
}

type Chosen = {
  entries: { name: Buffer; value: Buffer }[];
  logged: string[];
  refused: { mark: string; why: Refusal }[];
};

async function choose(
  query: Query,
  names: NameSecret,
  pending: readonly Pending[],
): Promise<Chosen> {
  const chosen: Omit<Chosen, 'entries'> = { logged: [], refused: [] };
  const wishes = pending.flatMap((one) => {
    const read = wish(one);
    if (read === null) {
      chosen.refused.push({ mark: one.mark, why: 'malformed' });
    }
    return read ?? [];
  });
  const rows = await query(
    'SELECT name, value FROM log_values WHERE name = ANY($1) ORDER BY name, epoch',
    [wishes.map((one) => names.row(one.bytes))],
  );
  const known = new Map<string, Buffer[]>();
  for (const row of rows) {
    const name = bytes(row, 'name').toString('hex');
    known.set(name, [...(known.get(name) ?? []), bytes(row, 'value')]);
  }
  const entries = new Map<string, { name: Buffer; value: Buffer }>();
  for (const { name, value, mark, bytes: bytesOfName, next } of wishes) {
    const { type } = name;
    const row = names.row(bytesOfName).toString('hex');
    const before = known.get(row) ?? [];
    const why = refusal(
      value,
      before.filter((one) => one.length > 0).map((one) => readValue(type, one)),
    );
    if (why !== null) {
      chosen.refused.push({ mark, why });
      continue;
    }
    const newest = before.at(-1);
    const empty = released(type);
    if (type === 'handle' && value !== null && newest !== undefined) {
      const isFree = newest.length === 0 || newest.equals(empty);
      if (!isFree && !newest.equals(next)) {
        // It went on from one account to another. That it was given up comes first, so that the next
        // holder is not shown who had it before. The wish stays, and the next step takes it.
        entries.set(row, { name: bytesOfName, value: empty });
        continue;
      }
    }
    chosen.logged.push(mark);
    // A name that never stood in the log needs no line that it is given up.
    if (value !== null || before.length > 0) {
      entries.set(row, { name: bytesOfName, value: next });
    }
  }
  return { ...chosen, entries: [...entries.values()] };
}

type StepDone =
  | { did: 'caught_up' }
  | { did: 'nothing' }
  | { did: 'stopped'; why: Stop }
  | { did: 'took'; made: boolean; entries: number; chosen: Chosen };

async function step(writer: LogWriter, module: KeyLogModule): Promise<StepDone> {
  const { pool, names, signer, source, now } = writer;
  return writing(pool, async (query): Promise<StepDone> => {
    const head = await lock(query, names, module);
    if (head.stopped === 'split') {
      return { did: 'stopped', why: head.stopped };
    }
    const newest = await newestState(query, writer, head);
    if (await settle(query, writer, head)) {
      return { did: 'caught_up' };
    }
    await compareSeen(query, source, newest);
    if (head.stopped !== null) {
      // What it stood still for holds again.
      await query('UPDATE log_head SET stopped = NULL, stopped_at = NULL');
    }
    const pending = await source.pending(LOG_LIMITS.namesPerEpoch);
    if (pending.length > 0) {
      const chosen = await choose(query, names, pending);
      const made =
        chosen.entries.length === 0
          ? null
          : await publish(query, writer, head, chosen.entries, null);
      return { did: 'took', made: made !== null, entries: chosen.entries.length, chosen };
    }
    const time = now();
    const { state, time: signedAt } = newest;
    if (time - signedAt < LOG_LIMITS.signAgainSeconds) {
      return { did: 'nothing' };
    }
    await query(
      'UPDATE log_epochs SET signed_at = $2, signer = $3, signature = $4 WHERE epoch = $1',
      [head.epoch, time, signer.name, signer.sign(head.vrf, state, time)],
    );
    return { did: 'nothing' };
  });
}

/**
 * Brings the log up to date: called every minute by one job, and harmless when it is called twice.
 * Each epoch is one transaction. A process that ends in the middle of one leaves nothing of it.
 */
export async function runLog(writer: LogWriter): Promise<LogRun> {
  const module = new KeyLogModule();
  const run: LogRun = { end: 'more', epochs: 0, entries: 0, caughtUp: 0, refused: 0 };
  for (let steps = 0; steps < LOG_LIMITS.steps; steps += 1) {
    let done: StepDone;
    try {
      done = await step(writer, module);
    } catch (error) {
      if (isLocked(error)) {
        return { ...run, end: 'busy' };
      }
      if (error instanceof Overtaken) {
        continue;
      }
      if (!(error instanceof Stopped)) {
        throw error;
      }
      const { why } = error;
      await writing(writer.pool, (query) =>
        query(
          `UPDATE log_head SET stopped = $1::text, stopped_at = now()
           WHERE stopped IS NULL OR stopped NOT IN ('split', $1::text)`,
          [why],
        ),
      );
      return { ...run, end: why };
    }
    if (done.did === 'stopped') {
      return { ...run, end: done.why };
    }
    if (done.did === 'nothing') {
      return { ...run, end: 'quiet' };
    }
    if (done.did === 'caught_up') {
      run.caughtUp += 1;
      continue;
    }
    const { logged, refused } = done.chosen;
    await writer.source.done(logged, refused);
    run.epochs += done.made ? 1 : 0;
    run.entries += done.made ? done.entries : 0;
    run.refused += refused.length;
  }
  return run;
}

/**
 * Lets a log go on whose journal outside was lost, after a person made sure that this database is the
 * newest one. A log that is split cannot go on: it needs a new secret, and an app that names it.
 */
export async function acceptLostJournal(pool: LogPool): Promise<void> {
  await writing(pool, async (query) => {
    const rows = await query(
      `UPDATE log_head SET stopped = NULL, stopped_at = NULL
       WHERE stopped = 'journal_gap' RETURNING epoch`,
    );
    if (rows.length > 0) {
      await query(`UPDATE log_epochs SET journal_state = 'dropped' WHERE journal_state = 'stored'`);
    }
  });
}

export type Standing = {
  /** The newest epoch of this database. */
  epoch: number;
  /** The newest page outside, 0 when there is none. Above `epoch`: this database was set back. */
  journal: number;
  stopped: Stop | null;
};

/** Where a log stands, for a person who has to decide something. It changes nothing. */
export async function standing({
  pool,
  store,
}: Pick<LogWriter, 'pool' | 'store'>): Promise<Standing> {
  const newest = await store.first();
  return reading(pool, async (query) => {
    const [head] = await query('SELECT epoch, stopped FROM log_head');
    if (head === undefined) {
      throw new LogError('no_log');
    }
    return {
      epoch: whole(head, 'epoch'),
      journal: newest === null ? 0 : epochOfKey(newest),
      stopped: head['stopped'] as Stop | null,
    };
  });
}

/**
 * The names that changed in the log since a time, each once, as far as the journal goes. For an
 * application whose own database was set back: it wants every one of them again, with what is true there
 * now. The time may reach back as far as the journal is kept; `gap` when pages are missing.
 */
export async function changedSince(
  { pool, names, store }: Pick<LogWriter, 'pool' | 'names' | 'store'>,
  since: number,
): Promise<LogName[]> {
  const newest = await store.first();
  const { vrf, epochs, last } = await reading(pool, async (query) => {
    const [head] = await query('SELECT vrf, epoch FROM log_head');
    if (head === undefined) {
      throw new LogError('no_log');
    }
    const rows = await query(
      'SELECT epoch FROM log_epochs WHERE epoch > 0 AND made_at >= $1 ORDER BY epoch',
      [since],
    );
    return {
      vrf: bytes(head, 'vrf'),
      epochs: rows.map((row) => whole(row, 'epoch')),
      last: whole(head, 'epoch'),
    };
  });
  // What this database does not have yet.
  for (let epoch = last + 1; newest !== null && epoch <= epochOfKey(newest); epoch += 1) {
    epochs.push(epoch);
  }
  const changed = new Map<string, LogName>();
  for (const epoch of epochs) {
    const sealed = await store.get(journalKey(epoch));
    if (sealed === null) {
      throw new LogError('gap');
    }
    const page = openPage(names, vrf, epoch, sealed);
    for (const { name } of page.time < since ? [] : page.entries) {
      changed.set(name.toString('hex'), readName(name));
    }
  }
  return [...changed.values()];
}
