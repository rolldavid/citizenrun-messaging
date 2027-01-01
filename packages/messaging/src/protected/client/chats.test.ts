import { afterEach, describe, expect, it } from 'vitest';
import { World, say, settled } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { toBase64Url } from './bytes.ts';
import { askedEngine, chatsOf, chatsThrough } from './chats.ts';
import type { ProtectedChats } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { AskedError } from './one-of-many.ts';
import type { ChatOnScreen, LineStand } from './rows.ts';
import type { LineView } from './views.ts';

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

/** Asked as another page asks: everything crosses over as a copy. */
const from = (device: Device): ProtectedChats => {
  const engine = askedEngine(device.engine);
  return chatsThrough({
    ask: async (name, input) =>
      structuredClone<unknown>(await engine.answer(name, structuredClone(input))),
  });
};
const page = { before: null, limit: 50 };
const words = (lines: readonly LineView[]): string[] =>
  lines.map((line) =>
    line.type !== 'text'
      ? `(${line.type})`
      : `${line.isOwn ? 'me' : 'other'}: ${line.content !== null && 'body' in line.content ? (line.content.body ?? '') : ''} ${line.state}`,
  );

async function pair() {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const [anns, bens] = [from(ann), from(ben)];
  const shown = await anns.chatWith({ person: ben.account });
  const { chat } = shown;
  const asked = { ...shown, person: ann.account };
  await anns.send({
    chat: shown,
    message: world.newMessage(),
    content: say('hello'),
    replyTo: null,
  });
  await settled();
  await bens.sync(null);
  return { ann, ben, anns, bens, chat, shown, asked };
}
async function friends() {
  const all = await pair();
  await all.bens.accept({ chat: all.asked });
  await world.pass(30);
  return all;
}

