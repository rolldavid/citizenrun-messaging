import { ProtectedError } from '../types.ts';
import type {
  CopyKeys,
  PreparedChange,
  ProtectedCore,
  SealedPasskey,
  UnixSeconds,
  Uuid,
} from '../types.ts';
import { isSame } from './bytes.ts';
import type { DeviceSetup } from './devices.ts';
import { stepAfter } from './errors.ts';
import type { Kept, Move } from './kept.ts';
import { CLIENT_PACE } from './pace.ts';
import { PostError, isWaitAfterReturn } from './post.ts';
import type { Post } from './post.ts';

// Changes of the list of the person's own devices, whoever wants them: letting a device in, taking one off, or a
// passkey coming or going.

const OWN_STEP = 'own-step';
const REFUSED_STEP = 'refused-step';
type RefusedStep = { entry: Uint8Array; expected: number };
export type SignedStep =
  | {
      do: 'let_in';
      request: Uuid;
      entry: Uint8Array;
      answer: Uint8Array;
      ownChange: PreparedChange;
      lists: number;
      /** Absent in one of a version before. */
      copy?: CopyKeys | null;
    }
  /** `off`: a passkey, `device`: a device. One of a version before names no device. */
  | { do: 'remove'; entry: Uint8Array; copy?: CopyKeys | null; off?: Uuid; device?: Uuid }
  | { do: 'passkey'; entry: Uint8Array; copy: CopyKeys | null; passkey: SealedPasskey };
/** `expected`: the number of the entry before it. */
type OwnStep = SignedStep & { expected: number };

/** The step that is under way is still this one. */
const isStep = async (move: Move, step: OwnStep): Promise<boolean> => {
  const now = (await move.get('notes', OWN_STEP)) as OwnStep | null;
  return now !== null && isSame(now.entry, step.entry);
};

const isRefused = (error: unknown): boolean =>
  error instanceof PostError && error.code === 'refused';
/** An answer that asking again would not change. */
export const isLasting = (error: unknown): boolean =>
  isRefused(error) ||
  (error instanceof ProtectedError &&
    error.code !== 'entry_pending' &&
    !['locked', 'reload'].includes(stepAfter(error.code)));

/** What of the chats a step needs. */
export type StepsWith = {
  /** The group of the own devices; null before there is one. */
  own: () => Uuid | null;
  /** Work on one chat never overlaps. */
  inTurn: <T>(chat: Uuid, work: () => Promise<T>) => Promise<T>;
  work: (chat: Uuid) => Promise<void>;
  readLists: (chat: Uuid) => Promise<unknown>;
  readFirst: (chat: Uuid) => Promise<void>;
  /** Learns the key and the front that the sealed copy has now. */
  seeCopy: () => Promise<void>;
  /** And writes its front, whatever pause it has. */
  bringCopy: () => Promise<void>;
  attemptOf: (change: { attempt?: Uuid }) => Uuid;
  /** Every chat is brought to the own list, although nobody writes. */
  bringUpToDate: (move: Move) => void;
  /** The words a new device waits for. */
  welcome: (move: Move, own: Uuid) => Promise<void>;
  retryLater: (afterSeconds: number | null) => void;
  /** A passkey stands beside the next change. */
  isTouched: () => boolean;
};

export class OwnSteps {
  readonly #core: ProtectedCore;
  readonly #kept: Kept;
  readonly #post: Post;
  readonly #devices: DeviceSetup;
  readonly #now: () => UnixSeconds;
  readonly #with: StepsWith;
  /** Somebody came back with a passkey: until then only that device changes the list. */
  changesFrom: UnixSeconds | null = null;
  /** The step the server has answered with "not now": it has stored nothing of it. */
  #untaken: OwnStep | null = null;

  constructor(
    input: {
      core: ProtectedCore;
      kept: Kept;
      post: Post;
      devices: DeviceSetup;
      now: () => UnixSeconds;
    } & { with: StepsWith },
  ) {
    this.#core = input.core;
    this.#kept = input.kept;
    this.#post = input.post;
    this.#devices = input.devices;
    this.#now = input.now;
    this.#with = input.with;
  }

