import { afterEach, describe, expect, it } from 'vitest';
import { AskedError, oneOfMany, processLocks } from './one-of-many.ts';
import type { Channel, Engine, Locks, OneOfMany, PagesHost } from './one-of-many.ts';

// Node has the locks and the channels of a browser: the pages of these tests meet over the real ones.
const { locks, openChannel } = ((): { locks: Locks; openChannel: (name: string) => Channel } => {
  const system = globalThis as unknown as {
    navigator: { locks: Locks };
    BroadcastChannel: new (name: string) => Channel;
  };
  return {
    locks: system.navigator.locks,
    openChannel: (name) => new system.BroadcastChannel(name),
  };
})();

let count = 0;
const pages: OneOfMany[] = [];
afterEach(async () => {
  for (const page of pages.splice(0)) await page.close();
});
const until = async (holds: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !holds(); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(holds()).toBe(true);
};
const pause = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve, 40));

function world(host: Partial<PagesHost> = {}) {
  count += 1;
  const name = `chats ${count}`;
  const did: string[] = [];
  let running = 0;
  let most = 0;
  const tells: ((news: unknown) => void)[] = [];
  const page = (
    who: string,
    answer: Engine['answer'] = (question, input) => Promise.resolve([who, question, input]),
    open: () => Promise<void> = () => Promise.resolve(),
  ) => {
    const heard: unknown[] = [];
    const one = oneOfMany({
      host: { locks, openChannel, newId: () => `${who} ${(count += 1)}`, ...host },
      name,
      open: async (tell) => {
        await open();
        running += 1;
        most = Math.max(most, running);
        tells.push(tell);
        did.push(`${who} opens`);
        return {
          answer,
          close: async () => {
            await Promise.resolve();
            running -= 1;
            did.push(`${who} closes`);
          },
        };
      },
      onNews: (news) => heard.push(news),
    });
    pages.push(one);
    return Object.assign(one, { heard });
  };
  return { page, name, did, tells, most: () => most };
}

describe('one engine for all pages', () => {
  it('runs in one page, and answers every page', async () => {
    const { page, did, most } = world();
    const [first, second] = [page('first'), page('second')];
    expect(await first.ask('list', 1)).toEqual(['first', 'list', 1]);
    expect(await second.ask('list', { chat: 'x', bytes: Uint8Array.of(1) })).toEqual([
      'first',
      'list',
      { chat: 'x', bytes: Uint8Array.of(1) },
    ]);
    expect([first.isHolder(), second.isHolder()]).toEqual([true, false]);
    expect([did, most()]).toEqual([['first opens'], 1]);
  });

  it('tells its news to every page once', async () => {
    const { page, tells } = world();
    const [first, second] = [page('first'), page('second')];
    await second.ask('list', null);
    tells[0]?.({ chat: 'x' });
    await until(() => second.heard.length > 0);
    await pause();
    expect([first.heard, second.heard]).toEqual([[{ chat: 'x' }], [{ chat: 'x' }]]);
  });

  it('goes over to the next page, which is asked what is unanswered, after the first has closed', async () => {
    const { page, did, most } = world();
    const first = page('first', () => new Promise(() => undefined));
    const second = page('second');
    const third = page('third');
    await until(() => first.isHolder());
    const own = second.ask('send', 'a');
    const others = third.ask('send', 'b');
    const mine = first.ask('send', 'c').catch((error: unknown) => error);
    await pause();
    await first.close();
    expect(await mine).toEqual(new AskedError('closed'));
    expect(await own).toEqual(['second', 'send', 'a']);
    expect(await others).toEqual(['second', 'send', 'b']);
    expect([did, most()]).toEqual([['first opens', 'first closes', 'second opens'], 1]);
  });

  it('carries what was thrown on purpose, and nothing of anything else', async () => {
    const { page } = world();
    const answer = (name: string): Promise<never> =>
      Promise.reject(
        name === 'known' ? new AskedError('list_older', { chat: 'x' }) : new Error('a secret'),
      );
    const [first, second] = [page('first', answer), page('second', answer)];
    for (const one of [first, second]) {
      await expect(one.ask('known', null)).rejects.toMatchObject({
        code: 'list_older',
        detail: { chat: 'x' },
      });
      const error = await one.ask('other', null).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: 'failed', detail: null, message: 'failed' });
    }
  });

  it('says so in every page when the engine cannot be opened, and lets the next one try', async () => {
    const { page } = world();
    let fail: () => void = () => undefined;
    const first = page('first', undefined, async () => {
      await new Promise<void>((resolve) => {
        fail = resolve;
      });
      throw new AskedError('too_new');
    });
    await pause();
    const second = page('second');
    const asked = [first.ask('list', null), second.ask('list', null)].map((answer) =>
      answer.catch((error: unknown) => (error as AskedError).code),
    );
    await pause();
    fail();
    // The second page may have been told, or have opened it by itself before the word came.
    expect((await Promise.all(asked))[0]).toBe('too_new');
    expect(await second.ask('list', 2)).toEqual(['second', 'list', 2]);
  });

  it('does not begin a question again that it is still answering', async () => {
    const { page, name } = world();
    const asked: string[] = [];
    let answers: () => void = () => undefined;
    const first = page('first', async (name) => {
      asked.push(name);
      await new Promise<void>((resolve) => {
        answers = resolve;
      });
      return 'done';
    });
    const second = page('second');
    await until(() => first.isHolder());
    const answer = second.ask('send', null);
    await until(() => asked.length > 0);
    // As when the word that the engine is here comes late: the question is asked once more.
    const late = openChannel(name);
    late.postMessage({ is: 'here' });
    await pause();
    late.close();
    answers();
    expect(await answer).toBe('done');
    expect(asked).toEqual(['send']);
  });

  it('closes an engine that was still opening before the lock goes on', async () => {
    const { page, did } = world();
    let opens: () => void = () => undefined;
    const first = page(
      'first',
      undefined,
      () =>
        new Promise((resolve) => {
          opens = resolve;
        }),
    );
    await pause();
    const closed = first.close();
    const second = page('second');
    await pause();
    expect(second.isHolder()).toBe(false);
    opens();
    await closed;
    await second.ask('list', null);
    expect(did).toEqual(['first opens', 'first closes', 'second opens']);
  });

  it('works without pages: a second engine in one process waits for the first to end', async () => {
    const { page, did, most } = world({ locks: processLocks(), openChannel: null });
    const first = page('first');
    expect(await first.ask('list', 1)).toEqual(['first', 'list', 1]);
    const second = page('second');
    const third = page('third');
    const asked = third.ask('list', 3);
    // Closed while it waits: the next one is not held up.
    const gone = second.close();
    await first.close();
    await gone;
    expect(await asked).toEqual(['third', 'list', 3]);
    await expect(second.ask('list', 2)).rejects.toEqual(new AskedError('closed'));
    expect([did, most()]).toEqual([['first opens', 'first closes', 'third opens'], 1]);
  });
});
