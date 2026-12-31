//! The calls into the provider of the MLS library. Everything else of this crate goes through here.
//! No algorithm is written here, only which one is used and for what.

use openmls::prelude::{OpenMlsCrypto, OpenMlsProvider, OpenMlsRand};
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::signatures::Signer;
use openmls_traits::types::{AeadType, HashType, HpkeCiphertext, HpkeKeyPair};
use zeroize::Zeroizing;

use crate::error::{Error, Result};
use crate::names::SUITE;
use crate::wire::{id_of, Hash, Writer};

const AEAD: AeadType = AeadType::Aes256Gcm;
const LABEL: &str = "ProtectedChat v1 ";

pub type Key = Zeroizing<[u8; 32]>;

/// What HPKE gives: the output of its key agreement and the sealed bytes.
pub struct Sealed {
    pub kem: Vec<u8>,
    pub sealed: Vec<u8>,
}

#[derive(Default)]
pub struct Crypto(pub OpenMlsRustCrypto);

impl Crypto {
    pub fn random<const N: usize>(&self) -> Result<[u8; N]> {
        self.0.rand().random_array().map_err(|_| Error::Internal)
    }

    /// A uuid of version 4.
    pub fn id(&self) -> Result<[u8; 16]> {
        self.random().map(id_of)
    }

    pub fn hash(&self, bytes: &[u8]) -> Result<Hash> {
        let hash = self
            .0
            .crypto()
            .hash(HashType::Sha2_384, bytes)
            .map_err(|_| Error::Internal)?;
        hash.try_into().map_err(|_| Error::Internal)
    }

    pub fn hash_512(&self, bytes: &[u8]) -> Result<Vec<u8>> {
        let hash = self.0.crypto().hash(HashType::Sha2_512, bytes);
        hash.map_err(|_| Error::Internal)
    }

    /// HMAC of RFC 2104 with SHA-384.
    pub fn mac(&self, key: &[u8; 32], bytes: &[u8]) -> Result<Hash> {
        let mac = self.0.crypto().hmac(HashType::Sha2_384, key, bytes);
        let mac = mac.map_err(|_| Error::Internal)?;
        mac.as_slice().try_into().map_err(|_| Error::Internal)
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

    /// Keys for one answer, out of fresh random bytes.
    pub fn new_hpke_keys(&self) -> Result<HpkeKeyPair> {
        let seed = Zeroizing::new(self.random::<48>()?);
        self.hpke_keys(seed.as_slice())
    }

    /// `DeriveKeyPair` of RFC 9180, 7.1.3.
    pub fn hpke_keys(&self, seed: &[u8]) -> Result<HpkeKeyPair> {
        let crypto = self.0.crypto();
        crypto
            .derive_hpke_keypair(SUITE.hpke_config(), seed)
            .map_err(|_| Error::Internal)
    }

    /// One call of HPKE in its base mode.
    pub fn hpke_seal(&self, key: &[u8], label: &str, aad: &[u8], plain: &[u8]) -> Result<Sealed> {
        let info = format!("{LABEL}{label}");
        let crypto = self.0.crypto();
        let sealed = crypto
            .hpke_seal(SUITE.hpke_config(), key, info.as_bytes(), aad, plain)
            .map_err(|_| Error::Internal)?;
        Ok(Sealed {
            kem: sealed.kem_output.as_slice().to_vec(),
            sealed: sealed.ciphertext.as_slice().to_vec(),
        })
    }

    /// Whether anything can be sealed for this public key: whoever names one that is none would stop every
    /// device that has to.
    pub fn can_seal_for(&self, key: &[u8]) -> bool {
        self.hpke_seal(key, "trial", &[], &[]).is_ok()
    }

    pub fn hpke_open(
        &self,
        private: &[u8],
        label: &str,
        aad: &[u8],
        sealed: &Sealed,
    ) -> Option<Vec<u8>> {
        let info = format!("{LABEL}{label}");
        let sealed = HpkeCiphertext {
            kem_output: sealed.kem.clone().into(),
            ciphertext: sealed.sealed.clone().into(),
        };
        let crypto = self.0.crypto();
        crypto
            .hpke_open(SUITE.hpke_config(), &sealed, private, info.as_bytes(), aad)
            .ok()
    }

    /// One call of HPKE in the mode with a pre-shared key: only the holder of `key` can open it, and
    /// only somebody who knows `secret` can have made it.
    pub fn hpke_seal_psk(
        &self,
        key: &[u8],
        label: &str,
        aad: &[u8],
        plain: &[u8],
        secret: &Key,
        secret_id: &[u8],
    ) -> Result<Sealed> {
        let info = format!("{LABEL}{label}");
        let crypto = self.0.crypto();
        let sealed = crypto
            .hpke_seal_psk(
                SUITE.hpke_config(),
                key,
                info.as_bytes(),
                aad,
                plain,
                secret.as_slice(),
                secret_id,
            )
            .map_err(|_| Error::Internal)?;
        Ok(Sealed {
            kem: sealed.kem_output.as_slice().to_vec(),
            sealed: sealed.ciphertext.as_slice().to_vec(),
        })
    }

    pub fn hpke_open_psk(
        &self,
        private: &[u8],
        label: &str,
        aad: &[u8],
        sealed: &Sealed,
        secret: &Key,
        secret_id: &[u8],
    ) -> Option<Vec<u8>> {
        let info = format!("{LABEL}{label}");
        let sealed = HpkeCiphertext {
            kem_output: sealed.kem.clone().into(),
            ciphertext: sealed.sealed.clone().into(),
        };
        let crypto = self.0.crypto();
        crypto
            .hpke_open_psk(
                SUITE.hpke_config(),
                &sealed,
                private,
                info.as_bytes(),
                aad,
                secret.as_slice(),
                secret_id,
            )
            .ok()
    }

    pub fn new_keys(&self) -> Result<SignatureKeyPair> {
        SignatureKeyPair::generate(self.0.crypto(), SUITE.signature_algorithm())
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
                SUITE.signature_algorithm(),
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
