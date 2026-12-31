// Reads a conversation of the core with OpenSSL (through Node) and the text of the standards, without any
// MLS library: RFC 9420 for the protocol, RFC 9180 and draft-ietf-hpke-pq for sealing to a key,
// draft-connolly-cfrg-xwing-kem for the two kinds of key together, FIPS 203 and 204 below them.
//
//   cargo run --profile quick --example conversation > file && node check/node/conversation.mjs file
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import {
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  verify,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { URL } from 'node:url';

const SUITE = 0x0020;
const HASH = 'sha384';
const NH = 48;
const NK = 32;
const NN = 12;
const [TEXT, COMMIT] = [1, 3];

const none = Buffer.alloc(0);
const unhex = (text) => Buffer.from(text, 'hex');
const u8 = (n) => Buffer.from([n]);
const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u32 = (n) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(n);
  return bytes;
};
const vec = (body) => {
  const n = body.length;
  if (n < 64) return Buffer.concat([u8(n), body]);
  if (n < 16_384) return Buffer.concat([u16(0x4000 | n), body]);
  return Buffer.concat([u32((0x80000000 | n) >>> 0), body]);
};
const join = (...parts) => Buffer.concat(parts);
const hash = (...parts) =>
  createHash(HASH)
    .update(join(...parts))
    .digest();

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.at = 0;
  }
  take(n) {
    assert(this.at + n <= this.bytes.length, 'too short');
    this.at += n;
    return this.bytes.subarray(this.at - n, this.at);
  }
  num(n) {
    return this.take(n).readUIntBE(0, n);
  }
  vec() {
    const kind = this.bytes[this.at] >> 6;
    if (kind === 0) return this.take(this.num(1));
    if (kind === 1) return this.take(this.num(2) & 0x3fff);
    return this.take(this.num(4) & 0x3fffffff);
  }
  since(start) {
    return Buffer.from(this.bytes.subarray(start, this.at));
  }
  get done() {
    return this.at === this.bytes.length;
  }
}

let held = 0;
const holds = (what, is) => {
  assert(is, what);
  held += 1;
};

// ------------------------------------------------------------------------------------ mathematics

const extract = (salt, input) =>
  createHmac(HASH, salt.length ? salt : Buffer.alloc(NH))
    .update(input)
    .digest();
const expand = (secret, info, length) => {
  let out = none;
  let last = none;
  for (let i = 1; out.length < length; i += 1) {
    last = createHmac(HASH, secret)
      .update(join(last, info, u8(i)))
      .digest();
    out = join(out, last);
  }
  return out.subarray(0, length);
};
const labeled = (secret, label, context, length) =>
  expand(secret, join(u16(length), vec(Buffer.from(`MLS 1.0 ${label}`)), vec(context)), length);
const derive = (secret, label) => labeled(secret, label, none, NH);
const open = (key, nonce, beside, sealed) => {
  const cipher = createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: 16 });
  cipher.setAAD(beside, { plaintextLength: sealed.length - 16 });
  cipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return join(cipher.update(sealed.subarray(0, sealed.length - 16)), cipher.final());
};
const signed = (key, label, content, signature) =>
  verify(
    null,
    join(vec(Buffer.from(`MLS 1.0 ${label}`)), vec(content)),
    createPublicKey({ key, format: 'raw-public', asymmetricKeyType: 'ml-dsa-44' }),
    signature,
  );

/** X-Wing: ML-KEM-768 and X25519 out of one seed of 32 bytes. */
const keysOfSeed = (seed) => {
  const both = createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const kem = createPrivateKey({
    key: both.subarray(0, 64),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-768',
  });
  const curve = createPrivateKey({
    key: both.subarray(64),
    format: 'raw-private',
    asymmetricKeyType: 'x25519',
  });
  const raw = (key) => createPublicKey(key).export({ format: 'raw-public' });
  return { kem, curve, public: join(raw(kem), raw(curve)) };
};
const xwing = (seed, sent) => {
  const keys = keysOfSeed(seed);
  const [first, second] = [sent.subarray(0, 1088), sent.subarray(1088)];
  const other = createPublicKey({ key: second, format: 'raw-public', asymmetricKeyType: 'x25519' });
  return createHash('sha3-256')
    .update(decapsulate(keys.kem, first))
    .update(diffieHellman({ privateKey: keys.curve, publicKey: other }))
    .update(second)
    .update(keys.public.subarray(1184))
    .update(Buffer.from('\\.//^\\'))
    .digest();
};

