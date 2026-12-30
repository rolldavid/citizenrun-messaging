//! Files in pieces: STREAM over AES-256-GCM as the `aead-stream` crate has it, and SHA-384 over the
//! sealed pieces. A file has a fresh key of its own, which travels only inside the text that names it.

use std::collections::BTreeMap;

use aead_stream::{DecryptorBE32, EncryptorBE32};
use aes_gcm::aead::Payload;
use aes_gcm::{Aes256Gcm, KeyInit};
use sha2::{Digest, Sha384};
use zeroize::Zeroizing;

use crate::core::Core;
use crate::error::{Error, Result};
use crate::json::Raw;
use crate::limits::{FILES_AT_ONCE, FILE_BYTES, FILE_PIECE};
use crate::text::FileKey;
use crate::wire::{Format, Reader, Writer};

const TAG: usize = 16;
/// The name under which a handle is sealed for this device.
const HANDLE: &str = "file handle";

enum Cipher {
    Seal(EncryptorBE32<Aes256Gcm>),
    Open(DecryptorBE32<Aes256Gcm>),
}
/// One file on its way. The cipher goes with the last piece.
struct Stream {
    cipher: Option<Cipher>,
    /// Plain bytes that are still to come.
    left: u64,
    hash: Sha384,
    file: FileKey,
}

/// The files being sealed or opened. None of it is ever stored.
#[derive(Default)]
pub struct Files {
    streams: BTreeMap<u32, Stream>,
    last: u32,
}

impl Files {
    fn add(&mut self, stream: Stream) -> Result<u32> {
        if self.streams.len() >= FILES_AT_ONCE {
            return Err(Error::Internal);
        }
        self.last = self.last.checked_add(1).ok_or(Error::Internal)?;
        self.streams.insert(self.last, stream);
        Ok(self.last)
    }
    fn take(&mut self, stream: u32) -> Result<Stream> {
        self.streams.remove(&stream).ok_or(Error::Internal)
    }
}

/// An empty file has one empty piece, so that its end is signed off as well.
fn pieces(size: u64) -> u64 {
    size.div_ceil(FILE_PIECE as u64).max(1)
}
pub fn sealed_bytes(size: u64) -> u64 {
    size + pieces(size) * TAG as u64
}

impl Stream {
    /// How long the next piece is, and whether it is the last one.
    fn next(&self) -> (usize, bool) {
        let is_last = self.left <= FILE_PIECE as u64;
        let bytes = if is_last {
            self.left as usize
        } else {
            FILE_PIECE
        };
        (bytes, is_last)
    }

    fn piece(&mut self, piece: &[u8]) -> Result<Vec<u8>> {
        let (plain_bytes, is_last) = self.next();
        let is_seal = matches!(self.cipher, Some(Cipher::Seal(_)));
        let wanted = plain_bytes + if is_seal { 0 } else { TAG };
        if piece.len() != wanted {
            return Err(Error::FileDamaged);
        }
        let aad = Writer::new(Format::File).done();
        let payload = Payload {
            msg: piece,
            aad: &aad,
        };
        let done = match (self.cipher.take(), is_last) {
            (Some(Cipher::Seal(mut cipher)), false) => {
                let sealed = cipher.encrypt_next(payload);
                self.cipher = Some(Cipher::Seal(cipher));
                sealed
            }
            (Some(Cipher::Open(mut cipher)), false) => {
                let plain = cipher.decrypt_next(payload);
                self.cipher = Some(Cipher::Open(cipher));
                plain
            }
            (Some(Cipher::Seal(cipher)), true) => cipher.encrypt_last(payload),
            (Some(Cipher::Open(cipher)), true) => cipher.decrypt_last(payload),
            (None, _) => return Err(Error::FileDamaged),
        };
        let done = done.map_err(|_| Error::FileDamaged)?;
        self.hash.update(if is_seal { &done } else { piece });
        self.left -= plain_bytes as u64;
        Ok(done)
    }
    /// Whether every piece was there.
    fn finish(self) -> Result<(FileKey, [u8; 48])> {
        if self.cipher.is_some() || self.left > 0 {
            return Err(Error::FileDamaged);
        }
        Ok((self.file, self.hash.finalize().into()))
    }
}

