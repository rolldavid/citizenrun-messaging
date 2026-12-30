import type { OpenCore, ProtectedCore } from '../types.ts';

type Opening = Parameters<OpenCore>[0];

/**
 * A core that can be opened anew under everybody who holds it. One that has failed within answers
 * nothing more; another one goes on from what is stored.
 */
export class LiveCore {
  readonly core: ProtectedCore;
  readonly #open: () => Promise<ProtectedCore>;
  #now: ProtectedCore;

  private constructor(first: ProtectedCore, open: () => Promise<ProtectedCore>) {
    this.#now = first;
    this.#open = open;
    this.core = new Proxy(first, {
      get: (_first, name): unknown => Reflect.get(this.#now, name),
    });
  }
  static async open(openCore: OpenCore, readInput: () => Promise<Opening>): Promise<LiveCore> {
    const open = async (): Promise<ProtectedCore> => openCore(await readInput());
    return new LiveCore(await open(), open);
  }

  async renew(): Promise<void> {
    const before = this.#now;
    this.#now = await this.#open();
    // It may be past answering. Nobody waits for it.
    void before.close().catch(() => undefined);
  }
}
