import { Buffer } from 'node:buffer';
import { list, long, Reader, u32, u64, u8 } from './bytes.ts';
import type { LogPool, Query, Row } from './database.ts';
import { bytes, reading, whole } from './database.ts';
import { LogError } from './error.ts';
import type { NameSecret, SignedState } from './keys.ts';
import { KeyLogModule } from './module.ts';
import type { LogName } from './names.ts';
import { nameBytes } from './names.ts';
import { answers } from './rows.ts';
import { publicKeyOf } from './writer.ts';

export const PROOF_LIMITS = {
  /** Entries of one history: 256 KB hold them for some millions of names. */
  historyEntries: 60,
  /** Epochs and bytes of one answer to a watcher. He asks again from where it ends. */
  followEpochs: 500,
  followBytes: 1024 * 1024,
} as const;

export type Proof = SignedState & {
  type: 'lookup' | 'history';
  /** As `akd` writes it. */
  bytes: Buffer;
};

export type KeyLogOptions = { pool: LogPool; names: NameSecret };

const STATE = 'epoch, root, signed_at, signer, signature';

function signedState(row: Row): SignedState {
  return {
    state: { epoch: whole(row, 'epoch'), root: bytes(row, 'root').toString('hex') },
    time: whole(row, 'signed_at'),
    signer: bytes(row, 'signer').toString('hex'),
    signature: bytes(row, 'signature'),
  };
}

async function open(query: Query): Promise<void> {
  const [head] = await query('SELECT stopped FROM log_head');
  if (head === undefined) {
    throw new LogError('no_log');
  }
  if (head['stopped'] !== null) {
    throw new LogError('stopped');
  }
}

/** What a server answers from the log. It writes nothing and holds no key that signs. */
export class KeyLog {
  readonly #module = new KeyLogModule();
  readonly #pool: LogPool;
  readonly #names: NameSecret;
  #isItsSecret = false;

  constructor({ pool, names }: KeyLogOptions) {
    this.#pool = pool;
    this.#names = names;
  }

  /** The newest value of a name. Null when it has none; the log cannot prove that to anybody. */
  lookup(name: LogName): Promise<Proof | null> {
    return this.#prove('lookup', Buffer.concat([u8(2), this.#names.bytes, long(nameBytes(name))]));
  }

  /**
   * The values of a name, the newest first. Only for its own holder. `known` is the number of the
   * newest entry the device has checked; without it as many as fit come.
   */
  async history(name: LogName, known: number | null = null): Promise<Proof | null> {
    const most = PROOF_LIMITS.historyEntries;
    const bytesOfName = nameBytes(name);
    return this.#prove('history', async (query) => {
      const [newest] = await query(
        'SELECT coalesce(max(version), 0) AS version FROM log_values WHERE name = $1',
        [this.#names.row(bytesOfName)],
      );
      const since = whole(newest, 'version') - (known ?? 0);
      const count = Math.min(Math.max(since, 1), most);
      return Buffer.concat([u8(3), this.#names.bytes, long(bytesOfName), u32(count)]);
    });
  }

  async #prove(
    type: Proof['type'],
    input: Buffer | ((query: Query) => Promise<Buffer>),
  ): Promise<Proof | null> {
    return reading(this.#pool, async (query) => {
      await open(query);
      await this.#checkSecret(query);
      const job = typeof input === 'function' ? await input(query) : input;
      const out = await this.#module.run(job, answers(query, this.#names));
      if (out === null) {
        return null;
      }
      const reader = new Reader(out);
      const epoch = reader.u64();
      const root = reader.take(32);
      const [row] = await query(`SELECT ${STATE} FROM log_epochs WHERE epoch = $1`, [epoch]);
      if (row === undefined || !bytes(row, 'root').equals(root)) {
        throw new LogError('damaged');
      }
      return { type, ...signedState(row), bytes: reader.long() };
    });
  }

  /** With another secret every name would look as if it had never been logged. Asked once. */
  async #checkSecret(query: Query): Promise<void> {
    if (this.#isItsSecret) {
      return;
    }
    const [head] = await query('SELECT vrf FROM log_head');
    if (!bytes(head, 'vrf').equals(await publicKeyOf(this.#names))) {
      throw new LogError('wrong_key');
    }
    this.#isItsSecret = true;
  }

  /** The state of an epoch, or the newest. Null when the log has not come that far. */
  state(epoch: number | null = null): Promise<SignedState | null> {
    return reading(this.#pool, async (query) => {
      await open(query);
      const [row] = await query(
        `SELECT ${STATE} FROM log_epochs
         WHERE epoch = coalesce($1::bigint, (SELECT epoch FROM log_head))`,
        [epoch],
      );
      return row === undefined ? null : signedState(row);
    });
  }

  /**
   * That nothing was taken out between two epochs: every epoch after `from`, with its proof. It ends
   * at `to` or before it, when the answer is large enough. Read by `checkFollow`.
   */
  follow(from: number, to: number): Promise<Buffer> {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) {
      throw new LogError('malformed');
    }
    return reading(this.#pool, async (query) => {
      await open(query);
      const rows = await query(
        `SELECT ${STATE}, step FROM (
           SELECT *, sum(octet_length(step) + 2600) OVER (ORDER BY epoch) AS size FROM (
             SELECT ${STATE}, step FROM log_epochs WHERE epoch > $1::bigint AND epoch <= $2
             ORDER BY epoch LIMIT $3) AS near) AS sized
         WHERE size <= $4 OR epoch = $1::bigint + 1 ORDER BY epoch`,
        [from, to, PROOF_LIMITS.followEpochs, PROOF_LIMITS.followBytes],
      );
      const steps = rows.map((row) =>
        Buffer.concat([
          u64(whole(row, 'epoch')),
          bytes(row, 'root'),
          u64(whole(row, 'signed_at')),
          bytes(row, 'signer'),
          long(bytes(row, 'signature')),
          long(bytes(row, 'step')),
        ]),
      );
      return Buffer.concat([u8(1), list(steps)]);
    });
  }
}
