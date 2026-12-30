import { Buffer } from 'node:buffer';
import { gunzipSync } from 'node:zlib';
import type { LogErrorCode } from './error.ts';
import { LogError } from './error.ts';
import { WASM } from './wasm.ts';

// Runs the module. It has no thread, no clock and no connection: a job stops whenever it needs rows,
// and goes on with the answer.

// Of the types of the language's own library only those of a browser name it.
declare const WebAssembly: {
  compile(code: Uint8Array): Promise<object>;
  Instance: new (module: object) => { exports: unknown };
};

type Exports = {
  memory: { buffer: ArrayBuffer };
  log_memory(length: number): number;
  log_start(at: number, length: number): number;
  log_poll(job: number, at: number, length: number): number;
  log_out(job: number): number;
  log_out_len(job: number): number;
  log_end(job: number): void;
};

/** Answers a question of the module. What it throws ends the job. */
export type Answer = (question: Buffer) => Promise<Buffer>;

const ASKS = 0;
const DONE = 1;
/** Memory of the module only grows. Above this a new instance takes its place. */
const MEMORY_MAX = 64 * 1024 * 1024;

const FAILURES: Readonly<Record<number, LogErrorCode>> = {
  2: 'damaged',
  3: 'damaged',
  4: 'invalid',
  10: 'malformed',
  11: 'too_new',
  12: 'wrong_suite',
  13: 'invalid',
  14: 'older',
  15: 'split',
  16: 'gap',
};
const UNKNOWN_NAME = 1;

let compiled: Promise<object> | undefined;

export class KeyLogModule {
  #exports: Exports | undefined;
  #open = 0;

  async #instance(): Promise<Exports> {
    compiled ??= WebAssembly.compile(gunzipSync(Buffer.from(WASM, 'base64')));
    const module = await compiled;
    const held = this.#exports;
    if (held !== undefined && (this.#open > 0 || held.memory.buffer.byteLength < MEMORY_MAX)) {
      return held;
    }
    const made = new WebAssembly.Instance(module).exports as Exports;
    this.#exports = made;
    return made;
  }

  /** The result of a job, or null when the name it asks for has no entry. */
  async run(input: Uint8Array, answer?: Answer): Promise<Buffer | null> {
    const wasm = await this.#instance();
    const put = (bytes: Uint8Array): number => {
      const at = wasm.log_memory(bytes.length);
      new Uint8Array(wasm.memory.buffer, at, bytes.length).set(bytes);
      return at;
    };
    const call = <T>(work: () => T): T => {
      // Another job stopped the module for good while this one waited.
      if (this.#exports !== wasm) {
        throw new LogError('damaged');
      }
      try {
        return work();
      } catch {
        // The module stopped for good. Nothing in it is used again, whoever was in it.
        this.#exports = undefined;
        throw new LogError('damaged');
      }
    };
    this.#open += 1;
    let job: number | undefined;
    try {
      job = call(() => wasm.log_start(put(input), input.length));
      const id = job;
      for (let next: Uint8Array = Buffer.alloc(0); ;) {
        const { state, out } = call(() => {
          const state = wasm.log_poll(id, put(next), next.length);
          const bytes = new Uint8Array(wasm.memory.buffer, wasm.log_out(id), wasm.log_out_len(id));
          return { state, out: Buffer.from(bytes) };
        });
        if (state === DONE) {
          return out;
        }
        if (state !== ASKS) {
          const failure = out[0] ?? 0;
          if (failure === UNKNOWN_NAME) {
            return null;
          }
          throw new LogError(FAILURES[failure] ?? 'damaged');
        }
        if (answer === undefined) {
          throw new LogError('damaged');
        }
        next = await answer(out);
      }
    } finally {
      this.#open -= 1;
      if (job !== undefined && this.#exports === wasm) {
        const id = job;
        call(() => {
          wasm.log_end(id);
        });
      }
    }
  }
}

/** A result that must be there. */
export function certain(out: Buffer | null): Buffer {
  if (out === null) {
    throw new LogError('damaged');
  }
  return out;
}
