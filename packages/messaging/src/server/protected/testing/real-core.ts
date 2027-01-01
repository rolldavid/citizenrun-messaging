import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type * as Built from '../../../../../protected-core/check/node/index.mjs';
import { openBy } from '../../../protected/core/by-call.ts';
import type { CoreDoor } from '../../../protected/core/by-call.ts';
import type { Kit } from '../../../protected/testing/kit.ts';
import { forgedList } from './forged-list.ts';

// The real core as it is built for browsers, without the worker around it, and the checks of a server.
// `packages/protected-core/build.sh` makes both modules.

type Web = {
  initSync: (input: { module: Uint8Array }) => void;
  Device: new (
    input: string,
    key: Uint8Array,
  ) => {
    call: (name: string, input: string) => string;
    device: () => string;
    free: () => void;
  };
};
const at = (path: string) => new URL(`../../../../../protected-core/${path}`, import.meta.url);
const web = (await import(at('web/dist/protected_core_web.js').href)) as Web;
web.initSync({ module: readFileSync(at('web/dist/protected_core_web_bg.wasm')) });
export const builtChecks = (await import(at('check/dist/index.mjs').href)) as typeof Built;

/** One for each world. The keys of the records lie beside the devices, as a system would keep them. */
function doors(): () => CoreDoor {
  /** Of every device an account had, the newest first. */
  const keys = new Map<string, Uint8Array[]>();
  return () => {
    let device: InstanceType<Web['Device']> | null = null;
    const end = () => {
      device?.free();
      device = null;
      return Promise.resolve();
    };
    return {
      open: async (input) => {
        const { account, records } = JSON.parse(input) as { account: string; records: unknown[] };
        const known = keys.get(account) ?? [];
        if (records.length === 0) {
          const key = crypto.getRandomValues(new Uint8Array(32));
          keys.set(account, [key, ...known]);
          device = new web.Device(input, key.slice());
          return Promise.resolve(device.device());
        }
        let failure: unknown = new Error('keys_unavailable');
        for (const key of known) {
          try {
            device = new web.Device(input, key.slice());
            return await Promise.resolve(device.device());
          } catch (error) {
            failure = error;
          }
        }
        throw failure;
      },
      call: async (name, input) => {
        if (device === null) throw new Error('internal');
        return Promise.resolve(device.call(name, input));
      },
      close: end,
      erase: end,
    };
  };
}

const clock = Date.now.bind(Date);
export const realKit: Kit = {
  start: () => Math.floor(clock() / 1_000),
  goesBy: (now) => {
    Date.now = () => now() * 1_000;
  },
  cores: () => openBy(doors()),
  hashOf: (bytes) => createHash('sha384').update(bytes).digest('hex'),
  read: (account, entries) => {
    let current: Uint8Array[] = [];
    return entries.map((entry) => {
      let list;
      try {
        current = [...current, entry];
        list = builtChecks.checkList(account, current, Number.MAX_SAFE_INTEGER);
      } catch {
        current = [entry];
        list = builtChecks.checkList(account, current, Number.MAX_SAFE_INTEGER);
      }
      return { ...list.newest, identity: list.identity };
    });
  },
  sealed: (account, entries, bytes) => {
    let list = null;
    let current: Uint8Array[] = [];
    for (const entry of entries) {
      try {
        list = builtChecks.checkList(account, [...current, entry], Number.MAX_SAFE_INTEGER);
        current = [...current, entry];
      } catch {
        list = builtChecks.checkList(account, [entry], Number.MAX_SAFE_INTEGER);
        current = [entry];
      }
    }
    if (list === null) throw new Error('There is no list.');
    return builtChecks.checkSealed(list.state, bytes);
  },
  forged: forgedList,
  proof: null,
};
