//! The device list of an account: a chain of signed entries.

use serde::{Deserialize, Serialize};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{max, CONTRACT_VERSION, DEVICES_PER_ACCOUNT};
use crate::wire::{Format, Hash, Id, Reader, Writer};
use openmls_basic_credential::SignatureKeyPair;

const SIGNER: &str = "ListEntry";
pub const COMER: &str = "ListEntry new device";

macro_rules! coded {
    ($name:ident { $($variant:ident = $code:literal,)* }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        #[repr(u8)]
        pub enum $name { $($variant = $code,)* }
        impl $name {
            pub fn read(code: u8) -> Result<Self> {
                match code { $($code => Ok(Self::$variant),)* _ => Err(Error::Malformed) }
            }
        }
    };
}
#[allow(unused_imports)]
pub(crate) use coded;

coded!(Class { Ios = 1, Android = 2, Web = 3, Recovery = 4, });
coded!(Action { First = 1, Add = 2, Remove = 3, Replace = 4, RecoveryAdd = 5, RecoveryRemove = 6, RecoveryReplace = 7, });

impl Action {
    pub fn brings(self) -> bool {
        !matches!(self, Action::Remove | Action::RecoveryRemove)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub account: Id,
    /// Empty in entry 1, whose hash it is.
    pub identity: Option<Hash>,
    pub number: u32,
    pub previous: Option<Hash>,
    pub action: Action,
    pub device: Id,
    pub class: Class,
    pub key: Vec<u8>,
    pub by: Id,
    pub time: u64,
    pub request: Option<Id>,
    pub contract: u16,
    /// The device whose place is taken. Only `RecoveryReplace` has it.
    pub gone: Option<Id>,
}

impl Entry {
    fn content(&self) -> Vec<u8> {
        let content = Writer::new(Format::ListEntry)
            .raw(&self.account)
            .opt(self.identity.as_ref().map(|h| h.as_slice()))
            .u32(self.number)
            .opt(self.previous.as_ref().map(|h| h.as_slice()))
            .u8(self.action as u8)
            .raw(&self.device)
            .u8(self.class as u8)
            .vec(&self.key)
            .raw(&self.by)
            .u64(self.time)
            .opt(self.request.as_ref().map(|r| r.as_slice()))
            .u16(self.contract);
        match self.gone {
            Some(gone) => content.raw(&gone).done(),
            None => content.done(),
        }
    }

    fn read_content(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::ListEntry, bytes, max::LIST_ENTRY)?;
        let mut entry = Self {
            account: r.array()?,
            identity: r.opt(Reader::array)?,
            number: r.u32()?,
            previous: r.opt(Reader::array)?,
            action: Action::read(r.u8()?)?,
            device: r.array()?,
            class: Class::read(r.u8()?)?,
            key: r.vec()?.to_vec(),
            by: r.array()?,
            time: r.u64()?,
            request: r.opt(Reader::array)?,
            contract: r.u16()?,
            gone: None,
        };
        if entry.action == Action::RecoveryReplace {
            entry.gone = Some(r.array()?);
        }
        r.end()?;
        Ok(entry)
    }

    /// Signed by a device on the list, and by the one that comes in.
    pub fn sign(
        &self,
        crypto: &Crypto,
        by: &SignatureKeyPair,
        comer: Option<&SignatureKeyPair>,
    ) -> Result<Vec<u8>> {
        let comer = comer
            .map(|keys| {
                crypto.sign(
                    keys,
                    COMER,
                    &comer_content(
                        self.account,
                        self.device,
                        self.class,
                        self.request,
                        &self.key,
                    ),
                )
            })
            .transpose()?;
        self.put(crypto, by, comer.as_deref())
    }

    /// The comer's signature was made elsewhere: it came with the offer of a linking.
    pub fn put(
        &self,
        crypto: &Crypto,
        by: &SignatureKeyPair,
        comer: Option<&[u8]>,
    ) -> Result<Vec<u8>> {
        let content = self.content();
        let signature = crypto.sign(by, SIGNER, &content)?;
        Ok(Writer::default()
            .vec(&content)
            .vec(&signature)
            .vec(comer.unwrap_or_default())
            .done())
    }
}

/// What a device signs to come onto a list: who it is, and the request it answers. The place in the
/// list is not known to it yet.
pub fn comer_content(
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
    key: &[u8],
) -> Vec<u8> {
    Writer::new(Format::ListEntry)
        .raw(&account)
        .raw(&device)
        .u8(class as u8)
        .opt(request.as_ref().map(|r| r.as_slice()))
        .vec(key)
        .done()
}

