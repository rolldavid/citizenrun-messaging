import { afterEach, describe, expect, it } from 'vitest';

import { World, say } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { fromUtf8, toBase64Url, toUtf8 } from './bytes.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import type { DeviceStore } from './store.ts';

// What names a text beside its id, what a chat says of the one before it, and what a device has stored
// before the core called its beginnings and changes by name.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'hello');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  await ben.write(chat, 'hello yourself');
  await world.pass(60);
  return { ann, ben, chat };
}
const textsOf = async (who: Device, chat: Uuid) => {
  const page = { chat: who.shown(chat), before: null, limit: 50 };
  const lines = (await chatsOf(who.engine).thread(page))?.lines ?? [];
  return lines.flatMap((line) => (line.type === 'text' ? [line] : []));
};
const bodyOf = (content: unknown): unknown =>
  typeof content === 'object' && content !== null && 'body' in content ? content.body : null;

describe('an answer', () => {
  it('stands with the text it names, and not with another one under the same id', async () => {
    const { ann, ben, chat } = await pair();
    const message = await ann.write(chat, 'shall I pay?');
    await world.pass(60);
    // An application of somebody who means harm: other words under the id of a text of Ann.
    const { core } = ben.engine;
    const post = async (id: Uuid, body: string, replyTo: Uuid | null, replyMark: string | null) => {
      const time = world.office.now;
      const text = { chat, message: id, time, replyTo, replyMark, content: say(body), files: [] };
      const sealed = await core.chats.seal(text);
      const queue = world.office.chats.get(chat);
      if (queue === undefined) throw new Error('no such chat');
      const { envelope, period, epoch } = sealed;
      const bytes = toBase64Url(envelope);
      queue.envelopes.push({
        ...queue.envelopes.findLast(({ kind }) => kind === 'text'),
        ...{ place: queue.envelopes.length + 1, period, epoch, message: id, bytes, kind: 'text' },
      } as never);
      return sealed.mark;
    };
    const mark = await post(message, 'shall I pay twice?', null, null);
    await post(world.newMessage(), 'yes', message, mark);
    await ann.engine.sync();
    await world.pass(600);
    const answer = (await textsOf(ann, chat)).at(-1);
    expect(bodyOf(answer?.content)).toBe('yes');
    expect(answer?.replyTo?.from).toBe(ben.account);
    expect(bodyOf(answer?.replyTo?.content)).toBe('shall I pay twice?');
  });

  it('finds its text also when that one had to go under another id', async () => {
    const { ann, ben, chat } = await pair();
    world.office.fault = (route) => (route.endsWith('/envelopes') ? 'lost' : null);
    const message = await ann.write(chat, 'one');
    await chatsOf(ann.engine).send({
      chat: ann.shown(chat),
      message: world.newMessage(),
      content: say('to that'),
      replyTo: message,
    });
    await world.pass(3_600);
    world.office.fault = () => null;
    await world.pass(3_600);
    const answer = (await textsOf(ben, chat)).at(-1);
    expect(bodyOf(answer?.content)).toBe('to that');
    expect(bodyOf(answer?.replyTo?.content)).toBe('one');
  });
});

describe('a text that went a second time, in another chat', () => {
  const lose = (): void => {
    for (const [id, { kind }] of [...world.office.chats]) {
      if (kind === 'dm') world.office.chats.delete(id);
    }
  };
  const looks = async (...all: Device[]): Promise<void> => {
    for (let round = 0; round < 4; round += 1) {
      for (const one of all) {
        await one.engine.look();
        await world.pass(600);
      }
    }
  };

  it('is still the one an answer names', async () => {
    const { ann, ben, chat } = await pair();
    ben.kill();
    const first = await ann.write(chat, 'first');
    await world.pass(5);
    let isAway = true;
    world.office.fault = (_route, device) => (isAway && device === ann.id ? 'lost' : null);
    const message = world.newMessage();
    await ann.engine.send({ chat, message, replyTo: first, content: say('about the first') });
    await world.settled();
    lose();
    isAway = false;
    await looks(ann);
    await ben.restart();
    await looks(ben, ann);
    const there = await ben.engine.begin(ann.account);
    const answer = (await textsOf(ben, there)).find(
      ({ content }) => bodyOf(content) === 'about the first',
    );
    expect(bodyOf(answer?.replyTo?.content)).toBe('first');
  });

  it('is taken back at the other one as well', async () => {
    const [ann, ben] = [await world.device('ann'), await world.device('ben')];
    world.office.fault = (route, device) =>
      device === ben.id && route === 'POST /protected-chats' ? 'lost' : null;
    const chat = await ben.engine.begin(ann.account);
    const secret = await ben.write(chat, 'not this');
    await ann.write(await ann.engine.begin(ben.account), 'hello');
    await ben.engine.remove(chat, secret);
    world.office.fault = () => null;
    await looks(ben, ann);
    await ben.engine.accept(await ben.engine.begin(ann.account));
    await looks(ben, ann);
    const [here, there] = [
      await ben.engine.begin(ann.account),
      await ann.engine.begin(ben.account),
    ];
    const isShown = async (who: Device, of: Uuid): Promise<boolean> =>
      (await textsOf(who, of)).some(({ content }) => bodyOf(content) === 'not this');
    expect(await isShown(ben, here)).toBe(false);
    expect(await isShown(ann, there)).toBe(false);
  });
});

