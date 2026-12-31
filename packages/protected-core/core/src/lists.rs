//! The device list of an account: a chain of signed entries.

use serde::{Deserialize, Serialize};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{
    max, CONTRACT_VERSION, DAY, DEVICES_PER_ACCOUNT, LIST_AHEAD, LIST_ENTRIES, LIST_RESERVE,
};
use crate::wire::{is_proper, Format, Hash, Id, Reader, Writer};
use openmls_basic_credential::SignatureKeyPair;

const SIGNER: &str = "ListEntry";
pub const COMER: &str = "ListEntry new device";
/// Of an entry with which a device comes onto a list that is there already. All others are of version 1.
const WITH_COMER: u16 = 2;
/// Says that a device does not know yet which list it comes onto.
pub const NO_LIST: Hash = [0; 48];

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
    /// Whether the device that comes in signs beside the one that lets it in.
    fn has_comer(self) -> bool {
        self.brings() && self != Action::First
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
    /// Which list the device that comes in expects, by its own signature: this very one, or `NO_LIST`. None
    /// in an entry of version 1, where it did not say, and in one with which nobody comes in.
    pub expects: Option<Hash>,
}

impl Entry {
    fn content(&self) -> Vec<u8> {
        let version = if self.expects.is_some() {
            WITH_COMER
        } else {
            1
        };
        let content = Writer::of_version(Format::ListEntry, version)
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
        let content = match self.gone {
            Some(gone) => content.raw(&gone),
            None => content,
        };
        match self.expects {
            Some(expects) => content.raw(&expects).done(),
            None => content.done(),
        }
    }

    fn read_content(bytes: &[u8]) -> Result<Self> {
        let (mut r, version) =
            Reader::up_to(Format::ListEntry, WITH_COMER, bytes, max::LIST_ENTRY)?;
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
            time: r.count()?,
            request: r.opt(Reader::array)?,
            contract: r.u16()?,
            gone: None,
            expects: None,
        };
        if entry.action == Action::RecoveryReplace {
            entry.gone = Some(r.array()?);
        }
        if version == WITH_COMER {
            if !entry.action.has_comer() {
                return Err(Error::Malformed);
            }
            entry.expects = Some(r.array()?);
        }
        r.end()?;
        // Whoever signs may write anything, and these go on to other people's servers and screens.
        let ids = [entry.account, entry.device, entry.by].into_iter();
        if !ids
            .chain(entry.request)
            .chain(entry.gone)
            .all(|id| is_proper(&id))
        {
            return Err(Error::ListInvalid);
        }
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
                        self.expects,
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

/// What a device signs to come onto a list: who it is, the request it answers and which list it expects,
/// so that its words count on no other. The place in the list is not known to it yet. Without `expects` they
/// are those of an entry of version 1, which no device signs any more.
pub fn comer_content(
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
    key: &[u8],
    expects: Option<Hash>,
) -> Vec<u8> {
    let version = if expects.is_some() { WITH_COMER } else { 1 };
    let words = Writer::of_version(Format::ListEntry, version)
        .raw(&account)
        .raw(&device)
        .u8(class as u8)
        .opt(request.as_ref().map(|r| r.as_slice()))
        .vec(key);
    match expects {
        Some(expects) => words.raw(&expects).done(),
        None => words.done(),
    }
}

/// What a device that comes in has signed, as it goes into the entry.
#[derive(Clone, Copy)]
pub struct Comer<'a> {
    pub signature: &'a [u8],
    pub request: Option<Id>,
    pub expects: Hash,
}

pub fn sign_comer(
    crypto: &Crypto,
    keys: &SignatureKeyPair,
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
    expects: Hash,
) -> Result<Vec<u8>> {
    let expects = Some(expects);
    let words = comer_content(account, device, class, request, keys.public(), expects);
    crypto.sign(keys, COMER, &words)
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

/// What the next entry of a list is checked against, and all of it: who is on the list, where it stands,
/// and who came onto it at any time, for nobody comes twice. It says nothing that the entries do not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub account: Id,
    pub identity: Hash,
    number: u32,
    hash: Hash,
    /// Of the newest entry.
    time: u64,
    pub devices: Vec<Listed>,
    /// The id and the hash of the key of each device that ever came.
    came: Vec<(Id, Hash)>,
}

/// Goes up with every change of what `Head` holds or of the rules for an entry.
const HEAD_VERSION: u16 = 2;

