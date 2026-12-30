import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { argv, memoryUsage } from 'node:process';
import { checkFollow, checkHistory, checkLookup } from '../../packages/key-log/src/server/check.ts';
import {
  accountName,
  Databases,
  keysOf,
  listOf,
  readerOf,
  there,
  world,
} from '../../packages/key-log/src/server/testing/world.ts';
import { runLog } from '../../packages/key-log/src/server/writer.ts';

// Times and sizes of a log with many names, against the server of MESSAGING_TEST_SERVER:
// node scripts/key-log/measure.ts [names]

const NAMES = Number(argv[2] ?? 10_000);
const databases = new Databases();

type Measured = { middle: number; slowest: number };
async function time(rounds: number, work: (round: number) => Promise<unknown>): Promise<Measured> {
  const taken: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const from = performance.now();
    await work(round);
    taken.push(performance.now() - from);
  }
  taken.sort((a, b) => a - b);
  const at = (part: number): number => Number((taken[Math.floor(rounds * part)] ?? 0).toFixed(1));
  return { middle: at(0.5), slowest: at(0.95) };
}
const say = (what: string, value: unknown): void => {
  console.log(what.padEnd(46), typeof value === 'string' ? value : JSON.stringify(value));
};

try {
  const { pool } = await databases.make();
  const at = await world(pool);
  const reader = readerOf(at);
  const keys = await keysOf(at);
  const delay = monitorEventLoopDelay({ resolution: 1 });

  for (let number = 1; number <= NAMES; number += 1) {
    at.app.set(accountName(number), listOf(String(number), 1));
  }
  delay.enable();
  let from = performance.now();
  let epochs = 0;
  for (let end = 'more'; end !== 'quiet';) {
    const run = await runLog(at);
    epochs += run.epochs;
    ({ end } = run);
  }
  delay.disable();
  say(`${NAMES} names, ${epochs} epochs`, `${((performance.now() - from) / 1000).toFixed(1)} s`);
  say('longest hold of the process, ms', Number((delay.max / 1e6).toFixed(1)));
  say('memory of the process, MB', Math.round(memoryUsage().rss / 1e6));

  const some = (round: number): ReturnType<typeof accountName> =>
    accountName(1 + ((round * 7919) % NAMES));
  let changed = 0;
  say(
    'an epoch with one name, ms',
    await time(60, async () => {
      changed += 1;
      at.app.set(accountName(5), listOf('5', changed + 1));
      await runLog(at);
    }),
  );
  say('a run with nothing to do, ms', await time(30, () => runLog(at)));
  const state = there(await reader.state());
  const lookups = await Promise.all(
    Array.from({ length: 50 }, async (_, round) => there(await reader.lookup(some(round)))),
  );
  say('newest value: made, ms', await time(200, (round) => reader.lookup(some(round))));
  say(
    'newest value: checked, ms',
    await time(50, (round) => checkLookup(keys, some(round), there(lookups[round]))),
  );
  const sizes = lookups.map((proof) => proof.bytes.length).sort((a, b) => a - b);
  say('newest value: bytes', { middle: sizes[25], most: sizes.at(-1) });

  for (const known of [changed, 0]) {
    const proof = there(await reader.history(accountName(5), known));
    const { entries } = await checkHistory(keys, accountName(5), proof, known === 0 ? null : known);
    const label = `history of ${entries.length}`;
    say(`${label}: made, ms`, await time(20, () => reader.history(accountName(5), known)));
    say(`${label}: checked, ms`, await time(20, () => checkHistory(keys, accountName(5), proof)));
    say(`${label}: bytes`, proof.bytes.length);
  }

  say('state of an epoch, ms', await time(50, (round) => reader.state(round % state.state.epoch)));
  const before = there(await reader.state(state.state.epoch - 1));
  const step = await reader.follow(state.state.epoch - 1, state.state.epoch);
  say('one step with one name: bytes', step.length);
  say(
    'one step with one name: checked, ms',
    await time(20, () => checkFollow(keys, before.state, step)),
  );
  from = performance.now();
  let walked = there(await reader.state(0)).state;
  let bytes = 0;
  while (walked.epoch < state.state.epoch) {
    const part = await reader.follow(walked.epoch, state.state.epoch);
    bytes += part.length;
    walked = await checkFollow(keys, walked, part);
  }
  say(
    `all ${state.state.epoch} steps, read and checked`,
    `${Math.round(bytes / 1000)} KB, ${((performance.now() - from) / 1000).toFixed(1)} s`,
  );

  from = performance.now();
  await Promise.all(Array.from({ length: 1000 }, (_, round) => reader.lookup(some(round))));
  say('1,000 newest values at once', `${((performance.now() - from) / 1000).toFixed(2)} s`);
  const { rows } = await pool.query<{ table: string; bytes: string }>(
    `SELECT relname AS table, pg_total_relation_size(oid) AS bytes FROM pg_class
     WHERE relkind = 'r' AND relname LIKE 'log%' ORDER BY 2 DESC`,
  );
  say(
    'tables, KB',
    Object.fromEntries(rows.map((row) => [row.table, Math.round(Number(row.bytes) / 1000)])),
  );
  say(
    'journal outside, KB',
    Math.round([...at.shelf.pages.values()].reduce((sum, page) => sum + page.length, 0) / 1000),
  );
} finally {
  await databases.end();
}
