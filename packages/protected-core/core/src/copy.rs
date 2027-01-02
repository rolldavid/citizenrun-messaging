//! The sealed copy of a person's chats: its key, sealed for each device and passkey of the list, and its
//! pieces.
//!
//! The copy has a key pair of its own for HPKE, made of random bytes. When somebody goes from the list there
//! is a new one, and it carries the older ones with it. Whatever is sealed here is signed by the device that
//! did it, and names the list as that device knew it.
//!
//! A device of the list may be a thief's, and what it seals for one is seen by nobody else. So each sealed key
//! names the hash of the public key that belongs to the seed of its version: the server takes one hash for
//! each version, and whoever opens a key knows the seed that all others have.

use std::collections::{BTreeMap, BTreeSet};

use openmls_basic_credential::SignatureKeyPair;
use openmls_traits::types::HpkeKeyPair;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use zeroize::{Zeroize, Zeroizing};

use crate::crypto::{Crypto, Sealed};
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::{max, COPY_COUNT_MAX, COPY_VERSIONS, DEVICES_PER_ACCOUNT};
use crate::lists::{Class, Head, List};
use crate::wire::{add, Format, Hash, Id, Reader, Writer};

const KEY: &str = "copy key";
const KEY_SIGNED: &str = "CopyKey";
const PIECE: &str = "archive piece";
const PIECE_SIGNED: &str = "ArchivePiece";
/// The version of a sealed key, and that of a piece.
const KEY_VERSION: u16 = 2;
const PIECE_VERSION: u16 = 2;
/// A version and what its key pair is made of.
const SEED: usize = 4 + 32;
/// Other seeds that are kept for one version: one for each other device of the list. Of each that is what it
/// believes itself, so the word of whoever knows better is never pushed out by those who were told wrong.
const BESIDE: usize = DEVICES_PER_ACCOUNT - 1;
/// All seeds in one sealed key. With all its versions there is room for 64 more, which `max::COPY_KEY` holds.
const SEEDS: usize = COPY_VERSIONS as usize + 64;
/// The number of the front.
pub const FRONT: u32 = 0;

/// What a key pair is made of.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seed(Raw);
impl Seed {
    pub fn new(crypto: &Crypto) -> Result<Self> {
        let seed = Zeroizing::new(crypto.random::<32>()?);
        Ok(Self(Raw(seed.to_vec())))
    }
    pub fn pair(&self, crypto: &Crypto) -> Result<HpkeKeyPair> {
        crypto.hpke_keys(&self.0 .0)
    }
    /// What a sealed key says of it to everybody.
    fn hash(&self, crypto: &Crypto) -> Result<Hash> {
        crypto.hash(&self.pair(crypto)?.public)
    }
}
impl Drop for Seed {
    fn drop(&mut self) {
        self.0 .0.zeroize();
    }
}

/// One state of a piece.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Named {
    pub revision: u32,
    pub hash: Hex<48>,
}
pub type Index = BTreeMap<u32, Named>;

/// The key of the copy with all the older ones, as one device or passkey opened it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyKey {
    pub copy: Uid,
    /// The number of the list it was sealed at.
    pub at: u32,
    /// The front that the device that made this version had seen last. It is good whoever wrote it.
    pub front: Option<Named>,
    /// The device that sealed it for this one. None: this one made it.
    #[serde(default)]
    pub by: Option<Uid>,
    /// The oldest first, one for each version. One is missing when somebody made it for others alone. None at
    /// all: this device knows which copy it is, and has nothing that opens it.
    seeds: Vec<(u32, Seed)>,
    /// The versions whose seed fits the hash that a key of that version named. The others are the word of
    /// whoever made a later key.
    #[serde(default)]
    sure: BTreeSet<u32>,
    /// The other versions about which a piece has spoken, and when whoever stands for the seed there is came
    /// onto the list. From then on nobody but one who came earlier says another one.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    told: BTreeMap<u32, u32>,
    /// The sure versions that a later key contradicted, until a key with the right seed is that of now.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    denied: BTreeSet<u32>,
    /// And those of which that is over: everybody was told, and it is not said again.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    answered: BTreeSet<u32>,
    /// What was said instead of a seed that is not sure, the last heard at the end. Each is tried on the pieces
    /// of its version, and goes along to whoever is given this key.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    beside: Vec<(u32, Seed)>,
}

/// A sealed key whose signature holds, for the one it is for, before it is opened.
pub struct SealedKey<'a> {
    copy: Id,
    version: u32,
    /// Of the public key that belongs to the seed of this version.
    key_hash: Hash,
    place: Place,
    front: Option<Named>,
    head: &'a [u8],
    sealed: Sealed,
}

