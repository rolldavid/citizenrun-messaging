import { StoreError } from './store.ts';
import type { DeviceStore, Json, StoreRow, Table } from './store.ts';

/**
 * Nothing reaches a disk. For a browser that is used for one session: when the page is closed or loaded
 * again, the device it was is gone, and it is linked anew.
 */
export function memoryStore(): DeviceStore {
  const rows = new Map<string, StoreRow & { table: Table }>();
  let isClosed = false;
  const answer = <T>(work: () => T): Promise<T> =>
    new Promise((resolve) => {
      if (isClosed) throw new StoreError('closed');
      resolve(work());
    });
  // Nobody outside holds what is kept here.
  const copy = ({ key, group, order, value, bytes }: StoreRow): StoreRow => ({
    key,
    group,
    order,
    value: JSON.parse(JSON.stringify(value)) as Json,
    bytes: bytes === null ? null : bytes.slice(),
  });

  return {
    lasts: false,
    get: (table, key) =>
      answer(() => {
        const row = rows.get(`${table}/${key}`);
        return row === undefined ? null : copy(row);
      }),
    list: (table, group, { after, before, limit, isNewestFirst = false } = {}) =>
      answer(() =>
        [...rows.values()]
          .filter(
            (row) =>
              row.table === table &&
              row.group === group &&
              (after === undefined || row.order > after) &&
              (before === undefined || row.order < before),
          )
          .sort((a, b) => a.order - b.order || (a.key < b.key ? -1 : 1))
          .sort((a, b) => (isNewestFirst ? b.order - a.order || (a.key < b.key ? 1 : -1) : 0))
          .slice(0, limit)
          .map(copy),
      ),
    write: (changes) =>
      answer(() => {
        // Copied first: what cannot be copied changes nothing.
        const next = changes.map(({ table, key, row }) => ({
          name: `${table}/${key}`,
          row: row === null ? null : { ...copy({ key, ...row }), table },
        }));
        for (const { name, row } of next) {
          if (row === null) rows.delete(name);
          else rows.set(name, row);
        }
      }),
    erase: () =>
      answer(() => {
        rows.clear();
        isClosed = true;
      }),
    close: () => {
      isClosed = true;
      rows.clear();
      return Promise.resolve();
    },
  };
}