pub fn sign_comer(
    crypto: &Crypto,
    keys: &SignatureKeyPair,
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
) -> Result<Vec<u8>> {
    crypto.sign(
        keys,
        COMER,
        &comer_content(account, device, class, request, keys.public()),
    )
}

struct Signed<'a> {
    content: &'a [u8],
    signer: &'a [u8],
    comer: &'a [u8],
}

impl<'a> Signed<'a> {
    fn read(bytes: &'a [u8]) -> Result<Self> {
        if bytes.len() > max::LIST_ENTRY {
            return Err(Error::Malformed);
        }
        let mut r = Reader::plain(bytes);
        let signed = Self {
            content: r.vec()?,
            signer: r.vec()?,
            comer: r.vec()?,
        };
        r.end()?;
        Ok(signed)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub device: Id,
    pub class: Class,
    pub key: Vec<u8>,
    pub since: u64,
    pub by: Id,
    pub contract: u16,
}

/// A list after some number of its entries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct List {
    pub account: Id,
    pub identity: Hash,
    pub entries: Vec<(Entry, Hash)>,
    pub devices: Vec<Listed>,
}

impl List {
    pub fn number(&self) -> u32 {
        self.entries.len() as u32
    }
    pub fn hash(&self) -> Hash {
        self.entries[self.entries.len() - 1].1
    }
    pub fn device(&self, id: &Id) -> Option<&Listed> {
        self.devices.iter().find(|d| &d.device == id)
    }
    /// Without the recovery key, which is in no chat.
    pub fn chatting(&self) -> impl Iterator<Item = &Listed> {
        self.devices.iter().filter(|d| d.class != Class::Recovery)
    }

    pub fn is_full(&self) -> bool {
        self.chatting().count() >= DEVICES_PER_ACCOUNT
    }

    /// Reads the first entry of an account.
    pub fn begin(crypto: &Crypto, account: Id, bytes: &[u8]) -> Result<Self> {
        let signed = Signed::read(bytes)?;
        let entry = Entry::read_content(signed.content)?;
        let shape = entry.account == account
            && entry.identity.is_none()
            && entry.previous.is_none()
            && entry.number == 1
            && entry.action == Action::First
            && entry.by == entry.device
            && entry.class != Class::Recovery;
        if entry.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        if !shape {
            return Err(Error::ListInvalid);
        }
        crypto.verify(&entry.key, SIGNER, signed.content, signed.signer)?;
        if !signed.comer.is_empty() {
            return Err(Error::ListInvalid);
        }
        let hash = crypto.hash(signed.content)?;
        let device = listed(&entry);
        Ok(Self {
            account,
            identity: hash,
            entries: vec![(entry, hash)],
            devices: vec![device],
        })
    }

