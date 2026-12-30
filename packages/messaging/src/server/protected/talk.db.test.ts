import { sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { directWrites } from '../store/direct-writes.ts';
import { deviceOf, host, protectedDatabase } from './testing/world.ts';
import { App } from './testing/app.ts';
import { toPerson } from './testing/chats.ts';

// The core of tests on both sides, and the rules of the server between them.

const db = protectedDatabase();
const { acceptConversation } = directWrites(host.store);

describe('two people', () => {
  it('write to each other, the second one after accepting the request', async () => {
    const [ann, ben] = [await App.first(db()), await App.first(db())];
    const of = toPerson(ben.me, 'request');
    const chat = await ann.start(of, [ann.account, ben.account], 'Hello Ben ✓');
    await ben.sync();
    expect(ben.read.get(chat)).toEqual(['Hello Ben ✓']);
    await expect(ben.say(chat, 'too early')).rejects.toMatchObject({ code: 'held' });
    const [queue] = await db().execute<{ id: string }>(
      sql`select conversation_id as id from chat_queues where id = ${chat}::uuid`,
      'objects',
    );
    const accepted = await db().transaction((tx) =>
      acceptConversation(tx, { viewerId: ben.account, conversationId: queue?.id ?? '' }),
    );
    expect(accepted).toEqual({ ok: true });
    await ben.accept(chat);
    await ben.say(chat, 'Hello Ann');
    await ann.say(chat, 'How are you?');
    await Promise.all([ann.sync(), ben.sync()]);
    for (const one of [ann, ben]) {
      expect(one.read.get(chat)?.slice(-2)).toEqual(['Hello Ann', 'How are you?']);
    }
  });

  it('go on when one of them gets another device, and when it goes again', async () => {
    const [ann, ben] = [await App.first(db()), await App.first(db())];
    const chat = await ann.start(toPerson(ben.me), [ann.account, ben.account], 'one');
    await ben.sync();
    const tablet = await ben.link();
    expect((await deviceOf(db(), tablet.me)).id).toBe(tablet.me.core.device.device);
    await ann.say(chat, 'two');
    await tablet.sync();
    expect(tablet.read.get(chat)).toEqual(['two']);
    await tablet.say(chat, 'three');
    await Promise.all([ann.sync(), ben.sync()]);
    expect(ann.read.get(chat)?.at(-1)).toBe('three');
    expect(ben.read.get(chat)).toEqual(['one', 'two', 'three']);
    await tablet.sync();
    await ben.remove(tablet);
    await ben.say(chat, 'not for the tablet');
    await ann.say(chat, 'four');
    await ben.say(chat, 'five');
    await ann.sync();
    expect(ann.read.get(chat)?.slice(-2)).toEqual(['four', 'five']);
    await tablet.sync();
    expect(tablet.read.get(chat)).toEqual(['two', 'three']);
  });
});
