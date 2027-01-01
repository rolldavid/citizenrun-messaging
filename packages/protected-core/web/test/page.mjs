// Two people, each with a core in a worker of its own, write to each other through a list that knows
// only bytes. Then one device is closed and opened again from what it stored.
import { connect, openBy, startWorker } from '/messaging/src/protected/core/index.ts';

const { crypto, fetch, indexedDB, performance, TextDecoder } = globalThis;
const now = Math.floor(Date.now() / 1_000);
const CHAT = crypto.randomUUID();
const times = {};
const passed = [];
const timed = async (name, work) => {
  const from = performance.now();
  const answer = await work();
  times[name] = Math.round((performance.now() - from) * 10) / 10;
  return answer;
};
const check = (name, holds) => {
  if (!holds) throw new Error(`failed: ${name}`);
  passed.push(name);
};
const codeOf = (work) =>
  work().then(
    () => 'none',
    (error) => error.code,
  );
const openCore = openBy(() => connect(startWorker('/protected-core/web/dist/worker.mjs')));

class Phone {
  account = crypto.randomUUID();
  records = new Map();
  entry = null;

  /** Keeps what a call wants stored, as an application does before anything leaves the device. */
  async keep(call) {
    const answer = await call;
    for (const { key, value } of answer.writes) {
      if (value === null) this.records.delete(key);
      else this.records.set(key, value);
    }
    return answer;
  }
  kept(chats) {
    const of = [...this.records].filter(([key]) => key.startsWith('chat/') === chats);
    return of.map(([key, value]) => ({ key, value }));
  }
  async open() {
    const { account } = this;
    this.core = await openCore({
      account,
      deviceClass: 'web',
      keep: 'trusted',
      records: this.kept(false),
      log: null,
    });
  }
  async enter() {
    await this.open();
    await this.keep(this.core.begin(now));
    const { entry } = await this.keep(this.core.lists.first(now));
    await this.keep(this.core.lists.accepted(entry));
    this.entry = entry;
  }
  learn({ account, entry }) {
    const input = { account, entries: [entry], proof: null, handle: null, now };
    return this.keep(this.core.lists.learn(input));
  }
  write(body, notes = [], files = []) {
    const message = crypto.randomUUID();
    const stored = files.map(() => crypto.randomUUID());
    const content = { t: 'text', body, files: notes, stored };
    const input = { chat: CHAT, message, time: now, replyTo: null, content, files };
    return this.keep(this.core.chats.seal(input));
  }
  async read({ message, period, envelope }, place) {
    const one = { chat: CHAT, period, place, kind: 'text', message, bytes: envelope };
    return (await this.keep(this.core.chats.open(one, now))).item;
  }
}

const PIECE = 65_536;
async function sealFile(core, plain) {
  const sealer = await core.files.seal(plain.length);
  const pieces = [];
  for (let at = 0; at < plain.length; at += PIECE) {
    pieces.push(await sealer.piece(plain.slice(at, at + PIECE)));
  }
  return { pieces, ...(await sealer.finish()) };
}
async function openFile(core, handle, pieces) {
  const opener = await core.files.open(handle);
  const plain = new Uint8Array(opener.plainBytes);
  for (const [i, piece] of pieces.entries()) plain.set(await opener.piece(piece), i * PIECE);
  await opener.finish();
  return plain;
}

