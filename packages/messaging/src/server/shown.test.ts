import { describe, expect, it } from 'vitest';
import type { StoredRoomMessage } from './room-message.ts';
import { changesInLog, newestInRoom, roomEyes, shownMessage, visibleToEyes } from './shown.ts';

const ME = 'reader';
const OTHER = 'author';

/** A message that was sent at once, at the place and the revision of its number. */
function message(n: number, change: Partial<StoredRoomMessage> = {}): StoredRoomMessage {
  return {
    id: `m${n}`,
    position: n,
    revision: n,
    sentRevision: n,
    senderId: OTHER,
    authorActive: true,
    sendKey: `key${n}`,
    body: `text ${n}`,
    replyToId: null,
    sharedType: null,
    sharedId: null,
    status: 'sent',
    removed: false,
    at: '2027-03-01T12:00:00.000Z',
    ...change,
  };
}

const eyes = (floor = 0, blocked: string[] = []) =>
  roomEyes(ME, floor, new Map([[ME, new Set(blocked)]]));
const ids = (found: { rows: readonly { id: string }[] } | null) => found?.rows.map(({ id }) => id);

describe('what one reader sees of a message', () => {
  it('a sent one above their floor, of an author who is there and not blocked', () => {
    expect(visibleToEyes(message(5), eyes())).toBe(true);
    expect(visibleToEyes(message(5), eyes(5))).toBe(false);
    expect(visibleToEyes(message(5), eyes(4))).toBe(true);
    expect(visibleToEyes(message(5), eyes(0, [OTHER]))).toBe(false);
    expect(visibleToEyes(message(5, { authorActive: false }), eyes())).toBe(false);
    expect(visibleToEyes(message(5, { senderId: null }), eyes(0, [OTHER]))).toBe(true);
    for (const status of ['processing', 'held', 'blocked'] as const) {
      expect(visibleToEyes(message(5, { status }), eyes()), status).toBe(false);
    }
    expect(visibleToEyes(message(5, { position: null }), eyes())).toBe(false);
  });

  it('the key it was sent with is told to its author only', () => {
    expect(shownMessage(message(5), ME)).toMatchObject({ own: false, sendKey: null });
    expect(shownMessage(message(5), OTHER)).toMatchObject({ own: true, sendKey: 'key5' });
  });

  it('a removed one names nobody, and what is stored beside it is not passed on', () => {
    const shown = shownMessage(message(5, { removed: true, body: null }), ME);
    expect(shown).toMatchObject({ removed: true, senderId: null, body: null });
    expect(shown).not.toHaveProperty('authorActive');
    expect(shown).not.toHaveProperty('sentRevision');
  });
});

describe('the changes since a revision', () => {
  const log = (rows: StoredRoomMessage[], cut = false) => ({ rows, upTo: 50, cut });

  it('are what the reader may see, up to where the room stands', () => {
    const found = changesInLog(log([message(1), message(2), message(3)]), eyes(), 1, 10);
    expect(ids(found)).toEqual(['m2', 'm3']);
    expect(found).toMatchObject({ gone: [], upTo: 50, more: false });
  });

  it('a message that was taken back is gone for who saw it, and unknown to who did not', () => {
    const held = message(3, { status: 'held', revision: 9 });
    expect(changesInLog(log([held]), eyes(), 5, 10)).toMatchObject({ rows: [], gone: ['m3'] });
    // It was sent at 3: who last asked at 2 never saw it.
    expect(changesInLog(log([held]), eyes(), 2, 10)).toMatchObject({ rows: [], gone: [] });
    expect(changesInLog(log([held]), eyes(3), 5, 10).gone).toEqual([]);
    expect(changesInLog(log([held]), eyes(0, [OTHER]), 5, 10).gone).toEqual([]);
    const never = message(3, { status: 'held', revision: 9, sentRevision: null });
    expect(changesInLog(log([never]), eyes(), 5, 10).gone).toEqual([]);
  });

  it('the author goes on seeing their own held and refused messages', () => {
    const own = { senderId: ME };
    const held = message(3, { ...own, status: 'held' });
    const refused = message(4, { ...own, status: 'blocked', position: null });
    const removed = message(5, { ...own, status: 'blocked', position: null, removed: true });
    expect(ids(changesInLog(log([held, refused, removed]), eyes(), 0, 10))).toEqual(['m3', 'm4']);
    // Nobody else hears that there was one.
    const other = roomEyes('somebody', 0, new Map());
    expect(changesInLog(log([held, refused, removed]), other, 0, 10)).toMatchObject({
      rows: [],
      gone: [],
    });
  });

  it('a part is claimed only as far as it was read', () => {
    const rows = [message(1), message(2), message(3)];
    expect(changesInLog(log(rows), eyes(), 0, 2)).toMatchObject({ upTo: 2, more: true });
    expect(changesInLog(log(rows, true), eyes(), 0, 10)).toMatchObject({ upTo: 3, more: true });
    expect(changesInLog(log([], true), eyes(), 7, 10)).toMatchObject({ upTo: 7, more: true });
    // Rows the reader does not see count as read all the same.
    expect(changesInLog(log(rows), eyes(0, [OTHER]), 0, 2)).toMatchObject({
      rows: [],
      upTo: 2,
      more: true,
    });
  });
});

describe('the newest page', () => {
  const newest = [message(6), message(5), message(4), message(3)];

  it('goes by rising place and says whether there is more before it', () => {
    const page = newestInRoom({ rows: newest, cut: false }, eyes(), 2);
    expect(ids(page)).toEqual(['m5', 'm6']);
    expect(page?.hasBefore).toBe(true);
    expect(newestInRoom({ rows: newest, cut: false }, eyes(), 4)?.hasBefore).toBe(false);
  });

  it('is read for the reader alone when too few of the newest are for them', () => {
    const mixed = [message(6), message(5, { senderId: 'blocked' }), message(4), message(3)];
    const mine = eyes(0, ['blocked']);
    expect(newestInRoom({ rows: mixed, cut: true }, mine, 3)).toBeNull();
    // Nothing older is left for them: either all was read, or their floor is reached.
    expect(ids(newestInRoom({ rows: mixed, cut: false }, mine, 3))).toEqual(['m3', 'm4', 'm6']);
    expect(ids(newestInRoom({ rows: mixed, cut: true }, eyes(2, ['blocked']), 3))).toEqual([
      'm3',
      'm4',
      'm6',
    ]);
  });
});
