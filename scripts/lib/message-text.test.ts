import { describe, expect, it } from 'vitest';
import { textOutside } from './message-text.ts';

const at = (file: string): string => `packages/messaging/src/server/store/${file}`;

describe('what people wrote', () => {
  it.each([
    'sql`select m.body from room_messages m`',
    'sql`update rooms set name = ${x}`',
    'sql`select r.id, r.name from rooms r`',
    'sql`select a.name from chat_attachments a`',
    'sql`select group_name from room_invitations`',
    'sql`select ${sql`m.body`} from room_messages m`',
    'sql`select * from room_messages`',
    'sql`select m.* from room_messages m`',
    'sql`select * from (select * from room_messages limit 1) m`',
    'sql`select m.body from (select * from room_messages limit 1) m`',
    'sql`delete from room_messages returning *`',
    "client.query('select body from room_messages')",
    'db.select().from(roomMessages)',
    'db.update(rooms).set({ name: x })',
    'sql.raw(statement)',
    'const x = roomMessages.body;',
    'const x = row.groupName;',
  ])('is not reached for outside of its file: %s', (code) => {
    expect(textOutside(at('groups.ts'), `const y = 1;\n${code}\n`)[0]).toMatch(/groups\.ts:2 /);
    expect(textOutside(at('text.ts'), code)).toEqual([]);
    expect(textOutside(at('groups.db.test.ts'), code)).toEqual([]);
  });

  it('leaves every other statement alone', () => {
    for (const code of [
      'sql`select m.id, count(*) from room_messages m`',
      'sql`select m.id from (select * from room_messages limit 1) m`',
      'sql`select w.name from unnest(${x}) as w (name)`',
      'await renameGroupRoom(tx, { name: input.name });',
      "import { rooms } from './tables.ts';",
      '// the body of a message in room_messages',
    ]) {
      expect(textOutside(at('groups.ts'), code), code).toEqual([]);
    }
  });
});