const KEM = 0x647a;
const openWithLabel = (seed, label, context, r) => {
  const suite = join(Buffer.from('HPKE'), u16(KEM), u16(0x0002), u16(0x0003));
  const version = Buffer.from('HPKE-v1');
  const from = (salt, name, input) => extract(salt, join(version, suite, Buffer.from(name), input));
  const to = (secret, name, info, length) =>
    expand(secret, join(u16(length), version, suite, Buffer.from(name), info), length);
  const shared = xwing(seed, r.vec());
  const info = join(vec(Buffer.from(`MLS 1.0 ${label}`)), vec(context));
  const about = join(u8(0), from(none, 'psk_id_hash', none), from(none, 'info_hash', info));
  const secret = from(shared, 'secret', none);
  return open(to(secret, 'key', about, NK), to(secret, 'base_nonce', about, NN), none, r.vec());
};
/** `DeriveKeyPair` of draft-ietf-hpke-pq: the public key that follows from a secret. */
const publicOf = (secret) => {
  const label = Buffer.from('DeriveKeyPair');
  const input = join(
    ...[secret, Buffer.from('HPKE-v1'), Buffer.from('KEM'), u16(KEM)],
    ...[u16(label.length), label, u16(32)],
  );
  const seed = createHash('shake256', { outputLength: 32 }).update(input).digest();
  return keysOfSeed(seed).public;
};

const published = JSON.parse(readFileSync(new URL('./xwing.json', import.meta.url), 'utf8'));
for (const { sk, pk, ct, ss } of published.vectors) {
  holds('a published key', keysOfSeed(unhex(sk)).public.equals(unhex(pk)));
  holds('a published secret', xwing(unhex(sk), unhex(ct)).equals(unhex(ss)));
}

// ---------------------------------------------------------------------------- what both have to begin

const v = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const seedOf = (value) =>
  Buffer.from(
    Array.isArray(value)
      ? value
      : Object.values(value)
          .map((one) => [...seedOf(one)])
          .flat(),
  );
const [init, leafSeed] = [seedOf(v.keys.init), seedOf(v.keys.leaf)];
holds('private keys are seeds of 32 bytes', init.length === 32 && leafSeed.length === 32);

/** A device in the tree: RFC 9420, 7.2. `place` is the group and the leaf, where they are signed too. */
const readLeaf = (r, place = none) => {
  const start = r.at;
  const encryption = r.vec();
  const key = r.vec();
  assert.equal(r.num(2), 1, 'a name');
  const name = r.vec();
  for (let i = 0; i < 5; i += 1) r.vec();
  const source = r.num(1);
  if (source === 1) r.take(16);
  const parent = source === 3 ? r.vec() : none;
  r.vec();
  const content = r.since(start);
  const inside = source === 1 ? content : join(content, place);
  holds('a leaf is signed by itself', signed(key, 'LeafNodeTBS', inside, r.vec()));
  return { encryption, key, name, parent, bytes: r.since(start) };
};

const package_ = new Reader(unhex(v.package));
holds('a package of MLS 1.0', package_.num(2) === 1 && package_.num(2) === 5);
const start = package_.at;
holds('for the suite', package_.num(2) === 1 && package_.num(2) === SUITE);
holds('the key it is sealed to', package_.vec().equals(keysOfSeed(init).public));
const ben = readLeaf(package_);
holds('the key of the leaf', ben.encryption.equals(keysOfSeed(leafSeed).public));
package_.vec();
const inside = package_.since(start);
holds('a package is signed', signed(ben.key, 'KeyPackageTBS', inside, package_.vec()));
holds('nothing behind it', package_.done);
holds(
  'another label does not hold',
  !signed(ben.key, 'LeafNodeTBS', inside, unhex(v.package).subarray(-2420)),
);

