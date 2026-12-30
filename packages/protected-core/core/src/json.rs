//! Names, hashes and bytes in JSON: the shapes of the interface. Bytes are `{"$b": base64url}`.

use base64ct::{Base64UrlUnpadded, Encoding};
use zeroize::Zeroizing;

use serde::{de, Deserialize, Deserializer, Serialize, Serializer};

use crate::error::{Error, Result as Done};
use crate::wire::{add, hex, id_from, id_text, unhex, Id};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Uid(pub Id);
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hex<const N: usize>(pub [u8; N]);
#[derive(Clone, PartialEq, Eq, Default)]
pub struct Raw(pub Vec<u8>);

/// Printed by its length alone: it may be a key or a text.
impl std::fmt::Debug for Raw {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} bytes", self.0.len())
    }
}
impl AsRef<[u8]> for Raw {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}
impl Serialize for Uid {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&id_text(&self.0))
    }
}
impl<'de> Deserialize<'de> for Uid {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        id_from(&String::deserialize(d)?)
            .map(Uid)
            .map_err(|_| de::Error::custom("id"))
    }
}
impl<const N: usize> Serialize for Hex<N> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&hex(&self.0))
    }
}
impl<'de, const N: usize> Deserialize<'de> for Hex<N> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        unhex(&String::deserialize(d)?)
            .map(Hex)
            .map_err(|_| de::Error::custom("hash"))
    }
}

/// Bytes as text. A key may be among them, so the text is overwritten as well.
#[derive(Serialize)]
struct Written<'a> {
    #[serde(rename = "$b")]
    b: &'a str,
}
#[derive(Deserialize)]
struct Tagged {
    #[serde(rename = "$b")]
    b: String,
}
impl Serialize for Raw {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let text = Zeroizing::new(Base64UrlUnpadded::encode_string(&self.0));
        Written { b: &text }.serialize(s)
    }
}
impl<'de> Deserialize<'de> for Raw {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let text = Zeroizing::new(Tagged::deserialize(d)?.b);
        Base64UrlUnpadded::decode_vec(&text)
            .map(Raw)
            .map_err(|_| de::Error::custom("bytes"))
    }
}

struct Overwritten(Zeroizing<Vec<u8>>);
impl std::io::Write for Overwritten {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        add(&mut self.0, bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
/// A record as JSON. Nothing of it stays behind in the memory.
pub fn json_of(value: &impl Serialize) -> Done<Zeroizing<Vec<u8>>> {
    let mut out = Overwritten(Zeroizing::new(Vec::with_capacity(4096)));
    serde_json::to_writer(&mut out, value).map_err(|_| Error::Internal)?;
    Ok(out.0)
}

pub fn base64(bytes: &[u8]) -> String {
    Base64UrlUnpadded::encode_string(bytes)
}
pub fn unbase64(text: &str) -> crate::error::Result<Vec<u8>> {
    Base64UrlUnpadded::decode_vec(text).map_err(|_| crate::error::Error::Malformed)
}
