/** Ends a switch that has named every case; a value of another kind is a fault. */
export function assertNever(value: never): never;
export function assertNever(): never {
  throw new Error('Unexpected value');
}
