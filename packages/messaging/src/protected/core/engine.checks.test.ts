import { readFileSync } from 'node:fs';
import type { Uuid } from '../types.ts';
import { useKit } from '../testing/kit.ts';
import type { EntryView } from '../testing/kit.ts';
import { openBy } from './by-call.ts';
import type { CoreDoor } from './by-call.ts';

// The tests of the client once more, this time with the real core as it is built for browsers. Only the
// worker around it is missing: a test of its own runs that in a browser. `packages/protected-core/build.sh`
// makes both modules.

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
type Checks = {
  checkList: (
    account: Uuid,
    entries: readonly Uint8Array[],
  ) => { identity: string; newest: Omit<EntryView, 'identity'> };
};
const at = (path: string) => new URL(`../../../../protected-core/${path}`, import.meta.url);
const web = (await import(at('web/dist/protected_core_web.js').href)) as Web;
web.initSync({ module: readFileSync(at('web/dist/protected_core_web_bg.wasm')) });
const checks = (await import(at('check/dist/index.mjs').href)) as Checks;
const { createHash } = await import('node:crypto');

/** One for each world. The keys of the records lie beside the devices, as a system would keep them. */
function doors(): () => CoreDoor {
  const keys = new Map<string, Uint8Array>();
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
        const key =
          records.length > 0 ? keys.get(account) : crypto.getRandomValues(new Uint8Array(32));
        if (key === undefined) throw new Error('keys_unavailable');
        keys.set(account, key);
        device = new web.Device(input, key.slice());
        return Promise.resolve(device.device());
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

useKit({
  start: () => Math.floor(Date.now() / 1_000),
  cores: () => openBy(doors()),
  hashOf: (bytes) => createHash('sha384').update(bytes).digest('hex'),
  read: (account, entries) => {
    let current: Uint8Array[] = [];
    return entries.map((entry) => {
      let list;
      try {
        current = [...current, entry];
        list = checks.checkList(account, current);
      } catch {
        current = [entry];
        list = checks.checkList(account, current);
      }
      return { ...list.newest, identity: list.identity };
    });
  },
  proof: null,
});
await import('../client/engine.test.ts');
// Those of `chats.test.ts` follow when the core can compare safety numbers.