describe('what a screen draws', () => {
  it('a request, and the same chat after it was accepted', async () => {
    const { ann, anns, bens, chat, asked } = await pair();
    const [request] = await bens.list(null);
    expect(request).toMatchObject({
      onScreen: asked,
      chat,
      kind: 'dm',
      other: ann.account,
      state: 'request',
      isRequest: true,
      unread: 1,
      last: { from: ann.account, isOwn: false, state: null, content: { body: 'hello' } },
    });
    await bens.accept({ chat: asked });
    expect((await bens.list(null))[0]).toMatchObject({ state: 'active', isRequest: false });
    expect(await anns.list(null)).toMatchObject([{ state: 'active', last: { state: 'sent' } }]);
    expect(await anns.device(null)).toMatchObject({ state: 'active', round: 'ready' });
  });

  it('a new chat is in the list with its first word, and not before', async () => {
    const ann = await world.device('ann');
    const chats = from(ann);
    const person = world.account('ben');
    const shown = await chats.chatWith({ person });
    expect(await chats.list(null)).toEqual([]);
    expect(await chats.thread({ chat: shown, ...page })).toMatchObject({
      lines: [],
      hasBefore: false,
    });
    await chats.send({
      chat: shown,
      message: world.newMessage(),
      content: say('hi'),
      replyTo: null,
    });
    await settled();
    expect(await chats.list(null)).toMatchObject([{ other: person, last: { state: 'waiting' } }]);
    const thread = await chats.thread({ chat: shown, ...page });
    expect(thread?.lines).toMatchObject([{ state: 'waiting', waitsFor: 'no_protected_device' }]);
  });

  it('"Waiting to send", "Not sent" with the reason, and both ways out of it', async () => {
    const { anns, bens, shown, asked } = await friends();
    const [waits, refused, thrown] = [world.newMessage(), world.newMessage(), world.newMessage()];
    const lines = async (chats: ProtectedChats) =>
      (await chats.thread({ chat: chats === anns ? shown : asked, ...page }))?.lines ?? [];
    world.office.fault = () => 'lost';
    await anns.send({
      chat: shown,
      message: waits,
      content: say('later'),
      replyTo: null,
    });
    await settled();
    expect(words(await lines(anns))).toEqual(['me: hello sent', 'me: later waiting']);
    expect((await anns.list(null))[0]?.last).toMatchObject({ message: waits, state: 'waiting' });
    world.office.fault = () => null;
    await world.pass(600);
    expect(words(await lines(anns))).toEqual(['me: hello sent', 'me: later sent']);
    expect((await anns.list(null))[0]?.last).toMatchObject({ message: waits, state: 'sent' });

    world.office.fault = (route) =>
      route.endsWith('/texts') ? new ServerRefusal(403, 'not_allowed') : null;
    await anns.send({
      chat: shown,
      message: refused,
      content: say('no'),
      replyTo: null,
    });
    await anns.send({
      chat: shown,
      message: thrown,
      content: say('gone'),
      replyTo: null,
    });
    await settled();
    expect((await lines(anns)).slice(2)).toMatchObject([
      { state: 'refused', refusal: 'not_allowed' },
      { state: 'refused', refusal: 'not_allowed' },
    ]);
    world.office.fault = () => null;
    expect(await anns.discard({ message: thrown })).toBe(true);
    await anns.sendAgain({ message: refused });
    await world.pass(30);
    expect(words(await lines(anns)).slice(2)).toEqual(['me: no sent']);
    expect(words(await lines(bens)).slice(2)).toEqual(['other: no read']);
  });

  it('pages of a long chat, each line once', async () => {
    const { ann, anns, chat, shown } = await friends();
    for (let at = 0; at < 12; at += 1) await ann.write(chat, String(at));
    const seen: string[] = [];
    let before: LineStand | null = null;
    for (;;) {
      const thread = await anns.thread({ chat: shown, before, limit: 5 });
      seen.unshift(...words(thread?.lines ?? []));
      if (thread?.hasBefore !== true) break;
      before = thread.lines[0]?.stands ?? null;
    }
    expect(seen).toEqual([
      'me: hello sent',
      ...Array.from({ length: 12 }, (_, at) => `me: ${String(at)} sent`),
    ]);
  });

  it('what is missing stands above the text that tells of it', async () => {
    const { ann, ben, chat, asked } = await friends();
    ben.kill();
    for (const word of ['one', 'two']) await ann.write(chat, word);
    const queue = world.office.chats.get(chat);
    world.office.end(chat, (queue?.envelopes.at(-1)?.place ?? 0) - 1);
    const start = world.office.now;
    world.office.now += 3 * 86_400;
    await ben.restart();
    const thread = await from(ben).thread({ chat: asked, ...page });
    expect(words(thread?.lines ?? [])).toEqual([
      'other: hello read',
      '(missing)',
      'other: two read',
    ]);
    const missing = thread?.lines[1];
    if (missing?.type !== 'missing') throw new Error('no such line');
    expect(missing.from).toBeLessThanOrEqual(start);
    expect(missing.to).toBeGreaterThanOrEqual(missing.from);
  });

  it('an answer shows what it answers, until that is taken away', async () => {
    const { anns, bens, chat, shown, asked } = await friends();
    const [question, answer] = [world.newMessage(), world.newMessage()];
    await anns.send({
      chat: shown,
      message: question,
      content: say('when?'),
      replyTo: null,
    });
    await world.pass(10);
    await bens.send({
      chat: asked,
      message: answer,
      content: say('at five'),
      replyTo: question,
    });
    await world.pass(10);
    const last = async () => (await bens.thread({ chat: asked, ...page }))?.lines.at(-1);
    expect(await last()).toMatchObject({
      replyTo: { message: question, content: { body: 'when?' } },
    });

    // Until the server has the word of it, the text stands there and says that it is going.
    world.office.fault = () => 'lost';
    await anns.remove({ chat: shown, message: question });
    await settled();
    const taken = (await anns.thread({ chat: shown, ...page }))?.lines[1];
    expect(taken).toMatchObject({ state: 'sent', removal: 'waiting' });
    world.office.fault = () => null;
    await world.pass(600);
    expect((await anns.thread({ chat: shown, ...page }))?.lines[1]).toMatchObject({
      state: 'removed',
      content: null,
      removal: null,
    });
    expect(await last()).toMatchObject({ replyTo: { message: question, content: null } });
    // The bytes are gone from the server as well.
    const queue = world.office.chats.get(chat)?.envelopes ?? [];
    expect(queue.find(({ message }) => message === question)?.bytes).toBeNull();
  });

  it('what nobody has seen stays when the conversation is deleted', async () => {
    const { ann, ben, bens, chat, asked } = await friends();
    await ann.write(chat, 'seen');
    await world.pass(10);
    const onScreen = (await bens.thread({ chat: asked, ...page }))?.lines.at(-1);
    if (onScreen === undefined) throw new Error('nothing is there');
    // It comes in between the last look and the press.
    await ann.write(chat, 'and one more thing');
    await world.pass(10);
    await bens.deleteChat({ chat: asked, upTo: onScreen.stands });
    await world.pass(10);
    expect(await ben.reads(chat)).toEqual(['other: and one more thing']);
    expect(ben.chat(chat)).toMatchObject({ unread: 1, isCleared: false });
    // From a list there is no such line: all of it goes.
    await bens.deleteChat({ chat: asked });
    expect(await ben.reads(chat)).toEqual([]);
  });

  it('what is unread goes down as far as somebody has read', async () => {
    const { ann, ben, bens, chat, asked } = await friends();
    for (const word of ['one', 'two', 'three']) await ann.write(chat, word);
    await world.pass(10);
    const thread = await bens.thread({ chat: asked, ...page });
    expect(thread?.chat.unread).toBe(4);
    const second = thread?.lines[1];
    if (second?.type !== 'text') throw new Error('no such line');
    await bens.markRead({ chat: asked, upTo: second.stands });
    expect(ben.chat(chat).unread).toBe(2);
    await bens.markRead({ chat: asked, upTo: { chat, order: 1 } });
    expect(ben.chat(chat).unread).toBe(2);
    await bens.markRead({
      chat: asked,
      upTo: { chat, order: ben.chat(chat).last?.place ?? 0 },
    });
    expect((await bens.list(null))[0]?.unread).toBe(0);
  });

  it('nobody stands above all others by writing from tomorrow', async () => {
    const { ann, ben, bens, chat } = await friends();
    const { period, epoch, envelope } = await ann.engine.core.chats.seal({
      chat,
      message: world.newMessage(),
      time: world.office.now + 90 * 86_400,
      replyTo: null,
      content: say('from the future'),
      files: [],
    });
    const queue = world.office.chats.get(chat);
    queue?.envelopes.push({
      place: queue.envelopes.length + 1,
      kind: 'text',
      period,
      epoch,
      message: world.newMessage(),
      bytes: toBase64Url(envelope),
      removeHash: null,
      at: world.office.now,
    });
    await ben.engine.sync();
    expect((await bens.list(null))[0]?.last?.time).toBeLessThanOrEqual(world.office.now);
  });
});