async function story() {
  const [ann, ben] = [new Phone(), new Phone()];
  await timed('open', () => ann.enter());
  await ben.enter();
  check('the core is not the fake one', !ann.core.isFake);
  await ann.learn(ben);
  await ben.learn(ann);

  const { packages } = await timed('package', () =>
    ben.keep(ben.core.packages.make(1, false, now)),
  );
  const theirs = {
    account: ben.account,
    device: ben.core.device.device,
    package: packages[0].package,
  };
  const people = [ann.account, ben.account];
  const { prepared } = await timed('start', () =>
    ann.keep(
      ann.core.chats.start({
        chat: CHAT,
        kind: 'dm',
        period: 1,
        roster: people.map((account) => ({ account, role: 'member' })),
        packages: [theirs],
        previousPlace: null,
        now,
      }),
    ),
  );
  const first = await timed('seal', () => ann.write('Grüße aus dem Browser 🌍'));
  await ann.keep(ann.core.chats.started(CHAT, prepared.attempt, now));
  const { welcome, roster, tree, devices } = prepared.invitation;
  await timed('join', () =>
    ben.keep(
      ben.core.chats.join({
        welcome,
        secrets: devices[0].secrets,
        tree: tree.map(({ bytes }) => bytes),
        roster,
        place: 1,
        expected: { chat: CHAT, kind: 'dm', period: 1, people },
        now,
      }),
    ),
  );
  const got = await timed('open text', () => ben.read(first, 2));
  check('Ben reads what Ann wrote', got.content?.body === 'Grüße aus dem Browser 🌍');
  check('its author had read nothing', got.authorRead === null);
  check('it comes from Ann', got.from.account === ann.account);
  check(
    'the envelope shows no words',
    !new TextDecoder().decode(first.envelope).includes('aus dem Browser'),
  );

  await ben.keep(ben.core.chats.acceptRequest(CHAT, { period: 1, place: 1 }, now));
  const second = await ben.write('And back');
  check('Ann reads her own', (await ann.read(first, 2)).type === 'text');
  const answer = await ann.read(second, 3);
  check('Ann reads the answer', answer.content?.body === 'And back');
  check('it says what Ben had read', answer.authorRead?.message === first.message);

  // A new page: a new worker, and nothing but what was stored.
  await ben.core.close();
  await timed('open again', () => ben.open());
  await ben.core.chats.load(CHAT, ben.kept(true), now);
  await ben.read(second, 3);
  const third = await ann.write('Still there?');
  check(
    'Ben reads on after a new start',
    (await ben.read(third, 4)).content?.body === 'Still there?',
  );

  const [anns, bens] = [
    await timed('number', () => ann.core.numbers.make(ben.account, now)),
    await ben.core.numbers.make(ann.account, now),
  ];
  check('both see the same number', anns.digits.join() === bens.digits.join());
  const scanned = await ben.keep(ben.core.numbers.scan(ann.account, anns.code, now));
  check('a scanned code matches', scanned.matches && scanned.contact.compared.stillTrue);
  const other = await ann.keep(ann.core.numbers.confirm(ben.account, `${bens.code}A`, now));
  check('digits that are not those of now confirm nothing', !other.matches);
  const said = await ann.keep(ann.core.numbers.confirm(ben.account, bens.code, now));
  check('the digits on the screen are confirmed', said.matches && said.contact.compared.stillTrue);

  const plain = new Uint8Array(4 * 1024 * 1024).map((_, i) => i % 251);
  const { pieces, handle } = await timed('seal a file of 4 MB', () => sealFile(ann.core, plain));
  const note = {
    kind: 'file',
    file: 0,
    thumb: null,
    name: 'a list.txt',
    contentType: 'text/plain',
  };
  const size = { bytes: plain.length, width: null, height: null, durationMs: null };
  const withFile = await ann.write(null, [{ ...note, ...size }], [handle]);
  const arrived = await ben.read(withFile, 5);
  const back = await timed('open a file of 4 MB', () =>
    openFile(ben.core, arrived.files[0], pieces),
  );
  check(
    'a file comes back whole',
    plain.length === back.length && plain.every((b, i) => b === back[i]),
  );
  pieces[1] = pieces[1].with(0, pieces[1][0] ^ 1);
  check(
    'an altered file is not opened',
    (await codeOf(() => openFile(ben.core, arrived.files[0], pieces))) === 'file_damaged',
  );

  // Every device of Ann's is lost but for what her passkey opens.
  const secret = {
    type: 'prf',
    credential: 'YQ',
    output: crypto.getRandomValues(new Uint8Array(32)),
  };
  const { recovery } = ann.core;
  const { held } = await recovery.hold(secret, now);
  const setup = await timed('recovery', () => ann.keep(recovery.create(held, now)));
  await ann.keep(ann.core.lists.accepted(setup.entry));
  const sealed = {
    passkey: setup.passkey.sealed,
    copy: setup.copy.keys.find(({ to }) => to === setup.passkey.device).sealed,
  };
  const { opens } = await ann.keep(recovery.check(held, sealed, now));
  check('the passkey opens the recovery key', opens);
  const stateIs = async (wanted, when) =>
    check(`recovery is ${wanted} ${when}`, (await recovery.state(now)).state === wanted);
  // Nobody could come back before the server has a front.
  await stateIs('stale', 'while the server has no front');
  const lines = [{ a: 'text', line: { body: 'Grüße 🌍', odd: { $b: 'AA' } } }];
  const piece = await ann.keep(recovery.piece({ number: 1, revision: 1, lines }, now));
  const front = await ann.keep(recovery.front('{"$b":"🌍"}', now));
  await stateIs('stale', 'while the front is on its way');
  await ann.keep(recovery.taken(front.revision));
  await stateIs('ready', 'once the server has taken it');
  const restoredPhone = new Phone();
  restoredPhone.account = ann.account;
  await restoredPhone.open();
  await restoredPhone.keep(restoredPhone.core.begin(now));
  const given = {
    entries: [ann.entry, setup.entry],
    passkey: sealed.passkey,
    copies: [{ version: 1, sealed: sealed.copy }],
    fronts: [front.bytes],
  };
  const again = await restoredPhone.core.recovery.hold(secret, now);
  const cameBack = await timed('restore', () =>
    restoredPhone.keep(restoredPhone.core.recovery.restore(again.held, given, now)),
  );
  check('the front comes back as it was written', cameBack.front.data === '{"$b":"🌍"}');
  await restoredPhone.keep(restoredPhone.core.lists.accepted(cameBack.entry));
  const { lines: restored } = await restoredPhone.keep(
    restoredPhone.core.recovery.read(1, piece.bytes),
  );
  check(
    'the copy comes back as it was written',
    JSON.stringify(restored) === JSON.stringify(lines),
  );
  check('the new device is active', (await restoredPhone.core.begin(now)).state === 'active');
  await restoredPhone.core.close();

  const altered = { ...(await ann.write('altered')) };
  altered.envelope = altered.envelope.with(-1, altered.envelope.at(-1) ^ 1);
  check('an altered envelope is not read', (await ben.read(altered, 6)).type === 'unreadable');

  check('the key in the browser is not given out', await isWrapped(ben.account));
  await ben.core.erase();
  check('after sign-out nothing opens', (await codeOf(() => ben.open())) === 'state_damaged');
  await ann.core.close();
  return { textBytes: first.envelope.length };
}

const isWrapped = (account) =>
  new Promise((resolve, reject) => {
    const opening = indexedDB.open('protected-core');
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const asked = opening.result.transaction('keys').objectStore('keys').get(account);
      asked.onsuccess = () => {
        opening.result.close();
        const { wrap, wrapped } = asked.result;
        crypto.subtle.exportKey('raw', wrap).then(
          () => resolve(false),
          () => resolve(wrapped.byteLength === 48),
        );
      };
    };
  });

const report = await story().then(
  (sizes) => ({ sizes }),
  (error) => ({ error: `${error}\n${error?.stack ?? ''}` }),
);
await fetch('/', {
  method: 'POST',
  body: JSON.stringify({ passed, milliseconds: times, ...report }),
});
