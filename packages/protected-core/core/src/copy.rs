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
use crate::lists::{Class, List};
use crate::wire::{add, Format, Hash, Id, Reader, Writer};

const KEY: &str = "copy key";
const KEY_SIGNED: &str = "CopyKey";
const PIECE: &str = "archive piece";
const PIECE_SIGNED: &str = "ArchivePiece";
/// The version of a piece.
const PIECE_VERSION: u16 = 2;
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
    /// The oldest first. There are as many as versions.
    seeds: Vec<Seed>,
}

impl CopyKey {
    pub fn new(crypto: &Crypto, at: u32) -> Result<Self> {
        Ok(Self {
            copy: Uid(crypto.id()?),
            at,
            front: None,
            seeds: vec![Seed::new(crypto)?],
        })
    }
    pub fn version(&self) -> u32 {
        self.seeds.len() as u32
    }
    /// The next version, for a list from which somebody went.
    pub fn turned(&self, crypto: &Crypto, at: u32, front: Option<Named>) -> Result<Self> {
        let mut next = self.clone();
        next.seeds.push(Seed::new(crypto)?);
        next.at = at;
        next.front = front;
        Ok(next)
    }
    /// The same version of the same copy, wherever it was sealed.
    pub fn is_same(&self, other: &Self) -> bool {
        self.copy == other.copy && self.seeds == other.seeds
    }
    /// Whether this is a later version of the other one, or the same.
    pub fn follows(&self, other: &Self) -> bool {
        self.copy == other.copy && self.seeds.starts_with(&other.seeds)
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
        let mut plain = Zeroizing::new(Vec::with_capacity(32 * self.seeds.len()));
        for seed in &self.seeds {
            add(&mut plain, &seed.0 .0);
        }
        let sealed = crypto.hpke_seal(to.1, KEY, &head, &plain)?;
        signed(crypto, KEY_SIGNED, head, &sealed, by.1)
    }

    /// `list` is the newest one known. The device that made this key stands on it still, and nobody has gone
    /// since: whoever goes knew the key before.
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
        let is_here = place.verify(crypto, list, KEY_SIGNED, content, signature)?;
        if !is_here || place.number < list.left_at() {
            return Err(Error::ArchiveOlder);
        }
        let (seeds, rest) = plain.as_chunks::<32>();
        let is_whole = rest.is_empty() && seeds.len() == version as usize;
        if !is_whole || !(1..=LIST_ENTRIES).contains(&seeds.len()) {
            return Err(Error::ArchiveDamaged);
        }
        let seeds = seeds.iter().map(|seed| Seed(Raw(seed.to_vec())));
        Ok(Self {
            copy: Uid(copy),
            at: place.number,
            front,
            seeds: seeds.collect(),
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
        let newest = self.seeds.last().ok_or(Error::Internal)?;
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
        // Under a key this device does not have yet it is no lie: another one is on the way.
        if is_ours && key > self.version() {
            return Err(Error::CopyKeyUnavailable);
        }
        let seed = (key as usize)
            .checked_sub(1)
            .and_then(|at| self.seeds.get(at));
        let seed = seed.filter(|_| is_ours).ok_or(Error::ArchiveDamaged)?;
        let plain = crypto.hpke_open(&seed.pair(crypto)?.private, PIECE, head, &sealed);
        let plain = plain.ok_or(Error::ArchiveDamaged)?;
        let is_here = place.verify(crypto, list, PIECE_SIGNED, content, signature)?;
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
    pub plain: Vec<u8>,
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
    /// device saw it before.
    pub fn take_front(&mut self, key: &CopyKey, piece: Piece) -> Result<String> {
        let seen = self.front;
        for known in seen.iter().chain(&key.front) {
            if piece.is.revision < known.revision {
                return Err(Error::ArchiveOlder);
            }
            if piece.is.revision == known.revision && piece.is != *known {
                return Err(Error::ArchiveDamaged);
            }
        }
        if !piece.is_here && seen != Some(piece.is) && key.front != Some(piece.is) {
            return Err(Error::ArchiveDamaged);
        }
        let (index, data) = read_front(&piece.plain)?;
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
