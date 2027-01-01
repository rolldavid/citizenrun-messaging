import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Uuid } from '../types.ts';
import { kit } from '../testing/kit.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';

// "Sent" is a promise: whoever it was written to can open it. When the keys of that person turn out to be
// others, or a chat begins anew before they have answered, nobody can say so any more.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});
const rounds = async (...all: Device[]): Promise<void> => {
  for (const one of all) {
    await one.engine.sync();
    await world.settled();
  }
};
/** The own texts of a chat: those that stand as sent, and those that may not have been read. */
async function ownOf(who: Device, chat: Uuid): Promise<{ sent: string[]; doubtful: string[] }> {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  const own = (thread?.lines ?? []).flatMap((line) =>
    line.type === 'text' && line.isOwn && line.content?.t === 'text' ? [line] : [],
  );
  const bodies = (isDoubtful: boolean): string[] =>
    own
      .filter((line) => line.mayBeUnread === isDoubtful)
      .map((line) => (line.content?.t === 'text' ? (line.content.body ?? '') : ''));
  return { sent: bodies(false), doubtful: bodies(true) };
}
const messageOf = async (who: Device, chat: Uuid, body: string): Promise<Uuid> => {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  const line = thread?.lines.find(
    (one) => one.type === 'text' && one.content?.t === 'text' && one.content.body === body,
  );
  if (line?.type !== 'text') throw new Error('no such text');
  return line.message;
};

async function two() {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await rounds(ben);
  await ben.engine.accept(chat);
  await ben.write(chat, 'two');
  await rounds(ann);
  let version = 9_000;
  const say = (entries: readonly string[]): void => {
    version += 1;
    world.office.people.set(ben.account, { entries: [...entries], version });
    for (const one of world.office.chats.values()) {
      if (one.people.has(ben.account)) one.people.set(ben.account, version);
    }
  };
  const { entries: truth = [] } = world.office.people.get(ben.account) ?? {};
  const input = { account: ben.account, deviceClass: 'web', keep: 'session' } as const;
  const stranger = await kit().cores(900)({ ...input, records: [], log: null });
  await stranger.begin(world.office.now);
  const { entry } = await stranger.lists.first(world.office.now);
  await stranger.lists.accepted(entry);
  const first = Buffer.from(entry).toString('base64url');
  const { packages } = await stranger.packages.make(0, true, world.office.now);
  const [given] = packages;
  if (given === undefined) throw new Error('no keys');
  // The false person has keys: what is written meanwhile is for them, and the server takes it.
  const name = (): void => {
    const keys = Buffer.from(given.package).toString('base64url');
    world.office.packages.set(stranger.device.device, [{ package: keys, lastResort: true }]);
    say([first]);
  };
  return { ann, ben, chat, say, truth: [...truth], false1: first, name };
}

describe('a text that may not have been read', () => {
  it('is one written while the server named a false person, and goes again when asked', async () => {
    const { ann, ben, chat, say, truth, name } = await two();
    name();
    await ann.write(chat, 'three');
    await world.pass(60);
    expect((await ownOf(ann, chat)).sent).toContain('three');
    say(truth);
    await ann.restart();
    await rounds(ann);
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(ann, ben, ann, ben);
    expect(await ben.reads(chat)).not.toContain('other: three');
    expect((await ownOf(ann, chat)).doubtful).toContain('three');
    await chatsOf(ann.engine).sendAgain({ message: await messageOf(ann, chat, 'three') });
    await world.pass(600);
    await rounds(ben, ann);
    expect(await ben.reads(chat)).toContain('other: three');
    const { sent, doubtful } = await ownOf(ann, chat);
    expect(sent.filter((body) => body === 'three')).toHaveLength(1);
    expect(doubtful).not.toContain('three');
  });

  it('is none that waited while the false person had no keys: the true one reads it', async () => {
    const { ann, ben, chat, say, truth, false1 } = await two();
    say([false1]);
    await ann.write(chat, 'three');
    await world.pass(60);
    say(truth);
    await ann.restart();
    await rounds(ann);
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(ann, ben, ann, ben);
    const his = (await ben.reads(chat)).filter((line) => line.startsWith('other: '));
    expect(his).toEqual(['other: one', 'other: three', 'other: four']);
    expect((await ownOf(ann, chat)).doubtful).toEqual([]);
  });

  it('is none that was answered before the person began anew', async () => {
    const { ann, ben, chat } = await two();
    await ann.write(chat, 'three');
    await rounds(ben);
    const web = await world.device('ben', 'Browser');
    await chatsOf(web.engine).startFresh(null);
    await world.pass(60);
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(web, ann);
    expect(await web.reads(chat).catch(() => web.reads(web.engine.kept.chatOf(chat)))).toContain(
      'other: four',
    );
    const { sent, doubtful } = await ownOf(ann, chat);
    expect(sent).toEqual(['one', 'four']);
    expect(doubtful).toEqual(['three']);
  });

  it('is one the server had left out when it ended the chat', async () => {
    const { ann, ben, chat } = await two();
    world.office.hasFrames = false;
    await ann.write(chat, 'three');
    world.office.chats.delete(chat);
    await rounds(ben, ann);
    await ben.write(chat, 'hello?');
    await world.pass(600);
    await rounds(ann, ben);
    // It went once more by itself.
    expect((await ownOf(ann, chat)).doubtful).toEqual([]);
    expect((await ben.reads(chat)).filter((line) => line === 'other: three')).toHaveLength(1);
  });
  it('is one of another day the server had left out when it ended the chat', async () => {
    const { ann, ben, chat } = await two();
    world.office.hasFrames = false;
    await ann.write(chat, 'three');
    world.office.now += 21 * 3_600;
    world.office.chats.delete(chat);
    await rounds(ben, ann);
    await ben.write(chat, 'hello?');
    await world.pass(600);
    await rounds(ann, ben);
    expect((await ownOf(ann, chat)).doubtful).toEqual(['three']);
  });

  it('is none in a chat where nothing went wrong', async () => {
    const { ann, ben, chat } = await two();
    for (const body of ['three', 'four']) await ann.write(chat, body);
    await rounds(ben);
    await ben.write(chat, 'five');
    await world.pass(15 * 86_400);
    await ann.write(chat, 'six');
    await rounds(ben, ann);
    expect(await ownOf(ann, chat)).toEqual({ sent: ['one', 'three', 'four', 'six'], doubtful: [] });
    expect((await ownOf(ben, chat)).doubtful).toEqual([]);
  });
});

