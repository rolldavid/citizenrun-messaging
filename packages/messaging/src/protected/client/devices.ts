import { PROTECTED_LIMITS } from '../types.ts';
import type { ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { Kept } from './kept.ts';
import type { Post } from './post.ts';
import { newChat } from './reading.ts';

const isSame = (one: Uint8Array, two: Uint8Array): boolean =>
  one.length === two.length && one.every((byte, at) => byte === two[at]);

/** Makes this device one of its account's, and keeps it able to be written to. */
export class DeviceSetup {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  readonly #newId: () => Uuid;
  #isReady = false;
  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    post: Post;
    now: () => UnixSeconds;
    newId: () => Uuid;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#now = input.now;
    this.#newId = input.newId;
  }

  /**
   * True when this device may take part. Every step is stored before the next one, and each looks first
   * at what the server has: whatever was begun before the application was closed is gone on with.
   */
  async ready(): Promise<boolean> {
    if (this.#isReady) return true;
    const begun = await this.#kept.move(async (move) =>
      move.took(await this.#core.begin(this.#now())),
    );
    const { entries, packagesLeft } = await this.#post.ownDevices();
    if (begun.state === 'new') {
      const isFirst = await this.#first(entries);
      if (!isFirst) return false;
    } else if (begun.state !== 'active') {
      return false;
    }
    if (packagesLeft < PROTECTED_LIMITS.packagesPerDevice / 2) await this.#givePackages();
    this.#isReady = true;
    return true;
  }

  /** The first device of an account. False when the account has devices, and this is none of them. */
  async #first(entries: readonly Uint8Array[]): Promise<boolean> {
    let entry = (await this.#kept.get('notes', 'entry')) as Uint8Array | null;
    if (entry === null) {
      if (entries.length > 0) return false;
      entry = await this.#kept.move(async (move) => {
        const signed = move.took(await this.#core.lists.first(this.#now()));
        move.put('notes', 'entry', '', 0, signed.entry);
        return signed.entry;
      });
    }
    const [first] = entries;
    if (first === undefined) await this.#post.entry(entry, 0);
    else if (!isSame(first, entry)) return false;
    const accepted = entry;
    const confirmation = await this.#kept.move(async (move) => {
      move.took(await this.#core.lists.accepted(accepted));
      const { account } = this.#core.device;
      const chat = this.#newId();
      move.putChat({ ...newChat(chat, 'own'), isNew: true, people: [account] });
      move.put('notes', 'entry', '', 0, null);
      return move.took(await this.#core.lists.confirm(this.#now())).confirmation;
    });
    await this.#post.confirm(confirmation);
    return true;
  }

  async #givePackages(): Promise<void> {
    const packages = await this.#kept.move(async (move) => {
      const { packagesPerDevice } = PROTECTED_LIMITS;
      return move.took(await this.#core.packages.make(packagesPerDevice, true, this.#now()))
        .packages;
    });
    await this.#post.givePackages(packages);
  }
}
