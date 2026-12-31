import { ProtectedError } from '../types.ts';
import type { FileWatch, FilesOnDisk } from '../types.ts';

type Ask = <T>(name: string, input?: object) => Promise<T>;
type Begun = { job: number; plainBytes: number; sealedBytes: number; readBytes: number };
type Step = { doneBytes: number; done: { file: string; handle: Uint8Array | null } | null };

const SCHEME = 'file://';
/** The paths of the module are plain, and an application of Expo names files by their address. */
function pathOf(address: string): string {
  if (!address.startsWith(`${SCHEME}/`)) throw new ProtectedError('malformed');
  try {
    return decodeURIComponent(address.slice(SCHEME.length));
  } catch {
    throw new ProtectedError('malformed');
  }
}
const addressOf = (path: string): string =>
  SCHEME + path.split('/').map(encodeURIComponent).join('/');

/** From file to file in steps of a megabyte: between two of them the core answers other calls. */
export function onDisk(ask: Ask, directory: () => Promise<string>): FilesOnDisk {
  const run = async (
    name: 'disk.seal' | 'disk.open',
    from: string,
    more: object,
    { progress, signal }: FileWatch,
  ) => {
    const mustGoOn = () => {
      if (signal?.aborted === true) throw new ProtectedError('file_cancelled');
    };
    const path = pathOf(from);
    mustGoOn();
    const folder = `${await directory()}/${name === 'disk.seal' ? 'sealed' : 'opened'}`;
    const begun = await ask<Begun>(name, { from: path, folder, ...more });
    try {
      mustGoOn();
      for (;;) {
        const { doneBytes, done } = await ask<Step>('disk.step', { job: begun.job });
        progress?.(doneBytes, begun.readBytes);
        // Also after the last step: the module takes a whole file away as well.
        mustGoOn();
        if (done !== null) return { ...begun, file: addressOf(done.file), handle: done.handle };
      }
    } catch (error) {
      // After a failure of its own it is gone already, and this changes nothing.
      await ask('disk.stop', { job: begun.job }).catch(() => undefined);
      throw error;
    }
  };
  return {
    async seal(from, watch = {}) {
      const { handle, file, plainBytes, sealedBytes } = await run('disk.seal', from, {}, watch);
      if (handle === null) throw new ProtectedError('internal');
      return { handle, file, plainBytes, sealedBytes };
    },
    async open(handle, from, { extension, ...watch } = {}) {
      const more = { handle, extension: extension ?? null };
      const { file, plainBytes } = await run('disk.open', from, more, watch);
      return { file, plainBytes };
    },
  };
}
