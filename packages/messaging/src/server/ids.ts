import { createHash, randomUUID } from 'node:crypto';

// Only the server makes the ids of rooms, so the pages of the app do not carry what they are made with.

/**
 * A new random id for a discussion. Not a version 7 one: the time inside it would tell the second
 * member when somebody first joined.
 */
export function newDiscussionId(): string {
  return randomUUID();
}

/** Names the ids of groups among all ids made from a name. */
const GROUP_IDS = 'b6a3f0f2-6c1e-4d55-9c0a-7f1f3a5f2d10';

/** The version 5 uuid of a name (RFC 9562, section 5.5). */
function uuidOfName(name: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(namespace.replaceAll('-', ''), 'hex')
    .update(name, 'utf8')
    .digest();
  hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x50, 6);
  hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = hash.toString('hex', 0, 16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

/** The id of the group one person makes with one key: a repeated request finds its group again. */
export function groupIdOf(userId: string, createKey: string): string {
  return uuidOfName(`${userId}:${createKey}`.toLowerCase(), GROUP_IDS);
}

/**
 * The smallest version 7 uuid of the millisecond of `at`, which turns "rows since this time" into a
 * range of a primary key. Throws RangeError for an invalid date or a time before 1970.
 */
export function uuidFloor(at: Date): string {
  const ms = at.getTime();
  if (Number.isNaN(ms) || ms < 0) {
    throw new RangeError('uuidFloor needs a valid date from 1970 on');
  }
  const hex = ms.toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
}
