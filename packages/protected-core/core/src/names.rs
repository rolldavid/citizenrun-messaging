//! The name of a device in its MLS credential, and the check of a package against it.

use openmls::prelude::tls_codec::{DeserializeBytes, Serialize};
use openmls::prelude::{
    BasicCredential, Ciphersuite, Credential, CredentialType, ExtensionType, KeyPackage,
    KeyPackageVerifyError, LeafNode, LeafNodeLifetimePolicy, MlsMessageBodyIn, MlsMessageIn,
    OpenMlsProvider, ProposalType, ProtocolVersion,
};

use crate::binding::{EXTENSION, ROSTER_CHANGE};
use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{max, PACKAGE_BEGINS_BEFORE, PACKAGE_LASTS};
use crate::wire::{Format, Id, Reader, Writer};

/// ML-KEM-768 with X25519, ChaCha20-Poly1305, SHA-384, ML-DSA-44. Every key and signature, those of
/// our own formats as well, is of this suite, and no format fixes its length.
pub const SUITE: Ciphersuite = Ciphersuite::MLS_128_MLKEM768X25519_CHACHA20POLY1305_SHA384_MLDSA44;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Name {
    pub account: Id,
    pub device: Id,
}

impl Name {
    pub fn bytes(&self) -> Vec<u8> {
        Writer::new(Format::DeviceName)
            .raw(&self.account)
            .raw(&self.device)
            .done()
    }

    pub fn credential(&self) -> Credential {
        BasicCredential::new(self.bytes()).into()
    }

    pub fn read(credential: &Credential) -> Result<Self> {
        let basic = BasicCredential::try_from(credential.clone()).map_err(|_| Error::Malformed)?;
        let mut r = Reader::new(Format::DeviceName, basic.identity(), 38)?;
        let name = Self {
            account: r.id()?,
            device: r.id()?,
        };
        r.end()?;
        Ok(name)
    }
}

/// Whether anything can be sealed for the key of this leaf. Every change seals something for each leaf, so one
/// with a key that is none would stop them all.
pub fn takes_sealed(crypto: &Crypto, leaf: &LeafNode) -> Result<bool> {
    let key = leaf.encryption_key().tls_serialize_detached();
    let key = key.map_err(|_| Error::Malformed)?;
    Ok(crypto.can_seal_for(Reader::plain(&key).vec()?))
}

/// A package whose own signatures hold and that is good at `now`, and the name and key it claims.
pub fn read_package(crypto: &Crypto, bytes: &[u8], now: u64) -> Result<(KeyPackage, Name)> {
    if bytes.len() > max::PACKAGE {
        return Err(Error::Malformed);
    }
    let message = MlsMessageIn::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)?;
    let MlsMessageBodyIn::KeyPackage(package) = message.extract() else {
        return Err(Error::Malformed);
    };
    let package = package
        .validate_with_lifetime_policy(
            crypto.0.crypto(),
            ProtocolVersion::Mls10,
            LeafNodeLifetimePolicy::VerifyAt(now),
        )
        .map_err(|error| match error {
            // Looked at last, so the signatures hold.
            KeyPackageVerifyError::LifetimeError(_) => Error::ClockWrong,
            _ => Error::SignatureInvalid,
        })?;
    if package.ciphersuite() != SUITE {
        return Err(Error::WrongSuite);
    }
    // RFC 9420, 7.2: a longest time is set, and what lasts longer is refused.
    let lifetime = package.life_time();
    let lasts = lifetime.not_after().saturating_sub(lifetime.not_before());
    if lasts > PACKAGE_BEGINS_BEFORE + PACKAGE_LASTS {
        return Err(Error::Malformed);
    }
    // A group takes nobody in who lacks what every one of our chats demands, and says so only when the whole
    // change is made.
    let able = package.leaf_node().capabilities();
    if !able
        .extensions()
        .contains(&ExtensionType::Unknown(EXTENSION))
        || !able
            .proposals()
            .contains(&ProposalType::Custom(ROSTER_CHANGE))
        || !able.credentials().contains(&CredentialType::Basic)
    {
        return Err(Error::Malformed);
    }
    // Nobody else could be taken in or out with it.
    let is_open = crypto.can_seal_for(package.hpke_init_key().as_slice());
    let is_good = is_open && takes_sealed(crypto, package.leaf_node())?;
    #[cfg(test)]
    let is_good = is_good || careless::is();
    if !is_good {
        return Err(Error::Malformed);
    }
    let name = Name::read(package.leaf_node().credential())?;
    Ok((package, name))
}

/// A program of somebody's own, which puts into a chat what it likes.
#[cfg(test)]
pub mod careless {
    use std::cell::Cell;
    thread_local!(static IS: Cell<bool> = const { Cell::new(false) });
    pub fn is() -> bool {
        IS.get()
    }
    pub fn runs<T>(work: impl FnOnce() -> T) -> T {
        IS.set(true);
        let done = work();
        IS.set(false);
        done
    }
}
