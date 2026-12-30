import { Buffer } from 'node:buffer';
import { list, long, Reader, u32, u64, u8 } from '../bytes.ts';
import { StateSigner } from '../keys.ts';
import { certain, KeyLogModule } from '../module.ts';
import type { Answer } from '../module.ts';
import type { LogName, LogState, LogValue } from '../names.ts';
import { nameBytes, released, valueBytes } from '../names.ts';
import { accountName, handleName, holds, listOf } from './world.ts';

// A small log with fixed secrets, kept in memory, and what it proves: read by the tests of
// rust/check, and by whoever else builds a check. One `name value` in each line, bytes in hexadecimal.

type Value = { version: number; epoch: number; value: Buffer; place: Buffer };

/** The rows of a log in memory. */
export function inMemory(): Answer {
  let head: Buffer = Buffer.alloc(0);
  const nodes = new Map<string, Buffer>();
  const values = new Map<string, Value[]>();
  const row = (name: Buffer, one: Value): Buffer =>
    Buffer.concat([long(name), u64(one.version), u64(one.epoch), long(one.value), one.place]);
  return (question) => {
    const reader = new Reader(question);
    const answer = (): Buffer => {
      switch (reader.u8()) {
        case 1: {
          const found = reader.list(() => {
            const key = reader.long();
            const node = nodes.get(key.toString('hex'));
            return node === undefined ? [] : [Buffer.concat([long(key), long(node)])];
          });
          return list(found.flat());
        }
        case 2:
          return head;
        case 3: {
          const epoch = reader.u64();
          const found = reader.list(() => {
            const name = reader.long();
            const newest = (values.get(name.toString('hex')) ?? [])
              .filter((one) => one.epoch <= epoch)
              .at(-1);
            return newest === undefined ? [] : [row(name, newest)];
          });
          return list(found.flat());
        }
        case 4: {
          const name = reader.long();
          return list((values.get(name.toString('hex')) ?? []).map((one) => row(name, one)));
        }
        case 5: {
          if (reader.u8() === 1) {
            head = reader.take(16);
          }
          reader.list(() => nodes.set(reader.long().toString('hex'), reader.long()));
          reader.list(() => {
            const name = reader.long().toString('hex');
            const [version, epoch] = [reader.u64(), reader.u64()];
            const one = { version, epoch, value: reader.long(), place: reader.take(32) };
            values.set(name, [...(values.get(name) ?? []), one]);
          });
          return Buffer.alloc(0);
        }
        default:
          return Buffer.alloc(0);
      }
    };
    return Promise.resolve(Buffer.from(answer()));
  };
}

export async function vectors(): Promise<{
  made: string;
  signer: StateSigner;
  vrf: Buffer;
  state: LogState;
  time: number;
}> {
  const module = new KeyLogModule();
  const secret = Buffer.alloc(32, 7);
  const signer = new StateSigner(Buffer.alloc(32, 8).toString('base64'));
  const vrf = certain(await module.run(Buffer.concat([u8(4), secret])));
  const lines: string[] = [];
  const say = (name: string, value: Buffer | number): void => {
    lines.push(`${name} ${typeof value === 'number' ? String(value) : value.toString('hex')}`);
  };

  const begin = async (): Promise<{
    epoch(...changes: [LogName, LogValue | null][]): Promise<Buffer>;
    ask(job: number, name: LogName, more?: Buffer): Promise<{ root: Buffer; proof: Buffer }>;
  }> => {
    const rows = inMemory();
    let root = certain(await module.run(u8(0), rows));
    return {
      async epoch(...changes) {
        const entries = changes.map(([name, value]) =>
          Buffer.concat([
            long(nameBytes(name)),
            long(value === null ? released(name.type) : valueBytes(value)),
          ]),
        );
        const input = Buffer.concat([u8(1), secret, root, list(entries)]);
        const out = new Reader(certain(await module.run(input, rows)));
        out.u64();
        root = out.take(32);
        return root;
      },
      async ask(job, name, more = Buffer.alloc(0)) {
        const input = Buffer.concat([u8(job), secret, long(nameBytes(name)), more]);
        const out = new Reader(certain(await module.run(input, rows)));
        out.u64();
        return { root: out.take(32), proof: out.long() };
      },
    };
  };

  const ada = accountName(1);
  const handle = handleName('ada.l');
  const log = await begin();
  const roots = [
    await log.epoch(
      [ada, listOf('ada', 1)],
      [handle, holds(9)],
      [accountName(2), listOf('ben', 1)],
    ),
  ];
  const first = await log.ask(2, ada);
  roots.push(
    await log.epoch([ada, listOf('ada', 2)], [handle, null]),
    await log.epoch([ada, listOf('ada', 3)], [handle, holds(1)]),
  );

  const time = 1_800_000_000;
  const state = { epoch: 3, root: (roots[2] ?? secret).toString('hex') };
  say('vrf', vrf);
  roots.forEach((root, at) => {
    say(`root${String(at + 1)}`, root);
  });
  say('time', time);
  say('signer', Buffer.from(signer.publicKey, 'base64'));
  say('account', nameBytes(ada).subarray(7));
  say('account_name', nameBytes(ada));
  say('handle_name', nameBytes(handle));
  say('value1', valueBytes(listOf('ada', 1)));
  say('value2', valueBytes(listOf('ada', 2)));
  say('value3', valueBytes(listOf('ada', 3)));
  say('handle_value', valueBytes(holds(1)));
  say('lookup1', first.proof);
  say('lookup3', (await log.ask(2, ada)).proof);
  say('handle_lookup3', (await log.ask(2, handle)).proof);
  say('history3', (await log.ask(3, ada, u32(60))).proof);
  say('history3_newest', (await log.ask(3, ada, u32(1))).proof);
  say('handle_history3', (await log.ask(3, handle, u32(60))).proof);

  const other = await begin();
  await other.epoch([ada, listOf('somebody in between', 1)]);
  await other.epoch([ada, listOf('somebody in between', 2)]);
  say('other_root3', await other.epoch([ada, listOf('somebody in between', 3)]));
  say('other_lookup3', (await other.ask(2, ada)).proof);
  return { made: `${lines.join('\n')}\n`, signer, vrf, state, time };
}
