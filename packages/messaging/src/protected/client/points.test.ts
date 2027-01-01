import { afterEach, describe, expect, it } from 'vitest';
import { World, say } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';

// How far each of two people has read, and "Delete conversation".

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function asked(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'first');
  await ben.engine.sync();
  return { ann, ben, chat };
}
async function pair() {
  const all = await asked();
  await all.ben.engine.accept(all.chat);
  await world.pass(60);
  return all;
}
const listOf = (who: Device) => chatsOf(who.engine).list(null);
/** Own texts, each with whether the other one has read it. */
async function readOf(who: Device, chat: Uuid): Promise<string[]> {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  return (thread?.lines ?? []).flatMap((line) =>
    line.type === 'text' && line.isOwn && line.content?.t === 'text'
      ? [`${line.content.body ?? ''}${line.isSeen ? ' read' : ''}`]
      : [],
  );
}
async function readAll(who: Device, chat: Uuid): Promise<void> {
  await who.engine.markRead(chat, { chat: chat, order: who.chat(chat).last?.place ?? 0 });
  await world.settled();
}
const readRoute = 'POST /chat-queues/{id}/read';

describe('how far the other one has read', () => {
  it('is shown at once, and told once', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'second');
    expect(await readOf(ann, chat)).toEqual(['first', 'second']);
    world.office.asked();
    await readAll(ben, chat);
    await readAll(ben, chat);
    expect(world.office.asked(ben.account).filter((route) => route === readRoute)).toHaveLength(1);
    expect(await readOf(ann, chat)).toEqual(['first read', 'second read']);
    await ann.write(chat, 'third');
    expect(await readOf(ann, chat)).toEqual(['first read', 'second read', 'third']);
    expect(await readOf(ben, chat)).toEqual([]);
  });

  it('goes only as far as was seen', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'second');
    const place = ben.chat(chat).last?.place ?? 0;
    await ann.write(chat, 'third');
    await ben.engine.markRead(chat, { chat: chat, order: place });
    await world.settled();
    expect(await readOf(ann, chat)).toEqual(['first read', 'second read', 'third']);
    expect(ben.chat(chat).unread).toBe(1);
  });

  it('is told by an answer as well', async () => {
    const { ann, ben, chat } = await pair();
    await ben.write(chat, 'an answer');
    await world.pass(30);
    expect(await readOf(ann, chat)).toEqual(['first read']);
  });

  it.each(['without a connection', 'without a hint of what is new'])(
    'does not go up to texts that came while an answer was on its way: %s',
    async (how) => {
      const { ann, ben, chat } = await pair();
      const isOff = how === 'without a connection';
      world.office.hasFrames = false;
      if (isOff) world.office.fault = (_, device) => (device === ben.id ? 'lost' : null);
      if (isOff) await ben.write(chat, 'an answer');
      await ann.write(chat, 'second');
      await ann.write(chat, 'third');
      if (!isOff) await ben.write(chat, 'an answer');
      await world.pass(60);
      world.office.fault = () => null;
      await ben.engine.look();
      await world.pass(600);
      await ann.engine.look();
      await world.settled();
      expect(await ben.reads(chat)).toEqual([
        'other: first',
        'other: second',
        'other: third',
        'me: an answer',
      ]);
      expect(ben.chat(chat).unread).toBe(2);
      expect(await readOf(ann, chat)).toEqual(['first read', 'second', 'third']);
      // Once they were on the screen, nothing is left, and she hears of it.
      await readAll(ben, chat);
      expect(ben.chat(chat).unread).toBe(0);
      await ann.engine.look();
      await world.settled();
      expect(await readOf(ann, chat)).toEqual(['first read', 'second read', 'third read']);
    },
  );

  it('is told of a request after it was accepted, and not before', async () => {
    const { ann, ben, chat } = await asked();
    const unread = async () => (await listOf(ben)).map((one) => one.unread);
    expect(await unread()).toEqual([1]);
    world.office.asked();
    await readAll(ben, chat);
    // Here it is read, also after the application was closed. The other one hears nothing of it.
    expect(await unread()).toEqual([0]);
    await ben.restart();
    expect(await unread()).toEqual([0]);
    await world.pass(600);
    expect(world.office.asked(ben.account)).not.toContain(readRoute);
    expect(await readOf(ann, chat)).toEqual(['first']);
    await ben.engine.accept(chat);
    await world.pass(60);
    expect(await readOf(ann, chat)).toEqual(['first read']);
    expect(world.office.asked(ben.account).filter((route) => route === readRoute)).toHaveLength(1);
  });

  it('is not told to somebody who is blocked', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'second');
    await ben.engine.block(ann.account, true);
    await readAll(ben, chat);
    await world.pass(600);
    expect(await readOf(ann, chat)).toEqual(['first', 'second']);
  });

  it('is told later when there is no connection, and found without a frame', async () => {
    const { ann, ben, chat } = await pair();
    world.office.hasFrames = false;
    world.office.fault = () => 'lost';
    await readAll(ben, chat);
    world.office.fault = () => null;
    await world.pass(600);
    await ann.engine.sync();
    expect(await readOf(ann, chat)).toEqual(['first read']);
  });

  it('on another device of the same person counts here as well', async () => {
    const { ann, ben, chat } = await pair();
    const second = await ann.write(chat, 'second');
    const later = await ann.write(chat, 'third');
    expect(ben.chat(chat).unread).toBe(3);
    await ben.engine.heardRead(chat, second, true);
    expect(ben.chat(chat).unread).toBe(1);
    await ben.engine.heardRead(chat, later, true);
    expect(ben.chat(chat).unread).toBe(0);
    world.office.asked();
    await readAll(ben, chat);
    expect(world.office.asked(ben.account)).toEqual([]);
  });
});

