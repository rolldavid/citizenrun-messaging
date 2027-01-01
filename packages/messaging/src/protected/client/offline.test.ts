import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProtectedContent, Uuid } from '../types.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';

// What somebody has written stays, whether there is a connection or not and however often the application
// is closed, and goes once.

let world = new World();
beforeEach(() => {
  world = new World();
});
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
});

const OFFICE = '00000000-0000-4000-8000-0000000000aa';
const say = (body: string): ProtectedContent => ({ t: 'text', body, files: [] });
const CONTENTS: Record<string, ProtectedContent> = {
  words: say('from the train'),
  'something shared': {
    t: 'shared',
    body: 'from the train',
    kind: 'office',
    id: OFFICE,
    title: null,
    slug: null,
  },
};
const texts = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat)).filter((line) => line.includes('from the train'));
const stateOf = async (who: Device, chat: Uuid, message: Uuid): Promise<string | undefined> => {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 50,
  });
  const line = thread?.lines.find((one) => one.type === 'text' && one.message === message);
  return line?.type === 'text' ? line.state : undefined;
};
async function two(isFirst: boolean) {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  if (isFirst) return { ann, ben, chat: await ann.engine.begin(ben.account) };
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'hello');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await ann.engine.sync();
  return { ann, ben, chat };
}

describe('a text written without a connection', () => {
  const CASES = [true, false].flatMap((isFirst) =>
    Object.keys(CONTENTS).map((what) => ({ isFirst, what })),
  );
  it.each(CASES)('is kept over reloads and goes once: $what, first $isFirst', async (one) => {
    const { ann, ben, chat } = await two(one.isFirst);
    const content = CONTENTS[one.what] ?? say('');
    let isOffline = true;
    world.office.fault = (_route, device) => (isOffline && device !== ben.id ? 'lost' : null);
    const message = world.newMessage();
    // A field is emptied when this has come back: from then on the text is on the disk.
    await ann.engine.send({ chat, message, content });
    for (let times = 0; times < 3; times += 1) {
      await ann.restart();
      await world.pass(600);
      // On its way, and nothing the person has to do.
      expect(['not_sent', 'sending']).toContain(await stateOf(ann, chat, message));
    }
    isOffline = false;
    await ann.restart();
    await world.pass(600);
    await ben.engine.sync();
    expect(await texts(ann, chat)).toEqual(['me: from the train']);
    expect(await texts(ben, chat)).toEqual(['other: from the train']);
    expect(await stateOf(ann, chat, message)).toBe('sent');
  });

  it.each([true, false])(
    'goes once when the page is closed before the answer came, first %s',
    async (isFirst) => {
      const { ann, ben, chat } = await two(isFirst);
      let isLost = true;
      world.office.fault = (route, device) => {
        const isText = route.endsWith('/texts') || route === 'POST /protected-chats';
        return isLost && isText && device !== ben.id ? 'unanswered' : null;
      };
      const message = world.newMessage();
      await ann.engine.send({ chat, message, content: say('from the train') });
      await world.settled();
      await ann.restart();
      await ann.restart();
      isLost = false;
      // Pressed again by somebody who does not trust it.
      await chatsOf(ann.engine)
        .sendAgain({ message })
        .catch(() => undefined);
      await world.pass(600);
      await ben.engine.sync();
      expect(await texts(ann, chat)).toEqual(['me: from the train']);
      expect(await texts(ben, chat)).toEqual(['other: from the train']);
    },
  );

  it('asks before it goes when it has become older than a day, and is not lost', async () => {
    const { ann, ben, chat } = await two(false);
    let isOffline = true;
    world.office.fault = (_route, device) => (isOffline && device !== ben.id ? 'lost' : null);
    const message = world.newMessage();
    await ann.engine.send({ chat, message, content: say('from the train') });
    ann.kill();
    world.office.now += 2 * 86_400;
    isOffline = false;
    await ann.restart();
    await world.pass(600);
    expect(await stateOf(ann, chat, message)).toBe('ask_again');
    await chatsOf(ann.engine).sendAgain({ message });
    await world.pass(600);
    await ben.engine.sync();
    expect(await texts(ben, chat)).toEqual(['other: from the train']);
    expect(await texts(ann, chat)).toEqual(['me: from the train']);
  });
});

describe('an application that is too old for the server', () => {
  const tooOld = (device: string): void => {
    world.office.fault = (_route, by) =>
      by === device ? new ServerRefusal(426, 'upgrade_required') : null;
  };

  it('keeps what was written, and the next one sends it by itself', async () => {
    const { ann, ben, chat } = await two(false);
    tooOld(ann.id);
    const message = await ann.write(chat, 'from the train');
    for (let hour = 0; hour < 12; hour += 1) {
      await world.pass(3_600);
      await ann.engine.sync();
    }
    expect(await stateOf(ann, chat, message)).toBe('waiting');
    world.office.fault = () => null;
    await ann.restart();
    await world.pass(60);
    expect(await texts(ben, chat)).toEqual(['other: from the train']);
  });

  it('left a text as refused in versions before: it goes, and one that was truly refused stays', async () => {
    const { ann, ben, chat } = await two(false);
    world.office.fault = () => 'lost';
    const left = await ann.write(chat, 'from the train');
    const refused = await ann.write(chat, 'another from the train');
    const { kept } = ann.engine;
    await kept.move(async (move) => {
      for (const [message, refusal] of [
        [left, 'upgrade_required'],
        [refused, 'not_allowed'],
      ] as const) {
        const row = await move.outgoing(message);
        if (row !== null) move.putOutgoing({ ...row, state: 'refused', refusal });
      }
    });
    world.office.fault = () => null;
    await ann.restart();
    await world.pass(60);
    expect(await texts(ben, chat)).toEqual(['other: from the train']);
    expect(await stateOf(ann, chat, refused)).toBe('refused');
  });
});
