import { afterEach, describe, expect, it } from 'vitest';
import { World } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import type { ProtectedCore, Uuid } from '../types.ts';
import { chatsOf } from './chats.ts';
import { ServerRefusal } from './http-post.ts';
import { CLIENT_PACE } from './pace.ts';

// Ann has lost her phone with what it had not put into the copy, and comes back with her passkey. What Ben wrote to
// that phone goes once more by itself, from the device he wrote it on, to her and to nobody else.

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});

type Three = { ann: Device; ben: Device; chat: Uuid; id: Uuid; account: Uuid };
async function talk(): Promise<Three> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  await ann.engine.places.addPasskey(ann.touch(1));
  await world.pass(600);
  return { ann, ben, chat, id: ann.id, account: ann.account };
}
/** Her phone is lost, and Ben writes to it. */
async function lost(...bodies: string[]): Promise<Three> {
  const all = await talk();
  all.ann.kill();
  for (const body of bodies) {
    await all.ben.write(all.chat, body);
    await world.pass(60);
  }
  await world.pass(3_600);
  return all;
}
/** She comes back, and he opens the application: his device lets hers in, and nothing could go before that. */
async function comesBack(
  id: Uuid | null,
  ben: Device | null,
  name = 'New browser',
): Promise<Device> {
  const fresh = await world.device('ann', name);
  await fresh.engine.places.comeBack(fresh.touch(1), id);
  await world.pass(60);
  await ben?.engine.look();
  return fresh;
}
const linesOf = async (who: Device, chat: Uuid) => {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 200,
  });
  return (thread?.lines ?? []).flatMap((line) => (line.type === 'text' ? [line] : []));
};
const bodyOf = (content: unknown): string => (content as { body?: string } | null)?.body ?? '-';
const words = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await linesOf(who, chat)).map(({ content }) => bodyOf(content));
const find = async (who: Device, chat: Uuid, body: string) =>
  (await linesOf(who, chat)).find(({ content }) => bodyOf(content) === body);
const readAll = async (who: Device, chat: Uuid): Promise<void> => {
  const thread = await chatsOf(who.engine).thread({
    chat: who.shown(chat),
    before: null,
    limit: 200,
  });
  const end = thread?.lines.at(-1);
  if (end === undefined) throw new Error('Nothing is there.');
  await chatsOf(who.engine).markRead({ chat: who.shown(chat), upTo: end.stands });
  await world.pass(60);
};
const unreadOf = async (who: Device, chat: Uuid): Promise<number> =>
  (await chatsOf(who.engine).list(null)).find((one) => one.chat === who.shown(chat).chat)?.unread ??
  -1;
const sentBy = (who: Device): number =>
  world.office.asked(who.account).filter((route) => route === 'POST /chat-queues/{id}/texts')
    .length;

