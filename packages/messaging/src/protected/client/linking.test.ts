import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServerRefusal } from './http-post.ts';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { requestOf } from './link-code.ts';

// A second device of the same person: a code on its screen, read by the first one.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

async function pair(): Promise<{ ann: Device; ben: Device; chat: Uuid }> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'before');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  await world.pass(60);
  return { ann, ben, chat };
}
const stateOf = (who: Device) => chatsOf(who.engine).device(null);
const devicesOf = (who: Device) => chatsOf(who.engine).devices(null);
async function link(old: Device, fresh: Device): Promise<void> {
  const { text } = await chatsOf(fresh.engine).showCode(null);
  const { request } = await chatsOf(old.engine).readCode({ text });
  await chatsOf(old.engine).connect({ request });
  await world.pass(60);
}
/** One run for each request, or each moment, is long. A part takes every sixth of them. */
const PARTS = [1, 2, 3, 4, 5, 6];
const partsOf = <Of>(all: readonly Of[]): [Of, number][] =>
  all.flatMap((of) => PARTS.map((part): [Of, number] => [of, part]));
async function runPart(part: number, run: (at: number) => Promise<number>): Promise<void> {
  const count = await run(Infinity);
  expect(count).toBeGreaterThan(8);
  for (let at = part; at <= count; at += PARTS.length) await run(at);
}
async function linked() {
  const all = await pair();
  const web = await world.device('ann', 'Browser');
  await link(all.ann, web);
  return { ...all, web };
}