// The part for all, and what this device got beside it.
const secrets = new Reader(unhex(v.secrets));
const reference = vec(Buffer.from('MLS 1.0 KeyPackage Reference'));
const whole = vec(unhex(v.package).subarray(start));
holds('it is for this package', secrets.vec().equals(hash(reference, whole)));
const common = unhex(v.welcome);
const forUs = new Reader(openWithLabel(init, 'Welcome', common, secrets));
const joiner = forUs.vec();
holds('no secret of a path and no other key', forUs.num(1) === 0 && forUs.vec().length === 0);

// ------------------------------------------------------------------------------ the keys of an epoch

const epochOf = (joining, context) => {
  const member = extract(joining, Buffer.alloc(NH));
  const secret = labeled(member, 'epoch', context, NH);
  const tree = derive(secret, 'encryption');
  return {
    context,
    welcome: derive(member, 'welcome'),
    // The first device is the left of two leaves.
    ann: labeled(tree, 'tree', Buffer.from('left'), NH),
    sender: derive(secret, 'sender data'),
    init: derive(secret, 'init'),
    tag: (transcript) => createHmac(HASH, derive(secret, 'confirm')).update(transcript).digest(),
  };
};
const contextOf = ({ group, epoch, tree, transcript, extensions }) => {
  const number = Buffer.alloc(8);
  number.writeBigUInt64BE(epoch);
  return join(u16(1), u16(SUITE), vec(group), number, vec(tree), vec(transcript), vec(extensions));
};

const welcome = derive(extract(joiner, Buffer.alloc(NH)), 'welcome');
const about = new Reader(
  open(labeled(welcome, 'key', none, NK), labeled(welcome, 'nonce', none, NN), none, common),
);
holds('the group is of the suite', about.num(2) === 1 && about.num(2) === SUITE);
const state = {
  group: about.vec(),
  epoch: about.take(8).readBigUInt64BE(),
  tree: about.vec(),
  transcript: about.vec(),
  extensions: about.vec(),
};
let now = epochOf(joiner, about.since(0));
holds('its context is written as the standard says', contextOf(state).equals(now.context));
about.vec();
const firstTag = about.vec();
holds('the inviter is the first leaf', about.num(4) === 0);
const aboutInside = about.since(0);
const aboutSignature = about.vec();
holds('the tag of the epoch', now.tag(state.transcript).equals(firstTag));

// ------------------------------------------------------------------------------------------ the tree

const leafHash = (index, leaf) => hash(u8(1), u32(index), u8(1), leaf);
const rootHash = (left, parent, right) => hash(u8(2), parent, vec(left), vec(right));

holds('one piece holds a small tree', v.tree.length === 1);
const tree = new Reader(unhex(v.tree[0]));
holds('it is of the leaves', tree.num(1) === 0);
holds('a first leaf', tree.num(1) === 1 && tree.num(1) === 1);
let ann = readLeaf(tree, join(vec(state.group), u32(0)));
holds('nothing above', tree.num(1) === 0);
holds('a second leaf', tree.num(1) === 1 && tree.num(1) === 1);
holds('which is our package', readLeaf(tree).bytes.equals(ben.bytes) && tree.done);
const benHash = leafHash(1, ben.bytes);
holds('the hash of the tree', rootHash(leafHash(0, ann.bytes), u8(0), benHash).equals(state.tree));
holds('the inviter signed all this', signed(ann.key, 'GroupInfoTBS', aboutInside, aboutSignature));

// ---------------------------------------------------------------------------------------- the letters

