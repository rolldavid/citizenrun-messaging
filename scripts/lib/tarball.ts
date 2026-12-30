import { crc32 } from 'node:zlib';

// The tarball of a release, byte for byte the same on every computer. No clock, no owner and no
// compressor is part of it: compressors differ between versions and processors, so the gzip frame
// holds its data uncompressed.

const BLOCK = 512;
const STORED_MAX = 65_535;
/** The time npm gives every file of a package: 26 October 1985, 08:15 UTC. */
const FILE_TIME = 499_162_500;

function octal(value: number, length: number): string {
  return `${value.toString(8).padStart(length - 1, '0')}\0`;
}

function header(name: string, size: number): Buffer {
  if (!/^[\x21-\x7e]{1,100}$/.test(name)) {
    throw new Error(`a file name in the package must be 1 to 100 plain characters: ${name}`);
  }
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 'latin1');
  block.write(octal(0o644, 8), 100, 'latin1');
  block.write(octal(0, 8), 108, 'latin1');
  block.write(octal(0, 8), 116, 'latin1');
  block.write(octal(size, 12), 124, 'latin1');
  block.write(octal(FILE_TIME, 12), 136, 'latin1');
  block.write('        ', 148, 'latin1');
  block.write('0', 156, 'latin1');
  block.write('ustar\x0000', 257, 'latin1');
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/** A gzip file whose data is stored as it is. */
function gzipStored(data: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])];
  for (let at = 0; at < data.length; at += STORED_MAX) {
    const chunk = data.subarray(at, at + STORED_MAX);
    const frame = Buffer.alloc(5);
    frame.writeUInt8(at + STORED_MAX >= data.length ? 1 : 0, 0);
    frame.writeUInt16LE(chunk.length, 1);
    frame.writeUInt16LE(~chunk.length & 0xffff, 3);
    parts.push(frame, chunk);
  }
  const end = Buffer.alloc(8);
  end.writeUInt32LE(crc32(data), 0);
  end.writeUInt32LE(data.length, 4);
  return Buffer.concat([...parts, end]);
}

/** The tarball of a package from its files, by their paths inside it. Their order does not matter. */
export function tarball(files: ReadonlyMap<string, Buffer>): Buffer {
  const parts: Buffer[] = [];
  const names = [...files.keys()].sort((a, b) => (a < b ? -1 : 1));
  for (const name of names) {
    const content = files.get(name) ?? Buffer.alloc(0);
    parts.push(header(`package/${name}`, content.length), content);
    parts.push(Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK));
  }
  parts.push(Buffer.alloc(2 * BLOCK));
  return gzipStored(Buffer.concat(parts));
}
