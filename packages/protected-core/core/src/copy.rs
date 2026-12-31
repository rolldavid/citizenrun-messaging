//! The sealed copy of a person's chats: its key, sealed for each device and passkey of the list, and its
//! pieces.
//!
//! The copy has a key pair of its own for HPKE, made of random bytes. When somebody goes from the list there
//! is a new one, and it carries the older ones with it. Whatever is sealed here is signed by the device that
//! did it, and names the list as that device knew it.

use std::collections::BTreeMap;

use openmls_basic_credential::SignatureKeyPair;
use openmls_traits::types::HpkeKeyPair;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, Zeroizing};

use crate::crypto::{Crypto, Sealed};
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::{max, LIST_ENTRIES};
use crate::lists::{Class, Head, List};
use crate::wire::{add, Format, Hash, Id, Reader, Writer};

const KEY: &str = "copy key";
const KEY_SIGNED: &str = "CopyKey";
const PIECE: &str = "archive piece";
const PIECE_SIGNED: &str = "ArchivePiece";
/// The version of a piece.
const PIECE_VERSION: u16 = 2;
/// A version and what its key pair is made of.
const SEED: usize = 4 + 32;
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
    /// The oldest first, each with its version. One is missing when somebody made it for others alone.
    seeds: Vec<(u32, Seed)>,
}

impl CopyKey {
    pub fn new(crypto: &Crypto, at: u32) -> Result<Self> {
        Ok(Self {
            copy: Uid(crypto.id()?),
            at,
            front: None,
            seeds: vec![(1, Seed::new(crypto)?)],
        })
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
        if self.seeds.len() >= LIST_ENTRIES {
            return Err(Error::ArchiveFull);
        }
        let version = from.checked_add(1).ok_or(Error::Malformed)?;
        let mut next = self.clone();
        next.seeds.push((version, Seed::new(crypto)?));
        next.at = at;
        next.front = front;
        Ok(next)
    }
    /// The same version of the same copy, wherever it was sealed.
    pub fn is_same(&self, other: &Self) -> bool {
        self.copy == other.copy && self.seeds == other.seeds
    }
    /// This one, with the older versions that only the other one has. None when the two contradict each
    /// other, or have nothing in common.
    pub fn joined(&self, other: &Self) -> Option<Self> {
        let of = |version| self.seeds.iter().find(|(one, _)| *one == version);
        let mut both = other
            .seeds
            .iter()
            .filter_map(|seed| Some((seed, of(seed.0)?)));
        let is_one = self.copy == other.copy
            && self.version() >= other.version()
            && both.clone().next().is_some()
            && both.all(|(one, other)| one == other);
        if !is_one {
            return None;
        }
        let mut joined = self.clone();
        let missing = other
            .seeds
            .iter()
            .filter(|(version, _)| of(*version).is_none());
        joined.seeds.extend(missing.cloned());
        joined.seeds.sort_by_key(|(version, _)| *version);
        Some(joined)
    }