describe('a text that is sent again although the other one has read it', () => {
  /** Ann reads "May not have been read" under a text Ben has, in a chat that was lost since. */
  const doubted = async () => {
    const { ann, ben, chat } = await two();
    const first = await ann.write(chat, 'three');
    await rounds(ben);
    await chatsOf(ben.engine).markRead({ chat: ben.shown(chat), upTo: await lastOf(ben, chat) });
    await world.pass(21 * 3_600);
    world.office.chats.delete(chat);
    await rounds(ann, ben, ann, ben);
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(ann, ben, ann);
    return { ann, ben, chat, first };
  };
  const lastOf = async (who: Device, chat: Uuid) => {
    const asked = { chat: who.shown(chat), before: null, limit: 50 };
    const line = (await chatsOf(who.engine).thread(asked))?.lines.at(-1);
    if (line === undefined) throw new Error('nothing there');
    return line.stands;
  };
  /** What the screen shows: words that were taken back as "(removed)", and no other lines. */
  const shows = async (who: Device, chat: Uuid): Promise<string[]> => {
    const asked = { chat: who.shown(chat), before: null, limit: 50 };
    return ((await chatsOf(who.engine).thread(asked))?.lines ?? []).flatMap((line) => {
      if (line.type !== 'text') return [];
      return [line.content?.t === 'text' ? (line.content.body ?? '') : '(removed)'];
    });
  };

  it('stands there once, where the first one stands, and is taken back as one', async () => {
    const { ann, ben, chat, first } = await doubted();
    expect((await ownOf(ann, chat)).doubtful).toEqual(['three']);
    await chatsOf(ben.engine).markRead({
      chat: ben.shown(chat),
      upTo: await lastOf(ben, chat),
    });
    await chatsOf(ann.engine).sendAgain({ message: first });
    await world.pass(600);
    await rounds(ann, ben, ann);
    expect(await shows(ben, chat)).toEqual(['one', 'two', 'three', 'four']);
    expect(await shows(ann, chat)).toEqual(['one', 'two', 'four', 'three']);
    // Nothing new came, and she sees that he has read it.
    expect(ben.chat(chat).unread).toBe(0);
    const again = await messageOf(ann, chat, 'three');
    expect(ann.chat(chat).otherRead).toBe(again);
    await ann.engine.remove(chat, again);
    await world.pass(600);
    await rounds(ann, ben);
    expect(await shows(ben, chat)).toEqual(['one', 'two', '(removed)', 'four']);
    await ben.restart();
    expect(await shows(ben, chat)).toEqual(['one', 'two', '(removed)', 'four']);
  });

  it('stands there once when it was sent a third time', async () => {
    const { ann, ben, chat, first } = await doubted();
    await chatsOf(ann.engine).sendAgain({ message: first });
    // Its answer comes to nobody, and that chat is lost as well.
    await world.pass(60);
    await world.pass(21 * 3_600);
    world.office.chats.delete(ann.engine.kept.chatOf(chat));
    await rounds(ann, ben, ann, ben);
    await ann.write(chat, 'five');
    await world.pass(600);
    await rounds(ann, ben, ann);
    expect((await ownOf(ann, chat)).doubtful).toContain('three');
    await chatsOf(ann.engine).sendAgain({ message: await messageOf(ann, chat, 'three') });
    await world.pass(600);
    await rounds(ann, ben, ann);
    expect((await shows(ben, chat)).filter((body) => body === 'three')).toHaveLength(1);
  });

  it('is shown when what it names is not here, says something else, or is of somebody else', async () => {
    const { ann, ben, chat } = await two();
    const names = async (body: string, message: Uuid, mark: string | null = null) => {
      const content = { t: 'text', body, files: [], again: [{ message, mark }] } as const;
      await ann.engine.send({ chat, message: world.newMessage(), content });
      await world.settled();
    };
    const first = await ann.write(chat, 'three');
    const his = await ben.write(chat, 'mine');
    await rounds(ann, ben);
    await names('another', first);
    await names('three', first, 'no such mark');
    await names('mine', his);
    await names('five', world.newMessage());
    await rounds(ann, ben);
    const all = ['one', 'two', 'three', 'mine', 'another', 'three', 'mine', 'five'];
    expect(await shows(ben, chat)).toEqual(all);
    // The true one: the same words, by its own name.
    await names('three', first);
    await rounds(ann, ben);
    expect(await shows(ben, chat)).toEqual(all);
    // The first one may come behind the second.
    const later = world.newMessage();
    await names('six', later);
    await ann.engine.send({ chat, message: later, content: { t: 'text', body: 'six', files: [] } });
    await rounds(ann, ben);
    expect(await shows(ben, chat)).toEqual([...all, 'six']);
  });
});
