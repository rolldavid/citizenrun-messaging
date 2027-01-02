import { fromBase64Url, toBase64Url } from '../client/bytes.ts';
import type {
  Hash,
  LogKeys,
  LogName,
  LogProofAnswer,
  LogState,
  LogValue,
  SignedLogStateAnswer,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { fakeHash, fakeLogKeys, fakeLogProof, fakeLogState, readFake } from './fake-core.ts';
import { answerOf } from './kit.ts';
import type { EntryView } from './kit.ts';

// The log of keys as the server of these tests keeps it: every minute it takes up what is new of the lists and
// handles, and every hour it signs its newest state again. What the real one protects it only says.

const keyOf = (name: LogName): string =>
  name.type === 'account' ? `account ${name.account}` : `handle ${name.handle}`;
/** As the core of tests has it for an entry. */
const hashOf = (entry: string): Hash =>
  fakeHash(JSON.stringify(readFake(fromBase64Url(entry) ?? new Uint8Array())));
type Named = { value: LogValue | null; epoch: number };
type Waiting = { name: LogName; value: LogValue | null; from: UnixSeconds };

export class LogOfTests {
  isOn = true;
  /** So long after a change the job has written it. */
  lag = 60;
  /** Whoever asks for a proof has asked too often this hour, and is given none. */
  hasTooMany = false;
  /** Names whose rows are damaged: what comes of them does not hold. */
  readonly damaged = new Set<string>();
  /** Names a server leaves out. */
  readonly leftOut = new Set<string>();
  /** So many entries of a name it gives at once, the newest ones. */
  givesAtMost = Infinity;
  /** When the last state was signed, for a log that stands still. */
  standsSince: UnixSeconds | null = null;
  readonly #values = new Map<string, Named[]>();
  readonly #waiting = new Map<string, Waiting>();
  readonly #states: { state: LogState; at: UnixSeconds }[];
  readonly #secret: string;

  constructor(now: UnixSeconds, secret = 'the log') {
    this.#secret = secret;
    this.#states = [{ state: this.#stateOf(0), at: now }];
  }
  /** What an application carries of this log. */
  get keys(): LogKeys {
    const vrf = new Uint8Array(32);
    for (let at = 0; at < 32; at += 1) vrf[at] = this.#secret.charCodeAt(at % this.#secret.length);
    return fakeLogKeys(this.#stateOf(0), vrf);
  }
  get newest(): LogState {
    return this.#newest.state;
  }

  /** What stands on the server now. What is new of it is written once it is old enough. */
  sees(
    lists: ReadonlyMap<Uuid, { entry: string; view: EntryView }[]>,
    handles: ReadonlyMap<Uuid, string>,
    now: UnixSeconds,
  ): void {
    const is = new Map<string, { name: LogName; value: LogValue | null }>();
    for (const [account, entries] of lists) {
      const last = entries.at(-1);
      if (last === undefined) continue;
      const { identity, number } = last.view;
      const listHash = hashOf(last.entry);
      const name: LogName = { type: 'account', account };
      is.set(keyOf(name), { name, value: { type: 'account', identity, number, listHash } });
    }
    for (const [account, handle] of handles) {
      const name: LogName = { type: 'handle', handle };
      is.set(keyOf(name), { name, value: { type: 'handle', account } });
    }
    // Whoever is gone, and a handle nobody has, are given up there.
    for (const key of this.#values.keys()) {
      if (!is.has(key)) is.set(key, { name: nameOf(key), value: null });
    }
    for (const [key, { name, value }] of is) {
      const before = this.#waiting.get(key)?.value ?? this.#values.get(key)?.at(-1)?.value;
      if (before !== undefined && JSON.stringify(before) === JSON.stringify(value)) continue;
      this.#waiting.set(key, { name, value, from: this.#waiting.get(key)?.from ?? now });
    }
    this.#run(now);
  }
  #run(now: UnixSeconds): void {
    if (!this.isOn) return;
    const ready = [...this.#waiting].filter(([, { from }]) => now - from >= this.lag);
    if (ready.length === 0) return;
    const epoch = this.#newest.state.epoch + 1;
    this.#states.push({ state: this.#stateOf(epoch), at: now });
    for (const [key, { value }] of ready) {
      this.#waiting.delete(key);
      this.#values.set(key, [...(this.#values.get(key) ?? []), { value, epoch }]);
    }
  }
  valueOf(name: LogName): LogValue | null {
    return this.#values.get(keyOf(name))?.at(-1)?.value ?? null;
  }
  /** What a server writes there by itself. */
  write(name: LogName, value: LogValue | null, now: UnixSeconds): void {
    const epoch = this.#newest.state.epoch + 1;
    this.#states.push({ state: this.#stateOf(epoch), at: now });
    const key = keyOf(name);
    this.#values.set(key, [...(this.#values.get(key) ?? []), { value, epoch }]);
  }

  proof(name: LogName, now: UnixSeconds): LogProofAnswer | null {
    const values = this.#values.get(keyOf(name));
    if (!this.isOn || this.hasTooMany || values === undefined) return null;
    if (this.leftOut.has(keyOf(name))) return null;
    const at = this.#signedAt(now);
    const proof = answerOf(fakeLogProof(name, values, this.#newest.state, at, this.givesAtMost));
    return this.damaged.has(keyOf(name)) ? { ...proof, bytes: proof.bytes.slice(0, 8) } : proof;
  }
  state(epoch: number | null, now: UnixSeconds): SignedLogStateAnswer | null {
    const isNewest = epoch === null || epoch === this.#newest.state.epoch;
    const found = isNewest
      ? { state: this.#newest.state, at: this.#signedAt(now) }
      : this.#states.find(({ state }) => state.epoch === epoch);
    if (found === undefined) return null;
    const { signature, ...signed } = fakeLogState(found.state, found.at);
    return { ...signed, signature: toBase64Url(signature) };
  }

  get #newest(): { state: LogState; at: UnixSeconds } {
    const last = this.#states.at(-1);
    if (last === undefined) throw new Error('A log has a state from its first day on.');
    return last;
  }
  /** It signs once an hour. */
  #signedAt(now: UnixSeconds): UnixSeconds {
    if (this.standsSince !== null) return this.standsSince;
    return Math.max(this.#newest.at, now - (now % 3_600));
  }
  #stateOf(epoch: number): LogState {
    return { epoch, root: fakeHash(`${this.#secret} ${String(epoch)}`) };
  }
}
function nameOf(key: string): LogName {
  const [type, name = ''] = key.split(' ');
  return type === 'account' ? { type, account: name } : { type: 'handle', handle: name };
}
export const nameKey = keyOf;