impl Head {
    pub fn number(&self) -> u32 {
        self.number
    }
    pub fn hash(&self) -> Hash {
        self.hash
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
    pub fn begin(crypto: &Crypto, account: Id, bytes: &[u8]) -> Result<(Self, Entry)> {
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
        let head = Self {
            account,
            identity: hash,
            number: 1,
            hash,
            time: entry.time,
            devices: vec![listed(&entry)],
            came: vec![(entry.device, crypto.hash(&entry.key)?)],
        };
        Ok((head, entry))
    }

    /// Reads one more entry. Nothing changes when it is refused. Its cost does not depend on how many
    /// came before.
    pub fn next(&mut self, crypto: &Crypto, bytes: &[u8]) -> Result<Entry> {
        let signed = Signed::read(bytes)?;
        let entry = Entry::read_content(signed.content)?;
        if entry.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        if self.number as usize >= LIST_ENTRIES {
            return Err(Error::ListFull);
        }
        let shape = entry.account == self.account
            && entry.identity == Some(self.identity)
            && entry.previous == Some(self.hash)
            && entry.number == self.number + 1
            && entry.time.saturating_add(DAY) >= self.time
            && entry
                .expects
                .is_none_or(|list| list == self.identity || list == NO_LIST);
        let by = self.device(&entry.by).ok_or(Error::ListInvalid)?;
        if !shape {
            return Err(Error::ListInvalid);
        }
        // The recovery key brings a device back and takes itself out. In a full list the one that comes
        // back takes the place of another. It does nothing else.
        let recovery = by.class == Class::Recovery;
        // The last places are for taking somebody out and for coming back.
        if self.number as usize >= LIST_ENTRIES - LIST_RESERVE && entry.action.brings() && !recovery
        {
            return Err(Error::ListFull);
        }
        let known = self.device(&entry.device);
        let key = crypto.hash(&entry.key)?;
        let used = self.came.iter().any(|(id, _)| *id == entry.device);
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
        let is_known_key = self.came.iter().any(|(_, other)| *other == key);
        if !allowed || (entry.action.brings() && is_known_key) {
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
                entry.expects,
            );
            crypto.verify(&entry.key, COMER, &comer, signed.comer)?;
        } else if !signed.comer.is_empty() {
            return Err(Error::ListInvalid);
        }
        let mut devices = self.devices.clone();
        moved(&mut devices, &entry);
        let chatting = devices.iter().filter(|d| d.class != Class::Recovery);
        if chatting.count() > DEVICES_PER_ACCOUNT {
            return Err(Error::TooManyDevices);
        }
        self.hash = crypto.hash(signed.content)?;
        self.number += 1;
        self.time = entry.time;
        self.devices = devices;
        if entry.action.brings() {
            self.came.push((entry.device, key));
        }
        Ok(entry)
    }

    /// For whoever keeps it beside the newest entry. All of it is public. The hash at the end finds
    /// damage and nothing else: whoever can write the bytes can write it too.
    pub fn bytes(&self, crypto: &Crypto) -> Result<Vec<u8>> {
        let devices = self.devices.iter().fold(Writer::default(), |w, d| {
            w.raw(&d.device)
                .u8(d.class as u8)
                .vec(&d.key)
                .u64(d.since)
                .raw(&d.by)
                .u16(d.contract)
        });
        let came = self
            .came
            .iter()
            .fold(Writer::default(), |w, (id, key)| w.raw(id).raw(key));
        let mut bytes = Writer::new(Format::ListHead)
            .u16(HEAD_VERSION)
            .raw(&self.account)
            .raw(&self.identity)
            .u32(self.number)
            .raw(&self.hash)
            .u64(self.time)
            .vec(&devices.done())
            .vec(&came.done())
            .done();
        let hash = crypto.hash(&bytes)?;
        bytes.extend(hash);
        Ok(bytes)
    }

    /// Whatever is not one of this version is old: the entries are read again, all of them.
    pub fn read(crypto: &Crypto, bytes: &[u8]) -> Result<Self> {
        let old = |_| Error::StateOld;
        if bytes.len() > max::LIST_HEAD {
            return Err(Error::StateOld);
        }
        let (bytes, hash) = bytes.split_last_chunk::<48>().ok_or(Error::StateOld)?;
        if crypto.hash(bytes)? != *hash {
            return Err(Error::StateOld);
        }
        let mut r = Reader::new(Format::ListHead, bytes, max::LIST_HEAD).map_err(old)?;
        if r.u16().map_err(old)? != HEAD_VERSION {
            return Err(Error::StateOld);
        }
        Self::read_parts(r).map_err(old)
    }
    fn read_parts(mut r: Reader<'_>) -> Result<Self> {
        let head = Self {
            account: r.id()?,
            identity: r.array()?,
            number: r.u32()?,
            hash: r.array()?,
            time: r.count()?,
            devices: r.list(DEVICES_PER_ACCOUNT + 1, |r| {
                Ok(Listed {
                    device: r.id()?,
                    class: Class::read(r.u8()?)?,
                    key: r.vec()?.to_vec(),
                    since: r.count()?,
                    by: r.id()?,
                    contract: r.u16()?,
                })
            })?,
            came: r.list(LIST_ENTRIES, |r| Ok((r.id()?, r.array()?)))?,
        };
        r.end()?;
        let number = head.number as usize;
        let is_one = (1..=LIST_ENTRIES).contains(&number)
            && (1..=number).contains(&head.came.len())
            && head
                .devices
                .iter()
                .all(|d| head.came.iter().any(|(id, _)| *id == d.device));
        if is_one {
            Ok(head)
        } else {
            Err(Error::Malformed)
        }
    }
}