describe('a chat that follows another one', () => {
  it('says what had been read in the one before', async () => {
    const { ann, ben, chat } = await pair();
    await ann.write(chat, 'yesterday');
    await world.pass(60);
    // Too old to go once more by itself, and the server loses the chat.
    await world.pass(2 * 86_400);
    world.office.chats.delete(chat);
    // Whatever Ben says next, it says that he has read it.
    await ben.write(chat, 'fine');
    await world.pass(600);
    const after = await textsOf(ann, chat);
    expect(after.map(({ content }) => bodyOf(content))).toContain('fine');
    expect(after.filter(({ mayBeUnread }) => mayBeUnread)).toEqual([]);
  });
});

describe('a text that never came to the other one', () => {
  it('may not have been read, once they say how many they missed', async () => {
    const { ann, ben, chat } = await pair();
    ben.kill();
    const lost = await ann.write(chat, 'one');
    await ann.write(chat, 'two');
    await ann.engine.sync();
    const queue = world.office.chats.get(chat)?.envelopes ?? [];
    const envelope = queue.find(({ message }) => message === lost);
    if (envelope === undefined) throw new Error('The server has no such text.');
    envelope.bytes = null;
    await ben.restart();
    expect(await ben.reads(chat)).not.toContain('other: one');
    await ben.write(chat, 'got it');
    await world.pass(600);
    const doubts = (await textsOf(ann, chat)).filter(({ mayBeUnread }) => mayBeUnread);
    expect(doubts.map(({ content }) => bodyOf(content))).toEqual(['one']);
    // Counted once: what is written from here on is in no doubt.
    await ann.write(chat, 'three');
    await world.pass(60);
    await ben.write(chat, 'that too');
    await world.pass(60);
    expect((await textsOf(ann, chat)).filter(({ mayBeUnread }) => mayBeUnread)).toHaveLength(1);
  });
});

/** A disk as a version before has left it: nothing there has the name of a beginning or a change. */
function without(disk: DeviceStore): DeviceStore {
  const strip = (bytes: Uint8Array): Uint8Array =>
    toUtf8(fromUtf8(bytes).replaceAll(/"attempt":("[^"]*"|null),?/g, ''));
  return {
    ...disk,
    write: (changes) =>
      disk.write(
        changes.map((change) =>
          change.row === null
            ? change
            : { ...change, row: { ...change.row, bytes: strip(change.row.bytes) } },
        ),
      ),
  };
}

describe('what a version before has stored', () => {
  it.each(['lost', 'unanswered'] as const)(
    'a beginning goes on, whose answer was %s',
    async (fault) => {
      const ann = await world.device('ann', undefined, (device) => {
        device.disk = without(device.disk);
      });
      const ben = await world.device('ben');
      const chat = await ann.engine.begin(ben.account);
      world.office.fault = (route) => (route.endsWith('/protected-chats') ? fault : null);
      await ann.write(chat, 'from before the update');
      await world.pass(5);
      expect(ann.engine.kept.chats.get(chat)?.pending).not.toBeNull();
      world.office.fault = () => null;
      await ann.restart();
      await world.pass(600);
      expect(await ann.reads(chat)).toEqual(['me: from before the update']);
      expect(await ben.reads(chat)).toEqual(['other: from before the update']);
      await ben.engine.accept(chat);
      await ben.write(chat, 'and back');
      await world.pass(600);
      expect(await ann.reads(chat)).toContain('other: and back');
    },
  );
});

describe('an entry of the own list', () => {
  async function linked() {
    const all = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(all.ann.engine).readCode({ text });
    await chatsOf(all.ann.engine).connect({ request });
    await world.pass(60);
    return { ...all, web };
  }
  const entriesOf = (who: Device): readonly string[] =>
    world.office.people.get(who.account)?.entries ?? [];

  it.each(['lost', 'unanswered'] as const)(
    'is one and the same when its answer was %s',
    async (fault) => {
      const { ann, web } = await linked();
      const before = entriesOf(ann).length;
      const sent = new Set<unknown>();
      const host = world.office.host.bind(world.office);
      world.office.host = (session) => {
        const own = host(session);
        return {
          ...own,
          request: (request) => {
            if (request.path.endsWith('/entries')) sent.add(JSON.stringify(request.body));
            return own.request(request);
          },
        };
      };
      await ann.restart();
      let isOut = true;
      world.office.fault = (route) => (isOut && route.includes('/entries') ? fault : null);
      await chatsOf(ann.engine)
        .removeDevice({ device: web.id })
        .catch(() => undefined);
      await ann.restart();
      isOut = false;
      await world.pass(600);
      expect(entriesOf(ann)).toHaveLength(before + 1);
      expect(sent.size).toBe(1);
      expect((await chatsOf(ann.engine).devices(null)).map(({ device }) => device)).toEqual([
        ann.id,
      ]);
    },
  );

  it('is signed anew after a no, once the person asks again', async () => {
    const { ann, web } = await linked();
    const before = entriesOf(ann).length;
    world.office.fault = (route) =>
      route.includes('/entries') ? new ServerRefusal(403, 'not_allowed') : null;
    const remove = () => chatsOf(ann.engine).removeDevice({ device: web.id });
    await expect(remove()).rejects.toMatchObject({ reason: 'not_allowed' });
    world.office.fault = () => null;
    await ann.restart();
    await world.pass(600);
    // Not by itself: only the server has said no.
    expect(entriesOf(ann)).toHaveLength(before);
    await remove();
    expect(entriesOf(ann)).toHaveLength(before + 1);
    await world.pass(600);
  });
});
