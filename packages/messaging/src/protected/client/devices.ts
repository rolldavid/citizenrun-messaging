import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type { DeviceState, ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { Kept } from './kept.ts';
import { PostError } from './post.ts';
import type { Post } from './post.ts';
import { newChat } from './reading.ts';

const isSame = (one: Uint8Array, two: Uint8Array): boolean =>
  one.length === two.length && one.every((byte, at) => byte === two[at]);

const OUT: readonly DeviceState[] = ['removed', 'replaced', 'state_old'];

/** Makes this device one of its account's, and keeps it able to be written to. */
export class DeviceSetup {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #now: () => UnixSeconds;
  readonly #newId: () => Uuid;
  #isReady = false;
  #looking: Promise<boolean> | null = null;
  /** What this device is, as far as it knows. */
  state: DeviceState = 'new';
  /** The account has devices, and this one is none of them. */
  hasOthers = false;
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
  ready(): Promise<boolean> {
    if (this.#isReady) return Promise.resolve(true);
    this.#looking ??= this.#look().finally(() => {
      this.#looking = null;
    });
    return this.#looking;
  }
  async #look(): Promise<boolean> {
    const begun = await this.#kept.move(async (move) =>
      move.took(await this.#core.begin(this.#now())),
    );
    this.state = begun.state;
    const { entries, packagesLeft, isTied } = await this.#post.ownDevices();
    if (begun.state === 'new') {
      const isFirst = await this.#first(entries);
      this.hasOthers = !isFirst;
      if (!isFirst) return false;
      this.state = 'active';
    } else if (begun.state !== 'active') {
      return false;
    } else if (!isTied) {
      // Signed in again, with the keys still here.
      try {
        await this.#post.tie((given) => this.#core.proveDevice(given));
      } catch (error) {
        if (error instanceof PostError && error.code === 'device_gone') this.state = 'removed';
        throw error;
      }
    }
    if (packagesLeft < PROTECTED_LIMITS.packagesPerDevice / 2) await this.#givePackages();
    this.#isReady = true;
    return true;
  }

  /**
   * "Start fresh": a new identity for an account whose devices are all lost, with this one as its first.
   * The entry is stored before it leaves, so that one whose answer was lost is known again.
   */
  async startFresh(): Promise<void> {
    // The keys of a device that was taken off cannot come back: they are erased first.
    if (OUT.includes(this.state)) throw new ProtectedError('device_not_active');
    if (await this.ready()) return;
    if (this.state !== 'new') throw new ProtectedError('device_not_active');
    for (const isLast of [false, true]) {
      let entry = (await this.#kept.get('notes', 'fresh')) as Uint8Array | null;
      entry ??= await this.#kept.move(async (move) => {
        const signed = move.took(await this.#core.lists.reset(this.#now()));
        move.put('notes', 'fresh', '', 0, signed.entry);
        return signed.entry;
      });
      try {
        await this.#post.reset(entry);
        break;
      } catch (error) {
        if (!(error instanceof PostError) || error.code !== 'read_first' || isLast) throw error;
        // The server had this one, and another device has started fresh since.
        await this.#kept.move((move) => {
          move.put('notes', 'fresh', '', 0, null);
          return Promise.resolve();
        });
      }
    }
    await this.ready();
  }

  /** The server does not take this session for the device any more: the next round looks again. */
  doubt(): void {
    this.#isReady = false;
  }

  /** The first device of an account. False when the account has devices, and this is none of them. */
  async #first(entries: readonly Uint8Array[]): Promise<boolean> {
    let entry = (await this.#kept.get('notes', 'entry')) as Uint8Array | null;
    if (entry === null && entries.length > 0) {
      // Whether this device started fresh, and the answer was lost.
      entry = (await this.#kept.get('notes', 'fresh')) as Uint8Array | null;
      if (entry === null) return false;
    }
    if (entry === null) {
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
    await this.#kept.move(async (move) => {
      move.took(await this.#core.lists.accepted(accepted));
      const { account } = this.#core.device;
      move.putChat({ ...newChat(this.#newId(), 'own'), isNew: true, people: [account] });
      move.put('notes', 'entry', '', 0, null);
      move.put('notes', 'fresh', '', 0, null);
    });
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
