import type { CheckKeys } from './check.ts';
import { checkStep, readFollow } from './check.ts';
import { LogError } from './error.ts';
import type { SignedState } from './keys.ts';
import { isSigned } from './keys.ts';

// Somebody outside who follows the log and notices when it is written anew. The witness reads what
// everybody can read, holds no secret, and signs nothing.

/** What `KeyLog` answers, or a server that hands it on. */
export type WitnessSource = {
  /** The state of an epoch, or the newest. Null when there is none. */
  state(epoch: number | null): Promise<SignedState | null>;
  follow(from: number, to: number): Promise<Uint8Array>;
};

export type WitnessKeys = Pick<CheckKeys, 'vrf' | 'signers'>;

/** Two signed states that cannot both stand in one log. Whoever has the public keys can check them. */
export type Evidence = {
  known: SignedState;
  other: SignedState;
  /**
   * Two roots under one epoch: the signatures alone are the proof. Otherwise `other` came without a proof
   * that it follows from `known`.
   */
  isSameEpoch: boolean;
};

/** What the witness keeps from one run to the next. */
export type WitnessRecord = {
  /** The time of the first run. */
  since: number;
  /** The last state that was signed and followed from the one before. */
  good: SignedState | null;
  /** Stays until a person has looked at it and takes it away. */
  broken: Evidence | null;
};

/** Why nothing was learned. None of it is a proof against the log. */
export type WaitReason =
  /** No answer, or an answer that is none. */
  | 'no_answer'
  /** No key of the log has signed it, or its time lies ahead. */
  | 'not_signed'
  /** The log shows less than before, as after a backup was put back. */
  | 'behind'
  /** The newest state is old: the log signs it again every hour. */
  | 'old';

export type WitnessResult =
  /** The first run: there is nothing to compare with, and this state is the beginning. */
  | { type: 'begins'; epoch: number; root: string }
  | { type: 'follows'; epoch: number; root: string; steps: number }
  | ({ type: 'broken' } & Evidence)
  /** `isLate`: for more than a day nobody has known whether the log still holds. */
  | { type: 'waits'; reason: WaitReason; isLate: boolean };

export const WITNESS_LIMITS = {
  /** An honest log signs its newest state again every hour. */
  freshSeconds: 6 * 3_600,
  aheadSeconds: 3_600,
  lateSeconds: 86_400,
} as const;

class Waits extends Error {
  readonly reason: WaitReason;
  constructor(reason: WaitReason) {
    super(reason);
    this.reason = reason;
  }
}

class Broken extends Error {
  readonly evidence: Evidence;
  constructor(known: SignedState, other: SignedState) {
    super('broken');
    this.evidence = { known, other, isSameEpoch: known.state.epoch === other.state.epoch };
  }
}

async function asked<T>(question: Promise<T>): Promise<T> {
  try {
    return await question;
  } catch {
    throw new Waits('no_answer');
  }
}

/**
 * One run. The caller stores the record before anybody hears of the result, and gives it to the next run.
 */
export async function witness(input: {
  keys: WitnessKeys;
  source: WitnessSource;
  /** Null for the first run. */
  record: WitnessRecord | null;
  /** Seconds since 1970. */
  now: number;
}): Promise<{ record: WitnessRecord; result: WitnessResult }> {
  const { source, now } = input;
  const { vrf, signers } = input.keys;
  const { since, broken, good: known } = input.record ?? { since: now, broken: null, good: null };
  if (broken !== null) {
    return { record: { since, broken, good: known }, result: { type: 'broken', ...broken } };
  }
  let good = known;
  let steps = 0;

  const ask = async (epoch: number | null): Promise<SignedState> => {
    const state = await asked(source.state(epoch));
    if (state === null || (epoch !== null && state.state.epoch !== epoch)) {
      throw new Waits('no_answer');
    }
    if (!isTrue(state)) {
      throw new Waits('not_signed');
    }
    return state;
  };
  const isTrue = (state: SignedState): boolean =>
    state.time <= now + WITNESS_LIMITS.aheadSeconds && isSigned(state, vrf, signers);

  /** Walks one answer. `good` is the last state of it that holds. */
  const walk = async (from: SignedState, newest: SignedState): Promise<SignedState> => {
    const answer = await asked(source.follow(from.state.epoch, newest.state.epoch));
    let at = from;
    let read;
    try {
      read = readFollow(answer);
    } catch {
      throw new Waits('no_answer');
    }
    for (const { step, ...next } of read) {
      if (next.state.epoch !== at.state.epoch + 1 || next.state.epoch > newest.state.epoch) {
        throw new Waits('no_answer');
      }
      if (!isTrue(next)) {
        throw new Waits('not_signed');
      }
      try {
        await checkStep(at.state, next.state, step);
      } catch (error) {
        if (!(error instanceof LogError)) throw error;
        // Has the log another root now for the epoch this witness knows? That is the better proof.
        const again = await ask(at.state.epoch).catch(() => null);
        throw new Broken(at, again !== null && again.state.root !== at.state.root ? again : next);
      }
      at = next;
      good = at;
      steps += 1;
    }
    if (at === from) {
      throw new Waits('no_answer');
    }
    return at;
  };

  const run = async (): Promise<WitnessResult> => {
    const newest = await ask(null);
    const { epoch, root } = newest.state;
    if (good !== null) {
      if (epoch < good.state.epoch) {
        throw new Waits('behind');
      }
      while (good.state.epoch < epoch) {
        good = await walk(good, newest);
      }
      if (good.state.root !== root) {
        throw new Broken(good, newest);
      }
    }
    const isFirst = good === null;
    if (good === null || newest.time > good.time) {
      good = newest;
    }
    if (newest.time < now - WITNESS_LIMITS.freshSeconds) {
      throw new Waits('old');
    }
    return isFirst ? { type: 'begins', epoch, root } : { type: 'follows', epoch, root, steps };
  };

  try {
    const result = await run();
    return { record: { since, good, broken: null }, result };
  } catch (error) {
    if (error instanceof Broken) {
      const { evidence } = error;
      return { record: { since, good, broken: evidence }, result: { type: 'broken', ...evidence } };
    }
    if (error instanceof Waits) {
      const heard = Math.max(since, good?.time ?? 0);
      const isLate = now - heard > WITNESS_LIMITS.lateSeconds;
      return {
        record: { since, good, broken: null },
        result: { type: 'waits', reason: error.reason, isLate },
      };
    }
    throw error;
  }
}
