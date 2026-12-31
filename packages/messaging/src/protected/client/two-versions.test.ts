import { afterEach, describe, expect, it } from 'vitest';
import type { ProtectedRoutes } from '../types.ts';
import { World, lyingServer } from '../testing/world.ts';
import type { Device } from '../testing/world.ts';
import { readFake, toBytes } from '../testing/fake-lists.ts';
import { fromBase64Url, toBase64Url } from './bytes.ts';
import { chatsOf } from './chats.ts';

// The list of a person's own devices exists in two versions, each signed by a device of theirs. Whoever has
// seen both writes to this person no more, and only a fresh start ends that. The person hears of it.

type Own = ProtectedRoutes['GET /chat-devices']['answer'];
type People = NonNullable<ProtectedRoutes['GET /chat-queues/{id}/people']['answer']>;
type Lists = ProtectedRoutes['POST /chat-identities']['answer'];

let world = new World();
afterEach(() => {
  expect(world.unforeseen).toEqual([]);
  world = new World();
});
const deviceOf = (who: Device) => chatsOf(who.engine).device(null);
async function rounds(...devices: Device[]): Promise<void> {
  for (const one of devices) {
    await one.engine.sync();
    await world.settled();
  }
}

async function forged() {
  let isLying = false;
  let other = '';
  lyingServer(world, (account, route, answer) => {
    const all = world.office.people.get(world.account('ann'))?.entries ?? [];
    const entries = [...all.slice(0, -1), other];
    if (!isLying) return answer;
    if (route === 'GET /chat-devices' && account === world.account('ann')) {
      return { ...(answer as Own), entries };
    }
    if (route.endsWith('/people') && account !== world.account('ann')) {
      const said = answer as People;
      const people = said.people.map((one) => ({ ...one, listNumber: (one.listNumber ?? 0) + 1 }));
      return { ...said, people };
    }
    if (route !== 'POST /chat-identities') return answer;
    const { lists } = answer as Lists;
    return {
      lists: lists.map((one) => (one.account === world.account('ann') ? { ...one, entries } : one)),
    };
  });
  const ann = await world.device('ann');
  const ben = await world.device('ben');
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await ben.engine.sync();
  await ben.engine.accept(chat);
  const web = await world.device('ann', 'Browser');
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(ann.engine).readCode({ text });
  await chatsOf(ann.engine).connect({ request });
  await world.pass(60);
  await chatsOf(ann.engine).removeDevice({ device: web.id });
  // The same step signed at two times is two steps, and only one of them was ever taken.
  const taken = world.office.people.get(ann.account)?.entries.at(-1) ?? '';
  const entry = readFake(fromBase64Url(taken) ?? new Uint8Array());
  other = toBase64Url(toBytes({ ...entry, time: world.office.now + 5 }));
  await world.pass(60);
  // Ben goes by the one that was taken.
  await ben.engine.sync();
  await ben.write(chat, 'two');
  await world.pass(60);
  isLying = true;
  await ann.restart();
  await world.pass(60);
  const stop = (): void => {
    isLying = false;
  };
  return { ann, ben, chat, stop };
}