impl CopyKey {
    pub fn new(crypto: &Crypto, at: u32) -> Result<Self> {
        Ok(Self {
            copy: Uid(crypto.id()?),
            at,
            front: None,
            by: None,
            seeds: vec![(1, Seed::new(crypto)?)],
            sure: BTreeSet::from([1]),
            told: BTreeMap::new(),
            denied: BTreeSet::new(),
            answered: BTreeSet::new(),
            beside: Vec::new(),
        })
    }
    /// Of a copy that nothing opens here. The next version of it can be made all the same.
    pub fn unknown(copy: Id) -> Self {
        Self {
            copy: Uid(copy),
            at: 0,
            front: None,
            by: None,
            seeds: Vec::new(),
            sure: BTreeSet::new(),
            told: BTreeMap::new(),
            denied: BTreeSet::new(),
            answered: BTreeSet::new(),
            beside: Vec::new(),
        }
    }
    pub fn version(&self) -> u32 {
        self.seeds.last().map_or(0, |(version, _)| *version)
    }
    /// The version after `from`, which is the newest there is and may be one that does not open here.
    pub fn turned(
        &self,
        crypto: &Crypto,
        from: u32,
        at: u32,
        front: Option<Named>,
    ) -> Result<Self> {
        if from < self.version() {
            return Err(Error::ArchiveOlder);
        }
        if from >= COPY_VERSIONS {
            return Err(Error::ArchiveFull);
        }
        let version = from + 1;
        let mut next = self.clone();
        next.seeds.push((version, Seed::new(crypto)?));
        next.sure.insert(version);
        next.at = at;
        next.front = front;
        next.by = None;
        Ok(next)
    }
    fn seed(&self, version: u32) -> Option<&Seed> {
        let seed = self.seeds.iter().find(|(one, _)| *one == version);
        seed.map(|(_, seed)| seed)
    }
    fn contradicts<'a>(&'a self, known: &'a Self) -> impl Iterator<Item = u32> + 'a {
        let is_false = |(version, seed): &&(u32, Seed)| {
            let other = known.seed(*version);
            known.sure.contains(version) && other.is_some_and(|other| other != seed)
        };
        let all = self.seeds.iter().filter(is_false);
        all.map(|(version, _)| *version)
    }
    /// Whether it can come after what this device knows, and contradicts nothing of it that is sure.
    pub fn follows(&self, known: &Self) -> bool {
        let is_later = self.copy == known.copy && self.version() >= known.version();
        is_later && self.contradicts(known).next().is_none()
    }
    /// The newest version, with what this device knows from before: what is sure stays whatever a later key
    /// says, and so does what no piece has spoken about. What only a piece has shown gives way to a key of a
    /// device that came earlier than the one that wrote it. `came`: when the maker of this key came.
    ///
    /// The answer says as well whether it contradicts what is sure: then the key has to be turned, for the
    /// others may believe it. Once a key with the right seed was the newest it is let be. An earlier device that
    /// nobody can convince would else be answered without an end. `has_gone`: somebody went off the list since
    /// the key known here. Then it is said anew, for it may have been that one, and whoever was away has heard
    /// nothing else.
    ///
    /// None when both are of one version and not the same. One that lacks something is no contradiction:
    /// whoever made it may never have had it.
    pub fn joined(&self, known: &Self, came: u32, has_gone: bool) -> Option<(Self, bool)> {
        let is_later = self.copy == known.copy && self.version() >= known.version();
        let is_other = self.version() == known.version() && !self.has(known);
        if !is_later || is_other && known.version() > 0 {
            return None;
        }
        let mut joined = Self {
            copy: self.copy,
            at: self.at,
            front: self.front,
            by: self.by,
            ..known.clone()
        };
        if has_gone {
            joined.answered.clear();
        }
        // First what goes along, and then what its maker believes, which is the last to be pushed out.
        for (version, seed) in &self.beside {
            if !known.sure.contains(version) && known.seed(*version) != Some(seed) {
                joined.keep_beside(*version, seed);
            }
        }
        for (version, seed) in &self.seeds {
            match known.seed(*version) {
                None => joined.seeds.push((*version, seed.clone())),
                Some(one) if one == seed || known.sure.contains(version) => {}
                Some(_) if known.told.get(version).is_some_and(|was| came <= *was) => {
                    joined.put_first(*version, seed);
                    joined.told.insert(*version, came);
                }
                Some(_) => joined.keep_beside(*version, seed),
            }
        }
        let was_said = |version: &u32| self.seed(*version) == known.seed(*version);
        let said = known.denied.iter().filter(|version| was_said(version));
        joined.answered.extend(said);
        joined.denied.extend(self.contradicts(known));
        joined.denied.retain(|v| !joined.answered.contains(v));
        let is_denied = self.contradicts(known).any(|v| joined.denied.contains(&v));
        joined.sure.extend(&self.sure);
        joined.seeds.sort_by_key(|(version, _)| *version);
        Some((joined, is_denied))
    }
    /// This seed for a version that has another one, which is tried on the pieces as before.
    fn put_first(&mut self, version: u32, seed: &Seed) {
        let place = self.seeds.iter_mut().find(|(one, _)| *one == version);
        if let Some((_, other)) = place {
            let other = std::mem::replace(other, seed.clone());
            let is_first = |(one, now): &(u32, Seed)| *one == version && now == seed;
            self.beside.retain(|one| !is_first(one));
            self.keep_beside(version, &other);
        }
    }
    /// Whether the newest seed of the other one is in this one.
    pub fn has(&self, other: &Self) -> bool {
        let newest = other.seeds.last();
        newest.is_some_and(|(version, seed)| self.seed(*version) == Some(seed))
    }
    /// Whether the other one has every version of this one.
    pub fn is_whole_in(&self, other: &Self) -> bool {
        let mut versions = self.seeds.iter().map(|(version, _)| *version);
        versions.all(|version| other.seed(version).is_some())
    }
    /// The last ones heard stay, and one that is said again was heard again. A thief who has gone says nothing
    /// more, so whatever is said after that finds room.
    fn keep_beside(&mut self, version: u32, seed: &Seed) {
        self.beside
            .retain(|(one, other)| *one != version || other != seed);
        let mut of_it = self.beside.iter().enumerate();
        let first = of_it.find(|(_, (one, _))| *one == version);
        if let Some((first, _)) = first {
            if of_it.filter(|(_, (one, _))| *one == version).count() + 1 >= BESIDE {
                self.beside.remove(first);
            }
        }
        self.beside.push((version, seed.clone()));
    }
    /// What goes along in a sealed key: whatever is in doubt, and the last heard when there is no room for all.
    fn doubts(&self) -> impl Iterator<Item = &(u32, Seed)> {
        let is_open = |(version, _): &&(u32, Seed)| !self.sure.contains(version);
        let count = self.beside.iter().filter(is_open).count();
        let room = SEEDS.saturating_sub(self.seeds.len());
        let all = self.beside.iter().filter(is_open);
        all.skip(count.saturating_sub(room))
    }

    /// Of all keys that somebody without any device is given, which may contradict each other: `opened`, and
    /// `named`, what the hash of each version is by a key of that version, also by one that opens nothing.
    /// The seed that fits stays, whoever says another one later. About a version that no key given names,
    /// whoever came first on the list is believed. What the others say, and what goes along with their keys, is
    /// tried on its pieces. The answer says as well whether the newest key contradicts what came out, so that
    /// it has to be turned.
    pub fn of_all(
        crypto: &Crypto,
        list: &List,
        mut opened: Vec<(Self, Id)>,
        named: &BTreeMap<u32, Hash>,
    ) -> Result<Option<(Self, bool)>> {
        opened.sort_by_key(|(key, _)| key.version());
        let Some((newest, _)) = opened.last().cloned() else {
            return Ok(None);
        };
        let words = |(key, _): &(Self, Id)| [key.beside.clone(), key.seeds.clone()].concat();
        let heard: Vec<(u32, Seed)> = opened.iter().flat_map(words).collect();
        // Of one device the newest counts: it may have learned better.
        let came_at = |by: &Id| list.came_at(by).unwrap_or(u32::MAX);
        opened.sort_by_key(|(key, by)| (came_at(by), u32::MAX - key.version()));
        let mut all = Self {
            seeds: Vec::new(),
            sure: BTreeSet::new(),
            told: BTreeMap::new(),
            ..newest.clone()
        };
        for (version, seed) in opened.iter().flat_map(|(key, _)| &key.seeds) {
            if all.sure.contains(version) {
                continue;
            }
            match (named.get(version), all.seed(*version)) {
                (Some(hash), _) => {
                    if seed.hash(crypto)? == *hash {
                        all.seeds.push((*version, seed.clone()));
                        all.sure.insert(*version);
                    }
                }
                (None, None) => all.seeds.push((*version, seed.clone())),
                (None, Some(_)) => {}
            }
        }
        for (version, seed) in &heard {
            let is_open = !all.sure.contains(version);
            if is_open && all.seed(*version).is_some_and(|one| one != seed) {
                all.keep_beside(*version, seed);
            }
        }
        all.seeds.sort_by_key(|(version, _)| *version);
        let is_other = |(version, seed): &(u32, Seed)| all.seed(*version) != Some(seed);
        let is_due = newest.seeds.iter().any(is_other);
        Ok(Some((all, is_due)))
    }

    /// This seed opened a piece of its version. `came`: when whoever wrote the piece came onto the list. It
    /// counts once, and then again only for somebody who came earlier. Whether it takes the place of another
    /// one by that, which was not sure: then the key has to be turned, for the others may have the other one.
    pub fn proved(&mut self, version: u32, seed: &Seed, came: u32) -> bool {
        let was = self.told.get(&version);
        if self.sure.contains(&version) || was.is_some_and(|was| *was <= came) {
            return false;
        }
        self.told.insert(version, came);
        let is_other = self.seed(version).is_some_and(|other| other != seed);
        if is_other {
            self.put_first(version, seed);
        }
        is_other
    }