describe('what was written to a phone that is lost', () => {
  it.each(['in its place', 'beside it'])(
    'comes by itself, at its time and unread (%s)',
    async (how) => {
      const { ben, chat, id } = await lost('to the lost phone');
      const fresh = await comesBack(how === 'in its place' ? id : null, ben);
      await world.pass(600);
      expect(await words(fresh, chat)).toEqual(['one', 'two', 'to the lost phone']);
      expect(await unreadOf(fresh, chat)).toBe(1);
      const [there, here] = [
        await find(fresh, chat, 'to the lost phone'),
        await find(ben, chat, 'to the lost phone'),
      ];
      expect(there?.time).toBe(here?.time);
      // Nothing moves on his screen, and "Sent" stays until she has read it.
      expect(await words(ben, chat)).toEqual(['one', 'two', 'to the lost phone']);
      expect(here).toMatchObject({ state: 'sent', isSeen: false, mayBeUnread: false });
      await readAll(fresh, chat);
      await world.pass(600);
      expect(await unreadOf(fresh, chat)).toBe(0);
      expect(await find(ben, chat, 'to the lost phone')).toMatchObject({
        isSeen: true,
        mayBeUnread: false,
      });
    },
  );

  it('stands at its time also after the next return, whatever his clock says', async () => {
    const all = await talk();
    const { ann, ben, chat } = all;
    await ann.write(chat, 'before');
    await world.pass(30);
    ann.kill();
    await ben.write(chat, 'to the lost phone');
    await world.pass(3_600);
    const fresh = await comesBack(all.id, ben);
    await world.pass(600);
    await fresh.write(chat, 'after');
    await world.pass(3_600);
    const before = await words(fresh, chat);
    expect(before).toEqual(['one', 'two', 'before', 'to the lost phone', 'after']);
    const second = fresh.id;
    fresh.kill();
    const third = await comesBack(second, ben, 'Third browser');
    await world.pass(3_600);
    expect(await words(third, chat)).toEqual(before);
  });

  it('comes by itself also when she writes before he has opened anything', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const fresh = await comesBack(id, null);
    await fresh.write(chat, 'I am back');
    await world.pass(60);
    await ben.engine.look();
    await world.pass(600);
    expect((await words(fresh, chat)).sort()).toEqual(
      ['I am back', 'one', 'to the lost phone', 'two'].sort(),
    );
    expect(await words(ben, chat)).toEqual(['one', 'two', 'to the lost phone', 'I am back']);
  });

  it('stays where it is when it was written for other keys than those of her list now', async () => {
    const { ben, chat, id } = await lost('for other keys', 'for these');
    const { kept } = ben.engine;
    await kept.move(async (move) => {
      for (const { order, line } of await move.lines(kept.chatOf(chat))) {
        if (line.type !== 'text' || bodyOf(line.content) !== 'for other keys') continue;
        // Nothing else says so: this check alone has to hold.
        move.putText({ ...line, sealedFor: '0'.repeat(96) }, order);
      }
    });
    const fresh = await comesBack(id, ben);
    await world.pass(600);
    expect(await words(fresh, chat)).toEqual(['one', 'two', 'for these']);
    expect(await find(ben, chat, 'for other keys')).toMatchObject({ mayBeUnread: true });
    const all = (await kept.lines(kept.chatOf(chat))).flatMap(({ line }) =>
      line.type === 'text' && bodyOf(line.content) === 'for other keys' ? [line] : [],
    );
    expect(all.map(({ goesTo, sentAgainAs }) => [goesTo, sentAgainAs])).toEqual([
      [undefined, undefined],
    ]);
  });

  it.each(['Ben', 'Ann'])(
    'goes once for a device, also when %s begins the chat anew',
    async (who) => {
      const { ben, chat, id } = await lost('to the lost phone');
      const fresh = await comesBack(id, ben);
      await world.pass(600);
      expect(await words(fresh, chat)).toEqual(['one', 'two', 'to the lost phone']);
      await world.pass(2 * 86_400);
      world.office.chats.delete(chat);
      world.office.asked();
      // Her text comes later than her beginning: it would be an answer, and nothing would be in doubt.
      world.office.fault = (route, device) =>
        device === fresh.id && route === 'POST /chat-queues/{id}/texts' ? 'lost' : null;
      await (who === 'Ben' ? ben : fresh).write(chat, 'after the loss');
      await world.pass(600);
      world.office.fault = () => null;
      await world.pass(3_600);
      expect(sentBy(ben)).toBe(who === 'Ben' ? 1 : 0);
      expect(await words(fresh, chat)).toEqual([
        'one',
        'two',
        'to the lost phone',
        'after the loss',
      ]);
    },
  );

  it('goes once for a device, also when that one begins a new period later', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const fresh = await comesBack(id, ben);
    await world.pass(600);
    expect(await words(fresh, chat)).toEqual(['one', 'two', 'to the lost phone']);
    // She is away so long that the server has thrown away a change she has not read.
    fresh.kill();
    world.office.now += 15 * 86_400;
    await ben.restart();
    await ben.write(chat, 'while she was away');
    const { envelopes = [] } = world.office.chats.get(chat) ?? {};
    world.office.end(chat, envelopes.findLast(({ kind }) => kind === 'change')?.place ?? 0);
    await fresh.restart();
    for (let hour = 0; hour < 12; hour += 1) await world.pass(3_600);
    expect(ben.chat(chat).status).toMatchObject({ state: 'active', period: 2 });
    const { kept } = ben.engine;
    const times = (await kept.lines(kept.chatOf(chat))).filter(
      ({ line }) => line.type === 'text' && bodyOf(line.content) === 'to the lost phone',
    );
    expect(times).toHaveLength(2);
    // What she has never had goes now, and nothing that she has.
    expect((await words(fresh, chat)).filter((body) => body !== 'while she was away')).toEqual([
      'one',
      'two',
      'to the lost phone',
    ]);
    expect(await words(fresh, chat)).toContain('while she was away');
  });

  it('keeps nobody waiting who came back, also when nothing was left to answer', async () => {
    const { ann, ben, chat } = await talk();
    await ann.write(chat, 'she wrote last');
    await world.pass(600);
    // Her phone is off for good, and she has not said that it is lost: it stays on her list.
    ann.kill();
    const fresh = await comesBack(null, ben);
    await fresh.write(chat, 'from the new browser');
    await world.pass(600);
    expect(await words(ben, chat)).toEqual([
      'one',
      'two',
      'she wrote last',
      'from the new browser',
    ]);
    expect(await find(fresh, chat, 'from the new browser')).toMatchObject({ state: 'sent' });
  });

  it.each(['lost', 'refused', 'internal'])(
    'keeps nobody else waiting while her list cannot be had: %s',
    async (how) => {
      const { ann, ben, chat } = await talk();
      const cid = await world.device('cid');
      const other = await ben.engine.begin(cid.account);
      await ben.write(other, 'hello');
      await world.pass(60);
      await chatsOf(cid.engine).accept({ chat: cid.shown(other) });
      await ann.write(chat, 'she wrote last');
      await world.pass(600);
      ann.kill();
      let isPutOff = true;
      world.office.fault = (route, device) => {
        if (device !== ben.id) return null;
        // This text goes with a later round, and not at once when it is written.
        if (isPutOff && route === 'POST /chat-queues/{id}/texts') {
          return new ServerRefusal(429, 'rate_limited', 30);
        }
        if (route !== 'POST /chat-identities') return null;
        if (how === 'lost') return 'lost';
        return how === 'refused'
          ? new ServerRefusal(400, 'validation_failed')
          : new ServerRefusal(500, 'internal');
      };
      const fresh = await comesBack(null, ben);
      await ben.write(other, 'for the other one');
      isPutOff = false;
      world.office.asked();
      await world.pass(600);
      expect(await words(cid, other)).toEqual(['hello', 'for the other one']);
      const asked = world.office.asked(ben.account);
      expect(asked.filter((route) => route === 'POST /chat-identities').length).toBeLessThan(20);
      // And it follows her list once it can be had.
      world.office.fault = () => null;
      await fresh.write(chat, 'from the new browser');
      await world.pass(2 * 3_600);
      expect(await words(ben, chat)).toContain('from the new browser');
    },
  );

  it('is not seen because it came out of the copy, where nobody had opened it', async () => {
    const { ann, ben, chat, id } = await talk();
    await ben.write(chat, 'on her phone');
    await world.pass(60);
    await world.pass(3_600);
    ann.kill();
    const fresh = await comesBack(id, ben);
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['one', 'two', 'on her phone']);
    expect(await find(ben, chat, 'on her phone')).toMatchObject({ isSeen: false });
    await ben.write(chat, 'a later one');
    await world.pass(60);
    await readAll(fresh, chat);
    expect(await find(ben, chat, 'a later one')).toMatchObject({ isSeen: true });
    expect(await find(ben, chat, 'on her phone')).toMatchObject({ isSeen: true });
  });

  it('follows no list on which nobody came back, and asks for it once', async () => {
    const { ann, ben, chat } = await talk();
    await ann.write(chat, 'she wrote last');
    await world.pass(600);
    const web = await world.device('ann', 'Second browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    // Her phone goes before it has brought the other one into the chat.
    world.office.fault = (route, device) =>
      device === ann.id && route === 'POST /chat-queues/{id}/changes' ? 'lost' : null;
    await chatsOf(ann.engine).connect({ request });
    world.office.asked();
    await world.pass(3_600);
    const asked = world.office.asked(ben.account);
    expect(asked).not.toContain('POST /chat-queues/{id}/changes');
    expect(asked.filter((route) => route === 'POST /chat-identities').length).toBeLessThan(3);
  });

  it('goes to nobody who came by the code of another device', async () => {
    const { ann, ben, chat } = await talk();
    await ben.write(chat, 'not answered');
    await world.pass(60);
    world.office.asked();
    const web = await world.device('ann', 'Second browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    const { request } = await chatsOf(ann.engine).readCode({ text });
    await chatsOf(ann.engine).connect({ request });
    await world.pass(600);
    await ben.engine.look();
    await world.pass(600);
    expect(web.engine.device.state).toBe('active');
    expect(sentBy(ben)).toBe(0);
    expect(await find(ben, chat, 'not answered')).toMatchObject({ mayBeUnread: false });
  });

  it('stands for him where it stood also after a return of his own', async () => {
    const all = await talk();
    const { ben, chat } = all;
    await ben.engine.places.addPasskey(ben.touch(5));
    all.ann.kill();
    await ben.write(chat, 'to the lost phone');
    await world.pass(3_600);
    const fresh = await comesBack(all.id, null);
    await fresh.write(chat, 'I am back');
    await world.pass(60);
    await ben.engine.look();
    await world.pass(3_600);
    const before = await words(ben, chat);
    expect(before).toEqual(['one', 'two', 'to the lost phone', 'I am back']);
    const id = ben.id;
    ben.kill();
    const again = await world.device('ben', 'His new one');
    await again.engine.places.comeBack(again.touch(5), id);
    await world.pass(3_600);
    expect(await words(again, chat)).toEqual(before);
  });

  it('goes to nobody whom a lying server puts in her place, with a passkey and a device that came back', async () => {
    const { ben, chat, account } = await lost('for Ann alone');
    // Somebody else with her id, who did all that she would have done.
    const other = new World();
    // Keys of its own, and not those of the real one.
    for (const name of ['dora', 'emil', 'fritz']) await other.device(name);
    const first = await other.device('ann');
    await other.pass(60);
    await first.engine.places.addPasskey(first.touch(1));
    await other.pass(60);
    const ids = [first.id];
    first.kill();
    const second = await other.device('ann', 'False browser');
    await second.engine.places.comeBack(second.touch(1), null);
    await other.pass(60);
    const { entries = [] } = other.office.people.get(account) ?? {};
    world.office.people.set(account, { entries: [...entries], version: 9_000 });
    for (const one of world.office.chats.values()) {
      if (one.people.has(account)) one.people.set(account, 9_000);
    }
    for (const device of [...ids, second.id]) {
      world.office.packages.set(device, other.office.packages.get(device) ?? []);
    }
    world.office.asked();
    await ben.write(chat, 'later');
    await world.pass(3 * 3_600);
    const contact = await ben.engine.core.lists.contact(account, world.office.now);
    expect(contact.identityChangedAt).not.toBeNull();
    expect(contact.list?.devices.map(({ device }) => device)).toContain(second.id);
    // "Later" is the only one that stands in the chat since. The other has left under no other id either.
    const all = await ben.engine.kept.lines(ben.engine.kept.chatOf(chat));
    const texts = all.flatMap(({ line }) => (line.type === 'text' ? [line] : []));
    const since = texts.filter(({ sealedFor }) => sealedFor === contact.list?.identity);
    expect(since.map(({ content }) => bodyOf(content))).toEqual(['later']);
    expect(
      texts.filter((one) => one.goesTo !== undefined || one.sentAgainAs !== undefined),
    ).toEqual([]);
    expect(await find(ben, chat, 'for Ann alone')).toMatchObject({
      mayBeUnread: true,
      isSeen: false,
    });
  });

  it('goes once for each device that came back, and never twice on her screen', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const fresh = await comesBack(id, ben);
    await world.pass(600);
    world.office.asked();
    await world.pass(6 * 3_600);
    expect(sentBy(ben)).toBe(0);
    // That one is lost too before anything of it is in the copy.
    const second = fresh.id;
    fresh.kill();
    const third = await comesBack(second, ben, 'Third');
    await world.pass(2 * 3_600);
    expect(await words(third, chat)).toEqual(['one', 'two', 'to the lost phone']);
    expect(await words(ben, chat)).toEqual(['one', 'two', 'to the lost phone']);
  });

  it('is there once when the old phone turns up again', async () => {
    const { ann, ben, chat } = await lost('to the lost phone');
    const fresh = await comesBack(null, ben);
    await world.pass(600);
    await ann.restart();
    await world.pass(3 * 3_600);
    for (const who of [ann, fresh, ben]) {
      expect(await words(who, chat)).toEqual(['one', 'two', 'to the lost phone']);
    }
  });

  it('is gone everywhere when it is taken back after it went once more', async () => {
    const { ann, ben, chat } = await lost('to the lost phone');
    const fresh = await comesBack(null, ben);
    await world.pass(600);
    const line = await find(ben, chat, 'to the lost phone');
    await ben.engine.remove(ben.shown(chat), line?.message ?? '');
    await world.pass(60);
    await ann.restart();
    await world.pass(3 * 3_600);
    for (const who of [ann, fresh, ben]) {
      expect(await words(who, chat)).not.toContain('to the lost phone');
    }
  });

  it('does not go when it was taken back before', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const line = await find(ben, chat, 'to the lost phone');
    await ben.engine.remove(ben.shown(chat), line?.message ?? '');
    await world.pass(60);
    const fresh = await comesBack(id, ben);
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['one', 'two']);
  });

  it('can be answered, and the answer names it on both sides', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const fresh = await comesBack(id, ben);
    await world.pass(600);
    const there = await find(fresh, chat, 'to the lost phone');
    await fresh.engine.send({
      ...{ chat: fresh.shown(chat).chat, message: world.newMessage() },
      ...{ replyTo: there?.message ?? null, content: { t: 'text', body: 'an answer', files: [] } },
    });
    await world.pass(60);
    for (const who of [fresh, ben]) {
      const answer = await find(who, chat, 'an answer');
      const named = await find(who, chat, 'to the lost phone');
      expect(answer?.replyTo).toMatchObject({ message: named?.message });
      expect(bodyOf(answer?.replyTo?.content)).toBe('to the lost phone');
    }
  });

  it('lets an answer that Ben gave to it himself find it', async () => {
    const { ben, chat, id } = await lost('to the lost phone');
    const before = await find(ben, chat, 'to the lost phone');
    const fresh = await comesBack(id, ben);
    await world.pass(600);
    await ben.engine.send({
      ...{ chat: ben.shown(chat).chat, message: world.newMessage() },
      ...{ replyTo: before?.message ?? null, content: { t: 'text', body: 'and this', files: [] } },
    });
    await world.pass(60);
    const answer = await find(fresh, chat, 'and this');
    expect(bodyOf(answer?.replyTo?.content)).toBe('to the lost phone');
  });

  it('goes a few at a time, and a text he writes now does not wait behind them', async () => {
    const many = Array.from({ length: 20 }, (_, n) => `text ${n}`);
    const { ben, chat, id } = await lost(...many);
    const fresh = await comesBack(id, ben);
    world.office.asked();
    for (let n = 0; n < 60 && sentBy(ben) === 0; n += 1) await world.pass(1);
    expect((await words(fresh, chat)).length).toBeLessThan(2 + many.length);
    await ben.write(chat, 'now');
    await world.pass(CLIENT_PACE.returnedAgainSeconds);
    expect(await words(fresh, chat)).toContain('now');
    expect((await words(fresh, chat)).length).toBeLessThan(3 + many.length);
    await world.pass(600);
    expect(await words(fresh, chat)).toEqual(['one', 'two', ...many, 'now']);
    expect(await words(ben, chat)).toEqual(['one', 'two', ...many, 'now']);
    expect(await unreadOf(fresh, chat)).toBe(many.length + 1);
  });

  it('goes on after a restart in between', async () => {
    const many = Array.from({ length: 8 }, (_, n) => `text ${n}`);
    const { ben, chat, id } = await lost(...many);
    const fresh = await comesBack(id, ben);
    await world.pass(25);
    await ben.restart();
    await world.pass(1_200);
    expect(await words(fresh, chat)).toEqual(['one', 'two', ...many]);
  });

  it('comes from the device he wrote it on, and from no other of his', async () => {
    const { ann, ben, chat, id } = await talk();
    const laptop = await world.device('ben', 'Laptop');
    const { text } = await chatsOf(laptop.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(600);
    ann.kill();
    await ben.write(chat, 'from the phone');
    await world.pass(60);
    ben.kill();
    const fresh = await comesBack(id, laptop);
    await world.pass(3_600);
    expect(await words(fresh, chat)).not.toContain('from the phone');
    expect(await find(laptop, chat, 'from the phone')).toMatchObject({ mayBeUnread: true });
    await ben.restart();
    await world.pass(600);
    for (const who of [fresh, ben, laptop]) {
      expect((await words(who, chat)).filter((body) => body === 'from the phone')).toHaveLength(1);
    }
    expect(await find(laptop, chat, 'from the phone')).toMatchObject({ mayBeUnread: false });
  });

  it('does not come into a conversation that she has deleted since', async () => {
    const { ann, ben, chat, id } = await talk();
    await ben.write(chat, 'three');
    await world.pass(60);
    await chatsOf(ann.engine).deleteChat({ chat: ann.shown(chat) });
    await world.pass(600);
    ann.kill();
    await ben.write(chat, 'four');
    await world.pass(600);
    const fresh = await comesBack(id, ben);
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['four']);
  });

  it('is not sent by itself after thirty days', async () => {
    const { ben, chat, id } = await lost('an old one');
    await world.pass(CLIENT_PACE.wordsAgainSeconds + 3_600);
    const fresh = await comesBack(id, ben);
    await world.pass(3_600);
    expect(await words(fresh, chat)).not.toContain('an old one');
    expect(await find(ben, chat, 'an old one')).toMatchObject({ mayBeUnread: true });
  });
});