describe('a list of the own devices in two versions', () => {
  it('is told, and reading and writing go on', async () => {
    const { ann, ben, chat } = await forged();
    expect(await deviceOf(ann)).toMatchObject({ state: 'active', isListForged: true });
    expect(ann.news.some(({ type }) => type === 'state')).toBe(true);
    await ann.write(chat, 'three');
    await ben.engine.sync();
    await ben.write(chat, 'four');
    await rounds(ann);
    expect(await ben.reads(chat)).toEqual(['other: one', 'me: two', 'other: three', 'me: four']);
    expect(await ann.reads(chat)).toEqual(['me: one', 'other: two', 'me: three', 'other: four']);
  });

  it('is still told after a restart without a connection', async () => {
    const { ann } = await forged();
    world.office.fault = () => 'lost';
    await ann.restart();
    expect(await deviceOf(ann)).toMatchObject({ isListForged: true });
  });

  it('connects no other device', async () => {
    const { ann } = await forged();
    const web = await world.device('ann', 'New browser');
    const { text } = await chatsOf(web.engine).showCode(null);
    await expect(chatsOf(ann.engine).readCode({ text })).rejects.toMatchObject({
      code: 'own_list_fraud',
    });
    await expect(chatsOf(ann.engine).connect({ request: world.newId() })).rejects.toMatchObject({
      code: 'own_list_fraud',
    });
  });

  it('ends with a fresh start on this very device, which keeps what it had read', async () => {
    const { ann, ben, chat, stop } = await forged();
    const before = ann.id;
    stop();
    await chatsOf(ann.engine).startFresh(null);
    await world.pass(60);
    expect(ann.id).not.toBe(before);
    expect(await deviceOf(ann)).toMatchObject({ state: 'active', isListForged: false });
    await ann.write(chat, 'three');
    await world.pass(60);
    await rounds(ben, ann);
    await ben.write(chat, 'four');
    await world.pass(60);
    await rounds(ann);
    const said = (await ann.reads(chat)).filter((line) => !line.startsWith('('));
    expect(said).toEqual(['me: one', 'other: two', 'me: three', 'other: four']);
    const heard = await ben.reads(chat);
    expect(heard).toContain('(new_keys)');
    expect(heard.filter((line) => !line.startsWith('('))).toEqual([
      'other: one',
      'me: two',
      'other: three',
      'me: four',
    ]);
  });

  it('opens the chat again for somebody who has seen both versions', async () => {
    const { ann, ben, chat, stop } = await forged();
    const person = world.office.people.get(ann.account);
    if (person !== undefined) world.office.people.set(ann.account, { ...person, version: 50 });
    await rounds(ben);
    await ben.write(chat, 'three');
    await world.pass(60);
    expect(ben.chat(chat).trouble).toBe('stopped');
    stop();
    await chatsOf(ann.engine).startFresh(null);
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(ben, ann, ben);
    const said = (lines: string[]) => lines.filter((line) => !line.startsWith('('));
    expect(said(await ann.reads(chat))).toContain('other: three');
    expect(said(await ben.reads(chat))).toContain('other: four');
  });

  it('starts fresh once, also when the answer is lost and the application ends', async () => {
    const { ann, ben, chat, stop } = await forged();
    stop();
    world.office.fault = (route) => (route.endsWith('/reset') ? 'unanswered' : null);
    await chatsOf(ann.engine)
      .startFresh(null)
      .catch(() => undefined);
    world.office.fault = () => null;
    await ann.restart();
    await world.pass(60);
    expect(await deviceOf(ann)).toMatchObject({ state: 'active', isListForged: false });
    await ann.write(chat, 'three');
    await world.pass(60);
    await rounds(ben);
    expect((await ben.reads(chat)).at(-1)).toBe('other: three');
  });

  it('sends what was on its way once, and nothing twice', async () => {
    const { ann, ben, chat, stop } = await forged();
    stop();
    world.office.fault = (route) => (route.endsWith('/texts') ? 'unanswered' : null);
    await ann.write(chat, 'three');
    world.office.fault = (route) => (route.endsWith('/texts') ? 'lost' : null);
    await chatsOf(ann.engine).startFresh(null);
    world.office.fault = () => null;
    await ann.write(chat, 'four');
    await world.pass(600);
    await rounds(ben, ann);
    const heard = (await ben.reads(chat)).filter((line) => !line.startsWith('('));
    expect(heard).toEqual(['other: one', 'me: two', 'other: three', 'other: four']);
  });

  it('is refused to a device whose list is well', async () => {
    const ann = await world.device('ann');
    const before = ann.id;
    await chatsOf(ann.engine).startFresh(null);
    expect(ann.id).toBe(before);
  });
});
