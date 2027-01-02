import { ProtectedError } from '../types.ts';
import type { ListView, PasskeySecret, ProtectedCore, UnixSeconds, Uuid } from '../types.ts';
import type { Archive, ArchiveView } from './archive.ts';
import type { DeviceSetup } from './devices.ts';
import type { Kept } from './kept.ts';
import { AskedError } from './one-of-many.ts';
import { isLasting } from './own-steps.ts';
import type { OwnSteps } from './own-steps.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, isWaitAfterReturn } from './post.ts';
import { holdSecret } from './touch.ts';
import type { PasskeyCheck, Touch } from './touch.ts';

// What the person sees and wants of their own devices, of the sealed copy and of the passkeys that open it.

/** Names of the person's devices, as each told the others. */
export const NAMES = 'device-names';
/** Devices the person takes off, until it is done. */
const LEAVING = 'leaving';
/** This one goes only with everything of it in the copy: the person was asked nothing. */
const WHOLE = 'leaves-whole';
const keyOf = (device: Uuid): string => `${LEAVING}/${device}`;
/** The person has taken the wish to leave back. */
class Stays extends AskedError {
  constructor() {
    super('stays');
  }
}

/** What of the rounds and of the chats this needs. */
export type PlacesWith = {
  /** The group of the own devices; null before there is one. */
  own: () => Uuid | null;
  /** The server lets nobody change the list for so long. */
  putOff: (own: Uuid, afterSeconds: number | null) => void;
  wantRound: () => void;
  sync: () => Promise<void>;
  /** Brings the copy up to date. */
  copy: () => Promise<void>;
  /** Waits for that, when it is under way. */
  copied: () => Promise<void>;
  /** What went wrong with the copy keeps nobody from trying at once. */
  triesCopyAgain: () => void;
  isClosed: () => boolean;
  /** After what is under way: the end waits for that. */
  soon: (work: () => Promise<void>) => void;
  /** Everything of the chats goes from here. */
  erase: () => Promise<void>;
};

export class OwnPlaces {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #devices: DeviceSetup;
  readonly #archive: Archive;
  readonly #steps: OwnSteps;
  readonly #touch: Touch;
  readonly #now: () => UnixSeconds;
  readonly #deviceName: string;
  readonly #onNews: (news: { type: 'devices' | 'copy' | 'left' }) => void;
  readonly #with: PlacesWith;
  #ending: Promise<void> | null = null;
  /** The presses of "Remove from here" that wait for an answer: "Cancel" ends them. */
  readonly #presses = new Set<() => void>();
  #toldOfOwn: { devices: string; copy: string } | null = null;