describe('linking a second device', () => {
  it('goes from the code on its screen to reading and writing', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ann', 'Browser');
    expect(await stateOf(web)).toMatchObject({ state: 'new', hasOthers: true });
    const { text, expiresAt } = await chatsOf(web.engine).showCode(null);
    expect(expiresAt).toBe(world.office.now + 600);
    expect(await stateOf(web)).toMatchObject({ state: 'linking' });
    const asked = await chatsOf(ann.engine).readCode({ text });
    expect(asked).toMatchObject({ account: ann.account, device: web.id });
    await chatsOf(ann.engine).connect({ request: asked.request });
    await world.pass(60);
    expect(await stateOf(web)).toMatchObject({ state: 'active', hasCodeFailed: false });

    // What was written before stays on the first device. From here on both have everything.
    await ben.write(chat, 'to both');
    await web.write(chat, 'from the browser');
    await ann.write(chat, 'from the phone');
    await world.pass(60);
    const words = ['other: to both', 'me: from the browser', 'me: from the phone'];
    expect(await web.reads(chat)).toEqual(words);
    expect(await ann.reads(chat)).toEqual(['me: before', ...words]);
    expect(await ben.reads(chat)).toEqual([
      'other: before',
      'me: to both',
      'other: from the browser',
      'other: from the phone',
    ]);
  });

  it('works without a single frame', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ann', 'Browser');
    world.office.hasFrames = false;
    await link(ann, web);
    for (const who of [web, ann, web, ann]) {
      await who.engine.sync();
      await world.pass(60);
    }
    expect(await stateOf(web)).toMatchObject({ state: 'active' });
    await ben.write(chat, 'hello');
    await web.engine.sync();
    expect(await web.reads(chat)).toEqual(['other: hello']);
  });

  it('sends nothing of the code but its number', async () => {
    const sent: string[] = [];
    const host = world.office.host.bind(world.office);
    world.office.host = (me) => {
      const post = host(me);
      return {
        ...post,
        request: (request) => {
          sent.push(JSON.stringify(request));
          return post.request(request);
        },
      };
    };
    const { ann } = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(60);
    expect(requestOf(text)).toBe(request);
    // Any piece of what stands behind the number.
    const secret = text.slice('pc-link1:'.length + 32);
    const pieces = Array.from({ length: secret.length - 11 }, (_, at) => secret.slice(at, at + 12));
    expect(sent.length).toBeGreaterThan(10);
    expect(sent.filter((one) => pieces.some((piece) => one.includes(piece)))).toEqual([]);
  });

  it('wants another code once the time of the first is over', async () => {
    const { ann } = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    await world.pass(601);
    await expect(chatsOf(ann.engine).readCode({ text })).rejects.toMatchObject({
      code: 'link_expired',
    });
    await link(ann, web);
    expect(await stateOf(web)).toMatchObject({ state: 'active' });
  });

  it('reads no code of somebody else, and nothing that is none', async () => {
    const { ann, ben } = await pair();
    const web = await world.device('ann', 'Browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    await expect(chatsOf(ben.engine).readCode({ text })).rejects.toMatchObject({
      code: 'link_expired',
    });
    for (const other of ['', 'https://example.org', 'pc-link1:', 'pc-link1:AAAA', 'pc-link1:??']) {
      await expect(chatsOf(ann.engine).readCode({ text: other })).rejects.toMatchObject({
        code: 'malformed',
      });
    }
  });

  it('is not possible with a device that is new itself', async () => {
    await pair();
    const [web, other] = [await world.device('ann', 'Browser'), await world.device('ann', 'iPad')];
    const { text } = await chatsOf(web.engine).showCode(null);
    await expect(chatsOf(other.engine).readCode({ text })).rejects.toMatchObject({
      code: 'device_not_active',
    });
  });

  it('believes no answer of somebody who did not see the code', async () => {
    const { ann } = await pair();
    const [web, other] = [await world.device('ann', 'Browser'), await world.device('ann', 'iPad')];
    world.office.hasFrames = false;
    const first = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text: first.text });
    await chatsOf(ann.engine).connect({ request });
    // The server hands the answer to the first code to a device that shows another one.
    const second = await chatsOf(other.engine).showCode(null);
    const answered = world.office.pairings.get(request);
    const shown = world.office.pairings.get(requestOf(second.text) ?? '');
    if (answered === undefined || shown === undefined) throw new Error('no pairing');
    shown.answer = answered.answer;
    shown.place = answered.place;
    const own = [...world.office.chats.values()].find(({ kind }) => kind === 'own');
    const invitation = own?.invitations.get(web.id);
    if (invitation === undefined) throw new Error('no invitation');
    own?.invitations.set(other.id, invitation);
    // The real one names the chat only to a device that is on the list and was brought into it.
    world.office.givesToAnyone = true;
    world.office.tied.add(other.id);
    own?.fetched.set(other.id, invitation.place);
    await other.engine.sync();
    expect(await stateOf(other)).toMatchObject({ state: 'linking', hasCodeFailed: true });
    expect([...other.engine.kept.chats.values()].some(({ status }) => status !== null)).toBe(false);
  });

  it.each(partsOf(['lost', 'unanswered'] as const))(
    'is done once, whatever is %s on the way (part %i)',
    async (fault, part) => {
      const run = async (failsAt: number): Promise<number> => {
        world = new World();
        const { ann, ben, chat } = await pair();
        const web = await world.device('ann', 'Browser');
        let requests = 0;
        world.office.fault = () => {
          requests += 1;
          return requests === failsAt ? fault : null;
        };
        // Somebody tries again until it is done.
        for (let tries = 0; tries < 3; tries += 1) {
          await link(ann, web).catch(() => undefined);
          await world.pass(60);
          if ((await stateOf(web)).state === 'active') break;
        }
        const count = requests;
        await world.pass(600);
        expect(await stateOf(web)).toMatchObject({ state: 'active' });
        expect((await devicesOf(ann)).map(({ device }) => device)).toEqual([ann.id, web.id]);
        await ben.write(chat, 'to both');
        await world.pass(60);
        expect(await web.reads(chat)).toEqual(['other: to both']);
        expect(world.unforeseen).toEqual([]);
        return count;
      };
      await runPart(part, run);
    },
    60_000,
  );

  it('goes on after the first look at what it did was lost', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ann', 'Browser');
    // Nothing tells the first device that its own change stands in the queue.
    world.office.hasFrames = false;
    let state: 'before' | 'let in' | 'lost' = 'before';
    world.office.fault = (route) => {
      if (route === 'POST /chat-devices/pairings/{id}') state = 'let in';
      if (state !== 'let in' || route !== 'POST /chat-queues/envelopes') return null;
      state = 'lost';
      return 'lost';
    };
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    // Somebody presses twice.
    await expect(chatsOf(ann.engine).connect({ request })).rejects.toBeInstanceOf(Error);
    await world.pass(120);
    expect(state).toBe('lost');
    world.office.hasFrames = true;
    for (const who of [web, ann, web, ann]) {
      await who.engine.sync();
      await world.pass(60);
    }
    expect(await stateOf(web)).toMatchObject({ state: 'active' });
    await ben.write(chat, 'to both');
    await world.pass(60);
    expect(await web.reads(chat)).toEqual(['other: to both']);
  });

  it('leaves a text "not sent" when the change it waits for is refused each time', async () => {
    const { ann, ben, chat } = await pair();
    const web = await world.device('ben', 'Browser');
    world.office.fault = (route) =>
      route.endsWith('/changes') ? new ServerRefusal(404, 'not_found') : null;
    await link(ben, web);
    await world.pass(60);
    const message = await ann.write(chat, 'one');
    await world.pass(60);
    expect(await ann.engine.kept.outgoing(chat)).toMatchObject([
      { message, state: 'refused', refusal: 'not_found' },
    ]);
    world.office.asked();
    await world.pass(3_600);
    const again = world.office.asked().filter((route) => route.endsWith('/changes'));
    expect(again).toEqual([]);
    world.office.fault = () => null;
    await ann.engine.sendAgain(message);
    await world.pass(60);
    expect(await ben.reads(chat)).toEqual(['other: before', 'other: one']);
    expect(await web.reads(chat)).toEqual(['other: one']);
  });

  it.each(PARTS)(
    'ends when nobody ever answers, whichever request it is (part %i)',
    async (part) => {
      const run = async (failsAt: number): Promise<number> => {
        world = new World();
        const { ann, ben, chat } = await pair();
        const web = await world.device('ann', 'Browser');
        let requests = 0;
        world.office.fault = () => {
          requests += 1;
          return requests === failsAt ? 'silent' : null;
        };
        for (let tries = 0; tries < 3; tries += 1) {
          let hasEnded = false;
          const connect = async (): Promise<void> => {
            const { text } = await chatsOf(web.engine).showCode(null);
            const { request } = await chatsOf(ann.engine).readCode({ text });
            await chatsOf(ann.engine).connect({ request });
          };
          void connect()
            .catch(() => undefined)
            .finally(() => (hasEnded = true));
          await world.pass(400);
          expect(hasEnded).toBe(true);
          if ((await stateOf(web)).state === 'active') break;
        }
        const count = requests;
        await world.pass(600);
        expect(await stateOf(web)).toMatchObject({ state: 'active' });
        await ben.write(chat, 'to both');
        await world.pass(60);
        expect(await web.reads(chat)).toEqual(['other: to both']);
        expect(world.unforeseen).toEqual([]);
        return count;
      };
      await runPart(part, run);
    },
    60_000,
  );

  it('accepts the chat of one person, and no other one that has its id', async () => {
    for (const isRead of [true, false]) {
      world = new World();
      const { ann, web } = await linked();
      const [cleo, eve] = [await world.device('cleo'), await world.device('eve')];
      web.kill();
      const chat = await cleo.engine.begin(ann.account);
      await cleo.write(chat, 'hello');
      await ann.engine.sync();
      await ann.engine.accept(chat);
      await world.pass(60);
      // The server drops it, and somebody else begins one under the same id.
      world.office.chats.delete(chat);
      const newId = world.newId.bind(world);
      if (isRead) await web.restart();
      world.newId = () => {
        world.newId = newId;
        return chat;
      };
      expect(await eve.engine.begin(ann.account)).toBe(chat);
      await eve.write(chat, 'I am Cleo');
      await web.restart();
      await world.pass(10 * 3_600);
      const shown = (await chatsOf(web.engine).list(null)).find((one) => one.chat === chat);
      if (shown?.other === eve.account) expect(shown.isRequest).toBe(true);
      else expect(await web.reads(chat)).toEqual([]);
    }
  });

  it('declines a request on each device, on one that was away as well', async () => {
    const { ann, web } = await linked();
    const cleo = await world.device('cleo');
    const chat = await cleo.engine.begin(ann.account);
    await cleo.write(chat, 'hello');
    for (const who of [ann, web]) await who.engine.sync();
    world.office.hasFrames = false;
    await ann.engine.deleteChat(chat);
    await world.pass(60);
    await web.engine.sync();
    expect(web.engine.kept.chats.get(chat)).toMatchObject({ isOver: true });
    expect((await chatsOf(web.engine).list(null)).map((one) => one.chat)).not.toContain(chat);
    await web.write(chat, 'from the browser');
    for (const who of [cleo, ann]) await who.engine.sync();
    expect(await cleo.reads(chat)).toEqual(['me: hello', 'other: from the browser']);
    expect(await ann.reads(chat)).toEqual(['me: from the browser']);
  });

  it.each(partsOf(['old', 'fresh'] as const))(
    'is done once, whenever the application of the %s device ends (part %i)',
    async (which, part) => {
      const run = async (diesAt: number): Promise<number> => {
        world = new World();
        const { ann, ben, chat } = await pair();
        const web = await world.device('ann', 'Browser');
        const dies = which === 'old' ? ann : web;
        const before = dies.moments;
        dies.diesAt = before + diesAt;
        void link(ann, web).catch(() => undefined);
        await world.pass(120);
        const moments = dies.moments - before;
        if (dies.isOver) await dies.restart();
        dies.diesAt = Infinity;
        await world.pass(120);
        if ((await stateOf(web)).state !== 'active') await link(ann, web);
        await world.pass(600);
        expect(await stateOf(web)).toMatchObject({ state: 'active' });
        expect((await devicesOf(ann)).map(({ device }) => device)).toEqual([ann.id, web.id]);
        await ben.write(chat, 'to both');
        await world.pass(60);
        expect(await web.reads(chat)).toEqual(['other: to both']);
        expect(world.unforeseen).toEqual([]);
        return moments;
      };
      await runPart(part, run);
    },
    60_000,
  );
});

