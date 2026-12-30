// Reads a conversation of the core with OpenSSL (through Node) and the text of the standards,
// without any MLS library: RFC 9420 for the protocol, RFC 9180 and draft-ietf-hpke-pq for the
// key encapsulation, FIPS 203 and 204 for the keys. A check for tests, never part of a client.
// Usage: node check/independent.mjs vectors.json
import {
  createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, decapsulate, verify,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const v = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const unhex = (s) => Buffer.from(s, 'hex');
const HASH = 'sha384';
const NH = 48;
const NK = 32;
const NN = 12;

const u8 = (n) => Buffer.from([n]);
const u16 = (n) => Buffer.from([n >> 8, n & 255]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const vec = (b) => {
  const body = Buffer.from(b);
  const n = body.length;
  if (n < 64) return Buffer.concat([u8(n), body]);
  if (n < 16384) return Buffer.concat([u16(0x4000 | n), body]);
  return Buffer.concat([u32((0x80000000 | n) >>> 0), body]);
};
class Reader {
  constructor(bytes) { this.b = bytes; this.at = 0; }
  take(n) { assert(this.at + n <= this.b.length, 'too short'); this.at += n; return this.b.subarray(this.at - n, this.at); }
  num(n) { return this.take(n).readUIntBE(0, n); }
  vec() {
    const first = this.b[this.at] >> 6;
    if (first === 0) return this.take(this.num(1));
    if (first === 1) return this.take(this.num(2) & 0x3fff);
    return this.take(this.num(4) & 0x3fffffff);
  }
  since(start) { return this.b.subarray(start, this.at); }
  get done() { return this.at === this.b.length; }
}

const extract = (salt, ikm) => createHmac(HASH, salt.length ? salt : Buffer.alloc(NH)).update(ikm).digest();
const expand = (prk, info, length) => {
  let out = Buffer.alloc(0);
  let last = Buffer.alloc(0);
  for (let i = 1; out.length < length; i += 1) {
    last = createHmac(HASH, prk).update(Buffer.concat([last, info, u8(i)])).digest();
    out = Buffer.concat([out, last]);
  }
  return out.subarray(0, length);
};
const expandWithLabel = (secret, label, context, length) =>
  expand(secret, Buffer.concat([u16(length), vec(`MLS 1.0 ${label}`), vec(context)]), length);
const deriveSecret = (secret, label) => expandWithLabel(secret, label, Buffer.alloc(0), NH);
const open = (key, nonce, aad, sealed) => {
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAAD(aad);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
};
const signedBy = (publicKey, label, content, signature) => verify(
  null,
  Buffer.concat([vec(`MLS 1.0 ${label}`), vec(content)]),
  createPublicKey({ key: publicKey, format: 'raw-public', asymmetricKeyType: 'ml-dsa-87' }),
  signature,
);
const said = [];
const ok = (what, fine) => { assert(fine, what); said.push(what); };

// --- the key package and its two signatures
const kp = unhex(v.keyPackage);
const r = new Reader(kp);
ok('mls10, a key package', r.num(2) === 1 && r.num(2) === 5);
const kpStart = r.at;
ok('suite 0x0022', r.num(2) === 1 && r.num(2) === 0x0022);
r.vec();
const leafStart = r.at;
r.vec();
const benKey = r.vec();
r.num(2); r.vec();
for (let i = 0; i < 5; i += 1) r.vec();
r.take(17); r.vec();
const leafTbs = Buffer.from(r.since(leafStart));
const leafSignature = r.vec();
ok('leaf signed with ML-DSA-87', signedBy(benKey, 'LeafNodeTBS', leafTbs, leafSignature));
r.vec();
const kpTbs = Buffer.from(r.since(kpStart));
ok('key package signed with ML-DSA-87', signedBy(benKey, 'KeyPackageTBS', kpTbs, r.vec()));
ok('a wrong label does not verify', !signedBy(benKey, 'KeyPackageTBS', leafTbs, leafSignature));

// --- the welcome: ML-KEM-1024, HPKE key schedule, AES-256-GCM
const w = new Reader(unhex(v.welcome));
ok('mls10, a welcome for suite 0x0022', w.num(2) === 1 && w.num(2) === 3 && w.num(2) === 0x0022);
const secrets = new Reader(w.vec());
const encryptedInfo = w.vec();
const ref = secrets.vec();
const refInput = Buffer.concat([vec('MLS 1.0 KeyPackage Reference'), vec(kp.subarray(kpStart))]);
ok('names our key package by its SHA-384', ref.equals(createHash(HASH).update(refInput).digest()));
const enc = secrets.vec();
const sealedSecrets = secrets.vec();
const seedValue = v.initPrivateKey;
const seed = Buffer.from(Array.isArray(seedValue) ? seedValue : seedValue.vec ?? Object.values(seedValue)[0]);
ok('private key is a 64-byte seed, encapsulation 1568 bytes', seed.length === 64 && enc.length === 1568);
const shared = decapsulate(
  createPrivateKey({ key: seed, format: 'raw-seed', asymmetricKeyType: 'ml-kem-1024' }), enc,
);
const suiteId = Buffer.concat([Buffer.from('HPKE'), u16(0x0042), u16(0x0002), u16(0x0002)]);
const labeledExtract = (salt, label, ikm) =>
  extract(salt, Buffer.concat([Buffer.from('HPKE-v1'), suiteId, Buffer.from(label), ikm]));
const labeledExpand = (prk, label, info, n) =>
  expand(prk, Buffer.concat([u16(n), Buffer.from('HPKE-v1'), suiteId, Buffer.from(label), info]), n);
const none = Buffer.alloc(0);
const info = Buffer.concat([vec('MLS 1.0 Welcome'), vec(encryptedInfo)]);
const scheduleContext = Buffer.concat([
  u8(0), labeledExtract(none, 'psk_id_hash', none), labeledExtract(none, 'info_hash', info),
]);
const hpkeSecret = labeledExtract(shared, 'secret', none);
const groupSecrets = new Reader(open(
  labeledExpand(hpkeSecret, 'key', scheduleContext, NK),
  labeledExpand(hpkeSecret, 'base_nonce', scheduleContext, NN), none, sealedSecrets,
));
ok('group secrets opened: ML-KEM-1024 + HKDF-SHA384 + AES-256-GCM', true);
const joiner = groupSecrets.vec();
if (groupSecrets.num(1) === 1) groupSecrets.vec();
ok('no other pre-shared key', groupSecrets.vec().length === 0 && groupSecrets.done);

// --- the key schedule of RFC 9420, chapter 8
const member = extract(joiner, Buffer.alloc(NH));
const welcomeSecret = deriveSecret(member, 'welcome');
const gi = new Reader(open(
  expandWithLabel(welcomeSecret, 'key', none, NK),
  expandWithLabel(welcomeSecret, 'nonce', none, NN), none, encryptedInfo,
));
ok('group info opened', gi.num(2) === 1 && gi.num(2) === 0x0022);
const groupId = gi.vec();
const epoch = gi.take(8);
gi.vec();
const transcript = gi.vec();
gi.vec();
const context = Buffer.from(gi.since(0));
gi.vec();
const tag = gi.vec();
gi.num(4);
const giTbs = Buffer.from(gi.since(0));
ok('group info signed by the sender', signedBy(unhex(v.senderPublicKey), 'GroupInfoTBS', giTbs, gi.vec()) && gi.done);
const epochSecret = expandWithLabel(member, 'epoch', context, NH);
const confirm = createHmac(HASH, deriveSecret(epochSecret, 'confirm')).update(transcript).digest();
ok('confirmation tag', confirm.equals(tag));
ok('same epoch authenticator as the core', deriveSecret(epochSecret, 'authentication').equals(unhex(v.epochAuthenticator)));

// --- the message: sender data, secret tree of two leaves, AES-256-GCM, signature
const m = new Reader(unhex(v.message));
ok('mls10, a private message', m.num(2) === 1 && m.num(2) === 2);
ok('of this group and epoch', m.vec().equals(groupId) && m.take(8).equals(epoch));
ok('an application message', m.num(1) === 1);
const authenticated = m.vec();
const sealedSender = m.vec();
const sealedText = m.vec();
ok('nothing behind it', m.done);
const senderSecret = deriveSecret(epochSecret, 'sender data');
const sample = sealedText.subarray(0, NH);
const sender = new Reader(open(
  expandWithLabel(senderSecret, 'key', sample, NK), expandWithLabel(senderSecret, 'nonce', sample, NN),
  Buffer.concat([vec(groupId), epoch, u8(1)]), sealedSender,
));
const leaf = sender.num(4);
const generation = sender.num(4);
const guard = sender.take(4);
ok('sent by leaf 0, generation 0', leaf === 0 && generation === 0);
const left = expandWithLabel(deriveSecret(epochSecret, 'encryption'), 'tree', Buffer.from('left'), NH);
const ratchet = expandWithLabel(left, 'application', none, NH);
const atGeneration = Buffer.concat([u32(generation)]);
const nonce = Buffer.from(expandWithLabel(ratchet, 'nonce', atGeneration, NN));
for (let i = 0; i < 4; i += 1) nonce[i] ^= guard[i];
const plain = new Reader(open(
  expandWithLabel(ratchet, 'key', atGeneration, NK), nonce,
  Buffer.concat([vec(groupId), epoch, u8(1), vec(authenticated)]), sealedText,
));
const words = plain.vec();
const signature = plain.vec();
ok('padding is zeros', plain.take(plain.b.length - plain.at).every((b) => b === 0));
ok('the text', words.toString() === v.text);
const framed = Buffer.concat([
  u16(1), u16(2), vec(groupId), epoch, u8(1), u32(leaf), vec(authenticated), u8(1), vec(words), context,
]);
ok('message signed with ML-DSA-87', signedBy(unhex(v.senderPublicKey), 'FramedContentTBS', framed, signature));

console.log(`${said.length} checks passed with OpenSSL ${process.versions.openssl}:`);
for (const line of said) console.log(`  ${line}`);
