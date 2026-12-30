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
    'sql`select * from unnest(${ids(x)}) w (id) join room_messages m on m.id = w.id`',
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
    expect(textOutside(at('copies.ts'), code)).toEqual([]);
    expect(textOutside(at('text-end.ts'), code)).toHaveLength(1);
    expect(textOutside(at('groups.db.test.ts'), code)).toEqual([]);
  });

  it('may be taken away where it ends, and is not read there', () => {
    for (const code of [
      'sql`update room_messages m set body = null where m.id = ${x}`',
      'sql`update conversations set last_message_id = null, last_preview = null`',
      'sql`select m.id from messages m where m.body is not null or m.body is null`',
    ]) {
      expect(textOutside(at('text-end.ts'), code), code).toEqual([]);
      expect(textOutside(at('direct-text-end.ts'), code), code).toEqual([]);
      expect(textOutside(at('groups.ts'), code), code).toHaveLength(1);
    }
    for (const code of [
      'sql`update room_messages set body = ${x}`',
      'sql`select left(m.body, 5) from messages m where m.body is not null`',
    ]) {
      expect(textOutside(at('direct-text-end.ts'), code), code).toHaveLength(1);
    }
  });

  it('leaves every other statement alone', () => {
    for (const code of [
      'sql`select m.id, count(*) from room_messages m`',
      'sql`select m.id from (select * from room_messages limit 1) m`',
      'sql`select w.name from unnest(${x}) as w (name)`',
      'sql`select * from unnest(${x}, ${y})`',
      'await renameGroupRoom(tx, { name: input.name });',
      "import { rooms } from './tables.ts';",
      '// the body of a message in room_messages',
    ]) {
      expect(textOutside(at('groups.ts'), code), code).toEqual([]);
    }
  });
});
