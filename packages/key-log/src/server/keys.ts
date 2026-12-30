import { Buffer } from 'node:buffer';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { u16, u8 } from './bytes.ts';
import { LogError } from './error.ts';
import type { LogState } from './names.ts';
import { stateContent } from './names.ts';

// Everything here is a call of Node's own cryptography: ML-DSA-44 (FIPS 204), HMAC and HKDF
// (RFC 2104, RFC 5869) and AES-256-GCM (SP 800-38D). The names are hidden by `akd` in the module.

const NONCE = 12;
const TAG = 16;

/** The secret that hides the names. One for the whole life of a log: another one is another log. */
export class NameSecret {
  readonly bytes: Buffer;
  readonly #rows: Buffer;
  readonly #journal: Buffer;

  /** 32 bytes as base64. */
  constructor(secret: string) {
    this.bytes = Buffer.from(secret, 'base64');
    if (this.bytes.length !== 32) {
      throw new LogError('malformed');
    }
    const key = (use: string): Buffer =>
      Buffer.from(hkdfSync('sha384', this.bytes, '', `ProtectedChat v1 log ${use}`, 32));
    this.#rows = key('rows');
    this.#journal = key('journal');
  }

  /** How a name stands in the database: whoever reads its rows alone finds no handle in them. */
  row(name: Uint8Array): Buffer {
    return createHmac('sha256', this.#rows).update(name).digest();
  }

  seal(content: Uint8Array, about: Uint8Array): Buffer {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv('aes-256-gcm', this.#journal, nonce).setAAD(about);
    return Buffer.concat([nonce, cipher.update(content), cipher.final(), cipher.getAuthTag()]);
  }

  open(sealed: Uint8Array, about: Uint8Array): Buffer {
    const bytes = Buffer.from(sealed);
    if (bytes.length < NONCE + TAG) {
      throw new LogError('damaged');
    }
    const opened = createDecipheriv('aes-256-gcm', this.#journal, bytes.subarray(0, NONCE))
      .setAAD(about)
      .setAuthTag(bytes.subarray(-TAG));
    try {
      return Buffer.concat([opened.update(bytes.subarray(NONCE, -TAG)), opened.final()]);
    } catch {
      throw new LogError('damaged');
    }
  }
}

const LABEL = Buffer.from('MLS 1.0 ProtectedChat v1 log state', 'latin1');

/** What `SignWithLabel` of RFC 9420, 5.1.2 signs: both parts are vectors with a short length. */
function labelled(content: Buffer): Buffer {
  const vector = (bytes: Buffer): Buffer =>
    Buffer.concat([bytes.length < 64 ? u8(bytes.length) : u16(bytes.length | 0x4000), bytes]);
  return Buffer.concat([vector(LABEL), vector(content)]);
}

const SCHEME = 'ml-dsa-44';
const SEED = 32;
const PUBLIC_KEY = 1312;

/** A public key of ML-DSA-44: its 1,312 bytes as base64. */
export type StateKey = string;

const importKey = (key: StateKey): KeyObject => {
  const bytes = Buffer.from(key, 'base64');
  if (bytes.length !== PUBLIC_KEY) {
    throw new LogError('malformed');
  }
  return createPublicKey({ key: bytes, format: 'raw-public', asymmetricKeyType: SCHEME });
};

/** SHA-384 of the public key: which key signed. */
export const keyName = (key: Uint8Array): Buffer => createHash('sha384').update(key).digest();

/** Signs states. Only the process that makes epochs holds it. */
export class StateSigner {
  readonly #key: KeyObject;
  readonly name: Buffer;
  readonly publicKey: StateKey;

  /** The seed of the private key, 32 bytes as base64. */
  constructor(secret: string) {
    const seed = Buffer.from(secret, 'base64');
    if (seed.length !== SEED) {
      throw new LogError('malformed');
    }
    this.#key = createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: SCHEME });
    const bytes = createPublicKey(this.#key).export({ format: 'raw-public' });
    this.name = keyName(bytes);
    this.publicKey = bytes.toString('base64');
  }

  sign(vrf: Uint8Array, state: LogState, time: number): Buffer {
    return sign(null, labelled(stateContent(vrf, state, time)), this.#key);
  }
}

export type SignedState = {
  state: LogState;
  /** When the server said last that this was the newest state. Seconds since 1970. */
  time: number;
  /** SHA-384 of the public key, hexadecimal. */
  signer: string;
  signature: Uint8Array;
};

/** Whether one of these keys signed the state. */
export function isSigned(signed: SignedState, vrf: Uint8Array, keys: readonly StateKey[]): boolean {
  const content = labelled(stateContent(vrf, signed.state, signed.time));
  return keys
    .filter((key) => keyName(Buffer.from(key, 'base64')).toString('hex') === signed.signer)
    .some((key) => verify(null, content, importKey(key), signed.signature));
}

/** New secrets. They belong in the store of secrets of the host and nowhere else. */
export function newSecrets(): { names: string; signer: string } {
  const { privateKey } = generateKeyPairSync(SCHEME);
  return {
    names: randomBytes(32).toString('base64'),
    signer: privateKey.export({ format: 'raw-seed' }).toString('base64'),
  };
}