    /// For one device or passkey of the list. `by` stands on it.
    pub fn seal(
        &self,
        crypto: &Crypto,
        list: &List,
        to: (&Id, &[u8]),
        by: (&Id, &SignatureKeyPair),
    ) -> Result<Vec<u8>> {
        let head = Writer::new(Format::CopyKey)
            .raw(&list.account)
            .raw(&list.identity)
            .raw(&self.copy.0)
            .u32(self.version())
            .raw(to.0)
            .u32(list.number())
            .raw(&list.hash())
            .raw(by.0);
        let head = match &self.front {
            None => head.u8(0),
            Some(front) => head.u8(1).u32(front.revision).raw(&front.hash.0),
        }
        .done();
        let mut plain = Zeroizing::new(Vec::with_capacity(SEED * self.seeds.len()));
        for (version, seed) in &self.seeds {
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
        let mut r = Reader::new(Format::CopyKey, bytes, max::COPY_KEY)?;
        let parts = |r: &mut Reader<'_>| {
            Ok((
                (r.id()?, r.array::<48>()?),
                r.id()?,
                r.u32()?,
                r.id()?,
                Place::read(r)?,
                r.opt(|r| {
                    let revision = r.u32()?;
                    let hash = Hex(r.array()?);
                    Ok(Named { revision, hash })
                })?,
            ))
        };
        let (owner, copy, version, theirs, place, front) = parts(&mut r).map_err(damaged)?;
        let (head, sealed, content, signature) = split(bytes, r)?;
        if owner != (list.account, list.identity) || theirs != *to {
            return Err(Error::ArchiveDamaged);
        }
        let plain = crypto.hpke_open(private, KEY, head, &sealed);
        let plain = Zeroizing::new(plain.ok_or(Error::ArchiveDamaged)?);
        place.verify(crypto, list, KEY_SIGNED, content, signature)?;
        let mut r = Reader::plain(&plain);
        let mut seeds = Vec::new();
        while !r.rest().is_empty() {
            let of = r.u32().map_err(damaged)?;
            let seed = Zeroizing::new(r.array::<32>().map_err(damaged)?);
            seeds.push((of, Seed(Raw(seed.to_vec()))));
        }
        let is_whole = (1..=LIST_ENTRIES).contains(&seeds.len())
            && seeds[0].0 > 0
            && seeds.is_sorted_by(|(one, _), (other, _)| one < other)
            && seeds.last().is_some_and(|(last, _)| *last == version);
        if !is_whole {
            return Err(Error::ArchiveDamaged);
        }
        Ok(Self {
            copy: Uid(copy),
            at: place.number,
            front,
            seeds,
        })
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
        let is_ours =
            owner == (list.account, list.identity, self.copy.0) && theirs == number && revision > 0;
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
        let plain = match seed {
            Some((_, seed)) => {
                let private = seed.pair(crypto)?.private;
                let plain = crypto.hpke_open(&private, PIECE, head, &sealed);
                plain.ok_or(Error::ArchiveDamaged)
            }
            None => Err(Error::CopyKeyUnavailable),
        };
        Ok(Piece {
            is: Named {
                revision,
                hash: Hex(crypto.hash(bytes)?),
            },
            time,
            is_here,
            plain,
        })
    }
}

/// A piece that a device of the list wrote.
pub struct Piece {
    pub is: Named,
    pub time: u64,
    /// Whether that device is on the list still.
    pub is_here: bool,
    /// What it holds. A device of the list can sign what nobody opens.
    pub plain: Result<Vec<u8>>,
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
    Key { to: Id, front: Option<Named> },
    Piece { number: u32, revision: u32 },
}

