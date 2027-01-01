//! What a device keeps, and how it is sealed. The caller stores the records and cannot read them.

use std::collections::{BTreeMap, HashMap};

use openmls::prelude::tls_codec::{DeserializeBytes, Serialize as _};
use openmls::prelude::OpenMlsProvider;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::copy::Seed;
use crate::crypto::{Crypto, Key};
use crate::error::{Error, Result};
use crate::in_log::InLog;
use crate::json::{Hex, Raw, Uid};
use crate::pack::{pack, unpack};
use crate::text::{LogState, RootStart};
use crate::wire::{Format, Id, Writer};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceState {
    New,
    Linking,
    Waiting,
    Active,
    Removed,
    Replaced,
    StateOld,
}

/// A key pair as it stands in a record.
#[derive(Clone, Serialize, Deserialize)]
pub struct Keys {
    public: Raw,
    /// The pair in the library's own form.
    pair: Raw,
}
impl Keys {
    pub fn of(keys: &SignatureKeyPair) -> Result<Self> {
        let pair = keys.tls_serialize_detached().map_err(|_| Error::Internal)?;
        Ok(Self {
            public: Raw(keys.public().to_vec()),
            pair: Raw(pair),
        })
    }
    pub fn pair(&self) -> Result<SignatureKeyPair> {
        SignatureKeyPair::tls_deserialize_exact_bytes(&self.pair.0).map_err(|_| Error::StateDamaged)
    }
    pub fn public(&self) -> &[u8] {
        &self.public.0
    }
    pub(crate) fn bytes(&self) -> &[u8] {
        &self.pair.0
    }
    pub(crate) fn read(bytes: &[u8]) -> Result<SignatureKeyPair> {
        SignatureKeyPair::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)
    }
}
impl Drop for Keys {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.pair.0);
    }
}

/// An epoch and how its root begins, as a text says it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamedRoot {
    pub epoch: u64,
    pub root: RootStart,
}

/// A state somebody named in a text. It is that person's word and nothing more.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct NamedState {
    pub state: NamedRoot,
    pub chat: Uid,
    pub account: Uid,
    /// Since when a word of this person waits for the log.
    pub since: u64,
}

#[derive(Serialize, Deserialize)]
pub struct DeviceRecord {
    pub device: Uid,
    pub state: DeviceState,
    pub keys: Keys,
    /// Fresh keys for `replace`, or of a new identity, until the server has taken the entry.
    pub next: Option<(Uid, Keys)>,
    /// What the key of the copy is sealed for, and the one that comes with the fresh keys. None in a store of
    /// an older core, which gets one when it is opened.
    #[serde(default)]
    pub copy: Option<Seed>,
    #[serde(default)]
    pub next_copy: Option<Seed>,
    /// The code this device shows while it waits to be taken in.
    pub link: Option<crate::link::Shown>,
    /// The identity of the list it signed for with that code or one before. It signs for no other.
    #[serde(default)]
    pub expects: Option<Hex<48>>,
    pub entries: Vec<Raw>,
    pub states: Vec<LogState>,
    /// The log those are of. What one log signed says nothing about another.
    #[serde(default)]
    pub states_of: Option<Hex<32>>,
    /// What others named and this device never saw: one word for each person in each chat.
    pub unsettled: Vec<NamedState>,
    /// The number of the newest entry in the log that was checked, of the account and of one handle.
    pub own_seen: Option<u64>,
    pub handle_seen: Option<(String, u64)>,
    pub learned_at: Option<u64>,
    /// Identities this account had before, the newest last.
    #[serde(default)]
    pub past: Vec<Past>,
    /// How often the own identity has changed. A comparison made before a change is over.
    #[serde(default)]
    pub turns: u32,
    /// The identity whose list this device came onto. Another one in its place is a foreign list, whoever
    /// stands on it. Only what this device does itself changes it. None in a store of an older core.
    #[serde(default)]
    pub identity: Option<Hex<48>>,
    /// What this device was before the server gave its account another identity.
    #[serde(default)]
    pub was: Option<DeviceState>,
    /// When the server gave the account another identity, or its own one back.
    #[serde(default)]
    pub changed_at: Option<u64>,
    /// People whose record could not be read, until their list is learned again: that is a change then.
    #[serde(default)]
    pub lost: Vec<Uid>,
    /// Two true entries under one number of the own list were seen.
    #[serde(default)]
    pub fraud: bool,
    /// The entry this device signed last. Until the list has come as far, no other one is signed.
    #[serde(default)]
    pub signed: Option<SignedOnce>,
    /// Entries that were given up, by their hashes, the newest last. The server may have kept them.
    #[serde(default)]
    pub released: Vec<Hex<48>>,
    /// One of them stands in the two versions of the own list. That can explain them, and excludes no thief.
    #[serde(default)]
    pub is_own_second: bool,
}

