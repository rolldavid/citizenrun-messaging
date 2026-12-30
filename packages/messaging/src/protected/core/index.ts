// The real core for an application: `openBy` makes it out of a door, which in a browser leads into a
// worker. The built worker is a part of its own, `packages/protected-core/web`; none of it is in here.
export { openBy } from './by-call.ts';
export type { CoreDoor } from './by-call.ts';
export { connect, startWorker } from './in-worker.ts';
export type { CoreWorker } from './in-worker.ts';
export { phoneCore } from './in-native.ts';
export type { NativeCore } from './in-native.ts';
