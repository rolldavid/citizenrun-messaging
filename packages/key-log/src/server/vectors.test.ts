import { Buffer } from 'node:buffer';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { env } from 'node:process';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { LogError } from './error.ts';
import { isSigned } from './keys.ts';
import { KeyLogModule } from './module.ts';
import { vectors } from './testing/vectors.ts';
import { WASM, WASM_SHA256 } from './wasm.ts';

const FILE = join(import.meta.dirname, '../../rust/check/tests/vectors.txt');

describe('the module', () => {
  it('is the one its checksum names', () => {
    const wasm = gunzipSync(Buffer.from(WASM, 'base64'));
    expect(createHash('sha256').update(wasm).digest('hex')).toBe(WASM_SHA256);
  });

  it('writes the same log out of the same entries, today and later', async () => {
    const { made, signer, vrf, state, time } = await vectors();
    // A signature is another one each time it is made: the one in the file is checked.
    const mark = 'signature ';
    if (env['WRITE_VECTORS'] === '1') {
      writeFileSync(FILE, `${made}${mark}${signer.sign(vrf, state, time).toString('hex')}\n`);
    }
    const [held, signature = ''] = readFileSync(FILE, 'utf8').split(mark);
    expect(made).toBe(held);
    const signed = {
      ...{ state, time, signer: signer.name.toString('hex') },
      signature: Buffer.from(signature.trim(), 'hex'),
    };
    expect(isSigned(signed, vrf, [signer.publicKey])).toBe(true);
    expect(isSigned({ ...signed, time: time + 1 }, vrf, [signer.publicKey])).toBe(false);
  });

  it('ends a job with rubbish as its input and goes on with the next', async () => {
    const module = new KeyLogModule();
    for (const input of [Buffer.alloc(0), Buffer.of(9), Buffer.of(2, 1, 2), Buffer.alloc(500, 5)]) {
      await expect(module.run(input)).rejects.toBeInstanceOf(LogError);
    }
    expect(await module.run(Buffer.concat([Buffer.of(4), Buffer.alloc(32, 7)]))).toHaveLength(32);
  });
});
