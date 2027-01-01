import { PROTECTED_LIMITS, ProtectedError } from '../types.ts';
import type { HeldPasskey, PasskeySecret, PasskeyTouch, UnixSeconds, Uuid } from '../types.ts';
import type { ProtectedCore } from '../types.ts';

// What a device may not do alone, as in its first days on the list, takes the touch of a passkey that is on
// the list. The person touches it first, and then presses again. It stands for one change, and for no longer
// than the core keeps what the passkey gave. It is in memory alone: a page that closes takes it along.

/** `passkey`: which one of the list it is, null for one that is on no list any more. `opens`: the copy. */
export type PasskeyCheck = { passkey: Uuid | null; opens: boolean };
/** What the server has for the passkey it has just seen: `sealed` of its `SealedPasskey`. */
export type Checked = PasskeyCheck & { sealed: Uint8Array | null };

/** What is wrong with the touch, and not with what was asked. */
const OF_THE_TOUCH = ['archive_damaged', 'passkey_cancelled', 'malformed'];

/** The core has what the passkey gave, and nothing of it stays on this side. */
export async function holdSecret(
  recovery: Pick<ProtectedCore['recovery'], 'hold'>,
  secret: PasskeySecret,
  now: UnixSeconds,
): Promise<HeldPasskey> {
  try {
    return (await recovery.hold(secret, now)).held;
  } finally {
    forgetSecret(secret);
  }
}
export function forgetSecret(secret: PasskeySecret): void {
  if (secret.type === 'prf') secret.output.fill(0);
}

export class Touch {
  readonly #recovery: Pick<ProtectedCore['recovery'], 'hold' | 'letGo'>;
  readonly #check: (held: HeldPasskey) => Promise<Checked>;
  readonly #now: () => UnixSeconds;
  #held: { touch: PasskeyTouch; until: UnixSeconds } | null = null;

  constructor(input: {
    recovery: Pick<ProtectedCore['recovery'], 'hold' | 'letGo'>;
    check: (held: HeldPasskey) => Promise<Checked>;
    now: () => UnixSeconds;
  }) {
    this.#recovery = input.recovery;
    this.#check = input.check;
    this.#now = input.now;
  }

  /** The page has just proved it to the server, with this very touch. */
  async take(secret: PasskeySecret): Promise<PasskeyCheck> {
    await this.letGo();
    const until = this.#now() + PROTECTED_LIMITS.passkeyHeldSeconds;
    const held = await holdSecret(this.#recovery, secret, this.#now());
    let isKept = false;
    try {
      const { passkey, opens, sealed } = await this.#check(held);
      if (sealed !== null) {
        this.#held = { touch: { held, passkey: sealed }, until };
        isKept = true;
      }
      return { passkey, opens };
    } finally {
      if (!isKept) await this.#recovery.letGo(held);
    }
  }

  /**
   * Signs with the touch when there is one. Whatever is wrong with that touch, or with what the server gave for
   * it, keeps nobody from what the device may do alone.
   */
  async sign<T>(signed: (touch: PasskeyTouch | null) => Promise<T>): Promise<T> {
    const held = this.#held;
    if (held === null || !this.isHeld()) return signed(null);
    try {
      return await signed(held.touch);
    } catch (error) {
      const isOfTouch = error instanceof ProtectedError && OF_THE_TOUCH.includes(error.code);
      if (!isOfTouch) throw error;
      return signed(null);
    }
  }

  /** Somebody has touched one for the next change. */
  isHeld(): boolean {
    return this.#held !== null && this.#held.until > this.#now();
  }

  /** The change it was for is done, or another one is touched. */
  async letGo(): Promise<void> {
    const held = this.#held;
    this.#held = null;
    if (held !== null) await this.#recovery.letGo(held.touch.held);
  }
}
