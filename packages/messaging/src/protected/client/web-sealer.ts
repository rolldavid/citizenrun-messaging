import { toUtf8 } from './bytes.ts';
import type { Sealer } from './store-sealed.ts';

/** The part of a browser's `crypto` that is used here. */
export interface WebCrypto {
  getRandomValues(bytes: Uint8Array<ArrayBuffer>): unknown;
  readonly subtle: {
    generateKey(
      name: { name: 'AES-GCM'; length: 256 },
      canBeTakenOut: false,
      uses: AesUse[],
    ): Promise<unknown>;
    importKey(
      format: 'raw',
      bytes: Uint8Array<ArrayBuffer>,
      name: { name: 'AES-GCM' },
      canBeTakenOut: false,
      uses: AesUse[],
    ): Promise<unknown>;
    encrypt(how: AesInput, key: never, bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
    decrypt(how: AesInput, key: never, bytes: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer>;
  };
}
type AesUse = 'encrypt' | 'decrypt';
type AesInput = {
  name: 'AES-GCM';
  iv: Uint8Array<ArrayBuffer>;
  additionalData: Uint8Array<ArrayBuffer>;
};
/** Of the browser: it says what is done with it, and never what it is. */
export type WebKey = { readonly isWebKey: never };

const IV_BYTES = 12;

/** A key no script can read, though a script of this very site can use it. */
export async function makeWebKey(crypto: WebCrypto): Promise<WebKey> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
  return key as WebKey;
}

/** One that is kept elsewhere as bytes. The browser does not give it out again. */
export async function readWebKey(crypto: WebCrypto, bytes: Uint8Array): Promise<WebKey> {
  const uses: AesUse[] = ['encrypt', 'decrypt'];
  const raw = Uint8Array.from(bytes);
  return (await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, uses)) as WebKey;
}

/** AES-GCM of the browser. Each row starts with the random value it was sealed with. */
export function webSealer(crypto: WebCrypto, key: WebKey): Sealer {
  const how = (iv: Uint8Array<ArrayBuffer>, name: string): AesInput => ({
    name: 'AES-GCM',
    iv,
    additionalData: Uint8Array.from(toUtf8(name)),
  });
  return {
    seal: (rows) =>
      Promise.all(
        rows.map(async ({ name, bytes }) => {
          const iv = new Uint8Array(IV_BYTES);
          crypto.getRandomValues(iv);
          const plain = Uint8Array.from(bytes);
          const sealed = await crypto.subtle.encrypt(how(iv, name), key as never, plain);
          const row = new Uint8Array(IV_BYTES + sealed.byteLength);
          row.set(iv);
          row.set(new Uint8Array(sealed), IV_BYTES);
          return row;
        }),
      ),
    open: (rows) =>
      Promise.all(
        rows.map(async ({ name, bytes }) => {
          const iv = Uint8Array.from(bytes.subarray(0, IV_BYTES));
          const sealed = Uint8Array.from(bytes.subarray(IV_BYTES));
          return new Uint8Array(await crypto.subtle.decrypt(how(iv, name), key as never, sealed));
        }),
      ),
  };
}