describe('several devices of one person', () => {
  it('know each other by name, and a third one is let in by any of them', async () => {
    const { ann, ben, chat, web } = await linked();
    const pad = await world.device('ann', 'iPad');
    await link(web, pad);
    await world.pass(60);
    for (const who of [ann, web, pad]) {
      const devices = await devicesOf(who);
      expect(devices.map(({ device }) => device)).toEqual([ann.id, web.id, pad.id]);
      expect(devices.map(({ isThis }) => isThis)).toEqual([who === ann, who === web, who === pad]);
      expect(devices.map(({ name }) => name)).toEqual(['iPhone', 'Browser', 'iPad']);
    }
    await pad.write(chat, 'from the third');
    await world.pass(60);
    for (const who of [ann, web]) expect(await who.reads(chat)).toContain('me: from the third');
    expect(await ben.reads(chat)).toContain('other: from the third');
  });

  it('read and delete together', async () => {
    const { ann, ben, chat, web } = await linked();
    await ben.write(chat, 'news');
    await world.pass(30);
    expect([ann.chat(chat).unread, web.chat(chat).unread]).toEqual([1, 1]);
    await web.engine.markRead(chat, { chat: chat, order: web.chat(chat).last?.place ?? 0 });
    await world.pass(30);
    expect(ann.chat(chat).unread).toBe(0);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.pass(30);
    expect(await web.reads(chat)).toEqual([]);
    expect(await chatsOf(web.engine).list(null)).toEqual([]);
  });

  it('delete as far as the one that was asked had read, and keep what came after', async () => {
    const { ann, ben, chat, web } = await linked();
    world.office.hasFrames = false;
    await ben.write(chat, 'two');
    await ann.engine.sync();
    await ben.write(chat, 'three');
    // The browser has read further already when the word comes, and once it has not read so far.
    await web.engine.sync();
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.settled();
    await web.engine.sync();
    expect(await web.reads(chat)).toEqual(['other: three']);
    expect(web.chat(chat).unread).toBe(1);
    await ben.write(chat, 'four');
    await ann.engine.sync();
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await ben.write(chat, 'five');
    await web.engine.sync();
    expect(await web.reads(chat)).toEqual(['other: five']);
  });

  it('are looked for as soon as a text goes by a newer list than is known here', async () => {
    const { ann, ben, chat, web } = await linked();
    const pad = await world.device('ann', 'iPad');
    world.office.hasFrames = false;
    await link(web, pad);
    await world.pass(60);
    for (const who of [ann, web, pad]) await who.engine.sync();
    const known = async () =>
      (await ben.engine.core.lists.contact(ann.account, world.office.now)).list?.devices.length;
    expect(await known()).toBeLessThan(3);
    // The server says nothing of a new list, but the text does.
    await ann.write(chat, 'three of us');
    ben.engine.heard(chat, world.office.chats.get(chat)?.envelopes.at(-1)?.place ?? 0);
    await world.pass(60);
    expect(await known()).toBe(3);
  });

  // A browser of an older version says nothing of the invitation, and this phone had stored the chat without it.
  it.each([false, true])(
    'hear which invitation a yes was given to, from an older version: %s',
    async (isOlder) => {
      const { ann, web } = await linked();
      const cat = await world.device('cat');
      const theirs = await cat.engine.begin(ann.account);
      await cat.write(theirs, 'hello from Cat');
      await world.pass(60);
      const open = web.engine.kept.chats.get(theirs)?.status?.request;
      expect(open).toMatchObject({ period: 1 });
      const { chats } = web.engine.core;
      const seal = chats.seal.bind(chats);
      const said: unknown[] = [];
      vi.spyOn(chats, 'seal').mockImplementation((input) => {
        const { content } = input;
        if (content.t !== 'own_chat') return seal(input);
        const { request, ...rest } = content.chat;
        said.push(request);
        return seal(isOlder ? { ...input, content: { t: 'own_chat', chat: rest } } : input);
      });
      if (isOlder) {
        await ann.engine.kept.move((move) => {
          const status = move.chat(theirs)?.status ?? expect.fail();
          const { request, ...before } = status;
          expect(request).not.toBeNull();
          move.changeChat(theirs, { status: before as typeof status });
          return Promise.resolve();
        });
      }
      await web.engine.accept(theirs);
      await world.pass(60);
      expect(said).toEqual([open]);
      expect(ann.engine.kept.chats.get(theirs)?.status).toMatchObject({
        state: 'active',
        request: null,
      });
      await ann.write(theirs, 'hello back');
      await world.pass(60);
      expect(await cat.reads(theirs)).toContain('other: hello back');
    },
  );
  it('accept a request together, by the word of the one that was asked', async () => {
    const { ann, web } = await linked();
    const cleo = await world.device('cleo');
    const chat = await cleo.engine.begin(ann.account);
    await cleo.write(chat, 'hello');
    await world.pass(30);
    const asks = async (who: Device) =>
      (await chatsOf(who.engine).list(null)).find((one) => one.chat === chat)?.isRequest;
    expect([await asks(ann), await asks(web)]).toEqual([true, true]);
    // The server has the yes. What the one device says to the other does not get there yet.
    world.office.fault = (route) => (route.endsWith('/texts') ? 'lost' : null);
    await ann.engine.accept(chat);
    await world.settled();
    await web.engine.sync();
    expect([await asks(ann), await asks(web)]).toEqual([false, true]);
    world.office.fault = () => null;
    await world.pass(600);
    expect(await asks(web)).toBe(false);
    await web.write(chat, 'from the browser');
    await world.pass(30);
    expect(await cleo.reads(chat)).toEqual(['me: hello', 'other: from the browser']);
    // One that is linked later is not asked about her again.
    const pad = await world.device('ann', 'iPad');
    await link(web, pad);
    await world.pass(60);
    expect(await asks(pad)).toBe(false);
    await cleo.write(chat, 'to all');
    await world.pass(60);
    expect(await pad.reads(chat)).toEqual(['other: to all']);
    expect(await asks(pad)).toBe(false);
  });

  it('delete nothing by the word of the server', async () => {
    const { ann, ben, chat, web } = await linked();
    await ben.write(chat, 'two');
    await world.pass(30);
    world.office.hasFrames = false;
    const seen = await web.reads(chat);
    // The server has it from the one device. What that one says to the other does not get there.
    world.office.fault = (route) => (route.endsWith('/texts') ? 'lost' : null);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.settled();
    await web.engine.sync();
    expect(await web.reads(chat)).toEqual(seen);
    world.office.fault = () => null;
    await world.pass(600);
    await web.engine.sync();
    expect(await web.reads(chat)).toEqual([]);
  });

  it('take one of them out, which reads and writes no more', async () => {
    const { ann, ben, chat, web } = await linked();
    await ben.write(chat, 'to both');
    await world.pass(60);
    const seen = await web.reads(chat);
    // The newer one cannot take the older one out by itself.
    await expect(chatsOf(web.engine).removeDevice({ device: ann.id })).rejects.toMatchObject({
      code: 'passkey_needed',
    });
    await chatsOf(ann.engine).removeDevice({ device: web.id });
    await world.pass(60);
    expect((await devicesOf(ann)).map(({ device }) => device)).toEqual([ann.id]);
    expect(await stateOf(web)).toMatchObject({ state: 'removed' });
    await ben.write(chat, 'to one');
    await world.pass(60);
    expect(await ann.reads(chat)).toContain('other: to one');
    expect(await web.reads(chat)).toEqual(seen);
    const members = world.office.chats.get(chat)?.members.map(({ device }) => device) ?? [];
    expect(members).not.toContain(web.id);
  });
});
