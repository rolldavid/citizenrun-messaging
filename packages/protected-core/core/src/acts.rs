//! What a device signs at the server beside sending texts.

use openmls_basic_credential::SignatureKeyPair;

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::wire::{Format, Hash, Id, Writer};

const LABEL: &str = "DeviceAct";
/// In the order of `DEVICE_ACTS`; the number of an act is its place, from 1.
pub const ACTS: [&str; 7] = [
    "packages",
    "change",
    "period",
    "fetched",
    "invitation_taken",
    "archive_write",
    "archive_remove",
];

pub struct Act {
    pub act: u8,
    pub chat: Option<Id>,
    pub challenge: [u8; 32],
    pub count: u32,
    pub body: Hash,
}

impl Act {
    pub fn code(name: &str) -> Result<u8> {
        let at = ACTS
            .iter()
            .position(|act| *act == name)
            .ok_or(Error::Malformed)?;
        Ok(at as u8 + 1)
    }

    fn content(&self) -> Vec<u8> {
        Writer::new(Format::DeviceAct)
            .u8(self.act)
            .opt(self.chat.as_ref().map(|c| c.as_slice()))
            .raw(&self.challenge)
            .u32(self.count)
            .raw(&self.body)
            .done()
    }

    pub fn sign(&self, crypto: &Crypto, keys: &SignatureKeyPair) -> Result<Vec<u8>> {
        crypto.sign(keys, LABEL, &self.content())
    }

    pub fn check(&self, crypto: &Crypto, key: &[u8], signature: &[u8]) -> Result<()> {
        crypto.verify(key, LABEL, &self.content(), signature)
    }
}
