//! Reading and writing of our own formats. Strict: a length is checked before anything is copied,
//! nothing may be left over, and there is one way to write each value.

use crate::error::{Error, Result};
use crate::limits::COUNT_MAX;

pub const SUITE_NUMBER: u16 = crate::names::SUITE as u16;

pub type Id = [u8; 16];
pub type Hash = [u8; 48];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum Format {
    DeviceName = 1,
    ListEntry = 2,
    Roster = 4,
    Binding = 5,
    Text = 6,
    LinkCode = 7,
    LinkAnswer = 9,
    CompareCode = 10,
    File = 12,
    DeviceProof = 11,
    RecoveryKey = 13,
    ArchivePiece = 14,
    Record = 15,
    LinkOffer = 17,
    RosterChange = 19,
    LogState = 20,
    ListHead = 21,
    CopyKey = 22,
    StoreKey = 23,
}
const VERSION: u16 = 1;

/// Adds bytes. When the room is too small, what stood there is overwritten before it is given back: a
/// key may be among it.
pub fn add(all: &mut Vec<u8>, bytes: &[u8]) {
    let len = all.len() + bytes.len();
    if len > all.capacity() {
        let mut larger = Vec::with_capacity(len.max(2 * all.capacity()));
        larger.extend_from_slice(all);
        zeroize::Zeroize::zeroize(all);
        *all = larger;
    }
    all.extend_from_slice(bytes);
}

/// Whoever writes a secret with it overwrites what `done` gives out.
#[derive(Default)]
pub struct Writer(Vec<u8>);

impl Writer {
    pub fn new(format: Format) -> Self {
        Self::of_version(format, VERSION)
    }
    pub fn of_version(format: Format, version: u16) -> Self {
        Self::default()
            .u16(format as u16)
            .u16(version)
            .u16(SUITE_NUMBER)
    }
    pub fn raw(mut self, bytes: &[u8]) -> Self {
        add(&mut self.0, bytes);
        self
    }
    pub fn u8(self, value: u8) -> Self {
        self.raw(&[value])
    }
    pub fn u16(self, value: u16) -> Self {
        self.raw(&value.to_be_bytes())
    }
    pub fn u32(self, value: u32) -> Self {
        self.raw(&value.to_be_bytes())
    }
    pub fn u64(self, value: u64) -> Self {
        self.raw(&value.to_be_bytes())
    }
    pub fn opt(self, bytes: Option<&[u8]>) -> Self {
        match bytes {
            None => self.u8(0),
            Some(bytes) => self.u8(1).raw(bytes),
        }
    }
    pub fn opt_vec(self, bytes: Option<&[u8]>) -> Self {
        match bytes {
            None => self.u8(0),
            Some(bytes) => self.u8(1).vec(bytes),
        }
    }
    /// `opaque value<V>` of RFC 9420, 2.1.2.
    pub fn vec(self, bytes: &[u8]) -> Self {
        let len = bytes.len();
        assert!(len < 1 << 30, "a vector of this size is never written");
        let with = if len < 1 << 6 {
            self.u8(len as u8)
        } else if len < 1 << 14 {
            self.u16(len as u16 | 0x4000)
        } else {
            self.u32(len as u32 | 0x8000_0000)
        };
        with.raw(bytes)
    }
    pub fn done(self) -> Vec<u8> {
        self.0
    }
}

pub struct Reader<'a>(&'a [u8]);

/// A number from outside that no true one can be is refused before it is stored.
pub fn within(number: u64, most: u64) -> Result<u64> {
    if number > most {
        return Err(Error::Malformed);
    }
    Ok(number)
}