    /// For one device or passkey of the list. `by` stands on it.
    pub fn seal(
        &self,
        crypto: &Crypto,
        list: &List,
        to: (&Id, &[u8]),
        by: (&Id, &SignatureKeyPair),
    ) -> Result<Vec<u8>> {
        let (_, newest) = self.seeds.last().ok_or(Error::Internal)?;
        self.seal_named(crypto, list, to, by, newest.hash(crypto)?)
    }
    /// `key_hash` is another one only in a program of somebody's own.
    pub(crate) fn seal_named(
        &self,
        crypto: &Crypto,
        list: &List,
        to: (&Id, &[u8]),
        by: (&Id, &SignatureKeyPair),
        key_hash: Hash,
    ) -> Result<Vec<u8>> {
        let head = Writer::of_version(Format::CopyKey, KEY_VERSION)
            .raw(&list.account)
            .raw(&list.identity)
            .raw(&self.copy.0)
            .u32(self.version())
            .raw(&key_hash)
            .raw(to.0)
            .u32(list.number())
            .raw(&list.hash())
            .raw(by.0);
        let head = match &self.front {
            None => head.u8(0),
            Some(front) => head.u8(1).u32(front.revision).raw(&front.hash.0),
        }
        .done();
        let mut plain = Zeroizing::new(Vec::with_capacity(SEED * SEEDS));
        for (version, seed) in self.seeds.iter().chain(self.doubts()) {
            add(&mut plain, &version.to_be_bytes());
            add(&mut plain, &seed.0 .0);
        }
        let sealed = crypto.hpke_seal(to.1, KEY, &head, &plain)?;
        signed(crypto, KEY_SIGNED, head, &sealed, by.1)
    }

    /// `list` is the newest one known. When somebody has gone since, `at` says so: the key opens what was
    /// written with it, and whoever writes makes another one first. The one who went may have made it.
    pub fn open(
        crypto: &Crypto,
        list: &List,
        to: &Id,
        private: &[u8],
        bytes: &[u8],
    ) -> Result<Self> {
        SealedKey::read(crypto, list, to, bytes)?.open(crypto, private)
    }

    /// Number 0 is the front.
    pub fn seal_piece(
        &self,
        crypto: &Crypto,
        list: &List,
        (number, revision): (u32, u32),
        plain: &[u8],
        by: (&Id, &SignatureKeyPair),
        now: u64,
    ) -> Result<Vec<u8>> {
        let head = Writer::of_version(Format::ArchivePiece, PIECE_VERSION)
            .raw(&list.account)
            .raw(&list.identity)
            .raw(&self.copy.0)
            .u32(self.version())
            .u32(number)
            .u32(revision)
            .u64(now)
            .u32(list.number())
            .raw(&list.hash())
            .raw(by.0)
            .done();
        let (_, newest) = self.seeds.last().ok_or(Error::Internal)?;
        let public = newest.pair(crypto)?.public;
        let sealed = crypto.hpke_seal(&public, PIECE, &head, plain)?;
        signed(crypto, PIECE_SIGNED, head, &sealed, by.1)
    }

    /// Whether it is the piece of this number. Whether it is the newest one is another question.
    pub fn open_piece(
        &self,
        crypto: &Crypto,
        list: &List,
        number: u32,
        bytes: &[u8],
    ) -> Result<Piece> {
        let most = if number == FRONT {
            max::ARCHIVE_FRONT
        } else {
            max::ARCHIVE_PIECE
        };
        let (mut r, version) = Reader::up_to(Format::ArchivePiece, PIECE_VERSION, bytes, most)?;
        if version != PIECE_VERSION {
            return Err(Error::ArchiveDamaged);
        }
        let parts = |r: &mut Reader<'_>| {
            Ok((
                (r.id()?, r.array::<48>()?, r.id()?),
                r.u32()?,
                r.u32()?,
                r.u32()?,
                r.count()?,
                Place::read(r)?,
            ))
        };
        let (owner, key, theirs, revision, time, place) = parts(&mut r).map_err(damaged)?;
        let (head, sealed, content, signature) = split(bytes, r)?;
        let is_ours = owner == (list.account, list.identity, self.copy.0)
            && theirs == number
            && is_count(revision);
        if !is_ours {
            return Err(Error::ArchiveDamaged);
        }
        // Under a key this device does not have yet it is no lie: another one is on the way.
        let seed = self.seeds.iter().find(|(version, _)| *version == key);
        let is_here = place.verify(crypto, list, PIECE_SIGNED, content, signature);
        let is_here = match is_here {
            Err(Error::ListOlder) if seed.is_none() => Err(Error::CopyKeyUnavailable),
            other => other,
        }?;
        let mut plain = Err(match seed {
            Some(_) => Error::ArchiveDamaged,
            // The key there is, is a later one and leaves this version out, so none is on the way. Whoever
            // waited for it would write no front any more.
            None if number == FRONT && key < self.version() => Error::ArchiveDamaged,
            None => Error::CopyKeyUnavailable,
        });
        let beside = self.beside.iter().filter(|(version, _)| *version == key);
        let mut opens = None;
        for (_, seed) in seed.into_iter().chain(beside) {
            let private = seed.pair(crypto)?.private;
            if let Some(read) = crypto.hpke_open(&private, PIECE, head, &sealed) {
                plain = Ok(read);
                opens = Some((key, seed.clone()));
                break;
            }
        }
        Ok(Piece {
            is: Named {
                revision,
                hash: Hex(crypto.hash(bytes)?),
            },
            time,
            by: Uid(place.by),
            is_here,
            plain,
            opens,
        })
    }
}

impl<'a> SealedKey<'a> {
    /// `list` is the newest one known. When somebody has gone since, `at` of the key says so: it opens what
    /// was written with it, and whoever writes makes another one first. The one who went may have made it.
    pub fn read(crypto: &Crypto, list: &List, to: &Id, bytes: &'a [u8]) -> Result<Self> {
        let (mut r, version) = Reader::up_to(Format::CopyKey, KEY_VERSION, bytes, max::COPY_KEY)?;
        if version != KEY_VERSION {
            return Err(Error::ArchiveDamaged);
        }
        let parts = |r: &mut Reader<'_>| {
            Ok((
                (r.id()?, r.array::<48>()?),
                r.id()?,
                (r.u32()?, r.array()?),
                r.id()?,
                Place::read(r)?,
                named(r)?,
            ))
        };
        let (owner, copy, (version, key_hash), theirs, place, front) =
            parts(&mut r).map_err(damaged)?;
        let (head, sealed, content, signature) = split(bytes, r)?;
        let is_ours = owner == (list.account, list.identity)
            && theirs == *to
            && is_version(version)
            && front.is_none_or(|front| is_count(front.revision));
        if !is_ours {
            return Err(Error::ArchiveDamaged);
        }
        place.verify(crypto, list, KEY_SIGNED, content, signature)?;
        Ok(Self {
            copy,
            version,
            key_hash,
            place,
            front,
            head,
            sealed,
        })
    }
    pub fn copy(&self) -> Id {
        self.copy
    }
    pub fn version(&self) -> u32 {
        self.version
    }
    /// Whether the server has this one and not `key`, though that is as new or newer.
    pub fn is_instead_of(&self, crypto: &Crypto, key: &CopyKey) -> Result<bool> {
        let Some((version, seed)) = key.seeds.last() else {
            return Ok(false);
        };
        Ok(self.copy != key.copy.0
            || self.version < *version
            || self.version == *version && seed.hash(crypto)? != self.key_hash)
    }
    pub fn key_hash(&self) -> Hash {
        self.key_hash
    }
    pub fn by(&self) -> Id {
        self.place.by
    }
    /// One whose newest seed is not the one it names opens nothing: the others have another one. Behind the
    /// newest seed stand the others that are in doubt, each of an older version.
    pub fn open(&self, crypto: &Crypto, private: &[u8]) -> Result<CopyKey> {
        let plain = crypto.hpke_open(private, KEY, self.head, &self.sealed);
        let plain = Zeroizing::new(plain.ok_or(Error::ArchiveDamaged)?);
        let mut r = Reader::plain(&plain);
        let mut seeds = Vec::new();
        while !r.rest().is_empty() {
            let of = r.u32().map_err(damaged)?;
            let seed = Zeroizing::new(r.array::<32>().map_err(damaged)?);
            seeds.push((of, Seed(Raw(seed.to_vec()))));
        }
        let is_newest = |(of, _): &(u32, Seed)| *of == self.version;
        let versions = seeds.iter().position(is_newest).map_or(0, |at| at + 1);
        let doubts = seeds.split_off(versions);
        let is_older = |(of, _): &(u32, Seed)| (1..self.version).contains(of);
        if versions + doubts.len() > SEEDS || !doubts.iter().all(is_older) {
            return Err(Error::ArchiveDamaged);
        }
        let is_whole = seeds.first().is_some_and(|(first, _)| *first > 0)
            && seeds.is_sorted_by(|(one, _), (other, _)| one < other);
        let newest = seeds
            .last()
            .filter(|(last, _)| is_whole && *last == self.version);
        let (_, newest) = newest.ok_or(Error::ArchiveDamaged)?;
        if newest.hash(crypto)? != self.key_hash {
            return Err(Error::ArchiveDamaged);
        }
        let mut key = CopyKey {
            copy: Uid(self.copy),
            at: self.place.number,
            front: self.front,
            by: Some(Uid(self.place.by)),
            seeds,
            sure: BTreeSet::from([self.version]),
            told: BTreeMap::new(),
            denied: BTreeSet::new(),
            answered: BTreeSet::new(),
            beside: Vec::new(),
        };
        for (version, seed) in &doubts {
            key.keep_beside(*version, seed);
        }
        Ok(key)
    }
}

