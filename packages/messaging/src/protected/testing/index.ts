// The core of tests under a name that says what it is. It encrypts nothing and signs nothing: whoever has
// its bytes reads them. It is in no release; only a preview for those who build screens has this entry.
export { fakeCores as coresThatProtectNothing } from './fake-core.ts';
export type { FakeOptions } from './fake-core.ts';
