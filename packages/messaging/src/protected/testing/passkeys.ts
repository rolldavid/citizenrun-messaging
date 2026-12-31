import type {
  CopyKeys,
  PasskeySecret,
  PasskeyTouch,
  ProtectedCore,
  RecoverySetup,
  SealedPasskey,
  UnixSeconds,
  Uuid,
} from '../types.ts';

/** What a passkey of a test gives. Another number is another passkey. */
export const passkey = (byte: number): PasskeySecret => ({
  type: 'prf',
  credential: 'YQ',
  output: new Uint8Array(32).fill(byte),
});
export async function hold(core: ProtectedCore, byte: number, now: UnixSeconds): Promise<Uuid> {
  return (await core.recovery.hold(passkey(byte), now)).held;
}
/** A passkey is touched and goes onto the list. */
export async function addPasskey(
  core: ProtectedCore,
  byte: number,
  now: UnixSeconds,
  by?: PasskeyTouch,
): Promise<RecoverySetup> {
  return core.recovery.create(await hold(core, byte, now), now, by);
}
/** The passkey is touched beside the device, for what the device may not do alone. */
export async function touch(
  core: ProtectedCore,
  byte: number,
  { sealed }: SealedPasskey,
  now: UnixSeconds,
): Promise<PasskeyTouch> {
  return { held: await hold(core, byte, now), passkey: sealed };
}
/** The key of the copy that was sealed for one of the list. */
export function keyFor(copy: CopyKeys | null, to: Uuid): Uint8Array {
  const found = copy?.keys.find((one) => one.to === to);
  if (found === undefined) throw new Error('no key was made for it');
  return found.sealed;
}
/** The server gives back what it was sent, and the passkey opens it or not. */
export async function checkPasskey(
  core: ProtectedCore,
  byte: number,
  { passkey: { device, sealed }, copy }: RecoverySetup,
  now: UnixSeconds,
) {
  const given = { passkey: sealed, copy: keyFor(copy, device) };
  return core.recovery.check(await hold(core, byte, now), given, now);
}
