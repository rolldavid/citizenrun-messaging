import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { fromBase64Url, fromUtf8, toBase64Url, toUtf8 } from './bytes.ts';

describe('text and bytes', () => {
  it('writes and reads UTF-8 as the system does', () => {
    const texts = [
      '',
      'words',
      'Straße',
      '日本',
      '👋🏽 and 𝒳',
      'a\u0000b\u007f\u0080\u07ff\u0800\uffff',
    ];
    for (const text of [...texts, texts.join('|').repeat(500)]) {
      expect(Buffer.from(toUtf8(text)).equals(Buffer.from(text, 'utf8'))).toBe(true);
      expect(fromUtf8(toUtf8(text))).toBe(text);
    }
    expect(fromUtf8(toUtf8('a\ud800b'))).toBe('a\ufffdb');
  });

  it('writes and reads base64url as the system does', () => {
    for (let length = 0; length < 70; length += 1) {
      const bytes = Uint8Array.from({ length }, (_, at) => (at * 89 + length * 7) % 256);
      const text = Buffer.from(bytes).toString('base64url');
      expect(toBase64Url(bytes)).toBe(text);
      expect(fromBase64Url(text)).toEqual(bytes);
    }
    const long = Uint8Array.from({ length: 100_001 }, (_, at) => at % 251);
    expect(fromBase64Url(toBase64Url(long))).toEqual(long);
  });

  it('refuses what is no base64url', () => {
    for (const text of ['a', 'ab=', 'a+b', 'a b_', 'ä___', 'abcde']) {
      expect(fromBase64Url(text)).toBeNull();
    }
  });
});