describe('"Delete conversation"', () => {
  it('takes it away here, leaves it to the other one, and a new text comes alone', async () => {
    const { ann, ben, chat } = await pair();
    await ben.write(chat, 'an answer');
    await world.pass(30);
    await ann.engine.deleteChat(chat);
    await world.settled();
    expect(await ann.lines(chat)).toEqual([]);
    expect(await listOf(ann)).toEqual([]);
    await ann.restart();
    await world.pass(600);
    expect(await listOf(ann)).toEqual([]);
    expect(await ben.reads(chat)).toEqual(['other: first', 'me: an answer']);

    await ben.write(chat, 'are you there');
    await world.pass(30);
    expect(await ann.reads(chat)).toEqual(['other: are you there']);
    expect(await listOf(ann)).toMatchObject([{ unread: 1, last: { content: { t: 'text' } } }]);
    await ann.write(chat, 'yes');
    await world.pass(30);
    expect(await ben.reads(chat)).toEqual([
      'other: first',
      'me: an answer',
      'me: are you there',
      'other: yes',
    ]);
  });

  it('is found again by its person, empty, and written to', async () => {
    const { ann, ben, chat } = await pair();
    await ann.engine.deleteChat(chat);
    expect(await ann.engine.begin(ben.account)).toBe(chat);
    await ann.write(chat, 'hello again');
    expect(await ann.reads(chat)).toEqual(['me: hello again']);
    expect(await listOf(ann)).toHaveLength(1);
    await world.pass(30);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: hello again']);
  });

  it('takes what waits to be sent with it', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    // The first of them was sealed and posted, the others were not.
    for (const word of ['one', 'two', 'three']) await ann.write(chat, word);
    await ann.engine.deleteChat(chat);
    await world.settled();
    expect(await ann.lines(chat)).toEqual([]);
    expect(await listOf(ann)).toEqual([]);
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    expect(await ben.reads(chat)).toEqual(['other: first']);
    await ann.write(chat, 'four');
    await world.pass(30);
    // Nobody misses the one whose number was used.
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: four']);
  });

  it('does not bring back a text that had arrived without an answer', async () => {
    const { ann, ben, chat } = await pair();
    world.office.hasFrames = false;
    world.office.fault = (route) => (route.endsWith('/texts') ? 'unanswered' : null);
    await ann.write(chat, 'it arrived');
    world.office.fault = () => 'lost';
    await ann.engine.deleteChat(chat);
    world.office.fault = () => null;
    world.office.hasFrames = true;
    await world.pass(600);
    expect(await ann.lines(chat)).toEqual([]);
    expect(await listOf(ann)).toEqual([]);
    expect(await ann.engine.kept.outgoing(chat)).toEqual([]);
    await ben.engine.sync();
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: it arrived']);
  });

  it('takes nothing back that was taken away for both', async () => {
    const { ann, ben, chat } = await pair();
    const wrong = await ann.write(chat, 'wrong');
    await world.pass(30);
    world.office.fault = () => 'lost';
    await ann.engine.remove(chat, wrong);
    await ann.engine.deleteChat(chat);
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: (removed)']);
    expect(await listOf(ann)).toEqual([]);
  });

  it('of a chat nobody has heard of leaves nothing to send', async () => {
    const ann = await world.device('ann');
    const chat = await ann.engine.begin(world.account('ben'));
    await ann.write(chat, 'waits for ben');
    await ann.engine.deleteChat(chat);
    await world.settled();
    expect(await listOf(ann)).toEqual([]);
    const ben = await world.device('ben');
    await world.pass(3_600);
    await ben.engine.sync();
    expect(await listOf(ben)).toEqual([]);
  });

  it('is told later when there is no connection', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    await ann.engine.deleteChat(chat);
    await world.settled();
    expect(await listOf(ann)).toEqual([]);
    world.office.fault = () => null;
    world.office.asked();
    await world.pass(600);
    expect(world.office.asked(ann.account)).toContain('POST /chat-queues/{id}/cleared');
    await ben.write(chat, 'hello');
    await world.pass(30);
    expect(await ann.reads(chat)).toEqual(['other: hello']);
  });

  it('is refused for what is no chat of two', async () => {
    const { ann } = await pair();
    const own = [...ann.engine.kept.chats.values()].find(({ kind }) => kind === 'own');
    await expect(ann.engine.deleteChat(own?.chat ?? '')).rejects.toMatchObject({
      code: 'not_of_two_people',
    });
  });
});

describe('a discarded text', () => {
  it('stays discarded while its chat waits for the server', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = () => 'lost';
    await ann.write(chat, 'one');
    const message = world.newMessage();
    await ann.engine.send({ chat, message, content: say('not this one') });
    expect(await ann.engine.discard(message)).toBe(true);
    world.office.fault = () => null;
    await world.pass(600);
    expect(await ben.reads(chat)).toEqual(['other: first', 'other: one']);
  });
});
