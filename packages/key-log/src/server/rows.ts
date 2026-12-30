import { Buffer } from 'node:buffer';
import { list, long, Reader, u64 } from './bytes.ts';
import type { Query, Row } from './database.ts';
import { bytes, whole } from './database.ts';
import { LogError } from './error.ts';
import type { NameSecret } from './keys.ts';
import type { Answer } from './module.ts';

// Answers what the module asks for, inside the transaction of the caller.

const NODES = 1;
const HEAD = 2;
const NEWEST_VALUES = 3;
const ALL_VALUES = 4;
const WRITE = 5;
const PAUSE = 6;

const DONE = Buffer.alloc(0);

const pause = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

function valueRow(name: Buffer, row: Row): Buffer {
  return Buffer.concat([
    long(name),
    u64(whole(row, 'version')),
    u64(whole(row, 'epoch')),
    long(bytes(row, 'value')),
    bytes(row, 'place'),
  ]);
}

async function write(query: Query, secret: NameSecret, reader: Reader): Promise<void> {
  if (reader.u8() === 1) {
    // Only the one epoch after the one that was read, whatever else happened to the row.
    const epoch = reader.u64();
    const moved = await query(
      'UPDATE log_head SET epoch = $1::bigint, nodes = $2 WHERE epoch IN ($1::bigint, $1::bigint - 1) RETURNING epoch',
      [epoch, reader.u64()],
    );
    if (moved.length !== 1) {
      throw new LogError('damaged');
    }
  }
  const keys: Buffer[] = [];
  const nodes: Buffer[] = [];
  reader.list(() => {
    keys.push(reader.long());
    nodes.push(reader.long());
  });
  await query(
    `INSERT INTO log_nodes (key, node) SELECT * FROM unnest($1::bytea[], $2::bytea[])
     ON CONFLICT (key) DO UPDATE SET node = excluded.node`,
    [keys, nodes],
  );
  const values = reader.list(() => ({
    name: secret.row(reader.long()),
    version: reader.u64(),
    epoch: reader.u64(),
    value: reader.long(),
    place: reader.take(32),
  }));
  reader.end();
  await query(
    `INSERT INTO log_values (name, version, epoch, value, place)
     SELECT * FROM unnest($1::bytea[], $2::bigint[], $3::bigint[], $4::bytea[], $5::bytea[])`,
    [
      values.map((one) => one.name),
      values.map((one) => one.version),
      values.map((one) => one.epoch),
      values.map((one) => one.value),
      values.map((one) => one.place),
    ],
  );
}

export function answers(query: Query, secret: NameSecret): Answer {
  return async (question) => {
    const reader = new Reader(question);
    switch (reader.u8()) {
      case PAUSE:
        await pause();
        return DONE;
      case HEAD: {
        const [head] = await query('SELECT epoch, nodes FROM log_head');
        return head === undefined
          ? DONE
          : Buffer.concat([u64(whole(head, 'epoch')), u64(whole(head, 'nodes'))]);
      }
      case NODES: {
        const keys = reader.list(() => reader.long());
        const rows = await query('SELECT key, node FROM log_nodes WHERE key = ANY($1)', [keys]);
        return list(
          rows.map((row) => Buffer.concat([long(bytes(row, 'key')), long(bytes(row, 'node'))])),
        );
      }
      case NEWEST_VALUES: {
        const epoch = reader.u64();
        const names = new Map(
          reader.list(() => reader.long()).map((name) => [secret.row(name).toString('hex'), name]),
        );
        const rows = await query(
          `SELECT DISTINCT ON (name) name, version, epoch, value, place FROM log_values
           WHERE name = ANY($1) AND epoch <= $2 ORDER BY name, epoch DESC`,
          [[...names.keys()].map((name) => Buffer.from(name, 'hex')), epoch],
        );
        return list(
          rows.map((row) =>
            valueRow(names.get(bytes(row, 'name').toString('hex')) ?? Buffer.alloc(0), row),
          ),
        );
      }
      case ALL_VALUES: {
        const name = reader.long();
        const rows = await query(
          `SELECT version, epoch, value, place FROM log_values WHERE name = $1 ORDER BY epoch`,
          [secret.row(name)],
        );
        return list(rows.map((row) => valueRow(name, row)));
      }
      case WRITE:
        await write(query, secret, reader);
        return DONE;
      default:
        throw new LogError('damaged');
    }
  };
}