/// Whether a device of the list as it stands signed this for the copy, at this very place of the list.
/// Whatever does not hold here would stand in everybody's way. What is inside only a device can tell.
pub fn check(crypto: &Crypto, head: &Head, bytes: &[u8]) -> Result<Outside> {
    let key = Reader::new(Format::CopyKey, bytes, max::COPY_KEY);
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
        key => key?,
    };
    let owner = (r.id()?, r.array::<48>()?);
    let (copy, version) = (r.id()?, r.u32()?);
    let (place, what) = if is_key {
        let to = r.id()?;
        let place = Place::read(&mut r)?;
        let front = r.opt(|r| {
            let revision = r.u32()?;
            let hash = Hex(r.array()?);
            Ok(Named { revision, hash })
        })?;
        (place, Sealing::Key { to, front })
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
        Sealing::Key { to, front } => {
            head.device(&to).is_none() || front.is_some_and(|front| front.revision == 0)
        }
        Sealing::Piece { revision, .. } => revision == 0,
    };
    if version == 0 || is_front_large || is_strange {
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

/// Which copy a piece is of, before anything about it is known to be true.
pub fn identity_of(bytes: &[u8]) -> Option<Hash> {
    let most = max::ARCHIVE_PIECE;
    let read = Reader::up_to(Format::ArchivePiece, PIECE_VERSION, bytes, most);
    let (mut r, _) = read.ok()?;
    r.id().ok()?;
    r.array().ok()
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
            .all(|(number, is)| *number > FRONT && is.revision > 0);
    if is_one {
        Ok((named.into_iter().collect(), data))
    } else {
        Err(Error::ArchiveDamaged)
    }
}

/// One JSON array of objects. What stands in them is the client's.
pub fn check_lines(lines: &str) -> Result<()> {
    let lines: Vec<Value> = serde_json::from_str(lines).map_err(|_| Error::Malformed)?;
    if lines.iter().all(Value::is_object) {
        Ok(())
    } else {
        Err(Error::Malformed)
    }
}

/// What a device knows of the newest state of the copy.
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct Shelf {
    /// Whether this device knows which front the server has, or that it has none.
    pub is_known: bool,
    /// The newest front that this device saw or wrote.
    pub front: Option<Named>,
    /// What that front names.
    pub index: Index,
    /// Pieces newer than what it names: written here, or read.
    pub ahead: Index,
    /// The front this device wrote last, until the server has taken it.
    pub written: Option<(Named, Index)>,
}

impl Shelf {
    /// The pieces the next front names.
    pub fn named(&self) -> Index {
        let mut named = self.index.clone();
        named.extend(self.ahead.iter().map(|(number, is)| (*number, *is)));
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
        key: &CopyKey,
        piece: Piece,
        is_turning: bool,
    ) -> Result<Option<String>> {
        let seen = self.front;
        for known in seen.iter().chain(&key.front) {
            if piece.is.revision < known.revision {
                return Err(Error::ArchiveOlder);
            }
            if piece.is.revision == known.revision && piece.is != *known {
                return Err(Error::ArchiveDamaged);
            }
        }
        let is_known = seen == Some(piece.is) || key.front == Some(piece.is);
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
        self.set(piece.is, index);
        Ok(data)
    }

    /// The server has no front.
    pub fn take_none(&mut self, key: &CopyKey) -> Result<()> {
        if self.front.is_some() || key.front.is_some() {
            return Err(Error::ArchiveOlder);
        }
        self.is_known = true;
        Ok(())
    }

    pub fn set(&mut self, front: Named, index: Index) {
        self.is_known = true;
        self.front = Some(front);
        self.ahead
            .retain(|number, is| index.get(number).is_none_or(|n| n.revision < is.revision));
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
        let lines = String::from_utf8(plain).map_err(|_| Error::ArchiveDamaged)?;
        check_lines(&lines).map_err(damaged)?;
        let ahead = self.ahead.get(&number);
        if is_later && ahead.is_none_or(|ahead| ahead.revision <= is.revision) {
            self.ahead.insert(number, is);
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
            shelf.take_front(&key, piece, is_turning)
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

    #[test]
    fn keys_go_together_when_nothing_in_them_contradicts() {
        let crypto = Crypto::default();
        let one = CopyKey::new(&crypto, 1).unwrap();
        let two = one.turned(&crypto, 1, 2, None).unwrap();
        // Made by somebody for whom the second one opened nothing.
        let three = one.turned(&crypto, 2, 3, None).unwrap();
        let all = three.joined(&two).unwrap();
        assert_eq!((all.version(), all.seeds.len()), (3, 3));
        assert!(all.joined(&one).unwrap().seeds == all.seeds);
        assert!(two.joined(&three).is_none(), "an older one");
        let other = one.turned(&crypto, 1, 2, None).unwrap();
        assert!(two.joined(&other).is_none());
        let strange = CopyKey::new(&crypto, 1).unwrap();
        assert!(two.joined(&strange).is_none());
        assert_eq!(
            two.turned(&crypto, 1, 3, None).err(),
            Some(Error::ArchiveOlder)
        );
        let mut full = one;
        for from in 1..LIST_ENTRIES as u32 {
            full = full.turned(&crypto, from, 1, None).unwrap();
        }
        let over = full.turned(&crypto, 256, 1, None).err();
        assert_eq!(over, Some(Error::ArchiveFull));
    }
}
