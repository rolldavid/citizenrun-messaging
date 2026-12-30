import { Buffer } from 'node:buffer';
import { long, Reader, u64, u8 } from './bytes.ts';
import { LogError } from './error.ts';
import type { SignedState, StateKey } from './keys.ts';
import { isSigned } from './keys.ts';
import { certain, KeyLogModule } from './module.ts';
import type { LogName, LogState, LogValue } from './names.ts';
import { nameBody, nameKind, readValue, root } from './names.ts';

// The checks of a device and of a watcher, for a server's own tests and for a watcher in Node. They
// are the code of rust/check, which a device has in its core.

export type CheckKeys = {
  vrf: Uint8Array;
  first: LogState;
  /** The key in use, and the one kept in reserve. */
  signers: readonly StateKey[];
};
export type Found = { value: LogValue; version: number; epoch: number };

const module = new KeyLogModule();
const state = (one: LogState): Buffer => Buffer.concat([u64(one.epoch), root(one.root)]);

function claim(job: number, keys: CheckKeys, name: LogName, proof: Checked): Buffer {
  if (!isSigned(proof, keys.vrf, keys.signers)) {
    throw new LogError('invalid');
  }
  return Buffer.concat([
    ...[u8(job), keys.vrf, state(keys.first), state(proof.state)],
    ...[u8(nameKind(name)), long(nameBody(name)), long(proof.bytes)],
  ]);
}
type Checked = SignedState & { bytes: Uint8Array };

function found(name: LogName, reader: Reader): Found {
  const version = reader.u64();
  const epoch = reader.u64();
  return { version, epoch, value: readValue(name.type, reader.long()) };
}

export async function checkLookup(keys: CheckKeys, name: LogName, proof: Checked): Promise<Found> {
  return found(name, new Reader(certain(await module.run(claim(5, keys, name, proof)))));
}

export async function checkHistory(
  keys: CheckKeys,
  name: LogName,
  proof: Checked,
  known: number | null = null,
): Promise<{ newest: number; complete: boolean; entries: Found[] }> {
  const input = Buffer.concat([claim(6, keys, name, proof), u64(known ?? 0)]);
  const reader = new Reader(certain(await module.run(input)));
  return {
    newest: reader.u64(),
    complete: reader.u8() === 1,
    entries: reader.list(() => found(name, reader)),
  };
}

export type FollowStep = SignedState & {
  /** That this state follows from the one before. */
  step: Buffer;
};

/** The answer of `follow` taken apart. Nothing of it is checked. */
export function readFollow(answer: Uint8Array): FollowStep[] {
  const reader = new Reader(answer);
  if (reader.u8() !== 1) {
    throw new LogError('too_new');
  }
  const steps = reader.list(() => ({
    state: { epoch: reader.u64(), root: reader.take(32).toString('hex') },
    time: reader.u64(),
    signer: reader.take(48).toString('hex'),
    signature: reader.long(),
    step: reader.long(),
  }));
  reader.end();
  return steps;
}

/** Throws unless nothing was taken out or changed between the two. The signatures are not looked at. */
export async function checkStep(from: LogState, to: LogState, step: Uint8Array): Promise<void> {
  certain(await module.run(Buffer.concat([u8(7), state(from), root(to.root), long(step)])));
}

/** Walks from a state that is known to the last one of the answer, and returns that one. */
export async function checkFollow(
  keys: CheckKeys,
  from: LogState,
  answer: Uint8Array,
): Promise<LogState> {
  let at = from;
  for (const next of readFollow(answer)) {
    if (next.state.epoch !== at.epoch + 1 || !isSigned(next, keys.vrf, keys.signers)) {
      throw new LogError('invalid');
    }
    await checkStep(at, next.state, next.step);
    at = next.state;
  }
  return at;
}
