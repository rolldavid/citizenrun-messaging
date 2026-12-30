//! The name of a device in its MLS credential, and the check of a package against it.

use openmls::prelude::tls_codec::DeserializeBytes;
use openmls::prelude::{
    BasicCredential, Ciphersuite, Credential, KeyPackage, MlsMessageBodyIn, MlsMessageIn,
    OpenMlsProvider, ProtocolVersion,
};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::max;
use crate::wire::{Format, Id, Reader, Writer};

/// ML-KEM-1024, AES-256-GCM, SHA-384, ML-DSA-87. The number on the wire is what counts.
pub const SUITE: Ciphersuite = Ciphersuite::MLS_256_MLKEM1024_AES256GCM_SHA384_MLDSA87;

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
            account: r.array()?,
            device: r.array()?,
        };
        r.end()?;
        Ok(name)
    }
}

/// A package whose own signatures hold, and the name and key it claims.
pub fn read_package(crypto: &Crypto, bytes: &[u8]) -> Result<(KeyPackage, Name)> {
    if bytes.len() > max::PACKAGE {
        return Err(Error::Malformed);
    }
    let message = MlsMessageIn::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)?;
    let MlsMessageBodyIn::KeyPackage(package) = message.extract() else {
        return Err(Error::Malformed);
    };
    let package = package
        .validate(crypto.0.crypto(), ProtocolVersion::Mls10)
        .map_err(|_| Error::SignatureInvalid)?;
    if package.ciphersuite() != SUITE {
        return Err(Error::WrongSuite);
    }
    let name = Name::read(package.leaf_node().credential())?;
    Ok((package, name))
}
