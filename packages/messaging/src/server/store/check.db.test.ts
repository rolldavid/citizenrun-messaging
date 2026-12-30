import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { DatabaseShapeError, databaseProblems, requireDatabase } from './check.ts';
import type { Tx } from './database.ts';
import { testDatabase } from './testing/database.ts';

const db = testDatabase();
const empty = testDatabase({ make: false });

class Undone extends Error {}

/** What is found wrong after `change`, which is undone. */
async function after(change: string): Promise<string[]> {
  let found: string[] = [];
  await db()
    .transaction(async (tx: Tx) => {
      await tx.execute(sql.raw(change));
      found = await databaseProblems(tx);
      throw new Undone();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Undone)) {
        throw error;
      }
    });
  return found;
}

describe('a database', () => {
  it('that has every table as the store relies on them has no problem', async () => {
    expect(await databaseProblems(db())).toEqual([]);
    await requireDatabase(db());
  });

  it('may have more than that: columns with a default, tables, indexes', async () => {
    expect(
      await after(`alter table rooms add column mood text, add column tone text not null default '';
                   alter table users add column handle text not null;
                   alter table uploads add column bytes bigint not null;
                   create index on room_members (joined_at);
                   create table other (id int)`),
    ).toEqual([]);
  });

  it('without a table stops the start, with everything named that is missing', async () => {
    const refused = await requireDatabase(empty()).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(DatabaseShapeError);
    const { problems, message } = refused as DatabaseShapeError;
    expect(problems).toHaveLength(13);
    expect(problems).toContain('room_messages is not there');
    expect(message).toContain('room_seats is not there');
  });

  it.each([
    [
      'alter table room_messages drop column sent_revision cascade',
      ['room_messages.sent_revision is not there'],
    ],
    [
      'alter table room_seats alter column active_count type bigint',
      ['room_seats.active_count is bigint and should be integer'],
    ],
    ['alter table rooms alter column state drop not null', ['rooms.state can be null']],
    [
      'alter table rooms alter column last_position set not null',
      ['rooms.last_position cannot be null'],
    ],
    ['alter table room_members alter column ref drop default', ['room_members.ref has no default']],
    [
      'alter table room_sanctions add column place text not null',
      ['room_sanctions.place must be given a value and is not known here'],
    ],
    ['alter table uploads drop column platform', ['uploads.platform is not there']],
    ['alter table room_messages rename to room_words', ['room_messages is not there']],
  ])('%s', async (change, problems) => {
    expect(await after(change)).toEqual(problems);
  });

  it('without a key that says who was first is refused, though every statement would run', async () => {
    expect(await after('drop index rooms_subject')).toEqual([
      'rooms has no unique key of subject_kind, subject_id in part',
    ]);
    expect(await after('drop index room_messages_send')).toEqual([
      'room_messages has no unique key of room_id, sender_id, send_key',
    ]);
    expect(
      await after(`drop index room_members_owner;
                   create index room_members_owner on room_members (room_id) where role = 'owner'`),
    ).toEqual(['room_members has no unique key of room_id in part']);
    // In whole and not in part it would refuse the second invitation of a person for good.
    expect(
      await after(`drop index room_invitations_pending;
                   create unique index on room_invitations (room_id, invitee_id)`),
    ).toEqual(['room_invitations has no unique key of room_id, invitee_id in part']);
  });
});