/// A front that a key names, as it stands in the bytes.
fn named(r: &mut Reader<'_>) -> Result<Option<Named>> {
    r.opt(|r| {
        let revision = r.u32()?;
        let hash = Hex(r.array()?);
        Ok(Named { revision, hash })
    })
}
fn is_version(number: u32) -> bool {
    (1..=COPY_VERSIONS).contains(&number)
}
fn is_count(number: u32) -> bool {
    (1..=COPY_COUNT_MAX).contains(&number)
}

/// A piece that a device of the list wrote.
#[derive(Clone)]
pub struct Piece {
    pub is: Named,
    pub time: u64,
    pub by: Uid,
    /// Whether that device is on the list still.
    pub is_here: bool,
    /// What it holds. A device of the list can sign what nobody opens.
    pub plain: Result<Vec<u8>>,
    /// The version it is sealed for, and what opened it.
    pub opens: Option<(u32, Seed)>,
}

impl Piece {
    /// What stands in it, when it is a front that can be read.
    pub fn front(&self) -> Option<(Index, String)> {
        self.plain
            .as_ref()
            .ok()
            .and_then(|plain| read_front(plain).ok())
    }
}

fn damaged(_: Error) -> Error {
    Error::ArchiveDamaged
}

/// Where the list stood for the device that signed.
struct Place {
    number: u32,
    hash: Hash,
    by: Id,
}
impl Place {
    fn read(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            number: r.u32()?,
            hash: r.array()?,
            by: r.id()?,
        })
    }
    /// Whether whoever signed is on the list still. `list_older`: it knew entries that are missing here.
    fn verify(
        &self,
        crypto: &Crypto,
        list: &List,
        label: &str,
        content: &[u8],
        signature: &[u8],
    ) -> Result<bool> {
        let at = (self.number as usize).checked_sub(1);
        let entry = list.entries.get(at.ok_or(Error::ArchiveDamaged)?);
        if entry.is_none_or(|(_, hash)| *hash != self.hash) {
            return Err(Error::ListOlder);
        }
        let devices = list.at(self.number).ok_or(Error::ArchiveDamaged)?;
        let mut devices = devices.iter().filter(|d| d.class != Class::Recovery);
        let writer = devices.find(|d| d.device == self.by);
        let writer = writer.ok_or(Error::ArchiveDamaged)?;
        let verified = crypto.verify(&writer.key, label, content, signature);
        verified.map_err(damaged)?;
        Ok(list.device(&self.by).is_some())
    }
}

fn signed(
    crypto: &Crypto,
    label: &str,
    head: Vec<u8>,
    sealed: &Sealed,
    keys: &SignatureKeyPair,
) -> Result<Vec<u8>> {
    let content = Writer::default()
        .raw(&head)
        .vec(&sealed.kem)
        .vec(&sealed.sealed)
        .done();
    let signature = crypto.sign(keys, label, &content)?;
    Ok(Writer::default().raw(&content).vec(&signature).done())
}

type Parts<'a> = (&'a [u8], Sealed, &'a [u8], &'a [u8]);
/// The head, what is sealed, both together, and the signature over them. `r` stands behind the head.
fn split<'a>(bytes: &'a [u8], mut r: Reader<'a>) -> Result<Parts<'a>> {
    let head = &bytes[..bytes.len() - r.rest().len()];
    let sealed = Sealed {
        kem: r.vec().map_err(damaged)?.to_vec(),
        sealed: r.vec().map_err(damaged)?.to_vec(),
    };
    let content = &bytes[..bytes.len() - r.rest().len()];
    let signature = r.vec().map_err(damaged)?;
    r.end().map_err(damaged)?;
    Ok((head, sealed, content, signature))
}

/// What a server can tell of a sealed key or a piece without opening it.
pub struct Outside {
    pub copy: Id,
    /// The version of the key.
    pub version: u32,
    pub by: Id,
    pub what: Sealing,
}
pub enum Sealing {
    Key {
        to: Id,
        /// The same for everybody who gets a key of this version.
        key_hash: Hash,
        front: Option<Named>,
    },
    Piece {
        number: u32,
        revision: u32,
    },
}

/// Whether a device of the list as it stands signed this for the copy, at this very place of the list.
/// Whatever does not hold here would stand in everybody's way. What is inside only a device can tell.
pub fn check(crypto: &Crypto, head: &Head, bytes: &[u8]) -> Result<Outside> {
    let key = Reader::up_to(Format::CopyKey, KEY_VERSION, bytes, max::COPY_KEY);
    let is_key = key.is_ok();
    let mut r = match key {
        Err(Error::Malformed) => {
            let most = max::ARCHIVE_PIECE;
            let (r, version) = Reader::up_to(Format::ArchivePiece, PIECE_VERSION, bytes, most)?;
            if version != PIECE_VERSION {
                return Err(Error::Malformed);
            }
            r
        }
        key => {
            let (r, version) = key?;
            if version != KEY_VERSION {
                return Err(Error::Malformed);
            }
            r
        }
    };
    let owner = (r.id()?, r.array::<48>()?);
    let (copy, version) = (r.id()?, r.u32()?);
    let (place, what) = if is_key {
        let (key_hash, to) = (r.array()?, r.id()?);
        let place = Place::read(&mut r)?;
        let front = named(&mut r)?;
        let what = Sealing::Key {
            to,
            key_hash,
            front,
        };
        (place, what)
    } else {
        let (number, revision) = (r.u32()?, r.u32()?);
        r.count()?;
        (Place::read(&mut r)?, Sealing::Piece { number, revision })
    };
    let (_, _, content, signature) = split(bytes, r).map_err(|_| Error::Malformed)?;
    if owner != (head.account, head.identity) {
        return Err(Error::Malformed);
    }
    if place.number != head.number() || place.hash != head.hash() {
        return Err(Error::ListOlder);
    }
    let is_front_large =
        matches!(what, Sealing::Piece { number: FRONT, .. }) && bytes.len() > max::ARCHIVE_FRONT;
    let is_strange = match what {
        Sealing::Key { to, front, .. } => {
            head.device(&to).is_none() || front.is_some_and(|front| !is_count(front.revision))
        }
        Sealing::Piece { number, revision } => number > COPY_COUNT_MAX || !is_count(revision),
    };
    if !is_version(version) || is_front_large || is_strange {
        return Err(Error::Malformed);
    }
    let mut writers = head.chatting();
    let writer = writers.find(|d| d.device == place.by);
    let writer = writer.ok_or(Error::NotAMember)?;
    let label = if is_key { KEY_SIGNED } else { PIECE_SIGNED };
    crypto.verify(&writer.key, label, content, signature)?;
    Ok(Outside {
        copy,
        version,
        by: place.by,
        what,
    })
}