// What is deleted is what stood on a screen of hers, and nothing else.
describe('a conversation she deletes after she came back', () => {
  const deletes = (who: Device, chat: Uuid) =>
    chatsOf(who.engine).deleteChat({ chat: who.shown(chat) });

  it.each(['only looks', 'writes first', 'deletes in the first second'])(
    'leaves out nothing that she never saw, a week later: she %s',
    async (how) => {
      const { ben, chat, id } = await lost('meet me at nine', 'bring the keys');
      ben.kill();
      const fresh = await comesBack(id, null);
      await world.pass(how === 'deletes in the first second' ? 1 : 86_400);
      if (how === 'writes first') {
        await fresh.write(chat, 'I am back');
        await world.pass(60);
      }
      await deletes(fresh, chat);
      await world.pass(7 * 86_400);
      await ben.restart();
      await world.pass(3_600);
      expect(await words(fresh, chat)).toEqual(['meet me at nine', 'bring the keys']);
      expect(await unreadOf(fresh, chat)).toBe(2);
      // He does not read "Seen" before she has.
      expect(await find(ben, chat, 'meet me at nine')).toMatchObject({ isSeen: false });
      await readAll(fresh, chat);
      expect(await find(ben, chat, 'meet me at nine')).toMatchObject({ isSeen: true });
    },
  );

  it.each(['opened', 'never opened'])(
    'takes it from her other device too, before he has let anybody in: there it was %s',
    async (how) => {
      const { ann, ben, chat, id } = await talk();
      await ben.write(chat, 'she deletes this');
      await world.pass(600);
      ann.kill();
      let other = ann;
      if (how === 'never opened') {
        ben.kill();
        other = await comesBack(id, null, 'Tablet');
        await world.pass(600);
        expect(await words(other, chat)).toContain('she deletes this');
      } else {
        // Nobody has had this one on a screen, and the copy has not got it.
        await ben.write(chat, 'nobody has seen this');
        await world.pass(60);
        ben.kill();
      }
      const fresh = await comesBack(null, null);
      await world.pass(600);
      expect(fresh.chat(chat).status).toBe(null);
      expect(await words(fresh, chat)).toEqual(['one', 'two', 'she deletes this']);
      await deletes(fresh, chat);
      await world.pass(600);
      if (how === 'opened') await other.restart();
      await world.pass(600);
      const rest = how === 'opened' ? ['nobody has seen this'] : [];
      expect(await words(other, chat)).toEqual(rest);
      await ben.restart();
      await world.pass(3_600);
      await ben.write(chat, 'later');
      await world.pass(3_600);
      expect(await words(other, chat)).toEqual([...rest, 'later']);
      expect(await words(fresh, chat)).toContain('later');
      expect(await words(fresh, chat)).not.toContain('she deletes this');
    },
  );

  it('counts nothing as unread that never stood on a screen, when a new text comes', async () => {
    const { ben, chat, id } = await lost();
    const fresh = await comesBack(id, ben);
    await world.pass(3_700);
    const thread = await chatsOf(fresh.engine).thread({
      chat: fresh.shown(chat),
      before: null,
      limit: 200,
    });
    const upTo = thread?.lines.at(-1)?.stands ?? null;
    await chatsOf(fresh.engine).deleteChat({ chat: fresh.shown(chat), upTo });
    await world.pass(60);
    await ben.write(chat, 'new');
    await world.pass(60);
    expect(await words(fresh, chat)).toEqual(['new']);
    expect(await unreadOf(fresh, chat)).toBe(1);
  });

  it('does not bring back what came from the copy and was deleted', async () => {
    const { ann, ben, chat, id } = await talk();
    await ben.write(chat, 'she has read this');
    await world.pass(600);
    // Her phone has it in the copy, and he has no word that she read it.
    ann.kill();
    const fresh = await comesBack(id, null);
    await world.pass(600);
    expect(await words(fresh, chat)).toContain('she has read this');
    await deletes(fresh, chat);
    await ben.engine.look();
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual([]);
    // Nor in the chat that comes after this one is lost.
    world.office.chats.delete(chat);
    await ben.write(chat, 'after the loss');
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['after the loss']);
  });

  it('does not bring back what was deleted on the phone before it was lost', async () => {
    const { ann, ben, chat, id } = await talk();
    await ben.write(chat, 'deleted on the phone');
    await world.pass(600);
    await deletes(ann, chat);
    await world.pass(600);
    ann.kill();
    await ben.write(chat, 'never seen');
    await world.pass(600);
    const fresh = await comesBack(id, ben);
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['never seen']);
  });

  it('leaves out nothing of his other device that is older than what she deleted', async () => {
    const { ann, ben, chat, id } = await talk();
    const tablet = await world.device('ben', 'Tablet');
    const { text } = await chatsOf(tablet.engine).showCode(null);
    const { request } = await chatsOf(ben.engine).readCode({ text });
    await chatsOf(ben.engine).connect({ request });
    await world.pass(600);
    ann.kill();
    await tablet.write(chat, 'from the tablet, never seen');
    await world.pass(600);
    tablet.kill();
    const fresh = await comesBack(id, ben);
    await ben.write(chat, 'from his phone, later');
    await world.pass(600);
    expect(await words(fresh, chat)).toContain('from his phone, later');
    await deletes(fresh, chat);
    await world.pass(600);
    await tablet.restart();
    await world.pass(3_600);
    expect(await words(fresh, chat)).toEqual(['from the tablet, never seen']);
  });
});