/** A private message of the first device: RFC 9420, 6.3. */
const read = (bytes, generation) => {
  const r = new Reader(bytes);
  holds('a private message', r.num(2) === 1 && r.num(2) === 2);
  const head = join(vec(r.vec()), r.take(8), r.take(1));
  const number = Buffer.alloc(8);
  number.writeBigUInt64BE(state.epoch);
  const type = head[head.length - 1];
  holds('of this group and epoch', head.equals(join(vec(state.group), number, u8(type))));
  const beside = r.vec();
  const [sealedSender, sealed] = [r.vec(), r.vec()];
  assert(r.done);
  const sample = sealed.subarray(0, NH);
  const sender = new Reader(
    open(
      labeled(now.sender, 'key', sample, NK),
      labeled(now.sender, 'nonce', sample, NN),
      head,
      sealedSender,
    ),
  );
  holds('from the first device', sender.num(4) === 0 && sender.num(4) === generation);
  const guard = sender.take(4);
  const chain = labeled(now.ann, type === TEXT ? 'application' : 'handshake', none, NH);
  const nonce = Buffer.from(labeled(chain, 'nonce', u32(generation), NN));
  for (let i = 0; i < 4; i += 1) nonce[i] ^= guard[i];
  const key = labeled(chain, 'key', u32(generation), NK);
  const inner = new Reader(open(key, nonce, join(head, vec(beside)), sealed));
  /** `content` as it stands in the signature, and what is signed. */
  const check = (content) => {
    const framed = join(head.subarray(0, -1), u8(1), u32(0), vec(beside), u8(type), content);
    const signature = inner.vec();
    const all = join(u16(1), u16(2), framed, now.context);
    holds('a letter is signed', signed(ann.key, 'FramedContentTBS', all, signature));
    return join(u16(2), framed, vec(signature));
  };
  const padding = () => {
    const rest = inner.take(inner.bytes.length - inner.at);
    holds(
      'padding is zeros',
      rest.every((byte) => byte === 0),
    );
  };
  return { type, beside, inner, check, padding };
};

/** What stands beside each letter: format 6, the chat, the period and the id of a text. */
const besideOf = (message) =>
  join(
    ...[u16(6), u16(1), u16(SUITE), unhex(v.chat), u32(1)],
    message ? join(u8(1), unhex(message)) : u8(0),
  );

/** The mark of a text as the document gives it: HMAC over the author, the ids, the files and the words. */
const markOf = (key, message, reply, files, body) => {
  const named = [
    ...[Buffer.from('ProtectedChat v1 mark of a text'), unhex(v.account), message],
    ...[reply?.message ?? none, reply?.mark ?? none, join(...files), body],
  ];
  return createHmac(HASH, key)
    .update(join(...named.map(vec)))
    .digest();
};

/** Ann has read everything, her own texts too, before she writes the next one. The start is at place 1. */
let lastText = null;
/** Her own one, which the next one answers. */
let lastOwn = null;
/** The last of the other person, and how many of theirs the server had kept back until then. */
let ofOther = { message: null, mark: null, missed: 0 };
const isLastText = (seen) =>
  lastText === null
    ? seen === null
    : seen?.place === lastText.place &&
      seen.message.equals(unhex(lastText.message)) &&
      seen.mark?.equals(lastText.mark);