impl<'a> Reader<'a> {
    pub fn plain(bytes: &'a [u8]) -> Self {
        Self(bytes)
    }
    /// Refuses what is too large before it looks at anything else.
    pub fn new(format: Format, bytes: &'a [u8], max: usize) -> Result<Self> {
        Self::up_to(format, VERSION, bytes, max).map(|(reader, _)| reader)
    }
    /// A format that has more than one version. The answer names the one these bytes have.
    pub fn up_to(format: Format, newest: u16, bytes: &'a [u8], max: usize) -> Result<(Self, u16)> {
        if bytes.len() > max {
            return Err(Error::Malformed);
        }
        let mut reader = Self(bytes);
        if reader.u16()? != format as u16 {
            return Err(Error::Malformed);
        }
        let version = reader.u16()?;
        if version == 0 {
            return Err(Error::Malformed);
        }
        if version > newest {
            return Err(Error::TooNew);
        }
        if reader.u16()? != SUITE_NUMBER {
            return Err(Error::WrongSuite);
        }
        Ok((reader, version))
    }
    pub fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        if self.0.len() < len {
            return Err(Error::Malformed);
        }
        let (head, tail) = self.0.split_at(len);
        self.0 = tail;
        Ok(head)
    }
    pub fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| Error::Malformed)
    }
    /// Whoever signs may write anything, and an id goes on to other people's servers and screens.
    pub fn id(&mut self) -> Result<Id> {
        let id = self.array()?;
        is_proper(&id).then_some(id).ok_or(Error::Malformed)
    }
    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.array::<1>()?[0])
    }
    pub fn u16(&mut self) -> Result<u16> {
        self.array().map(u16::from_be_bytes)
    }
    pub fn u32(&mut self) -> Result<u32> {
        self.array().map(u32::from_be_bytes)
    }
    pub fn u64(&mut self) -> Result<u64> {
        self.array().map(u64::from_be_bytes)
    }
    /// A time, a place or a size.
    pub fn count(&mut self) -> Result<u64> {
        within(self.u64()?, COUNT_MAX)
    }
    pub fn opt<T>(&mut self, read: impl FnOnce(&mut Self) -> Result<T>) -> Result<Option<T>> {
        match self.u8()? {
            0 => Ok(None),
            1 => read(self).map(Some),
            _ => Err(Error::Malformed),
        }
    }
    pub fn vec(&mut self) -> Result<&'a [u8]> {
        let first = self.u8()?;
        let len = match first >> 6 {
            0 => usize::from(first),
            1 => (usize::from(first & 0x3f) << 8) | usize::from(self.u8()?),
            2 => {
                let [a, b, c] = self.array::<3>()?;
                u32::from_be_bytes([first & 0x3f, a, b, c]) as usize
            }
            _ => return Err(Error::Malformed),
        };
        // The shortest way to write a length is the only one.
        if (first >> 6 == 1 && len < 1 << 6) || (first >> 6 == 2 && len < 1 << 14) {
            return Err(Error::Malformed);
        }
        self.take(len)
    }
    /// A list of values until the vector ends. `most` of them.
    pub fn list<T>(
        &mut self,
        most: usize,
        mut read: impl FnMut(&mut Self) -> Result<T>,
    ) -> Result<Vec<T>> {
        let mut inner = Reader(self.vec()?);
        let mut out = Vec::new();
        while !inner.0.is_empty() {
            if out.len() == most {
                return Err(Error::Malformed);
            }
            out.push(read(&mut inner)?);
        }
        Ok(out)
    }
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn rest(&self) -> &'a [u8] {
        self.0
    }
    pub fn end(self) -> Result<()> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Error::Malformed)
        }
    }
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn unhex<const N: usize>(text: &str) -> Result<[u8; N]> {
    let bytes = text.as_bytes();
    if bytes.len() != N * 2 || !bytes.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(Error::Malformed);
    }
    let digit = |b: u8| if b <= b'9' { b - b'0' } else { b - b'a' + 10 };
    let mut out = [0; N];
    for (at, pair) in bytes.as_chunks::<2>().0.iter().enumerate() {
        out[at] = digit(pair[0]) << 4 | digit(pair[1]);
    }
    Ok(out)
}

pub fn id_text(id: &Id) -> String {
    let h = hex(id);
    format!(
        "{}-{}-{}-{}-{}",
        &h[..8],
        &h[8..12],
        &h[12..16],
        &h[16..20],
        &h[20..]
    )
}

/// Random bytes, or any others, as an id that everybody can read: version 4 of RFC 9562.
pub const fn id_of(mut bytes: Id) -> Id {
    bytes[6] = bytes[6] & 0x0f | 0x40;
    bytes[8] = bytes[8] & 0x3f | 0x80;
    bytes
}

/// An id of a version there is, 1 to 8, with the variant of RFC 9562: what the interface takes for one.
pub fn is_proper(id: &Id) -> bool {
    matches!(id[6] >> 4, 1..=8) && id[8] >> 6 == 0b10
}

pub fn id_from(text: &str) -> Result<Id> {
    let id = unhex::<16>(&text.replace('-', ""))?;
    if id_text(&id) == text && is_proper(&id) {
        Ok(id)
    } else {
        Err(Error::Malformed)
    }
}