describe('Block and Report', () => {
  it('hides the chat at once, and brings it back', async () => {
    const { ann, ben, bens, asked } = await friends();
    world.office.fault = () => 'lost';
    await bens.block({ person: ann.account, isBlocked: true });
    expect(await bens.list(null)).toEqual([]);
    expect(await bens.thread({ chat: asked, ...page })).toBeNull();
    world.office.fault = () => null;
    await world.pass(600);
    expect([...world.office.blocks]).toEqual([`${ben.account} ${ann.account}`]);
    await ben.restart();
    expect(await from(ben).list(null)).toEqual([]);
    await from(ben).block({ person: ann.account, isBlocked: false });
    await world.pass(30);
    expect(await from(ben).list(null)).toHaveLength(1);
    expect(world.office.blocks.size).toBe(0);
  });

  it.each(['unanswered', new ServerRefusal(500, 'internal')] as const)(
    'a report that fails holds up no block, and is sent again quietly, once: %s',
    async (how) => {
      const { ann, ben, bens } = await pair();
      const id = world.newId();
      world.office.fault = (route) => (route.endsWith('-reports') ? how : null);
      await bens.report({ id, person: ann.account });
      await settled();
      expect(world.office.blocks.size).toBe(1);
      expect(await bens.list(null)).toEqual([]);
      world.office.fault = () => null;
      await world.pass(600);
      expect([...world.office.reports]).toEqual([[id, ann.account]]);
      world.office.asked();
      await ben.restart();
      await world.pass(600);
      expect(world.office.asked().filter((route) => route.endsWith('-reports'))).toEqual([]);
    },
  );

  it('a block that fails is told again by itself, though nothing else happens', async () => {
    const answer = { fails: false };
    const host = world.office.host.bind(world.office);
    world.office.host = (session) => {
      const own = host(session);
      const no = () => Promise.reject(new ServerRefusal(500, 'internal'));
      return { ...own, block: (...input) => (answer.fails ? no() : own.block(...input)) };
    };
    const { ann, ben, bens } = await pair();
    world.office.hasFrames = false;
    answer.fails = true;
    await bens.block({ person: ann.account, isBlocked: true });
    await settled();
    expect(world.office.blocks.size).toBe(0);
    answer.fails = false;
    await world.pass(600);
    expect([...world.office.blocks]).toEqual([`${ben.account} ${ann.account}`]);
  });

  it('takes over what the application knows of blocks, but for the last word of this device', async () => {
    const { ann, bens } = await friends();
    await bens.setBlocked({ asked: await bens.beforeBlocked(null), people: [ann.account] });
    expect(await bens.list(null)).toEqual([]);
    world.office.fault = () => 'lost';
    await bens.setBlocked({ asked: await bens.beforeBlocked(null), people: [] });
    await bens.block({ person: ann.account, isBlocked: true });
    await bens.setBlocked({ asked: await bens.beforeBlocked(null), people: [] });
    expect(await bens.list(null)).toEqual([]);
  });
});

