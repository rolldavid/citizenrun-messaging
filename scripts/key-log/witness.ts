import { Buffer } from 'node:buffer';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { argv, env, exit } from 'node:process';
import { logAt, readRecord, writeRecord } from '../../packages/key-log/src/server/witness-http.ts';
import { witness } from '../../packages/key-log/src/server/witness.ts';
import type { WitnessRecord } from '../../packages/key-log/src/server/witness.ts';

// One run of a witness of the key log:
//
//   KEY_LOG_ADDRESS=https://… KEY_LOG_VRF=… KEY_LOG_SIGNERS='… …' \
//     node scripts/key-log/witness.ts <last record> [new record]
//
// The keys are the public ones an application carries, as base64, and never those a server names. The
// result is one line of JSON. It ends with 0 when the log follows, begins, or gave no answer for less
// than a day; with 1 when it does not follow, or gave none for longer; with 2 when a setting or the
// record is wrong. A record that is not there means a first run.

function setting(name: string): string {
  const value = env[name] ?? '';
  if (value === '') throw new Error(`${name} is not set.`);
  return value;
}
const key = (value: string, bytes: number): Buffer => {
  const read = Buffer.from(value, 'base64');
  if (read.length !== bytes) throw new Error(`A key has ${read.length} bytes and not ${bytes}.`);
  return read;
};

async function lastRecord(file: string): Promise<WitnessRecord | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return null;
    throw error;
  }
  return readRecord(JSON.parse(text));
}

async function run(): Promise<number> {
  const [, , last, next = last] = argv;
  if (last === undefined || next === undefined) {
    throw new Error('Name the file of the last record.');
  }
  const signers = setting('KEY_LOG_SIGNERS')
    .split(/[\s,]+/)
    .filter((one) => one !== '');
  signers.forEach((one) => key(one, 1_312));
  const { record, result } = await witness({
    keys: { vrf: key(setting('KEY_LOG_VRF'), 32), signers },
    source: logAt(setting('KEY_LOG_ADDRESS'), fetch),
    record: await lastRecord(last),
    now: Math.floor(Date.now() / 1000),
  });
  // Whole or not at all: half a record would be a first run, and what was known would be lost.
  await writeFile(`${next}.new`, `${JSON.stringify(writeRecord(record), null, 2)}\n`);
  await rename(`${next}.new`, next);
  const { type } = result;
  const said = type === 'broken' ? { type, ...(writeRecord(record).broken ?? {}) } : result;
  console.log(JSON.stringify(said));
  return type === 'broken' || (type === 'waits' && result.isLate) ? 1 : 0;
}

run().then(
  (code) => exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The run ended with an error.');
    exit(2);
  },
);