  constructor(input: {
    core: ProtectedCore;
    kept: Kept;
    devices: DeviceSetup;
    archive: Archive;
    steps: OwnSteps;
    touch: Touch;
    now: () => UnixSeconds;
    deviceName: string;
    onNews: (news: { type: 'devices' | 'copy' | 'left' }) => void;
    with: PlacesWith;
  }) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#devices = input.devices;
    this.#archive = input.archive;
    this.#steps = input.steps;
    this.#touch = input.touch;
    this.#now = input.now;
    this.#deviceName = input.deviceName;
    this.#onNews = input.onNews;
    this.#with = input.with;
  }

  async removeDevice(device: Uuid): Promise<void> {
    await this.mustBeActive();
    if (device === this.#core.device.device) throw new ProtectedError('change_refused');
    // It is the person's wish, whoever is faster and however long the server lets nobody do it.
    await this.#wantsGone(device);
    try {
      await this.#removeNow(device);
    } catch (error) {
      const own = this.#with.own();
      if (own !== null && isWaitAfterReturn(error)) {
        this.#with.putOff(own, error.afterSeconds);
      }
      if (!isLasting(error)) this.#with.wantRound();
      throw error;
    }
    this.#with.wantRound();
    void this.#with.sync();
  }
  /**
   * Takes this very device off the list. Once the server has said yes, everything of the chats goes from here, and
   * this engine is over. The other devices and the copy stay as they are. `withoutCopy` false: it fails with
   * `copy_behind` when a text waits to be sent, or a passkey is on the list and something is not in the copy.
   */
  async leave(withoutCopy: boolean): Promise<void> {
    let cancel = (): void => undefined;
    const isCancelled = new Promise<never>((_, reject) => {
      cancel = () => {
        reject(new Stays());
      };
    });
    this.#presses.add(cancel);
    try {
      await Promise.race([
        this.#leaveNow(withoutCopy, () => this.#presses.has(cancel)),
        isCancelled,
      ]);
    } finally {
      this.#presses.delete(cancel);
    }
  }
  async #leaveNow(withoutCopy: boolean, isMeant: () => boolean): Promise<void> {
    await this.mustBeActive();
    // Without a connection as well: the person has to know it before anything goes.
    if (!withoutCopy && !(await this.#isAllElsewhere())) throw new AskedError('copy_behind');
    const { device } = this.#core.device;
    await this.#wantsGone(device, isMeant, !withoutCopy);
    try {
      await this.#removeNow(device);
    } catch (error) {
      if (!isLasting(error)) this.#with.wantRound();
      throw error;
    }
    await this.#hasLeft();
  }
  /** A text that is here alone: no other device has it, and no copy. */
  async #waits(): Promise<boolean> {
    for (const { chat, kind, hasOutgoing } of this.#kept.chats.values()) {
      if (kind === 'own' || !hasOutgoing) continue;
      if ((await this.#kept.outgoing(chat)).some(({ isDropped }) => !isDropped)) return true;
    }
    return false;
  }
  /** Nothing that was written here waits to be sent, and the copy, where there is one, has the rest. */
  async #isAllElsewhere(): Promise<boolean> {
    if (await this.#waits()) return false;
    if ((await this.copy()).recovery.passkeys.length === 0) return true;
    await this.#with.copied();
    this.#with.triesCopyAgain();
    await this.#with.copy();
    const { recovery, isFilling, isFull } = await this.copy();
    const isThere = ['ready', 'stale'].includes(recovery.state) && !isFilling && !isFull;
    // One may have been written while the copy was on its way.
    return isThere && !(await this.#waits()) && this.#archive.dueSince === null;
  }
  /** The wish of before, at the end of a round: what came and what waited meanwhile goes first. */
  async leaveWanted(): Promise<void> {
    const { device } = this.#core.device;
    if (!(await this.#leaving()).includes(device)) return;
    const isWhole = (await this.#kept.get('notes', WHOLE)) !== null;
    if (isWhole && !(await this.#isAllElsewhere())) return;
    await this.#removeWantedOne(device);
  }
  /**
   * "Cancel" after `leave`. False: the wish is gone, and nothing goes by itself. True: the change is signed and may
   * be at the server, where nobody can take it back, so this device goes.
   */
  async stay(): Promise<boolean> {
    const { device } = this.#core.device;
    for (const cancel of this.#presses) cancel();
    this.#presses.clear();
    if (this.#ending !== null) return true;
    await this.#steps.giveUpUntaken(device);
    return this.#kept.move(async (move) => {
      if (this.#ending !== null || (await this.#steps.isRemoving(move, device))) return true;
      if (await this.#isOffByWish()) return true;
      move.put('notes', keyOf(device), '', 0, null);
      return false;
    });
  }
  /** This device is off the list, and the person wanted that here. */
  async #isOffByWish(): Promise<boolean> {
    const { device } = this.#core.device;
    const isWanted = (await this.#leaving()).includes(device);
    const own = await this.#core.lists.own(this.#now());
    return isWanted && own !== null && !own.devices.some((one) => one.device === device);
  }
  /** Not within the round, for the end waits for that. */
  async endsSoon(): Promise<boolean> {
    if (!(await this.#isOffByWish())) return false;
    this.#with.soon(() => this.#hasLeft());
    return true;
  }
  #hasLeft(): Promise<void> {
    this.#ending ??= this.#with.erase().then(() => {
      this.#onNews({ type: 'left' });
    });
    return this.#ending;
  }
  #wantsGone(device: Uuid, isMeant: () => boolean = () => true, isWhole = false): Promise<void> {
    return this.#kept.move((move) => {
      if (!isMeant()) return Promise.reject(new Stays());
      move.put('notes', keyOf(device), LEAVING, 0, device);
      if (device === this.#core.device.device) move.put('notes', WHOLE, '', 0, isWhole || null);
      return Promise.resolve();
    });
  }
  /** Those the person wants gone and that are there still: what stood in the way may be over. */
  async removeWanted(): Promise<void> {
    for (const device of await this.#leaving()) {
      if (device !== this.#core.device.device) await this.#removeWantedOne(device);
    }
  }
  async #removeWantedOne(device: Uuid): Promise<void> {
    try {
      const { passkeys } = await this.#core.recovery.state(this.#now());
      const isPasskey = passkeys.some((one) => one.device === device);
      await (isPasskey ? this.#removePasskeyNow(device) : this.#removeNow(device));
    } catch (error) {
      if (!isLasting(error) && !(error instanceof Stays)) throw error;
    }
  }
  async #leaving(): Promise<Uuid[]> {
    return (await this.#kept.list('notes', LEAVING)).map(({ value }) => value as Uuid);
  }
  /**
   * The new keys name the front this device knows, and the server goes back to that one: what the device that
   * goes has written since would be lost with it. Whatever fails here keeps nobody on the list.
   */
  async looksAtCopy(): Promise<void> {
    for (let tries = 1; tries <= CLIENT_PACE.looksBeforeRemoval; tries += 1) {
      try {
        await this.#with.copied();
        await this.#archive.see();
        return;
      } catch (error) {
        this.#archive.doubt();
        // One that is lost on the way is asked again at once: with an older front the copy may be lost.
        if (!(error instanceof PostError) || error.code !== 'no_answer') return;
      }
    }
  }
  async #removeNow(device: Uuid): Promise<void> {
    const isSelf = device === this.#core.device.device;
    const isThere = async (): Promise<boolean> => {
      if (isSelf) {
        // What is signed cannot be taken back. So nothing is while the server does not answer.
        this.#devices.doubt();
        await this.#devices.ready();
      }
      const own = await this.#core.lists.own(this.#now());
      return own?.devices.some((one) => one.device === device) === true;
    };
    await this.looksAtCopy();
    try {
      await this.#steps.do(async (move) => {
        if (isSelf && (await move.get('notes', keyOf(device))) === null) throw new Stays();
        const { entry, copy } = move.took(
          await this.#touch.sign((touch) => this.#core.lists.remove(device, this.#now(), touch)),
        );
        return { do: 'remove', entry, copy, device };
      }, isThere);
      await this.#touch.letGo();
      // The wish to leave stands until nothing is left here, also when the application is closed in between.
      if (isSelf) return;
      await this.#wantsNoMore(device);
    } catch (error) {
      // A no is a no: the person hears it, and presses again if they still want it.
      if (isLasting(error)) await this.#wantsNoMore(device);
      throw error;
    }
    // Whoever went may have written over something in the copy.
    this.#archive.doubt();
    this.#with.wantRound();
  }
  #wantsNoMore(one: Uuid): Promise<void> {
    return this.#kept.move((move) => {
      move.put('notes', keyOf(one), '', 0, null);
      return Promise.resolve();
    });
  }
  async mustBeActive(): Promise<void> {
    if (!(await this.#devices.ready()) || this.#devices.state !== 'active') {
      throw new ProtectedError('device_not_active');
    }
  }
  /** Nothing is added to a list of which there are two versions. */
  async mayAddDevice(): Promise<void> {
    await this.mustBeActive();
    if (this.#devices.isListForged) throw new ProtectedError('own_list_fraud');
  }

  /** What this person's devices are, and when each was there. The latter only with a connection. */
  async devices(): Promise<{
    list: ListView | null;
    lastSeen: readonly { device: Uuid; on: string | null }[];
    names: ReadonlyMap<Uuid, string>;
    leaving: readonly Uuid[];
  }> {
    if (this.#devices.state === 'active') {
      this.#devices.doubt();
      await this.#devices.ready().catch((error: unknown) => {
        if (!(error instanceof PostError)) throw error;
      });
    }
    return { ...(await this.#ownDevices()), lastSeen: this.#devices.lastSeen };
  }
  async #ownDevices(): Promise<{
    list: ListView | null;
    names: ReadonlyMap<Uuid, string>;
    leaving: readonly Uuid[];
  }> {
    return {
      list: await this.#core.lists.own(this.#now()),
      leaving: await this.#leaving(),
      names: await this.deviceNames(),
    };
  }
  async deviceNames(): Promise<ReadonlyMap<Uuid, string>> {
    const names = await this.#kept.list('notes', NAMES);
    return new Map([
      ...names.map(({ value }) => value as [Uuid, string]),
      [this.#core.device.device, this.#deviceName],
    ]);
  }

  // The sealed copy, and the passkeys that open it

  /**
   * Puts a passkey onto the list and sees it open the copy. The page has just proved it to the server, with this
   * very touch. `opens` false: it did not open what the server gave back, and `checkPasskey` with another touch says
   * whether it does. The secret is in the core alone, and not longer than this takes. A device that is new on
   * the list fails with `passkey_needed`, unless one that is on it was touched before (`checkPasskey`).
   */
  async addPasskey(secret: PasskeySecret): Promise<PasskeyCheck> {
    await this.mayAddDevice();
    const held = await holdSecret(this.#core.recovery, secret, this.#now());
    try {
      const added: { passkey: Uuid | null } = { passkey: null };
      await this.#steps.do(async (move) => {
        const made = move.took(
          await this.#touch.sign((touch) => this.#core.recovery.create(held, this.#now(), touch)),
        );
        added.passkey = made.passkey.device;
        return { do: 'passkey', entry: made.entry, copy: made.copy, passkey: made.passkey };
      });
      await this.#touch.letGo();
      const { passkey, opens } = await this.#archive.check(held);
      return { passkey: added.passkey, opens: opens && passkey === added.passkey };
    } finally {
      await this.#core.recovery.letGo(held);
      this.#with.wantRound();
    }
  }
  /**
   * A passkey of the list that the page has just proved to the server, with this very touch: whether it opens
   * the copy. For two minutes it also stands beside this device for one change that takes a touch: removing a
   * device that was there first, removing a passkey, or adding one.
   */
  async checkPasskey(secret: PasskeySecret): Promise<PasskeyCheck> {
    await this.mustBeActive();
    const checked = await this.#touch.take(secret);
    if (checked.opens) this.#with.wantRound();
    return checked;
  }
  /**
   * Takes a passkey off the list, after the touch of any that is on it. Only one that a later device added goes
   * without. With the last one there is no copy any more.
   */
  async removePasskey(passkey: Uuid): Promise<void> {
    await this.mustBeActive();
    try {
      await this.#removePasskeyNow(passkey);
    } catch (error) {
      if (isWaitAfterReturn(error)) {
        // It goes by itself after that hour, also when a change with a touch takes its number before.
        await this.#wantsGone(passkey);
        const own = this.#with.own();
        if (own !== null) this.#with.putOff(own, error.afterSeconds);
      }
      throw error;
    }
  }
  async #removePasskeyNow(passkey: Uuid): Promise<void> {
    const isThere = async (): Promise<boolean> =>
      (await this.#core.recovery.state(this.#now())).passkeys.some(
        ({ device }) => device === passkey,
      );
    await this.looksAtCopy();
    try {
      await this.#steps.do(async (move) => {
        const { entry, copy } = move.took(
          await this.#touch.sign((touch) =>
            this.#core.recovery.remove(passkey, this.#now(), touch),
          ),
        );
        return { do: 'remove', entry, copy, off: passkey };
      }, isThere);
      await this.#touch.letGo();
      await this.#wantsNoMore(passkey);
    } catch (error) {
      if (isLasting(error)) await this.#wantsNoMore(passkey);
      throw error;
    }
    this.#archive.doubt();
    this.#with.wantRound();
  }
  /**
   * Comes back with a passkey that the page has just proved to the server, with this very touch. The people and
   * the chats are there when it is done, and the texts come by themselves, the newest first. `gone`: the device
   * whose place this one takes, when the person has chosen it. The answer names the passkey.
   */
  async comeBack(secret: PasskeySecret, gone: Uuid | null): Promise<Uuid | null> {
    const held = await holdSecret(this.#core.recovery, secret, this.#now());
    try {
      await this.#devices.comeBack(held, gone);
    } finally {
      await this.#core.recovery.letGo(held);
    }
    await this.#with.sync();
    void this.#with.copy();
    return this.#passkeyOfReturn();
  }
  /** The one that put this device on the list. */
  async #passkeyOfReturn(): Promise<Uuid | null> {
    const { passkeys } = await this.#core.recovery.state(this.#now());
    const devices = (await this.#core.lists.own(this.#now()))?.devices ?? [];
    const by = devices.find(({ device }) => device === this.#core.device.device)?.addedBy;
    return passkeys.some(({ device }) => device === by) ? (by ?? null) : null;
  }
  /** "Done", after the person has looked at the devices and the passkeys on the list. */
  async settleReturn(): Promise<void> {
    await this.#devices.settleReturn();
    await this.tellOfOwn();
  }
  /** "Try again": the key and the front are looked at anew, and what did not open is tried once more. */
  async seeCopy(): Promise<void> {
    await this.mustBeActive();
    await this.#with.copied();
    this.#archive.doubt();
    this.#with.triesCopyAgain();
    await this.#with.copy();
  }
  /** Until when this device alone changes the list, and the passkey it came back with. Null after "Done". */
  async returned(): Promise<{ until: UnixSeconds; passkey: Uuid | null } | null> {
    const { returned } = this.#devices;
    return returned && { until: returned.until, passkey: await this.#passkeyOfReturn() };
  }
  /** The passkey that is being taken off: the server has not said yes yet. */
  async leavingPasskey(): Promise<Uuid | null> {
    const leaving = await this.#leaving();
    const { passkeys } = await this.#core.recovery.state(this.#now());
    const wanted = passkeys.find(({ device }) => leaving.includes(device));
    return (await this.#steps.leavingPasskey()) ?? wanted?.device ?? null;
  }
  /** What a screen shows of the own devices and of the copy has changed: each page is told once. */
  async tellOfOwn(): Promise<void> {
    if (this.#with.isClosed()) return;
    const { list, leaving, names } = await this.#ownDevices();
    const copy = await this.copy();
    const going = await this.leavingPasskey();
    const { returned } = this.#devices;
    const now = {
      devices: JSON.stringify([list?.identity, list?.number, leaving, [...names], returned]),
      copy: JSON.stringify([copy, going]),
    };
    const before = this.#toldOfOwn;
    this.#toldOfOwn = now;
    for (const type of ['devices', 'copy'] as const) {
      if (before !== null && before[type] !== now[type]) this.#onNews({ type });
    }
  }
  /** What the application shows of the copy and the passkeys. */
  copy(): Promise<ArchiveView> {
    return this.#archive.view();
  }
}
