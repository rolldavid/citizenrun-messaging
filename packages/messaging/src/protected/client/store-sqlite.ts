import { STORE_VERSION, StoreError } from './store.ts';
import type { DeviceStore, Json, StoreRow } from './store.ts';

/**
 * One connection of the application's SQLite library, used by nobody else. The file belongs under the
 * system's protection of files, and into no backup: the application opens it so.
 */
export interface SqliteConnection {
  exec(sql: string): Promise<void>;
  run(sql: string, values: readonly SqliteValue[]): Promise<void>;
  all(sql: string, values: readonly SqliteValue[]): Promise<readonly Record<string, unknown>[]>;
  /** Closes it, and deletes the files where `andDelete` is true. */
  close(andDelete: boolean): Promise<void>;
}
export type SqliteValue = string | number | Uint8Array | null;

// A write is on the disk before it is answered, and what is deleted is overwritten.
const SETTINGS = `
  pragma journal_mode = wal;
  pragma synchronous = full;
  pragma fullfsync = on;
  pragma secure_delete = on;
`;
const LAYOUT = `
  create table if not exists rows (
    kind text not null, key text not null, part text not null, place real not null,
    value text not null, bytes blob,
    primary key (kind, key)
  ) without rowid;
  create index if not exists rows_by_place on rows (kind, part, place, key);
`;

export async function sqliteStore(connection: SqliteConnection): Promise<DeviceStore> {
  let isClosed = false;
  // One after the other: a read never sees half of a transaction, for there is one connection.
  let turn: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const answer = turn.then(async () => {
      if (isClosed) throw new StoreError('closed');
      try {
        return await work();
      } catch (error) {
        throw error instanceof StoreError ? error : new StoreError(codeOf(error));
      }
    });
    turn = answer.catch(() => undefined);
    return answer;
  };
  const together = async (work: () => Promise<void>): Promise<void> => {
    await connection.exec('begin immediate');
    try {
      await work();
      await connection.exec('commit');
    } catch (error) {
      // SQLite may have ended it by itself.
      await connection.exec('rollback').catch(() => undefined);
      throw error;
    }
  };

  await inTurn(async () => {
    await connection.exec(SETTINGS);
    const [row] = await connection.all('pragma user_version', []);
    const version = Number(row?.['user_version'] ?? 0);
    if (version > STORE_VERSION) throw new StoreError('too_new');
    if (version === STORE_VERSION) return;
    await together(async () => {
      await connection.exec(LAYOUT);
      await connection.exec(`pragma user_version = ${STORE_VERSION}`);
    });
  });

  return {
    lasts: true,
    get: (table, key) =>
      inTurn(async () => {
        const [row] = await connection.all('select * from rows where kind = ? and key = ?', [
          table,
          key,
        ]);
        return row === undefined ? null : rowOf(row);
      }),
    list: (table, group, { after, before, limit, isNewestFirst = false } = {}) =>
      inTurn(async () => {
        const values: SqliteValue[] = [table, group];
        let sql = 'select * from rows where kind = ? and part = ?';
        if (after !== undefined) {
          sql += ' and place > ?';
          values.push(after);
        }
        if (before !== undefined) {
          sql += ' and place < ?';
          values.push(before);
        }
        sql += isNewestFirst ? ' order by place desc, key desc' : ' order by place, key';
        if (limit !== undefined) {
          sql += ' limit ?';
          values.push(limit);
        }
        return (await connection.all(sql, values)).map(rowOf);
      }),
    write: (changes) =>
      inTurn(() =>
        together(async () => {
          for (const { table, key, row } of changes) {
            if (row === null) {
              await connection.run('delete from rows where kind = ? and key = ?', [table, key]);
              continue;
            }
            await connection.run(
              `insert into rows (kind, key, part, place, value, bytes) values (?, ?, ?, ?, ?, ?)
               on conflict (kind, key) do update set part = excluded.part, place = excluded.place,
                 value = excluded.value, bytes = excluded.bytes`,
              [table, key, row.group, row.order, JSON.stringify(row.value), row.bytes],
            );
          }
        }),
      ),
    erase: () =>
      inTurn(async () => {
        await together(() => connection.exec('delete from rows'));
        // The journal still holds what was there.
        await connection.exec('pragma wal_checkpoint(truncate)');
        isClosed = true;
        await connection.close(true);
      }),
    close: async () => {
      await turn;
      if (isClosed) return;
      isClosed = true;
      await connection.close(false);
    },
  };
}

function rowOf(row: Record<string, unknown>): StoreRow {
  const { bytes } = row;
  return {
    key: String(row['key']),
    group: String(row['part']),
    order: Number(row['place']),
    value: JSON.parse(String(row['value'])) as Json,
    bytes: bytes instanceof Uint8Array ? bytes : null,
  };
}

/** What a library says of a disk without room; its words go no further than here. */
function codeOf(error: unknown): 'full' | 'failed' {
  const said = error instanceof Error ? error.message : '';
  return /SQLITE_FULL|disk is full/i.test(said) ? 'full' : 'failed';
}