/// The time of a new entry lies `most` ahead and no more: an entry never goes back behind the one before,
/// so one from far ahead would make every later device a new one for good. Asked only of an entry that
/// holds and was not known. When the clock of the reader is wrong, waiting is all that follows.
pub fn not_ahead(time: u64, now: u64, most: u64) -> Result<()> {
    if time > now.saturating_add(most) {
        return Err(Error::ListAhead);
    }
    Ok(())
}

/// A list with all its entries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct List {
    head: Head,
    pub entries: Vec<(Entry, Hash)>,
}

impl std::ops::Deref for List {
    type Target = Head;
    fn deref(&self) -> &Head {
        &self.head
    }
}

impl List {
    pub fn begin(crypto: &Crypto, account: Id, bytes: &[u8]) -> Result<Self> {
        let (head, entry) = Head::begin(crypto, account, bytes)?;
        let entries = vec![(entry, head.hash)];
        Ok(Self { head, entries })
    }

    /// Reads one more entry. Nothing changes when it is refused.
    pub fn next(&mut self, crypto: &Crypto, bytes: &[u8]) -> Result<()> {
        let entry = self.head.next(crypto, bytes)?;
        self.entries.push((entry, self.head.hash));
        Ok(())
    }

    pub fn read(crypto: &Crypto, account: Id, entries: &[impl AsRef<[u8]>]) -> Result<Self> {
        let (first, rest) = entries.split_first().ok_or(Error::ListInvalid)?;
        // Before a single signature is looked at.
        if entries.len() > LIST_ENTRIES {
            return Err(Error::ListFull);
        }
        let mut list = Self::begin(crypto, account, first.as_ref())?;
        for entry in rest {
            list.next(crypto, entry.as_ref())?;
        }
        Ok(list)
    }

    /// As `read`, for a list this device has not seen before.
    pub fn new_here(
        crypto: &Crypto,
        account: Id,
        entries: &[impl AsRef<[u8]>],
        now: u64,
    ) -> Result<Self> {
        let list = Self::read(crypto, account, entries)?;
        for (entry, _) in &list.entries {
            not_ahead(entry.time, now, LIST_AHEAD)?;
        }
        Ok(list)
    }

    /// Reads entries out of a sealed record. They were checked when they came in, and nobody without
    /// the key of the records can have changed one, so their signatures are not checked again.
    pub(crate) fn kept(crypto: &Crypto, account: Id, entries: &[impl AsRef<[u8]>]) -> Result<Self> {
        let mut read = Vec::with_capacity(entries.len());
        let (mut devices, mut came) = (Vec::new(), Vec::new());
        for bytes in entries {
            let signed = Signed::read(bytes.as_ref())?;
            let entry = Entry::read_content(signed.content)?;
            moved(&mut devices, &entry);
            if entry.action.brings() {
                came.push((entry.device, crypto.hash(&entry.key)?));
            }
            read.push((entry, crypto.hash(signed.content)?));
        }
        let (Some(first), Some(last)) = (read.first(), read.last()) else {
            return Err(Error::ListInvalid);
        };
        let head = Head {
            account,
            identity: first.1,
            number: read.len() as u32,
            hash: last.1,
            time: last.0.time,
            devices,
            came,
        };
        Ok(Self {
            head,
            entries: read,
        })
    }

    /// The devices as they were at a number.
    pub fn at(&self, number: u32) -> Option<Vec<Listed>> {
        if number == 0 || number > self.number() {
            return None;
        }
        let mut devices: Vec<Listed> = Vec::new();
        for (entry, _) in &self.entries[..number as usize] {
            moved(&mut devices, entry);
        }
        Some(devices)
    }
}

/// Who is on the list after an entry that was allowed.
fn moved(devices: &mut Vec<Listed>, entry: &Entry) {
    match entry.action {
        Action::Remove | Action::RecoveryRemove => devices.retain(|d| d.device != entry.device),
        Action::Replace => devices.retain(|d| d.device != entry.by),
        Action::RecoveryReplace => devices.retain(|d| Some(d.device) != entry.gone),
        _ => {}
    }
    if entry.action.brings() {
        devices.push(listed(entry));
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
