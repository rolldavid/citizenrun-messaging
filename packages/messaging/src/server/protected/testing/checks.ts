import type { SignatureChecks } from '../host.ts';
import { fakeChecks } from './fake-checks.ts';

// The checks that fit the core of a run: those of the fake one unless the real ones are put in place.

let used = fakeChecks;
export const checksOfTests = (): SignatureChecks => used;
/** Before the first world is made. */
export const useChecks = (other: SignatureChecks): void => {
  used = other;
};