/// Of which identity and which copy a piece is, before anything about it is known to be true.
pub fn copy_of(bytes: &[u8]) -> Option<(Hash, Id)> {
    let most = max::ARCHIVE_PIECE;
    let read = Reader::up_to(Format::ArchivePiece, PIECE_VERSION, bytes, most);
    let (mut r, _) = read.ok()?;
    r.id().ok()?;
    Some((r.array().ok()?, r.id().ok()?))
}

/// What stands in the front: its index, and what the client wrote.
pub fn front_plain(index: &Index, data: &str) -> Zeroizing<Vec<u8>> {
    let named = index.iter().fold(Writer::default(), |w, (number, is)| {
        w.u32(*number).u32(is.revision).raw(&is.hash.0)
    });
    let named = Writer::default().vec(&named.done()).done();
    Zeroizing::new([&named, data.as_bytes()].concat())
}
pub fn read_front(plain: &[u8]) -> Result<(Index, String)> {
    let mut r = Reader::plain(plain);
    let named = r.list(max::ARCHIVE_FRONT, |r| {
        let number = r.u32()?;
        let revision = r.u32()?;
        let hash = Hex(r.array()?);
        Ok((number, Named { revision, hash }))
    });
    let named = named.map_err(damaged)?;
    let data = String::from_utf8(r.rest().to_vec());
    let data = data.map_err(|_| Error::ArchiveDamaged)?;
    let is_one = named.is_sorted_by(|(one, _), (other, _)| one < other)
        && named
            .iter()
            .all(|(number, is)| is_count(*number) && is_count(is.revision));
    if is_one {
        Ok((named.into_iter().collect(), data))
    } else {
        Err(Error::ArchiveDamaged)
    }
}

/// Puts in what only an older front names, or in a later state.
pub fn add_older(index: &mut Index, older: &Index) {
    for (number, is) in older {
        let one = index.entry(*number).or_insert(*is);
        if one.revision < is.revision {
            *one = *is;
        }
    }
}

/// An object that says of what kind it is. What stands in it is the client's.
fn is_line(line: &Value) -> bool {
    let kind = line.get("a").and_then(Value::as_str);
    kind.is_some_and(|kind| !kind.is_empty())
}
/// One JSON array of lines, and nothing else goes into a piece.
pub fn check_lines(lines: &str) -> Result<()> {
    let lines: Vec<Value> = serde_json::from_str(lines).map_err(|_| Error::Malformed)?;
    if lines.iter().all(is_line) {
        Ok(())
    } else {
        Err(Error::Malformed)
    }
}
/// The lines of a piece as they were written. A device of the list may have put anything there: one that is no line
/// costs nothing of what stands beside it. Each is read by itself, and keeps every letter and number it had.
fn lines_in(text: &str) -> Result<String> {
    let all: Vec<&RawValue> = serde_json::from_str(text).map_err(|_| Error::ArchiveDamaged)?;
    let is_one = |one: &&&RawValue| serde_json::from_str(one.get()).is_ok_and(|one| is_line(&one));
    let lines: Vec<&str> = all.iter().filter(is_one).map(|one| one.get()).collect();
    if lines.len() == all.len() {
        return Ok(text.into());
    }
    Ok(format!("[{}]", lines.join(",")))
}

/// What a device knows of the newest state of the copy.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Shelf {
    /// Whether this device knows which front the server has, or that it has none.
    pub is_known: bool,
    /// The newest front that this device saw or wrote.
    pub front: Option<Named>,
    /// Who wrote it. When that device has gone, a server may go back to the last one of somebody else, and
    /// the next front has a revision that was there before.
    #[serde(default)]
    pub by: Option<Uid>,
    /// What that front names, and what an older one named that it leaves out: no device takes a piece out,
    /// and a thief's front could hide them all.
    pub index: Index,
    /// Pieces newer than what it names, that were read.
    pub ahead: Index,
    /// Pieces this device made, newer than what the front names.
    #[serde(default)]
    pub made: Index,
    /// Those of them that the front did not name when this device looked at it, or that were made before a
    /// new start. The server may have refused them, or taken them while its answer was lost. No front is
    /// written before that is known: it would name what is nowhere, or leave out what is there.
    #[serde(default)]
    pub doubts: Index,
    /// The front this device wrote last, until the server has taken it.
    pub written: Option<(Named, Index)>,
    /// When it was written.
    #[serde(default)]
    pub written_at: u64,
}

impl Shelf {
    /// The pieces the next front names. Of two with one revision the one that was read is there.
    pub fn named(&self) -> Index {
        let mut named = self.index.clone();
        add_older(&mut named, &self.ahead);
        add_older(&mut named, &self.made);
        named
    }

    /// Takes a front in. One of a device that has gone counts when the key of now names it, or when this
    /// device saw it before. `is_turning`: whoever takes it makes the next key, which names it, so this is
    /// the moment for the last one of a device that has gone.
    ///
    /// None: a device of the list signed what nobody can read. Its place is taken all the same, else no
    /// other front would ever come after it, and what was known of the pieces stays.
    pub fn take_front(
        &mut self,
        list: &List,
        key: &CopyKey,
        piece: Piece,
        is_turning: bool,
    ) -> Result<Option<String>> {
        for known in self.binding(list).iter().chain(&key.front) {
            if piece.is.revision < known.revision {
                return Err(Error::ArchiveOlder);
            }
            if piece.is.revision == known.revision && piece.is != *known {
                return Err(Error::ArchiveDamaged);
            }
        }
        let is_known = self.front == Some(piece.is) || key.front == Some(piece.is);
        if !piece.is_here && !is_known && !is_turning {
            return Err(Error::ArchiveDamaged);
        }
        let read = match &piece.plain {
            Err(Error::CopyKeyUnavailable) if !is_turning => return Err(Error::CopyKeyUnavailable),
            plain => plain.as_ref().ok().and_then(|plain| read_front(plain).ok()),
        };
        let (index, data) = match read {
            Some((index, data)) => (index, Some(data)),
            None => (self.index.clone(), None),
        };
        self.set(piece.is, piece.by, index);
        self.doubt();
        Ok(data)
    }

    /// The server has no front.
    pub fn take_none(&mut self, list: &List, key: &CopyKey) -> Result<()> {
        if self.binding(list).is_some() || key.front.is_some() {
            return Err(Error::ArchiveOlder);
        }
        (self.is_known, self.front, self.by) = (true, None, None);
        self.doubt();
        Ok(())
    }
    /// This device looked at what the server has.
    pub fn doubt(&mut self) {
        self.doubts.append(&mut self.made);
    }
    /// It is known what the server has under this number. What was made since the doubt has not gone there yet.
    pub fn settle(&mut self, number: u32, was_in_doubt: bool) {
        let of = if was_in_doubt {
            &mut self.doubts
        } else {
            &mut self.made
        };
        of.remove(&number);
    }

    /// Whether this device knew another front that was as new as this one, or newer.
    pub fn is_ahead_of(&self, piece: &Piece) -> bool {
        let is_older = |known: Named| known.revision >= piece.is.revision && known != piece.is;
        self.front.is_some_and(is_older)
    }
    /// Whether it is of a device that has gone, and neither this device nor the key of now knows it.
    pub fn is_of_gone(&self, key: &CopyKey, piece: &Piece) -> bool {
        !piece.is_here && self.front != Some(piece.is) && key.front != Some(piece.is)
    }