  /**
   * Changes the own list, one step at a time: signed and stored, then sent. The server takes a step whole
   * or not at all, and what it says of the list decides when an answer is lost.
   *
   * One number of a list has one entry: whoever signs two, for whatever reason, stands there as somebody
   * whose list was forged. So the same bytes go again until the server has answered, and one it has
   * refused is given up only when the person asks for something once more. The same goes for one it has put off,
   * when the person has touched a passkey since.
   */
  async do(
    sign: (move: Move, own: Uuid) => Promise<SignedStep>,
    isWanted: () => Promise<boolean> = () => Promise.resolve(true),
  ): Promise<void> {
    const own = this.#with.own();
    if (own === null) throw new ProtectedError('device_not_active');
    const work = async (): Promise<void> => {
      await this.#settleStep(own).catch(async (error: unknown) => {
        if (isRefused(error)) return;
        // In the hour after a return the server takes at once what a passkey stands beside. It has just said that it
        // stored nothing of this one.
        const step = this.#untaken;
        if (step === null || !isWaitAfterReturn(error) || !this.#with.isTouched()) throw error;
        await this.#dropStep(own, step, true);
      });
      for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
        // Keys of the own group that are on their way go first.
        await this.#with.work(own);
        const { lists = 0, newestLists = 0 } = this.#kept.chats.get(own) ?? {};
        if (newestLists > lists) await this.#with.readLists(own);
        if (!(await isWanted())) return;
        const step = await this.#kept.move(async (move): Promise<OwnStep> => {
          // Whoever came back beside another device waits for it to be let in, and may change the list before.
          if (move.chat(own)?.status != null) await this.#kept.open(own);
          await this.#giveUpRefused(move);
          const list = await this.#core.lists.own(this.#now());
          const signed = { ...(await sign(move, own)), expected: list?.number ?? 0 };
          move.put('notes', OWN_STEP, '', 0, signed);
          return signed;
        });
        if (await this.#sendStep(own, step)) return;
      }
      throw new PostError('later');
    };
    await this.notingTheHour(() => this.#with.inTurn(own, work));
  }
  /** A step from before the application ended, or one the server had no time for. */
  async settle(): Promise<void> {
    const own = this.#with.own();
    if (own === null || (await this.#kept.get('notes', OWN_STEP)) === null) return;
    await this.#with.inTurn(own, () => this.#settleStep(own));
  }
  /** Whether the step that is under way was taken. Throws while nobody can say. */
  async #settleStep(own: Uuid): Promise<boolean> {
    const step = (await this.#kept.get('notes', OWN_STEP)) as OwnStep | null;
    if (step === null) return false;
    return (await this.#lookForStep(own, step)) ?? this.#sendStep(own, step);
  }
  /** Whether a change is signed that takes this device off, and may be at the server. */
  async isRemoving(move: Move, device: Uuid): Promise<boolean> {
    const step = (await move.get('notes', OWN_STEP)) as OwnStep | null;
    return step?.do === 'remove' && step.device === device;
  }
  /** The person wants it no more. Only one of which the server has said that it stored nothing. */
  async giveUpUntaken(device: Uuid): Promise<void> {
    const own = this.#with.own();
    const isIt = (): boolean => this.#untaken?.do === 'remove' && this.#untaken.device === device;
    if (own === null || !isIt()) return;
    await this.#with.inTurn(own, async () => {
      if (this.#untaken !== null && isIt()) await this.#dropStep(own, this.#untaken, true);
    });
  }
  /** What the list says of a step: it is there, another one has its number, or (null) neither. */
  async #lookForStep(own: Uuid, step: OwnStep): Promise<boolean | null> {
    this.#devices.doubt();
    await this.#devices.ready();
    const taken = this.#devices.entries[step.expected];
    if (taken === undefined) return null;
    const isIt = isSame(taken, step.entry);
    if (isIt) await this.#tookStep(own, step, false);
    else await this.#dropStep(own, step, false);
    return isIt;
  }
  /** True: taken. False: another device was faster. It throws when it was refused, or goes again later. */
  async #sendStep(own: Uuid, first: OwnStep): Promise<boolean> {
    let step = first;
    for (let tries = 0; tries < CLIENT_PACE.triesInARow; tries += 1) {
      this.#untaken = null;
      try {
        if (step.do === 'let_in') await this.#post.letIn(step.request, step);
        else await this.#post.entry(step.entry, step.expected, step);
      } catch (error) {
        if (!(error instanceof PostError)) throw error;
        // The keys beside the entry are not those of the copy the server has: this device made two for one version,
        // and never heard that the first had arrived. The list has nothing against the step itself.
        const isOfCopy = step.do === 'let_in' && error.said === 'copy_invalid';
        const mayGoAgain = isOfCopy && tries + 1 < CLIENT_PACE.triesInARow;
        if (error.code === 'refused' && !mayGoAgain) await this.#dropStep(own, step, true);
        // With a reason of its own it was the server that said so, before it stored anything.
        if (error.code === 'later' && error.reason !== null) this.#untaken = step;
        if (!mayGoAgain && error.code !== 'no_answer' && error.code !== 'read_first') throw error;
        const found = await this.#lookForStep(own, step);
        if (found !== null) return found;
        if (error.code === 'no_answer') continue;
        if (isOfCopy || error.said === 'copy_moved') {
          // Or another device gave the copy a new key: what goes with this step is of the one before.
          // Or the server went back to a front of before, with somebody who has gone: a key names no later one than
          // it has, so this device writes its own first.
          await (isOfCopy ? this.#with.bringCopy() : this.#with.seeCopy());
          if (step.do === 'passkey') {
            // The same bytes would be refused for ever, and no other change could go before them. Another one for
            // the same number is signed only when the person asks again: this is only the word of the server.
            await this.#dropStep(own, step, true);
            throw new PostError('refused', 'copy_moved', null, error.route);
          }
        }
        // The list is what it was: another change of the own group came first.
        await this.#with.readFirst(own);
        if (step.do === 'let_in') step = await this.#makeAgain(own, step);
        continue;
      }
      await this.#tookStep(own, step, true);
      return true;
    }
    throw new PostError('later');
  }
  /** The same entry, with a change of the own group as it is now. */
  async #makeAgain(own: Uuid, step: OwnStep & { do: 'let_in' }): Promise<OwnStep> {
    try {
      return await this.#kept.move(async (move) => {
        await this.#kept.open(own);
        move.took(await this.#core.chats.dropped(own, this.#with.attemptOf(step.ownChange)));
        const { entry, answer, ownChange, copy } = move.took(
          await this.#core.link.approve(step.request, this.#now()),
        );
        const lists = move.chat(own)?.lists ?? 0;
        const again = { ...step, entry, answer, ownChange, copy, lists };
        move.put('notes', OWN_STEP, '', 0, again);
        return again;
      });
    } catch (error) {
      // The time of the code is over, or the application was closed since: nobody answers it any more.
      if (error instanceof ProtectedError) await this.#dropStep(own, step, true);
      throw error;
    }
  }
  /** `isRefused`: its number is still free, and the core signs nothing else for it unless it is told to. */
  #dropStep(own: Uuid, step: OwnStep, isRefused: boolean): Promise<void> {
    return this.#kept.move(async (move) => {
      if (!(await isStep(move, step))) return;
      move.put('notes', OWN_STEP, '', 0, null);
      const { entry, expected } = step;
      if (isRefused) move.put('notes', REFUSED_STEP, '', 0, { entry, expected });
      if (step.do !== 'let_in') return;
      await this.#kept.open(own);
      move.took(await this.#core.chats.dropped(own, this.#with.attemptOf(step.ownChange)));
    });
  }
  /** The person asks once more after a no. Never by itself: "refused" is only the word of the server. */
  async #giveUpRefused(move: Move): Promise<void> {
    const refused = (await move.get('notes', REFUSED_STEP)) as RefusedStep | null;
    if (refused === null) return;
    move.put('notes', REFUSED_STEP, '', 0, null);
    const list = await this.#core.lists.own(this.#now());
    if (list?.number !== refused.expected) return;
    try {
      move.took(await this.#core.lists.release(refused.entry));
    } catch (error) {
      // One of a version before, of which the core knows nothing.
      if (!(error instanceof ProtectedError) || error.code !== 'list_invalid') throw error;
    }
  }
  /** `isNews`: this device has not read it in its list yet. */
  async #tookStep(own: Uuid, step: OwnStep, isNews: boolean): Promise<void> {
    await this.#kept.move(async (move) => {
      if (!(await isStep(move, step))) return;
      if (isNews) move.took(await this.#core.lists.accepted(step.entry));
      move.put('notes', OWN_STEP, '', 0, null);
      if (step.do === 'remove') this.#with.bringUpToDate(move);
      if (step.do !== 'let_in') return;
      await this.#with.welcome(move, own);
    });
    if (step.do !== 'let_in') return;
    try {
      await this.#with.readFirst(own);
    } catch (error) {
      // The device is in. What it needs is told with the next round.
      if (!(error instanceof PostError)) throw error;
      this.#with.retryLater(error.afterSeconds);
    }
  }
  /** The passkey that is being taken off: the server has not said yes yet. */
  async leavingPasskey(): Promise<Uuid | null> {
    const step = (await this.#kept.get('notes', OWN_STEP)) as OwnStep | null;
    return step?.do === 'remove' ? (step.off ?? null) : null;
  }
  /** Nothing of the list is changed before that hour is over. */
  async notingTheHour<T>(work: () => Promise<T>): Promise<T> {
    try {
      const done = await work();
      this.changesFrom = null;
      return done;
    } catch (error) {
      if (isWaitAfterReturn(error)) {
        this.changesFrom = this.#now() + (error.afterSeconds ?? CLIENT_PACE.namedPauseSeconds);
      }
      throw error;
    }
  }
}