impl Core {
    /// Begins a file. Answers with its number for the next calls, and the size of what is uploaded.
    pub fn file_seal(&mut self, size: u64) -> Result<(u32, u64)> {
        if size > FILE_BYTES {
            return Err(Error::Malformed);
        }
        let file = FileKey {
            key: self.crypto.random()?,
            nonce: self.crypto.random()?,
            size,
            hash: [0; 48],
        };
        let cipher = Aes256Gcm::new(&file.key.into());
        let cipher = EncryptorBE32::from_aead(cipher, &file.nonce.into());
        let stream = self.files.add(Stream {
            cipher: Some(Cipher::Seal(cipher)),
            left: size,
            hash: Sha384::new(),
            file,
        })?;
        Ok((stream, sealed_bytes(size)))
    }

    /// Begins to open a file. Answers with its number and its plain size.
    pub fn file_open(&mut self, handle: &[u8]) -> Result<(u32, u64)> {
        let file = self.file_key(handle)?;
        let size = file.size;
        if size > FILE_BYTES {
            return Err(Error::FileDamaged);
        }
        let cipher = Aes256Gcm::new(&file.key.into());
        let cipher = DecryptorBE32::from_aead(cipher, &file.nonce.into());
        let stream = self.files.add(Stream {
            cipher: Some(Cipher::Open(cipher)),
            left: size,
            hash: Sha384::new(),
            file,
        })?;
        Ok((stream, size))
    }

    /// The next piece, sealed or opened. After a wrong one the file is given up.
    pub fn file_piece(&mut self, stream: u32, piece: &[u8]) -> Result<Vec<u8>> {
        let mut file = self.files.take(stream)?;
        let done = file.piece(piece)?;
        self.files.streams.insert(stream, file);
        Ok(done)
    }

    /// The handle that goes into a text.
    pub fn file_sealed(&mut self, stream: u32) -> Result<Vec<u8>> {
        let (mut file, hash) = self.files.take(stream)?.finish()?;
        file.hash = hash;
        self.file_handle(&file)
    }

    /// Whether what was opened is whole and the file the text named.
    pub fn file_opened(&mut self, stream: u32) -> Result<()> {
        let (file, hash) = self.files.take(stream)?.finish()?;
        if file.hash != hash {
            return Err(Error::FileDamaged);
        }
        Ok(())
    }

    pub fn file_cancel(&mut self, stream: u32) {
        self.files.streams.remove(&stream);
    }

    pub(crate) fn file_handle(&self, file: &FileKey) -> Result<Vec<u8>> {
        let plain = Zeroizing::new(file.write(Writer::new(Format::File)).done());
        self.sealer.seal(&self.crypto, HANDLE, &plain)
    }
    /// A handle of another device, or one that was changed, opens nothing.
    pub(crate) fn file_key(&self, handle: &[u8]) -> Result<FileKey> {
        let plain = self
            .sealer
            .open(&self.crypto, HANDLE, handle)
            .map_err(|_| Error::FileDamaged)?;
        let mut r = Reader::new(Format::File, &plain, 128)?;
        let file = FileKey::read(&mut r)?;
        r.end()?;
        Ok(file)
    }
    pub(crate) fn file_keys(&self, handles: &[Raw]) -> Result<Vec<FileKey>> {
        handles.iter().map(|h| self.file_key(&h.0)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::Aead;

    /// STREAM as it was published: seven bytes of nonce, the number of the piece, and one byte that
    /// marks the last.
    #[test]
    fn the_pieces_are_those_of_the_published_construction() {
        let file = FileKey {
            key: [3; 32],
            nonce: [4; 7],
            size: FILE_PIECE as u64 + 5,
            hash: [0; 48],
        };
        let cipher = Aes256Gcm::new(&file.key.into());
        let stream = EncryptorBE32::from_aead(cipher.clone(), &file.nonce.into());
        let mut stream = Stream {
            cipher: Some(Cipher::Seal(stream)),
            left: file.size,
            hash: Sha384::new(),
            file,
        };
        let aad = [0, 12, 0, 1, 0, 0x20];
        assert_eq!(Writer::new(Format::File).done(), aad);
        let plain = [vec![7; FILE_PIECE], vec![8; 5]];
        for (number, (msg, last)) in plain.iter().zip([0, 1]).enumerate() {
            let nonce = [4, 4, 4, 4, 4, 4, 4, 0, 0, 0, number as u8, last];
            let payload = Payload { msg, aad: &aad };
            let wanted = cipher.encrypt(&nonce.into(), payload).unwrap();
            assert_eq!(stream.piece(msg).unwrap(), wanted);
        }
    }
}