    /// The front that no older one may take the place of.
    pub fn binding(&self, list: &List) -> Option<Named> {
        let is_here = self.by.is_none_or(|by| list.device(&by.0).is_some());
        self.front.filter(|_| is_here)
    }

    pub fn set(&mut self, front: Named, by: Uid, mut index: Index) {
        add_older(&mut index, &self.index);
        self.is_known = true;
        (self.front, self.by) = (Some(front), Some(by));
        for newer in [&mut self.ahead, &mut self.made, &mut self.doubts] {
            newer.retain(|number, is| index.get(number).is_none_or(|n| n.revision < is.revision));
        }
        self.index = index;
        let written = self.written.as_ref();
        if written.is_some_and(|(is, _)| is.revision <= front.revision) {
            self.written = None;
        }
    }

    /// The lines of a piece. A later one than the front names counts from a device that is on the list still.
    pub fn take_piece(&mut self, number: u32, piece: Piece) -> Result<(u32, String)> {
        let Piece { is, plain, .. } = piece;
        let plain = plain?;
        let named = self.index.get(&number);
        let is_later = named.is_none_or(|named| named.revision < is.revision);
        if named.is_some_and(|named| is.revision < named.revision) {
            return Err(Error::ArchiveOlder);
        }
        if is_later && !piece.is_here || !is_later && named != Some(&is) {
            return Err(Error::ArchiveDamaged);
        }
        // Bytes that are no letters spoil the line they stand in, and no other.
        let lines = lines_in(&String::from_utf8_lossy(&plain))?;
        let ahead = self.ahead.get(&number);
        if is_later && ahead.is_none_or(|ahead| ahead.revision <= is.revision) {
            self.ahead.insert(number, is);
        }
        // Its place is taken, by the very one or by another.
        for of in [&mut self.doubts, &mut self.made] {
            if of
                .get(&number)
                .is_some_and(|own| own.revision <= is.revision)
            {
                of.remove(&number);
            }
        }
        Ok((is.revision, lines))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lists::{Action, Class as Kind, Entry};
    use crate::wire::id_of;

    const ANN: Id = id_of([1; 16]);
    const OWN: Id = id_of([2; 16]);
    const NOW: u64 = 1_800_000_000;

    fn begun(crypto: &Crypto) -> (List, SignatureKeyPair) {
        let keys = crypto.new_keys().unwrap();
        let entry = Entry {
            account: ANN,
            identity: None,
            number: 1,
            previous: None,
            action: Action::First,
            device: OWN,
            class: Kind::Ios,
            key: keys.public().to_vec(),
            by: OWN,
            time: NOW,
            request: None,
            contract: 1,
            gone: None,
            expects: None,
            copy: None,
            signer_copy: None,
            touch: None,
        };
        let entry = entry.sign(crypto, &keys, None).unwrap();
        (List::begin(crypto, ANN, &entry).unwrap(), keys)
    }

    /// The key as whoever it is sealed for reads it, and how many bytes it is.
    fn passed(
        crypto: &Crypto,
        key: &CopyKey,
        by: &(List, SignatureKeyPair),
    ) -> Result<(CopyKey, usize)> {
        let own = crypto.new_hpke_keys()?;
        let sealed = key.seal(crypto, &by.0, (&OWN, &own.public), (&OWN, &by.1))?;
        let opened = CopyKey::open(crypto, &by.0, &OWN, &own.private, &sealed)?;
        Ok((opened, sealed.len()))
    }
    fn beside(key: &CopyKey, of: u32) -> Vec<Seed> {
        let of_it = key.beside.iter().filter(|(version, _)| *version == of);
        of_it.map(|(_, seed)| seed.clone()).collect()
    }

    #[test]
    fn what_is_in_doubt_goes_along_and_what_is_sure_does_not() {
        let crypto = Crypto::default();
        let ann = begun(&crypto);
        let mut key = CopyKey::new(&crypto, 1).unwrap();
        for from in 1..3 {
            key = key.turned(&crypto, from, 1, None).unwrap();
        }
        key.sure = BTreeSet::from([2, 3]);
        let mut others: Vec<Seed> = (0..6).map(|_| Seed::new(&crypto).unwrap()).collect();
        for seed in &others {
            key.keep_beside(1, seed);
            key.keep_beside(2, seed);
        }
        // The last ones heard stay, and one that is said again was heard again.
        assert!(beside(&key, 1) == others[2..]);
        key.keep_beside(1, &others[2]);
        others.rotate_left(3);
        let kept = [&others[..3], &others[5..]].concat();
        assert!(beside(&key, 1) == kept);
        let (opened, _) = passed(&crypto, &key, &ann).unwrap();
        assert!(opened.seeds == key.seeds && beside(&opened, 1) == kept);
        assert!(beside(&opened, 2).is_empty());
        assert_eq!(opened.sure, BTreeSet::from([3]));

        // With all its versions there is room for 64, and the last ones heard go along.
        for from in 3..COPY_VERSIONS {
            key = key.turned(&crypto, from, 1, None).unwrap();
        }
        key.sure = BTreeSet::from([COPY_VERSIONS]);
        for _ in 0..BESIDE {
            for version in 1..COPY_VERSIONS {
                key.keep_beside(version, &Seed::new(&crypto).unwrap());
            }
        }
        assert_eq!(key.beside.len(), BESIDE * (COPY_VERSIONS as usize - 1));
        let (opened, len) = passed(&crypto, &key, &ann).unwrap();
        assert!(len <= max::COPY_KEY && len + SEED > 15_300, "{len} bytes");
        assert!(opened.seeds == key.seeds);
        assert!(opened.beside == key.beside[key.beside.len() - 64..]);
    }

    #[test]
    fn what_goes_along_is_heard_before_the_word_of_its_maker() {
        let crypto = Crypto::default();
        let one = CopyKey::new(&crypto, 1).unwrap();
        let mut known = one.turned(&crypto, 1, 1, None).unwrap();
        known.sure = BTreeSet::from([2]);
        let others: Vec<Seed> = (0..3).map(|_| Seed::new(&crypto).unwrap()).collect();
        known.keep_beside(1, &others[0]);
        let mut next = known.turned(&crypto, 2, 1, None).unwrap();
        next.beside.clear();
        next.seeds[0].1 = others[1].clone();
        next.keep_beside(1, &others[2]);
        // What this device believes itself, and what it is sure of, is not in doubt.
        next.keep_beside(1, &one.seeds[0].1);
        next.keep_beside(2, &others[2]);
        let (joined, contradicts) = next.joined(&known, 9, false).unwrap();
        assert!(!contradicts && joined.seed(1) == Some(&one.seeds[0].1));
        let heard = [&others[..1], &others[2..], &others[1..2]].concat();
        assert!(beside(&joined, 1) == heard && beside(&joined, 2).is_empty());
    }

    /// Whoever comes back is given several keys, and none of the version they speak about.
    #[test]
    fn what_goes_along_with_any_of_the_keys_is_kept() {
        let crypto = Crypto::default();
        let (list, _) = begun(&crypto);
        let one = CopyKey::new(&crypto, 1).unwrap();
        let two = one.turned(&crypto, 1, 1, None).unwrap();
        let mut three = two.turned(&crypto, 2, 1, None).unwrap();
        let mut four = three.turned(&crypto, 3, 1, None).unwrap();
        let others: Vec<Seed> = (0..3).map(|_| Seed::new(&crypto).unwrap()).collect();
        three.keep_beside(1, &others[0]);
        four.seeds[0].1 = others[1].clone();
        four.keep_beside(1, &others[2]);
        four.keep_beside(1, &one.seeds[0].1);
        let named: BTreeMap<u32, Hash> = [&three, &four]
            .iter()
            .map(|key| (key.version(), key.seeds.last().unwrap().1.hash(&crypto)))
            .map(|(version, hash)| (version, hash.unwrap()))
            .collect();
        // Both are of one device, and of that the newest counts.
        let opened = vec![(four.clone(), OWN), (three.clone(), OWN)];
        let (all, _) = CopyKey::of_all(&crypto, &list, opened, &named)
            .unwrap()
            .unwrap();
        assert!(all.seed(1) == Some(&others[1]));
        let kept = [&others[..1], &others[2..], &[one.seeds[0].1.clone()]].concat();
        assert!(beside(&all, 1) == kept);
    }

    /// Rightly sealed and signed by a program of somebody's own.
    #[test]
    fn a_key_with_other_things_in_it_opens_nothing() {
        let crypto = Crypto::default();
        let (list, keys) = begun(&crypto);
        let one = CopyKey::new(&crypto, 1).unwrap();
        let key = one.turned(&crypto, 1, 1, None).unwrap();
        let own = crypto.new_hpke_keys().unwrap();
        let sealed = key.seal(&crypto, &list, (&OWN, &own.public), (&OWN, &keys));
        let sealed = sealed.unwrap();
        let opens = |bytes: &[u8]| CopyKey::open(&crypto, &list, &OWN, &own.private, bytes);
        let head = SealedKey::read(&crypto, &list, &OWN, &sealed).unwrap().head;
        let with = |head: &[u8], seeds: &[(u32, &Seed)]| {
            let mut plain = Vec::new();
            for (version, seed) in seeds {
                add(&mut plain, &version.to_be_bytes());
                add(&mut plain, &seed.0 .0);
            }
            let inside = crypto.hpke_seal(&own.public, KEY, head, &plain).unwrap();
            signed(&crypto, KEY_SIGNED, head.to_vec(), &inside, &keys).unwrap()
        };
        let [first, newest] = [&key.seeds[0].1, &key.seeds[1].1];
        let other = &Seed::new(&crypto).unwrap();
        let good = [(1, first), (2, newest), (1, other)];
        assert!(beside(&opens(&with(head, &good)).unwrap(), 1) == [other.clone()]);
        // Of its own version, of a later one, of none; another order; none of its own.
        let more = |one| [&good[..2], &[one]].concat();
        for bad in [
            more((2, other)),
            more((3, other)),
            more((0, other)),
            vec![(1, first), (1, other), (2, newest)],
            vec![(1, first), (1, other)],
        ] {
            assert_eq!(opens(&with(head, &bad)).err(), Some(Error::ArchiveDamaged));
        }
        // So many say something, and no more are kept than have room.
        let mut many = good.to_vec();
        many.resize(SEEDS, (1, other));
        assert!(opens(&with(head, &many)).is_ok());
        many.push((1, other));
        let too_many = with(head, &many);
        assert!(too_many.len() <= max::COPY_KEY);
        assert_eq!(opens(&too_many).err(), Some(Error::ArchiveDamaged));

        // The version before had nothing in doubt and no place for it. A program that knows only that one says
        // `too_new` of this one, and takes it for no damage.
        let mut before = head.to_vec();
        before[3] = 1;
        let before = with(&before, &good[..2]);
        assert_eq!(opens(&before).err(), Some(Error::ArchiveDamaged));
        let server = Head::read(&crypto, &list.bytes(&crypto).unwrap()).unwrap();
        let seen = check(&crypto, &server, &before);
        assert_eq!(seen.err(), Some(Error::Malformed));
        assert!(check(&crypto, &server, &sealed).is_ok());
    }

    /// A program with a fault, or a thief: rightly signed, and nobody can read it. The next front has to
    /// come after it all the same.
    #[test]
    fn a_front_that_nobody_can_read_takes_its_place_and_nothing_else() {
        let crypto = Crypto::default();
        let (list, keys) = begun(&crypto);
        let key = CopyKey::new(&crypto, 1).unwrap();
        let by = (&OWN, &keys);
        let mut shelf = Shelf::default();
        let one = Named {
            revision: 1,
            hash: Hex([3; 48]),
        };
        let index = Index::from([(1, one)]);
        let front = |key: &CopyKey, revision, plain: &[u8]| {
            let sealed = key.seal_piece(&crypto, &list, (FRONT, revision), plain, by, NOW);
            sealed.unwrap()
        };
        let take = |shelf: &mut Shelf, bytes: &[u8], is_turning| {
            let piece = key.open_piece(&crypto, &list, FRONT, bytes)?;
            shelf.take_front(&list, &key, piece, is_turning)
        };
        let good = front(&key, 1, &front_plain(&index, "good"));
        assert_eq!(take(&mut shelf, &good, false), Ok(Some("good".into())));
        let bad = front(&key, 2, b"\xff\xff");
        assert_eq!(take(&mut shelf, &bad, false), Ok(None));
        assert_eq!(shelf.front.map(|is| is.revision), Some(2));
        assert_eq!(shelf.index, index);
        assert_eq!(take(&mut shelf, &good, false), Err(Error::ArchiveOlder));
        // Under a key that this device does not have, it waits for that key, or makes the next one.
        let later = key.turned(&crypto, 1, 1, None).unwrap();
        let unknown = front(&later, 3, &front_plain(&index, "later"));
        let waits = take(&mut shelf, &unknown, false);
        assert_eq!(waits, Err(Error::CopyKeyUnavailable));
        assert_eq!(take(&mut shelf, &unknown, true), Ok(None));
        assert_eq!(shelf.front.map(|is| is.revision), Some(3));
        // Nobody else's words take a place.
        let mut changed = front(&key, 4, b"");
        *changed.last_mut().unwrap() ^= 1;
        let refused = take(&mut shelf, &changed, true);
        assert_eq!(refused, Err(Error::ArchiveDamaged));
    }

    /// The same numbers each time, so that a run that fails can be looked at.
    struct Dice(u64);
    impl Dice {
        fn below(&mut self, most: usize) -> usize {
            let next = self.0.wrapping_mul(6_364_136_223_846_793_005);
            self.0 = next.wrapping_add(1_442_695_040_888_963_407);
            usize::try_from(self.0 >> 33).unwrap() % most
        }
    }
    /// What an honest client writes, with all that could be changed on the way: numbers, spaces, escapes, an order.
    const GOOD: [&str; 6] = [
        r#"{"a":"text","line":{"chat":"c","time":1798761600,"place":12.50,"content":{"t":"text","body":"one"}}}"#,
        r#"{"a":"text","line":{"z":1,"a":2, "body":"a \" quote, a \\ and ] } [ {","big":12345678901234567890123}}"#,
        r#"{"a":"contact","note":{"account":"x","name":"\u00e4\ud83d\ude00 ä😀","listNumber":1}}"#,
        r#"{"a":"chat","note":{"people":[],"clearedAt":null}}"#,
        r#"{"note":null,"a":"of a later version"}"#,
        r#"{"a":"x","a":"twice"}"#,
    ];
    /// What a program with a fault, or a thief, could put between them.
    const BAD: [&str; 14] = [
        "5",
        "null",
        "true",
        r#""text""#,
        "[]",
        "{}",
        r#"[{"a":"text"}]"#,
        r#"{"a":""}"#,
        r#"{"a":5}"#,
        r#"{"a":null,"line":{}}"#,
        r#"{"A":"text"}"#,
        r#"{"line":{"a":"text"}}"#,
        r#"{"a":"text","line":"half \ud83d"}"#,
        r#"{"a":"text","line":1e999}"#,
    ];

    #[test]
    fn what_is_no_line_costs_nothing_of_what_stands_beside_it() {
        let crypto = Crypto::default();
        let (list, keys) = begun(&crypto);
        let key = CopyKey::new(&crypto, 1).unwrap();
        let read = |plain: &[u8]| {
            let sealed = key.seal_piece(&crypto, &list, (1, 1), plain, (&OWN, &keys), NOW);
            let piece = key.open_piece(&crypto, &list, 1, &sealed.unwrap())?;
            Shelf::default()
                .take_piece(1, piece)
                .map(|(_, lines)| lines)
        };
        for good in GOOD {
            assert_eq!(check_lines(&format!("[{good}]")), Ok(()), "{good}");
        }
        for bad in BAD {
            let refused = check_lines(&format!("[{bad}]"));
            assert_eq!(refused, Err(Error::Malformed), "{bad}");
        }
        let long = format!(r#"{{"b":"{}"}}"#, "x".repeat(200_000));
        let deep = format!("{}{}", "[".repeat(5_000), "]".repeat(5_000));
        let mut dice = Dice(7);
        for _ in 0..2_000 {
            let (mut all, mut honest) = (Vec::new(), Vec::new());
            for _ in 0..dice.below(8) {
                if dice.below(2) == 0 {
                    let one = GOOD[dice.below(GOOD.len())];
                    all.push(one);
                    honest.push(one);
                } else {
                    all.push(match dice.below(40) {
                        0 => &long,
                        1 => &deep,
                        other => BAD[other % BAD.len()],
                    });
                }
            }
            let text = format!("[{}]", all.join(","));
            let want = format!("[{}]", honest.join(","));
            assert!(
                read(text.as_bytes()) == Ok(want),
                "{}",
                &text[..text.len().min(900)]
            );
        }
        // Bytes that are no letters, in a line of their own.
        let spoilt = [b"[".as_slice(), GOOD[0].as_bytes(), b",\"\xff\xfe\"]"].concat();
        assert_eq!(read(&spoilt), Ok(format!("[{}]", GOOD[0])));
    }

    /// Whoever wrote it has signed it, so nothing was lost on the way: it never was a whole one.
    #[test]
    fn a_piece_that_is_cut_off_or_changed_anywhere_is_damaged_or_gives_lines_alone() {
        let text = format!("[{}]", GOOD.join(","));
        for at in (0..text.len()).filter(|at| text.is_char_boundary(*at)) {
            assert_eq!(lines_in(&text[..at]), Err(Error::ArchiveDamaged), "{at}");
        }
        let mut dice = Dice(11);
        for _ in 0..20_000 {
            let mut bytes = text.clone().into_bytes();
            for _ in 0..=dice.below(3) {
                let at = dice.below(bytes.len());
                bytes[at] = b"[]{},:\"\\0a \xff"[dice.below(12)];
            }
            let changed = String::from_utf8_lossy(&bytes);
            if let Ok(lines) = lines_in(&changed) {
                assert_eq!(check_lines(&lines), Ok(()), "{changed}");
            }
        }
    }

    /// Every order of what speaks about a version that no key of its own named.
    #[test]
    fn a_seed_stands_by_the_word_of_whoever_came_first() {
        let crypto = Crypto::default();
        let one = CopyKey::new(&crypto, 1).unwrap();
        let [two, other, third] = [(); 3].map(|()| one.turned(&crypto, 1, 2, None).unwrap());
        // Version 3, with a word about version 2.
        let says = |of: &CopyKey, from| {
            let mut key = of.turned(&crypto, from, 3, None).unwrap();
            key.sure.remove(&2);
            key
        };
        let seed = |key: &CopyKey| key.seed(2).cloned();
        let mut known = says(&two, 2).joined(&one, 5, false).unwrap().0;
        // Before any piece a later key changes nothing, whoever made it.
        known = says(&other, 3).joined(&known, 1, false).unwrap().0;
        assert!(seed(&known) == seed(&two));
        // The first piece does, whoever wrote it.
        assert!(known.proved(2, &seed(&other).unwrap(), 7));
        assert!(!known.proved(2, &seed(&two).unwrap(), 7));
        assert!(seed(&known) == seed(&other));
        // Then somebody who came earlier, by a piece or by a key, and nobody else.
        known = says(&two, 4).joined(&known, 8, false).unwrap().0;
        assert!(seed(&known) == seed(&other));
        assert!(known.proved(2, &seed(&third).unwrap(), 6));
        known = says(&two, 5).joined(&known, 4, false).unwrap().0;
        assert!(seed(&known) == seed(&two));
        assert!(!known.proved(2, &seed(&other).unwrap(), 4));
        assert!(!known.proved(2, &seed(&two).unwrap(), 3), "it is the same");
        assert!(!known.proved(2, &seed(&other).unwrap(), 3));
        // None of the others is lost, and it is there after a new start.
        assert_eq!(known.beside.len(), 2);
        let stored = serde_json::to_string(&known).unwrap();
        assert!(known == serde_json::from_str(&stored).unwrap());
    }

    #[test]
    fn keys_go_together_when_nothing_in_them_contradicts() {
        let crypto = Crypto::default();
        let one = CopyKey::new(&crypto, 1).unwrap();
        let two = one.turned(&crypto, 1, 2, None).unwrap();
        // Made by somebody for whom the second one opened nothing.
        let three = one.turned(&crypto, 2, 3, None).unwrap();
        let (all, contradicts) = three.joined(&two, 1, false).unwrap();
        assert_eq!((all.version(), all.seeds.len()), (3, 3));
        assert!(!contradicts && three.follows(&two));
        assert!(all.joined(&one, 1, false).unwrap().0.seeds == all.seeds);
        assert!(two.joined(&three, 1, false).is_none(), "an older one");
        let other = one.turned(&crypto, 1, 2, None).unwrap();
        assert!(two.joined(&other, 1, false).is_none() && !two.follows(&other));
        let strange = CopyKey::new(&crypto, 1).unwrap();
        assert!(two.joined(&strange, 1, false).is_none() && !two.follows(&strange));
        assert_eq!(
            two.turned(&crypto, 1, 3, None).err(),
            Some(Error::ArchiveOlder)
        );
        // A later one with another word about what is sure: that stays, and is said once.
        let false_one = other.turned(&crypto, 2, 3, None).unwrap();
        assert!(!false_one.follows(&two));
        let (known, contradicts) = false_one.joined(&two, 1, false).unwrap();
        assert!(contradicts && known.has(&two) && known.version() == 3);
        // Another one was faster, and nobody has heard it yet.
        let again = false_one.turned(&crypto, 3, 4, None).unwrap();
        let (known, contradicts) = again.joined(&known, 1, false).unwrap();
        assert!(contradicts && known.has(&two));
        let right = known.turned(&crypto, 4, 5, None).unwrap();
        let (known, contradicts) = right.joined(&known, 1, false).unwrap();
        assert!(!contradicts);
        let again = again.turned(&crypto, 5, 6, None).unwrap();
        let (known, contradicts) = again.joined(&known, 1, false).unwrap();
        assert!(!contradicts && known.has(&two) && known.version() == 6);
        // Somebody has gone: whoever was away may know nothing but the false word.
        let again = again.turned(&crypto, 6, 7, None).unwrap();
        let (known, contradicts) = again.joined(&known, 1, true).unwrap();
        assert!(contradicts && known.has(&two));
        let mut full = one;
        for from in 1..COPY_VERSIONS {
            full = full.turned(&crypto, from, 1, None).unwrap();
        }
        let over = full.turned(&crypto, 256, 1, None).err();
        assert_eq!(over, Some(Error::ArchiveFull));
    }
}