describe('Compare', () => {
  it('both people see the same numbers, and "They match" is remembered', async () => {
    const { ann, ben, anns, bens, shown } = await friends();
    const [one, two] = [
      await anns.numbers({ person: ben.account }),
      await bens.numbers({ person: ann.account }),
    ];
    expect(one.digits).toEqual(two.digits);
    expect(one.person.compared).toBeNull();
    const at = world.office.now;
    expect(await anns.match({ person: ben.account, code: one.code })).toMatchObject({
      compared: { at, stillTrue: true },
    });
    const thread = await anns.thread({ chat: shown, ...page });
    expect(thread?.people).toMatchObject([{ account: ben.account, compared: { stillTrue: true } }]);
    expect((await bens.scan({ person: ann.account, code: one.code })).matches).toBe(true);
    expect((await bens.scan({ person: ann.account, code: 'something else' })).matches).toBe(false);
    await ann.restart();
    expect((await from(ann).numbers({ person: ben.account })).person.compared?.at).toBe(at);
  });
});

describe('a question that fails', () => {
  it('sends nothing to anybody but the person whose name stands over the chat', async () => {
    const { ann, anns, bens, chat, shown, asked } = await friends();
    const text = { message: world.newMessage(), content: say('hello'), replyTo: null };
    const message = (await anns.thread({ chat: shown, ...page }))?.lines[0];
    const others: ChatOnScreen[] = [
      ...[world.account('eve'), ann.account, null].map((person) => ({ ...shown, person }) as const),
      { kind: 'group', chat },
    ];
    for (const other of others) {
      const said = {
        send: () => anns.send({ chat: other, ...text }),
        thread: () => anns.thread({ chat: other, ...page }),
        accept: () => anns.accept({ chat: other }),
        deleteChat: () => anns.deleteChat({ chat: other }),
        markRead: () => anns.markRead({ chat: other, upTo: { chat, order: 1 } }),
        remove: () =>
          anns.remove({
            chat: other,
            message: message?.type === 'text' ? message.message : expect.fail(),
          }),
      };
      for (const say of Object.values(said)) {
        await expect(say()).rejects.toEqual(new AskedError('wrong_person'));
      }
    }
    await world.pass(60);
    expect((await bens.thread({ chat: asked, ...page }))?.lines).toHaveLength(1);
  });

  it('takes no text whose id was not made for it', async () => {
    const { anns, shown } = await friends();
    const text = { chat: shown, content: say('hello'), replyTo: null };
    await expect(anns.send({ ...text, message: world.newId() })).rejects.toEqual(
      new AskedError('message_id_invalid'),
    );
    expect(await anns.thread({ chat: shown, ...page })).toMatchObject({
      lines: [{ type: 'text' }],
    });
  });

  it('says so with a code and none of the words', async () => {
    const { anns, bens, chat, shown } = await pair();
    world.office.fault = () => 'lost';
    const unknown = world.newMessage();
    await expect(
      anns.send({
        chat: { ...shown, chat: unknown },
        message: unknown,
        content: say('a secret'),
        replyTo: null,
      }),
    ).rejects.toEqual(new AskedError('unknown_chat'));
    const engine = askedEngine(world.devices[0]?.engine ?? expect.fail());
    await expect(engine.answer('constructor', null)).rejects.toEqual(
      new AskedError('unknown_question'),
    );
    expect(await bens.list(null)).toHaveLength(1);
    expect(chat).not.toBe(unknown);
  });

  it('answers in the page of the engine as it does in the others', async () => {
    const { ann, anns } = await friends();
    expect(await chatsOf(ann.engine).list(null)).toEqual(await anns.list(null));
  });
});
