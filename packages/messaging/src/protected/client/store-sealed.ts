import { ProtectedError } from '../types.ts';
import type { ProtectedCore } from '../types.ts';
import { StoreError } from './store.ts';
import type { DeviceStore, StoreRow, Table } from './store.ts';

/** Encrypts rows with the system's or the core's own means, many in one call. */
export interface Sealer {
  seal(rows: readonly NamedBytes[]): Promise<readonly Uint8Array[]>;
  /** Throws when a row is not what was sealed under this name. */
  open(rows: readonly NamedBytes[]): Promise<readonly Uint8Array[]>;
}
export type NamedBytes = { name: string; bytes: Uint8Array };

/** The core's own sealing, for a phone: the key lies in the system's store and never comes here. */
export function coreSealer(core: Pick<ProtectedCore, 'sealRecord' | 'openRecord'>): Sealer {
  const records = (rows: readonly NamedBytes[]) =>
    rows.map(({ name, bytes }) => ({ key: `app/${name}`, value: bytes }));
  return {
    seal: async (rows) => (await core.sealRecord(records(rows))).map(({ value }) => value),
    open: async (rows) => (await core.openRecord(records(rows))).map(({ value }) => value),
  };
}

/** Everything of a row that can be read is in its name: one that is moved from outside does not open. */
const nameOf = (table: Table, { key, group, order }: Omit<StoreRow, 'bytes'>): string =>
  JSON.stringify([table, key, group, order]);

/**
 * A store whose rows cannot be read where they lie. Their names, groups and orders can: ids, places and
 * times, and nothing of a text. The core's own records pass as they are, for the core has sealed them;
 * where its key outlives the rows, `isCoreToo` seals them once more.
 */
export function sealedStore(store: DeviceStore, sealer: Sealer, isCoreToo = false): DeviceStore {
  const passes = (table: Table): boolean => table === 'core' && !isCoreToo;
  const opened = async (table: Table, rows: readonly StoreRow[]): Promise<StoreRow[]> => {
    if (passes(table) || rows.length === 0) return [...rows];
    let bytes: readonly Uint8Array[];
    try {
      bytes = await sealer.open(
        rows.map((row) => ({ name: nameOf(table, row), bytes: row.bytes })),
      );
    } catch (error) {
      // A core that answers nothing more says nothing about the rows.
      if (error instanceof ProtectedError && error.code === 'internal') throw error;
      throw new StoreError('damaged');
    }
    return rows.map((row, at) => ({ ...row, bytes: bytes[at] ?? new Uint8Array() }));
  };
  return {
    lasts: store.lasts,
    isSealed: true,
    async get(table, key) {
      const row = await store.get(table, key);
      return row === null ? null : ((await opened(table, [row]))[0] ?? null);
    },
    list: async (table, group, part) => opened(table, await store.list(table, group, part)),
    async write(changes) {
      const open = changes.flatMap(({ table, key, row }) =>
        row === null || passes(table)
          ? []
          : [{ name: nameOf(table, { key, ...row }), bytes: row.bytes }],
      );
      const sealed = open.length === 0 ? [] : await sealer.seal(open);
      let at = 0;
      await store.write(
        changes.map((change) => {
          if (change.row === null || passes(change.table)) return change;
          const bytes = sealed[at++];
          if (bytes === undefined) throw new StoreError('failed');
          return { ...change, row: { ...change.row, bytes } };
        }),
      );
    },
    erase: () => store.erase(),
    close: () => store.close(),
  };
}