impl DeviceRecord {
    pub fn copy_public(&self, crypto: &Crypto) -> Result<Vec<u8>> {
        let seed = self.copy.as_ref().ok_or(Error::Internal)?;
        Ok(seed.pair(crypto)?.public)
    }
    pub fn copy_private(&self, crypto: &Crypto) -> Result<Zeroizing<Vec<u8>>> {
        let seed = self.copy.as_ref().ok_or(Error::Internal)?;
        Ok(Zeroizing::new(seed.pair(crypto)?.private.to_vec()))
    }
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SignedOnce {
    pub identity: Hex<48>,
    pub number: u32,
    pub hash: Hex<48>,
    pub entry: Raw,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ContactRecord {
    pub entries: Vec<Raw>,
    pub first_seen: u64,
    pub identity_changed_at: Option<u64>,
    pub compared: Option<Compared>,
    pub fraud: bool,
    /// Lists of identities this person had before, the newest last.
    #[serde(default)]
    pub former: Vec<FormerRecord>,
    /// Identities before those: the end of each list alone.
    #[serde(default)]
    pub past: Vec<Past>,
    /// What the log of keys said of this person.
    #[serde(default)]
    pub log: InLog,
}
/// What another own device, or the copy, says of a person this device never met. The first list that comes is
/// held against it.
#[derive(Serialize, Deserialize, Clone)]
pub struct Recalled {
    pub identity: Hex<48>,
    pub number: u32,
    pub hash: Hex<48>,
    pub first_seen: u64,
    pub compared: Option<Compared>,
}
/// An identity of before, whose entries are not kept. The hash of the newest one covers all of them, so a
/// list that is shown again can be held against it.
#[derive(Serialize, Deserialize, Clone)]
pub struct Past {
    pub identity: Hex<48>,
    pub number: u32,
    pub hash: Hex<48>,
    /// It never comes back: two true lists of it were seen, or this device ended it itself.
    pub is_out: bool,
}
#[derive(Serialize, Deserialize, Clone)]
pub struct FormerRecord {
    pub entries: Vec<Raw>,
    pub fraud: bool,
}
#[derive(Serialize, Deserialize, Clone, Copy)]
pub struct Compared {
    pub at: u64,
    pub identity: Hex<48>,
    /// The number is made of both identities: a new one of this account ends it as well.
    pub own: Hex<48>,
    /// This person had another identity since, even if the one of then is back.
    #[serde(default)]
    pub is_over: bool,
    #[serde(default)]
    pub turns: u32,
}

/// Seals the records of one device. Without the key they are waste.
pub struct Sealer {
    pub key: Key,
    pub account: Id,
}

impl Sealer {
    fn aad(&self, name: &str) -> Vec<u8> {
        Writer::new(Format::Record)
            .raw(&self.account)
            .vec(name.as_bytes())
            .done()
    }
    pub fn seal(&self, crypto: &Crypto, name: &str, plain: &[u8]) -> Result<Vec<u8>> {
        crypto.seal(&self.key, plain, &self.aad(name))
    }
    pub fn open(&self, crypto: &Crypto, name: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
        crypto
            .open(&self.key, sealed, &self.aad(name))
            .ok_or(Error::StateDamaged)
    }
    pub fn open_json<T: DeserializeOwned>(
        &self,
        crypto: &Crypto,
        name: &str,
        sealed: &[u8],
    ) -> Result<T> {
        serde_json::from_slice(&self.open(crypto, name, sealed)?).map_err(|_| Error::StateDamaged)
    }
}

/// Values of the MLS library, and which of them changed since they were stored last. Keys are among them:
/// this second copy is overwritten when it goes. The library's own is not.
#[derive(Default)]
pub struct Saved(pub HashMap<Vec<u8>, Zeroizing<Vec<u8>>>);

impl Saved {
    /// Puts back what was stored last.
    pub fn restore(&self, provider: &OpenMlsRustCrypto) -> Result<()> {
        let mut values = provider
            .storage()
            .values
            .write()
            .map_err(|_| Error::Internal)?;
        let copied = self.0.iter();
        *values = copied
            .map(|(key, value)| (key.clone(), value.to_vec()))
            .collect();
        Ok(())
    }

    pub fn changes(
        &mut self,
        provider: &OpenMlsRustCrypto,
        crypto: &Crypto,
        sealer: &Sealer,
        prefix: &str,
        writes: &mut BTreeMap<String, Option<Vec<u8>>>,
    ) -> Result<()> {
        let values = provider
            .storage()
            .values
            .read()
            .map_err(|_| Error::Internal)?;
        for (key, value) in values.iter() {
            if self.0.get(key).is_none_or(|known| **known != *value) {
                let name = record_name(crypto, prefix, key)?;
                let packed = pack(value);
                let plain = Zeroizing::new(Writer::default().vec(key).vec(&packed).done());
                writes.insert(name.clone(), Some(sealer.seal(crypto, &name, &plain)?));
                self.0.insert(key.clone(), Zeroizing::new(value.clone()));
            }
        }
        let gone: Vec<Vec<u8>> = self
            .0
            .keys()
            .filter(|k| !values.contains_key(*k))
            .cloned()
            .collect();
        for key in gone {
            writes.insert(record_name(crypto, prefix, &key)?, None);
            self.0.remove(&key);
        }
        Ok(())
    }

    pub fn read(
        &mut self,
        crypto: &Crypto,
        sealer: &Sealer,
        name: &str,
        sealed: &[u8],
    ) -> Result<()> {
        let plain = sealer.open(crypto, name, sealed)?;
        let mut r = crate::wire::Reader::plain(&plain);
        let key = r.vec()?.to_vec();
        let value = unpack(r.vec()?).map_err(|_| Error::StateDamaged)?;
        r.end().map_err(|_| Error::StateDamaged)?;
        self.0.insert(key, value);
        Ok(())
    }
}

fn record_name(crypto: &Crypto, prefix: &str, key: &[u8]) -> Result<String> {
    Ok(format!(
        "{prefix}{}",
        crate::wire::hex(&crypto.hash(key)?[..16])
    ))
}