// What his core says of her list is another thing once the first few texts have gone: each alone stops the rest.
describe('a list that is not as it was', () => {
  const many = Array.from({ length: 10 }, (_, at) => `text ${String(at)}`);
  type Contact = Awaited<ReturnType<ProtectedCore['lists']['contact']>>;
  type List = NonNullable<Contact['list']>;
  const changes: Record<string, (said: Contact, list: List, device: Uuid) => Contact> = {
    'is as before': (said) => said,
    'has no passkey': (said, list) => ({ ...said, list: { ...list, hasRecoveryKey: false } }),
    'has not the device that came back': (said, list, device) => ({
      ...said,
      list: { ...list, devices: list.devices.filter((one) => one.device !== device) },
    }),
    'stands there in two versions': (said) => ({ ...said, state: 'fraud' }),
    'is of another identity': (said, list) => ({
      ...said,
      list: { ...list, identity: 'f'.repeat(list.identity.length) },
    }),
  };
  it.each(Object.keys(changes))('lets nothing more go by itself: it %s', async (how) => {
    let says = (said: Contact): Contact => said;
    const ann = await world.device('ann');
    const ben = await world.device('ben', undefined, (device) => {
      device.openCore = async (...input) => {
        const core = await world.openCore(...input);
        const contact = core.lists.contact.bind(core.lists);
        core.lists.contact = async (...asked) => says(await contact(...asked));
        return core;
      };
    });
    const chat = await ann.engine.begin(ben.account);
    await ann.write(chat, 'one');
    await world.pass(60);
    await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
    await ben.write(chat, 'two');
    await ann.engine.places.addPasskey(ann.touch(1));
    await world.pass(600);
    const { id } = ann;
    ann.kill();
    for (const body of many) await ben.write(chat, body);
    await world.pass(3_600);
    // His device hears of her return by itself and begins at once: the list changes while the others still wait.
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), id);
    await world.pass(5);
    const before = (await words(fresh, chat)).length;
    expect(before).toBeGreaterThan(2);
    expect(before).toBeLessThan(many.length);
    says = (said) =>
      said.list === null ? said : (changes[how]?.(said, said.list, fresh.id) ?? said);
    await world.pass(1_200);
    const unsure = (await linesOf(ben, chat)).filter(({ mayBeUnread }) => mayBeUnread);
    if (how === 'is as before') {
      expect(await words(fresh, chat)).toEqual(['one', 'two', ...many]);
      expect(unsure).toEqual([]);
      return;
    }
    expect((await words(fresh, chat)).length).toBe(before);
    // And he is told of each of the others.
    expect(unsure.length).toBe(2 + many.length - before);
  });
});