/** Reads one text and works its mark out. What it names of the text before was worked out here as well. */
const readText = ({ bytes, body, message, mark, files }) => {
  const letter = read(unhex(bytes), 0);
  holds('a text', letter.type === TEXT && letter.beside.equals(besideOf(message)));
  const content = letter.inner.vec();
  letter.check(vec(content));
  letter.padding();
  const r = new Reader(content);
  holds('of format 6', r.num(2) === 6 && r.num(2) === 3 && r.num(2) === SUITE);
  r.take(8);
  const reply = r.num(1) === 1 ? r.take(16) : null;
  r.take(4 + 4 + 4 + NH);
  const seen =
    r.num(1) === 1
      ? {
          place: Number(r.take(8).readBigUInt64BE()),
          message: r.take(16),
          mark: r.num(1) === 1 ? r.take(NH) : null,
        }
      : null;
  holds('it names the text before it', isLastText(seen));
  assert.equal(r.num(1), 0, 'no state of a log');
  const keys = new Reader(r.vec());
  const hashes = [];
  while (!keys.done) {
    keys.take(32 + 7 + 8);
    hashes.push(keys.take(NH));
  }
  holds('its files', join(...hashes).equals(unhex(files.join(''))));
  const words = r.vec();
  holds('the words', JSON.parse(words.toString()).body === body);
  const markKey = r.take(32);
  const replyMark = r.num(1) === 1 ? r.take(NH) : null;
  holds('whether it has read the other person', r.num(1) === (ofOther.message === null ? 0 : 1));
  if (ofOther.message !== null) {
    holds('which text of theirs', r.take(16).equals(unhex(ofOther.message)));
    holds('and its mark', r.num(1) === 1 && r.take(NH).equals(unhex(ofOther.mark)));
  }
  holds('how many of theirs are missing', r.num(4) === ofOther.missed);
  holds('nothing more', r.done);
  holds(
    'it answers the text of hers before it by id and mark',
    lastOwn === null
      ? reply === null && replyMark === null
      : reply?.equals(unhex(lastOwn.message)) && replyMark?.equals(lastOwn.mark),
  );
  const answers = reply && { message: reply, mark: replyMark };
  const own = markOf(markKey, unhex(message), answers, hashes, words);
  holds('the mark is the one the core gives', own.equals(unhex(mark)));
  return own;
};

const readChange = ({ bytes }) => {
  const letter = read(unhex(bytes), 0);
  holds('a change', letter.type === COMMIT && letter.beside.equals(besideOf(null)));
  const { inner } = letter;
  const from = inner.at;
  holds('nobody comes or goes', inner.vec().length === 0 && inner.num(1) === 1);
  const newAnn = readLeaf(inner, join(vec(state.group), u32(0)));
  const nodes = new Reader(inner.vec());
  const above = nodes.vec();
  const sealed = new Reader(nodes.vec());
  holds('one node above the two', nodes.done);
  const forTranscript = letter.check(inner.since(from));
  const tag = inner.vec();
  letter.padding();

  holds('new keys, the same signature', !newAnn.encryption.equals(ann.encryption));
  holds('of the same device', newAnn.key.equals(ann.key) && newAnn.name.equals(ann.name));
  const parent = hash(vec(above), vec(none), vec(benHash));
  holds('the leaf names the node above', newAnn.parent.equals(parent));
  ann = newAnn;

  state.epoch += 1n;
  const node = join(u8(1), vec(above), vec(none), vec(none));
  const interim = hash(state.transcript, vec(state.tag));
  state.tree = rootHash(leafHash(0, ann.bytes), node, benHash);
  const path = openWithLabel(leafSeed, 'UpdatePathNode', contextOf(state), sealed);
  holds('sealed to nobody else', sealed.done);
  holds('the key above follows from it', publicOf(derive(path, 'node')).equals(above));
  state.transcript = hash(interim, forTranscript);
  const context = contextOf(state);
  const joining = labeled(extract(now.init, derive(path, 'path')), 'joiner', context, NH);
  now = epochOf(joining, context);
  holds('the tag of the new epoch', now.tag(state.transcript).equals(tag));
  state.tag = tag;
};

state.tag = firstTag;
for (const [i, one] of v.messages.entries()) {
  const place = i + 2;
  if (one.kind === 'text') {
    lastOwn = lastText = { place, message: one.message, mark: readText(one) };
  } else if (one.kind === 'of the other') {
    // Read by Ann. Its own words are not looked at here, only how hers name it afterwards.
    ofOther = one;
    lastText = { place, message: one.message, mark: unhex(one.mark) };
  } else {
    readChange(one);
  }
}

const countOf = (kind) => v.messages.filter((message) => message.kind === kind).length;
const [texts, changes] = [countOf('text'), countOf('change')];
console.log(
  `${String(held)} checks hold: ${String(texts)} texts and ${String(changes)} changes, ` +
    `read with OpenSSL ${String(process.versions.openssl)}`,
);
