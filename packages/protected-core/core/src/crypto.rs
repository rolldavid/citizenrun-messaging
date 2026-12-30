//! The calls into the provider of the MLS library. Everything else of this crate goes through here.
//! No algorithm is written here, only which one is used and for what.

use openmls::prelude::{OpenMlsCrypto, OpenMlsProvider, OpenMlsRand};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::signatures::Signer;
use openmls_traits::types::{AeadType, HashType, SignatureScheme};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::wire::{Hash, Writer};

const AEAD: AeadType = AeadType::Aes256Gcm;
const LABEL: &str = "ProtectedChat v1 ";

pub type Key = Zeroizing<[u8; 32]>;

pub struct Crypto(pub OpenMlsRustCrypto);

impl Default for Crypto {
    fn default() -> Self {
        Self(OpenMlsRustCrypto::default())
    }
}

impl Crypto {
    pub fn random<const N: usize>(&self) -> Result<[u8; N]> {
        self.0.rand().random_array().map_err(|_| Error::Internal)
    }

    /// A uuid of version 4.
    pub fn id(&self) -> Result<[u8; 16]> {
        let mut id = self.random::<16>()?;
        id[6] = id[6] & 0x0f | 0x40;
        id[8] = id[8] & 0x3f | 0x80;
        Ok(id)
    }

    pub fn hash(&self, bytes: &[u8]) -> Result<Hash> {
        let hash = self
            .0
            .crypto()
            .hash(HashType::Sha2_384, bytes)
            .map_err(|_| Error::Internal)?;
        hash.try_into().map_err(|_| Error::Internal)
    }

    /// HKDF of RFC 5869 with SHA-384.
    pub fn derive(&self, secret: &[u8], salt: &[u8], label: &str, info: &[u8]) -> Result<Key> {
        let crypto = self.0.crypto();
        let prk = crypto
            .hkdf_extract(HashType::Sha2_384, salt, secret)
            .map_err(|_| Error::Internal)?;
        let info = Writer::default()
            .vec(format!("{LABEL}{label}").as_bytes())
            .vec(info)
            .done();
        let key = crypto
            .hkdf_expand(HashType::Sha2_384, prk.as_slice(), &info, 32)
            .map_err(|_| Error::Internal)?;
        Ok(Zeroizing::new(
            key.as_slice().try_into().map_err(|_| Error::Internal)?,
        ))
    }

    /// A fresh random nonce, then the sealed bytes.
    pub fn seal(&self, key: &Key, plain: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
        let nonce = self.random::<12>()?;
        let sealed = self
            .0
            .crypto()
            .aead_encrypt(AEAD, key.as_slice(), plain, &nonce, aad)
            .map_err(|_| Error::Internal)?;
        Ok([nonce.as_slice(), &sealed].concat())
    }

    pub fn open(&self, key: &Key, sealed: &[u8], aad: &[u8]) -> Option<Zeroizing<Vec<u8>>> {
        let (nonce, sealed) = sealed.split_at_checked(12)?;
        let plain = self
            .0
            .crypto()
            .aead_decrypt(AEAD, key.as_slice(), sealed, nonce, aad);
        plain.ok().map(Zeroizing::new)
    }

    pub fn new_keys(&self) -> Result<SignatureKeyPair> {
        SignatureKeyPair::generate(self.0.crypto(), SignatureScheme::MLDSA87)
            .map_err(|_| Error::Internal)
    }

    /// `SignWithLabel` of RFC 9420, 5.1.2. Each format has a label of its own.
    pub fn sign(&self, keys: &SignatureKeyPair, label: &str, content: &[u8]) -> Result<Vec<u8>> {
        keys.signer(self.0.crypto())
            .sign(&sign_content(label, content))
            .map_err(|_| Error::Internal)
    }

    pub fn verify(&self, key: &[u8], label: &str, content: &[u8], signature: &[u8]) -> Result<()> {
        self.0
            .crypto()
            .verify_signature(
                SignatureScheme::MLDSA87,
                &sign_content(label, content),
                key,
                signature,
            )
            .map_err(|_| Error::SignatureInvalid)
    }
}

pub fn sign_content(label: &str, content: &[u8]) -> Vec<u8> {
    Writer::default()
        .vec(format!("MLS 1.0 {LABEL}{label}").as_bytes())
        .vec(content)
        .done()
}

/// Compares without telling by the time it takes where the difference is.
pub fn same(one: &[u8], two: &[u8]) -> bool {
    one.len() == two.len() && one.iter().zip(two).fold(0, |sum, (a, b)| sum | (a ^ b)) == 0
}
