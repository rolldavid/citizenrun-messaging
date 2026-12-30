//! What a device signs when it still has its keys and signs in again: a random value of the server,
//! together with the account, the device and the session it is for.

use openmls_basic_credential::SignatureKeyPair;

use crate::crypto::Crypto;
use crate::error::Result;
use crate::names::Name;
use crate::wire::{Format, Id, Writer};

const LABEL: &str = "DeviceProof";

pub struct DeviceProof {
    pub value: [u8; 32],
    pub name: Name,
    pub session: Id,
}

impl DeviceProof {
    fn content(&self) -> Vec<u8> {
        Writer::new(Format::DeviceProof)
            .raw(&self.value)
            .raw(&self.name.account)
            .raw(&self.name.device)
            .raw(&self.session)
            .done()
    }

    pub fn sign(&self, crypto: &Crypto, keys: &SignatureKeyPair) -> Result<Vec<u8>> {
        crypto.sign(keys, LABEL, &self.content())
    }

    pub fn check(&self, crypto: &Crypto, key: &[u8], signature: &[u8]) -> Result<()> {
        crypto.verify(key, LABEL, &self.content(), signature)
    }
}