    /// Reads one more entry. Nothing changes when it is refused.
    pub fn next(&mut self, crypto: &Crypto, bytes: &[u8]) -> Result<()> {
        let signed = Signed::read(bytes)?;
        let entry = Entry::read_content(signed.content)?;
        if entry.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        let last = &self.entries[self.entries.len() - 1];
        let shape = entry.account == self.account
            && entry.identity == Some(self.identity)
            && entry.previous == Some(last.1)
            && entry.number == last.0.number + 1
            && entry.time.saturating_add(crate::limits::DAY) >= last.0.time;
        let by = self.device(&entry.by).ok_or(Error::ListInvalid)?;
        if !shape {
            return Err(Error::ListInvalid);
        }
        // The recovery key brings a device back and takes itself out. In a full list the one that comes
        // back takes the place of another. It does nothing else.
        let recovery = by.class == Class::Recovery;
        let known = self.device(&entry.device);
        let used = self
            .entries
            .iter()
            .any(|(e, _)| e.device == entry.device && e.action.brings());
        let allowed = match entry.action {
            Action::First => false,
            Action::Add => !used && entry.class != Class::Recovery,
            Action::Replace => !used && !recovery && entry.class == by.class,
            Action::Remove => {
                !recovery && known.is_some_and(|d| d.class != Class::Recovery && d.key == entry.key)
            }
            Action::RecoveryAdd => {
                !used
                    && !recovery
                    && entry.class == Class::Recovery
                    && !self.devices.iter().any(|d| d.class == Class::Recovery)
            }
            Action::RecoveryReplace => {
                let goes = entry.gone.and_then(|gone| self.device(&gone));
                recovery
                    && !used
                    && entry.class != Class::Recovery
                    && goes.is_some_and(|d| d.class != Class::Recovery)
                    && self.is_full()
            }
            Action::RecoveryRemove => {
                known.is_some_and(|d| d.class == Class::Recovery && d.key == entry.key)
            }
        };
        if !allowed
            || self
                .entries
                .iter()
                .any(|(e, _)| entry.action.brings() && e.action.brings() && e.key == entry.key)
        {
            return Err(Error::ListInvalid);
        }
        crypto.verify(&by.key, SIGNER, signed.content, signed.signer)?;
        if entry.action.brings() {
            let comer = comer_content(
                entry.account,
                entry.device,
                entry.class,
                entry.request,
                &entry.key,
            );
            crypto.verify(&entry.key, COMER, &comer, signed.comer)?;
        } else if !signed.comer.is_empty() {
            return Err(Error::ListInvalid);
        }
        let mut devices = self.devices.clone();
        match entry.action {
            Action::Remove | Action::RecoveryRemove => devices.retain(|d| d.device != entry.device),
            Action::Replace => {
                devices.retain(|d| d.device != entry.by);
                devices.push(listed(&entry));
            }
            Action::RecoveryReplace => {
                devices.retain(|d| Some(d.device) != entry.gone);
                devices.push(listed(&entry));
            }
            _ => devices.push(listed(&entry)),
        }
        if devices
            .iter()
            .filter(|d| d.class != Class::Recovery)
            .count()
            > DEVICES_PER_ACCOUNT
        {
            return Err(Error::TooManyDevices);
        }
        let hash = crypto.hash(signed.content)?;
        self.devices = devices;
        self.entries.push((entry, hash));
        Ok(())
    }

    pub fn read(crypto: &Crypto, account: Id, entries: &[impl AsRef<[u8]>]) -> Result<Self> {
        let (first, rest) = entries.split_first().ok_or(Error::ListInvalid)?;
        let mut list = Self::begin(crypto, account, first.as_ref())?;
        for entry in rest {
            list.next(crypto, entry.as_ref())?;
        }
        Ok(list)
    }

    /// Reads entries out of a sealed record. They were checked when they came in, and nobody without
    /// the key of the records can have changed one, so their signatures are not checked again.
    pub(crate) fn kept(crypto: &Crypto, account: Id, entries: &[impl AsRef<[u8]>]) -> Result<Self> {
        let mut read = Vec::with_capacity(entries.len());
        for bytes in entries {
            let signed = Signed::read(bytes.as_ref())?;
            read.push((
                Entry::read_content(signed.content)?,
                crypto.hash(signed.content)?,
            ));
        }
        let identity = read.first().ok_or(Error::ListInvalid)?.1;
        let mut list = Self {
            account,
            identity,
            entries: read,
            devices: Vec::new(),
        };
        list.devices = list.at(list.number()).ok_or(Error::ListInvalid)?;
        Ok(list)
    }

    /// The devices as they were at a number.
    pub fn at(&self, number: u32) -> Option<Vec<Listed>> {
        if number == 0 || number > self.number() {
            return None;
        }
        let mut devices: Vec<Listed> = Vec::new();
        for (entry, _) in &self.entries[..number as usize] {
            match entry.action {
                Action::Remove | Action::RecoveryRemove => {
                    devices.retain(|d| d.device != entry.device)
                }
                Action::Replace => {
                    devices.retain(|d| d.device != entry.by);
                    devices.push(listed(entry));
                }
                Action::RecoveryReplace => {
                    devices.retain(|d| Some(d.device) != entry.gone);
                    devices.push(listed(entry));
                }
                _ => devices.push(listed(entry)),
            }
        }
        Some(devices)
    }
}

fn listed(entry: &Entry) -> Listed {
    Listed {
        device: entry.device,
        class: entry.class,
        key: entry.key.clone(),
        since: entry.time,
        by: entry.by,
        contract: entry.contract,
    }
}

/// The number and identity an entry claims, before anything about it is known to be true.
pub fn claims(bytes: &[u8]) -> Result<(Entry, bool)> {
    let entry = Entry::read_content(Signed::read(bytes)?.content)?;
    let first = entry.action == Action::First;
    Ok((entry, first))
}

pub fn hash_of(crypto: &Crypto, bytes: &[u8]) -> Result<Hash> {
    crypto.hash(Signed::read(bytes)?.content)
}
