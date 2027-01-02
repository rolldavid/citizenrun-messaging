import { afterEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { toBase64Url } from '../../protected/client/bytes.ts';
import { chatsOf } from '../../protected/client/chats.ts';
import { kit } from '../../protected/testing/kit.ts';
import { WorldAt } from '../../protected/testing/world.ts';
import type { Device } from '../../protected/testing/world.ts';
import type { ProtectedRoutes, Uuid } from '../../protected/types.ts';
import { checksOfTests } from './testing/checks.ts';
import { Desk } from './testing/desk.ts';
import { protectedDatabase } from './testing/world.ts';

// The sealed copy and the way back with a passkey, between the client's engine and the rules of the server on a
// database. What a passkey alone brings back is what the copy has: the devices that wrote it are gone.

const db = protectedDatabase();
let worlds = 0;
const open: WorldAt<Desk>[] = [];
function newWorld(): WorldAt<Desk> {
  worlds += 1;
  const world = new WorldAt(new Desk(db(), kit().start(), checksOfTests()), worlds);
  world.office.slowest = () => Math.min(...open.map(({ office }) => office.now));
  open.push(world);
  return world;
}
afterEach(() => {
  for (const world of open.splice(0)) {
    expect(world.unforeseen).toEqual([]);
    expect(world.office.broken).toEqual([]);
  }
});

const WRITE = 'POST /chat-copy/pieces';

type Talk = { world: WorldAt<Desk>; ann: Device; ben: Device; chat: Uuid };
/** Two people who write to each other, and one of them has a passkey. */
async function talk(world = newWorld()): Promise<Talk> {
  const [ann, ben] = [await world.device('ann'), await world.device('ben')];
  const chat = await ann.engine.begin(ben.account);
  await ann.write(chat, 'one');
  await world.pass(60);
  await chatsOf(ben.engine).accept({ chat: ben.shown(chat) });
  await ben.write(chat, 'two');
  await world.pass(60);
  const added = await ann.engine.places.addPasskey(ann.touch(1));
  // The very one that is on the list now, and it opens what the server gave back.
  const { passkeys } = (await ann.engine.places.copy()).recovery;
  expect(passkeys).toHaveLength(1);
  expect(added).toEqual({ passkey: passkeys[0]?.device, opens: true });
  await world.pass(60);
  return { world, ann, ben, chat };
}
async function connect(world: WorldAt<Desk>, by: Device): Promise<Device> {
  const web = await world.device('ann', 'Browser');
  const { text } = await chatsOf(web.engine).showCode(null);
  const { request } = await chatsOf(by.engine).readCode({ text });
  await chatsOf(by.engine).connect({ request });
  await world.pass(120);
  return web;
}
/** A new browser with the passkey and nothing else. */
async function back(world: WorldAt<Desk>, gone: Uuid | null = null): Promise<Device> {
  const fresh = await world.device('ann', 'New browser');
  await fresh.engine.places.comeBack(fresh.touch(1), gone);
  await world.pass(300);
  return fresh;
}
const isIn = async (device: Device): Promise<boolean> =>
  (await chatsOf(device.engine).device(null)).state === 'active';
const textsOf = async (who: Device, chat: Uuid): Promise<string[]> =>
  (await who.reads(chat))
    .map((line) => line.replace(/^\w+: /, ''))
    .filter((words) => !words.startsWith('('));
const copiesOf = (account: Uuid) =>
  db().execute<{ state: string; version: number; highest: number }>(
    sql`select state, version, highest from chat_copies where account_id = ${account}::uuid`,
    'objects',
  );
/** What waits on the server is taken away, so that nobody gets a text but from a copy. */
const emptyQueue = (chat: Uuid) =>
  db().execute(
    sql`update chat_envelopes set bytes = null where queue_id = ${chat}::uuid and kind = 'text'`,
  );

describe('a passkey and the rules of the server', () => {
  it('bring back the people and all the texts, and both go on in the same chat', async () => {
    const { world, ann, ben, chat } = await talk();
    ann.kill();
    await emptyQueue(chat);
    const fresh = await back(world);
    expect(await isIn(fresh)).toBe(true);
    expect(await fresh.reads(chat)).toEqual(['me: one', 'other: two']);
    await ben.write(chat, 'three');
    await world.pass(60);
    await fresh.write(chat, 'four');
    await world.pass(60);
    for (const who of [fresh, ben]) {
      expect(await textsOf(who, chat)).toEqual(['one', 'two', 'three', 'four']);
      expect((await who.lines(chat)).map(({ type }) => type)).not.toContain('new_keys');
    }
  });

  it('let somebody write at once while the other one only has the application open', async () => {
    const { world, ann, ben, chat } = await talk();
    const { id: phone } = ann;
    ann.kill();
    await ben.write(chat, 'she has not read this');
    await world.pass(600);
    world.office.asked();
    const fresh = await world.device('ann', 'New browser');
    await fresh.engine.places.comeBack(fresh.touch(1), phone);
    await fresh.write(chat, 'I am back');
    // He does nothing at all.
    await world.pass(20);
    const all = ['one', 'two', 'she has not read this', 'I am back'];
    expect(await textsOf(ben, chat)).toEqual(all);
    await world.pass(3_600);
    for (const who of [fresh, ben]) expect(await textsOf(who, chat)).toEqual(all);
  });

  it('put the new browser in the place of the phone that is lost', async () => {
    const { world, ann, ben, chat } = await talk();
    const { id: phone } = ann;
    ann.kill();
    const fresh = await back(world, phone);
    const all = await chatsOf(fresh.engine).devices(null);
    expect(all.map(({ device }) => device)).not.toContain(phone);
    await ben.write(chat, 'three');
    await world.pass(60);
    expect(await textsOf(fresh, chat)).toEqual(['one', 'two', 'three']);
    // The phone is found again, and is on the list no more.
    await ann.restart();
    await world.pass(60);
    expect(await isIn(ann)).toBe(false);
  });

  it.each([
    { how: 'taken at once', fault: null },
    { how: 'taken late', fault: 'lost' },
    { how: 'taken, and nobody says so', fault: 'unanswered' },
  ] as const)(
    'bring somebody back a second time, with the order of the other screens, when a text was $how',
    async ({ fault }) => {
      const { world, ann, ben, chat } = await talk();
      ann.kill();
      const first = await back(world);
      // For an hour after a return nobody else changes the list, and the copy waits with it.
      await world.pass(3_700);
      const { id } = first;
      const until = world.office.now + 20;
      world.office.fault = (route, device) =>
        device === id && route.endsWith('/texts') && world.office.now < until ? fault : null;
      await first.write(chat, 'three');
      // By the time it was written the next one is the later of the two, whatever the server says.
      await world.pass(5);
      await ben.write(chat, 'four');
      await world.pass(300);
      // The server says which of the two was first, and not the one who wrote: the browser that came back has to
      // bring the chat up to date before its text can go.
      const shown = await first.reads(chat);
      const texts = await textsOf(first, chat);
      expect([...texts].sort()).toEqual(['four', 'one', 'three', 'two']);
      expect(texts.slice(0, 2)).toEqual(['one', 'two']);
      expect(await textsOf(ben, chat)).toEqual(texts);
      first.kill();
      await emptyQueue(chat);
      const second = await back(world);
      expect(await second.reads(chat)).toEqual(shown);
    },
  );

  it('bring somebody back beside a phone that stays, and take it off with a touch', async () => {
    const { world, ann, ben, chat } = await talk();
    const fresh = await back(world);
    // One group of the own devices has both: each has heard the name of the other one in it.
    const own = await db().execute(
      sql`select 1 from chat_queues where kind = 'own' and account_id = ${ann.account}::uuid`,
      'objects',
    );
    expect(own).toHaveLength(1);
    for (const one of [ann, fresh]) {
      const names = (await chatsOf(one.engine).devices(null)).map(({ name }) => name);
      expect(names).toEqual(['iPhone', 'New browser']);
    }
    await ann.write(chat, 'three');
    await world.pass(120);
    await fresh.write(chat, 'four');
    await world.pass(120);
    for (const who of [ann, fresh, ben]) {
      expect(await textsOf(who, chat)).toEqual(['one', 'two', 'three', 'four']);
    }
    // What the phone deletes it tells the own devices alone.
    const eve = await world.device('eve');
    const other = await ann.engine.begin(eve.account);
    await ann.write(other, 'hello');
    await world.pass(120);
    expect(await textsOf(fresh, other)).toEqual(['hello']);
    await ann.engine.deleteChat(ann.shown(other));
    await world.pass(120);
    expect(await textsOf(fresh, other)).toEqual([]);

    const remove = () => chatsOf(fresh.engine).removeDevice({ device: ann.id });
    const isOn = async () =>
      (await chatsOf(fresh.engine).devices(null)).some(({ device }) => device === ann.id);
    await expect(remove()).rejects.toMatchObject({ code: 'passkey_needed' });
    expect(await isOn()).toBe(true);
    expect(await fresh.engine.places.checkPasskey(fresh.touch(1))).toMatchObject({ opens: true });
    await remove();
    expect(await isOn()).toBe(false);
    await world.pass(120);
    expect(await isIn(ann)).toBe(false);
    await ben.write(chat, 'five');
    await world.pass(120);
    await fresh.write(chat, 'six');
    await world.pass(120);
    for (const who of [fresh, ben])
      expect((await textsOf(who, chat)).slice(-2)).toEqual(['five', 'six']);
    expect(await ann.reads(chat).catch(() => [])).not.toContain('other: five');
  });

  it('give the keys once for each touch, and the pieces as often as they are asked for', async () => {
    const { world, ann } = await talk();
    const session = world.newId();
    let touch = 1;
    const { request } = world.office.host({
      ...{ account: ann.account, session, device: () => world.newId(), onFrame: () => undefined },
      passkey: () => ({ credential: toBase64Url(Uint8Array.of(1)), touch }),
    });
    const get = (path: string, query: Record<string, string> = {}) =>
      request({ method: 'GET', path, query, body: null, mostBytes: 1_000_000 });
    type Answer = ProtectedRoutes['GET /chat-copy']['answer'];
    const { copies, signingKeys } = (await get('/chat-copy')) as Answer;
    expect([copies.length, copies[0]?.keys.length, signingKeys.length]).toEqual([1, 1, 1]);
    await expect(get('/chat-copy')).rejects.toMatchObject({ code: 'device_not_active' });
    const query = { copy: copies[0]?.copy ?? '', before: '99' };
    for (let times = 0; times < 2; times += 1) {
      expect(await get('/chat-copy/pieces', query)).toMatchObject({
        pieces: [{ number: 2 }, { number: 1 }],
      });
    }
    touch += 1;
    expect(await get('/chat-copy')).toMatchObject({ copies: [{ copy: query.copy }] });
  });

  it('have one entry when a request of the way back is lost, or its answer', async () => {
    for (const what of ['lost', 'unanswered'] as const) {
      for (let at = 0; at < 10; at += 1) {
        const { world, ann, ben, chat } = await talk();
        ann.kill();
        const fresh = await world.device('ann', 'New browser');
        let left = at;
        world.office.fault = (_, device) => (device !== ben.id && left-- === 0 ? what : null);
        await fresh.engine.places.comeBack(fresh.touch(1), null).catch(() => undefined);
        world.office.fault = () => null;
        if (!(await isIn(fresh))) await fresh.engine.places.comeBack(fresh.touch(1), null);
        await world.pass(900);
        await ben.write(chat, 'three');
        await world.pass(300);
        expect([what, at, await textsOf(fresh, chat)]).toEqual([what, at, ['one', 'two', 'three']]);
        expect(await chatsOf(fresh.engine).devices(null)).toHaveLength(2);
      }
    }
  }, 120_000);
});

describe('the copy and the rules of the server', () => {
  it('have what two devices wrote side by side', async () => {
    const { world, ann, ben, chat } = await talk();
    const web = await connect(world, ann);
    const words: string[] = ['one', 'two'];
    for (let at = 0; at < 6; at += 1) {
      const here = [`phone ${String(at)}`, `browser ${String(at)}`, `ben ${String(at)}`];
      await Promise.all([ann, web, ben].map((who, n) => who.write(chat, here[n] ?? '')));
      words.push(...here);
      await world.pass(40);
    }
    await world.pass(3_600);
    for (const one of [ann, web]) one.kill();
    await emptyQueue(chat);
    const fresh = await back(world);
    expect((await textsOf(fresh, chat)).toSorted()).toEqual(words.toSorted());
    expect(await copiesOf(ann.account)).toHaveLength(1);
  });

  it('turn the key when a browser goes, and what it wrote stays', async () => {
    const { world, ann, chat } = await talk();
    const web = await connect(world, ann);
    await web.write(chat, 'three');
    await world.pass(120);
    const [before] = await copiesOf(ann.account);
    const { id } = web;
    web.kill();
    await chatsOf(ann.engine).removeDevice({ device: id });
    await world.pass(120);
    await ann.write(chat, 'four');
    await world.pass(120);
    const [after] = await copiesOf(ann.account);
    expect(after?.version).toBeGreaterThan(before?.version ?? 99);
    ann.kill();
    await emptyQueue(chat);
    const fresh = await back(world);
    expect(await textsOf(fresh, chat)).toEqual(['one', 'two', 'three', 'four']);
  });

  it('have nothing any more of a text that was taken back', async () => {
    const { world, ann, ben, chat } = await talk();
    const wrong = await ben.write(chat, 'wrong');
    await world.pass(120);
    await ben.engine.remove(ben.shown(chat), wrong);
    await world.pass(3_600);
    await ben.write(chat, 'right');
    await world.pass(120);
    ann.kill();
    await emptyQueue(chat);
    const fresh = await back(world);
    expect(await textsOf(fresh, chat)).toEqual(['one', 'two', 'right']);
  });

  it('take many pieces, and give them back in several answers', async () => {
    const { world, ann, ben, chat } = await talk();
    const words = ['one', 'two'];
    for (let at = 0; at < 110; at += 1) {
      const text = `${String(at)} `.padEnd(1_899, 'long ').concat('.');
      await (at % 2 === 0 ? ann : ben).write(chat, text);
      words.push(text);
      await world.pass(20);
    }
    await world.pass(3_600);
    const [copy] = await copiesOf(ann.account);
    expect(copy?.highest).toBeGreaterThan(2);
    ann.kill();
    await emptyQueue(chat);
    const fresh = await back(world);
    await world.pass(900);
    expect((await textsOf(fresh, chat)).toSorted()).toEqual(words.toSorted());
  }, 60_000);

  it.each(['lost', 'unanswered'] as const)(
    'hold every text once when a write is %s',
    async (what) => {
      const { world, ann, chat } = await talk();
      let count = 0;
      world.office.fault = (route) => (route === WRITE && ++count % 3 !== 0 ? what : null);
      const words = ['one', 'two'];
      for (const word of ['three', 'four', 'five', 'six']) {
        await ann.write(chat, word);
        words.push(word);
        await world.pass(300);
      }
      await world.pass(3_600);
      expect(count).toBeGreaterThan(3);
      world.office.fault = () => null;
      await world.pass(3_600);
      ann.kill();
      await emptyQueue(chat);
      const fresh = await back(world);
      expect(await textsOf(fresh, chat)).toEqual(words);
    },
  );
});
