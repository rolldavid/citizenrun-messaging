//! The device list of an account: a chain of signed entries.

use serde::{Deserialize, Serialize};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{
    max, CONTRACT_VERSION, COPY_PUBLIC, DAY, DEVICES_PER_ACCOUNT, LIST_AHEAD, LIST_ENTRIES,
    LIST_RESERVE, NEW_DEVICE_NOTICE, RECOVERY_KEYS,
};
use crate::wire::{is_proper, Format, Hash, Id, Reader, Writer};
use openmls_basic_credential::SignatureKeyPair;

const SIGNER: &str = "ListEntry";
pub const COMER: &str = "ListEntry new device";
const TOUCH: &str = "ListEntry passkey";
/// Of an entry with which a device comes onto a list that is there already, or for which a passkey was
/// touched. All others are of version 1.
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
coded!(Action { First = 1, Add = 2, Remove = 3, Replace = 4, RecoveryAdd = 5, RecoveryRemove = 6, RecoveryReplace = 7, Swap = 8, });

impl Action {
    pub fn brings(self) -> bool {
        !matches!(self, Action::Remove | Action::RecoveryRemove)
    }
    /// Whether the device that comes in signs beside the one that lets it in.
    fn has_comer(self) -> bool {
        self.brings() && self != Action::First
    }
    /// Whether somebody goes with it.
    pub fn takes_off(self) -> bool {
        !matches!(self, Action::First | Action::Add | Action::RecoveryAdd)
    }
    /// Whether it names the one whose place is taken.
    fn names_gone(self) -> bool {
        matches!(self, Action::RecoveryReplace | Action::Swap)
    }
    /// What a new device may do only with the touch of a passkey, or to whoever came after it.
    fn takes_touch(self) -> bool {
        matches!(
            self,
            Action::Remove | Action::Swap | Action::RecoveryAdd | Action::RecoveryRemove
        )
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
    /// The device whose place is taken. Only `RecoveryReplace` and `Swap` have it.
    pub gone: Option<Id>,
    /// Which list the device that comes in expects, by its own signature: this very one, or `NO_LIST`. None
    /// in an entry of version 1, where it did not say, and in one with which nobody comes in.
    pub expects: Option<Hash>,
    /// The public key that the key of the copy is sealed for, of whoever comes in. Every entry of version 2
    /// has it.
    pub copy: Option<Vec<u8>>,
    /// The same of the device that signs, when it stays and the list does not have it yet.
    pub signer_copy: Option<Vec<u8>>,
    /// The recovery key that signs beside the device: its passkey was touched for this entry.
    pub touch: Option<Id>,
}

impl Entry {
    fn content(&self) -> Vec<u8> {
        let version = if self.is_of_now() { WITH_COMER } else { 1 };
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
        let content = match self.expects {
            Some(expects) => content
                .raw(&expects)
                .vec(self.copy.as_deref().unwrap_or_default())
                .opt_vec(self.signer_copy.as_deref()),
            None => content,
        };
        if version == 1 {
            return content.done();
        }
        content
            .opt(self.touch.as_ref().map(|id| id.as_slice()))
            .done()
    }
    /// The first one of a list turns on the rule about who came first.
    fn is_of_now(&self) -> bool {
        self.expects.is_some() || self.touch.is_some()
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
            copy: None,
            signer_copy: None,
            touch: None,
        };
        if entry.action.names_gone() {
            entry.gone = Some(r.array()?);
        }
        if version == WITH_COMER {
            if entry.action.has_comer() {
                entry.expects = Some(r.array()?);
                entry.copy = Some(copy_key(r.vec()?)?);
                entry.signer_copy = r.opt(|r| copy_key(r.vec()?))?;
            }
            entry.touch = r.opt(Reader::array)?;
        }
        r.end()?;
        // There is one way to write each, and nobody ever wrote a swap of version 1.
        if (version == WITH_COMER) != entry.is_of_now()
            || entry.action == Action::Swap && version == 1
        {
            return Err(Error::Malformed);
        }
        // Whoever signs may write anything, and these go on to other people's servers and screens.
        let ids = [entry.account, entry.device, entry.by].into_iter();
        if !ids
            .chain(entry.request)
            .chain(entry.gone)
            .chain(entry.touch)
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
                        self.expects.zip(self.copy.as_deref()),
                    ),
                )
            })
            .transpose()?;
        self.put(crypto, by, comer.as_deref(), None)
    }

    /// The comer's signature was made elsewhere: it came with the offer of a linking.
    pub fn put(
        &self,
        crypto: &Crypto,
        by: &SignatureKeyPair,
        comer: Option<&[u8]>,
        touch: Option<&SignatureKeyPair>,
    ) -> Result<Vec<u8>> {
        let content = self.content();
        let signature = crypto.sign(by, SIGNER, &content)?;
        let entry = Writer::default()
            .vec(&content)
            .vec(&signature)
            .vec(comer.unwrap_or_default());
        Ok(match touch {
            Some(keys) => entry.vec(&crypto.sign(keys, TOUCH, &content)?).done(),
            None => entry.done(),
        })
    }
}

fn copy_key(bytes: &[u8]) -> Result<Vec<u8>> {
    if bytes.len() != COPY_PUBLIC {
        return Err(Error::Malformed);
    }
    Ok(bytes.to_vec())
}

/// What a device signs to come onto a list: who it is, the request it answers, which list it expects, so that
/// its words count on no other, and its key for the copy. The place in the list is not known to it yet.
/// Without `says` they are those of an entry of version 1, which no device signs any more.
pub fn comer_content(
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
    key: &[u8],
    says: Option<(Hash, &[u8])>,
) -> Vec<u8> {
    let version = if says.is_some() { WITH_COMER } else { 1 };
    let words = Writer::of_version(Format::ListEntry, version)
        .raw(&account)
        .raw(&device)
        .u8(class as u8)
        .opt(request.as_ref().map(|r| r.as_slice()))
        .vec(key);
    match says {
        Some((expects, copy)) => words.raw(&expects).vec(copy).done(),
        None => words.done(),
    }
}

/// What a device that comes in has signed, as it goes into the entry.
#[derive(Clone, Copy)]
pub struct Comer<'a> {
    pub signature: &'a [u8],
    pub request: Option<Id>,
    pub expects: Hash,
    pub copy: &'a [u8],
}

#[allow(clippy::too_many_arguments)]
pub fn sign_comer(
    crypto: &Crypto,
    keys: &SignatureKeyPair,
    account: Id,
    device: Id,
    class: Class,
    request: Option<Id>,
    expects: Hash,
    copy: &[u8],
) -> Result<Vec<u8>> {
    let says = Some((expects, copy));
    let words = comer_content(account, device, class, request, keys.public(), says);
    crypto.sign(keys, COMER, &words)
}

struct Signed<'a> {
    content: &'a [u8],
    signer: &'a [u8],
    comer: &'a [u8],
    /// Stands there exactly when the entry names a touch.
    touch: Option<&'a [u8]>,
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
            touch: if r.rest().is_empty() {
                None
            } else {
                Some(r.vec()?)
            },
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
    /// The time of the list when it came. New keys for the same device change neither this nor its place.
    pub since: u64,
    pub by: Id,
    pub contract: u16,
    /// Whether an entry of the list names its key for the copy.
    pub has_copy: bool,
    /// The number of the entry with which it came. New keys do not make it a later one.
    pub came: u32,
    /// The same of whoever signed for it.
    pub by_came: u32,
}

/// What the next entry of a list is checked against, and all of it: who is on the list, where it stands,
/// and who came onto it at any time, for nobody comes twice. It says nothing that the entries do not.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    pub account: Id,
    pub identity: Hash,
    number: u32,
    hash: Hash,
    /// The latest time an entry has named so far: it never runs back.
    time: u64,
    /// Whether an entry of version 2 has come. From then on it counts who came first.
    is_ranked: bool,
    pub devices: Vec<Listed>,
    /// The id and the hash of the key of each device that ever came.
    came: Vec<(Id, Hash)>,
}

/// Goes up with every change of what `Head` holds or of the rules for an entry.
const HEAD_VERSION: u16 = 4;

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
    /// Without the recovery keys, which are in no chat.
    pub fn chatting(&self) -> impl Iterator<Item = &Listed> {
        self.devices.iter().filter(|d| d.class != Class::Recovery)
    }

    pub fn recovery(&self) -> impl Iterator<Item = &Listed> {
        self.devices.iter().filter(|d| d.class == Class::Recovery)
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
        if !signed.comer.is_empty() || signed.touch.is_some() {
            return Err(Error::ListInvalid);
        }
        let hash = crypto.hash(signed.content)?;
        let head = Self {
            account,
            identity: hash,
            number: 1,
            hash,
            time: entry.time,
            is_ranked: false,
            devices: vec![listed(&entry, entry.time, (1, 1))],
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
        // A recovery key brings a device back, also in the place of another, and takes itself out. It
        // does nothing else.
        let recovery = by.class == Class::Recovery;
        // The last places are for taking somebody out and for coming back.
        if self.number as usize >= LIST_ENTRIES - LIST_RESERVE && entry.action.brings() && !recovery
        {
            return Err(Error::ListFull);
        }
        let key = crypto.hash(&entry.key)?;
        let is_known_key = self.came.iter().any(|(_, other)| *other == key);
        if !self.may(by, &entry) || (entry.action.brings() && is_known_key) {
            return Err(Error::ListInvalid);
        }
        if entry.action == Action::RecoveryAdd && self.recovery().count() >= RECOVERY_KEYS {
            return Err(Error::TooManyDevices);
        }
        crypto.verify(&by.key, SIGNER, signed.content, signed.signer)?;
        if entry.action.brings() {
            let comer = comer_content(
                entry.account,
                entry.device,
                entry.class,
                entry.request,
                &entry.key,
                entry.expects.zip(entry.copy.as_deref()),
            );
            crypto.verify(&entry.key, COMER, &comer, signed.comer)?;
        } else if !signed.comer.is_empty() {
            return Err(Error::ListInvalid);
        }
        match (entry.touch, signed.touch) {
            (None, None) => {}
            (Some(id), Some(signature)) => {
                let passkey = self.device(&id).ok_or(Error::ListInvalid)?;
                crypto.verify(&passkey.key, TOUCH, signed.content, signature)?;
            }
            _ => return Err(Error::ListInvalid),
        }
        // One that nothing can be sealed for would stand in the way of whoever turns the key of the copy.
        let mut named = entry.copy.iter().chain(&entry.signer_copy);
        if !named.all(|key| crypto.can_seal_for(key)) {
            return Err(Error::ListInvalid);
        }
        let time = self.time.max(entry.time);
        let mut devices = self.devices.clone();
        moved(&mut devices, &entry, time);
        let chatting = devices.iter().filter(|d| d.class != Class::Recovery);
        if chatting.count() > DEVICES_PER_ACCOUNT {
            return Err(Error::TooManyDevices);
        }
        self.hash = crypto.hash(signed.content)?;
        self.number += 1;
        self.time = time;
        self.is_ranked |= entry.is_of_now();
        self.devices = devices;
        if entry.action.brings() {
            self.came.push((entry.device, key));
        }
        Ok(entry)
    }

    /// What a device or a recovery key of the list may do to it.
    fn may(&self, by: &Listed, entry: &Entry) -> bool {
        let recovery = by.class == Class::Recovery;
        let known = self.device(&entry.device);
        let is_new = !self.came.iter().any(|(id, _)| *id == entry.device);
        let is_device = entry.class != Class::Recovery;
        // One device for another.
        let is_in_its_place = || {
            let goes = entry.gone.and_then(|gone| self.device(&gone));
            is_new && is_device && goes.is_some_and(|d| d.class != Class::Recovery)
        };
        // There is one way to write each entry: a key the list has is not named again.
        let names_own = entry.expects.is_some() && self.wants_copy_of(by, entry.action);
        if entry.signer_copy.is_some() != names_own {
            return false;
        }
        let is_touch = |id| self.device(&id).is_some_and(|d| d.class == Class::Recovery);
        let has_touch = match entry.touch {
            None => false,
            Some(id) if !recovery && entry.action.takes_touch() && is_touch(id) => true,
            Some(_) => return false,
        };
        let is_ranked = self.is_ranked || entry.is_of_now();
        if is_ranked && !recovery && !has_touch && !self.is_free(by, entry) {
            return false;
        }
        match entry.action {
            Action::First => false,
            Action::Add => is_new && is_device,
            Action::Replace => is_new && !recovery && entry.class == by.class,
            // Only where there is no room.
            Action::Swap => {
                !recovery && self.is_full() && entry.gone != Some(by.device) && is_in_its_place()
            }
            // Also where there is room: a thief on the list came before whoever comes back, and would take
            // it off again.
            Action::RecoveryReplace => recovery && is_in_its_place(),
            Action::Remove => {
                !recovery && known.is_some_and(|d| d.class != Class::Recovery && d.key == entry.key)
            }
            Action::RecoveryAdd => is_new && !recovery && !is_device,
            Action::RecoveryRemove => {
                (!recovery || entry.device == by.device)
                    && known.is_some_and(|d| d.class == Class::Recovery && d.key == entry.key)
            }
        }
    }

    /// Whether a device may do this without the touch of a passkey. It may take off itself and whoever came
    /// after it, and the passkeys that such a device added. The first device adds one. For all else but a
    /// passkey it has been on the list for some time: the order is in the entries and cannot be forged, a
    /// clock can.
    fn is_free(&self, by: &Listed, entry: &Entry) -> bool {
        let time = self.time.max(entry.time);
        let place = |id: &Id| self.devices.iter().position(|d| d.device == *id);
        let own = place(&by.device);
        let is_old = time.saturating_sub(by.since) >= NEW_DEVICE_NOTICE;
        // Somebody who is not there is refused for that.
        let is_not_after = |id: &Id| place(id).is_none_or(|place| Some(place) >= own);
        match entry.action {
            Action::Remove => is_old || is_not_after(&entry.device),
            Action::Swap => is_old || entry.gone.is_some_and(|gone| is_not_after(&gone)),
            Action::RecoveryAdd => is_old || by.came == 1,
            Action::RecoveryRemove => self.is_added_later(entry),
            _ => true,
        }
    }
    /// Whether an entry takes a passkey off that a device added which came after the one that signs. That
    /// device may have gone since.
    pub fn is_added_later(&self, entry: &Entry) -> bool {
        let of = |id: &Id| self.device(id);
        entry.action == Action::RecoveryRemove
            && of(&entry.by)
                .zip(of(&entry.device))
                .is_some_and(|(by, passkey)| {
                    by.class != Class::Recovery && passkey.by_came > by.came
                })
    }
    /// The same before anything is signed.
    pub fn needs_touch(&self, by: &Listed, entry: &Entry) -> bool {
        entry.touch.is_none() && by.class != Class::Recovery && !self.is_free(by, entry)
    }

    /// Whether an entry of this device has to name its own key for the copy as well.
    pub fn wants_copy_of(&self, by: &Listed, action: Action) -> bool {
        action.has_comer()
            && action != Action::Replace
            && by.class != Class::Recovery
            && !by.has_copy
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
                .u8(d.has_copy.into())
                .u32(d.came)
                .u32(d.by_came)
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
            .u8(self.is_ranked.into())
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
            is_ranked: flag(&mut r)?,
            devices: r.list(DEVICES_PER_ACCOUNT + RECOVERY_KEYS, |r| {
                Ok(Listed {
                    device: r.id()?,
                    class: Class::read(r.u8()?)?,
                    key: r.vec()?.to_vec(),
                    since: r.count()?,
                    by: r.id()?,
                    contract: r.u16()?,
                    has_copy: flag(r)?,
                    came: r.u32()?,
                    by_came: r.u32()?,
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

fn flag(r: &mut Reader<'_>) -> Result<bool> {
    match r.u8()? {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(Error::Malformed),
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
        let (mut time, mut is_ranked) = (0, false);
        for bytes in entries {
            let signed = Signed::read(bytes.as_ref())?;
            let entry = Entry::read_content(signed.content)?;
            time = time.max(entry.time);
            is_ranked |= entry.is_of_now();
            moved(&mut devices, &entry, time);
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
            time,
            is_ranked,
            devices,
            came,
        };
        Ok(Self {
            head,
            entries: read,
        })
    }

    /// The key for the copy that a device or a passkey has named.
    pub fn copy_key(&self, device: &Id) -> Option<&[u8]> {
        self.entries.iter().find_map(|(entry, _)| {
            let of_signer = entry.signer_copy.as_ref().filter(|_| entry.by == *device);
            let of_comer = entry.copy.as_ref().filter(|_| entry.device == *device);
            of_signer.or(of_comer).map(Vec::as_slice)
        })
    }

    /// The number of the last entry with which somebody went, or 0.
    pub fn left_at(&self) -> u32 {
        let mut entries = self.entries.iter().rev();
        let last = entries.find(|(entry, _)| entry.action.takes_off());
        last.map_or(0, |(entry, _)| entry.number)
    }

    /// Whether this device took itself off after that number, and nothing on the list since then speaks of a
    /// newer key of the copy. Who leaves by itself brings none. Whoever takes somebody off does, and after a
    /// leaving everybody who changes the list, for the key is due then.
    pub fn has_left_alone(&self, device: &Id, after: u32) -> bool {
        let id = self.now_of(device);
        let since = self.entries.iter().map(|(entry, _)| entry);
        let (mut is_due, mut has_left) = (false, false);
        for entry in since.filter(|entry| entry.number > after) {
            if entry.action == Action::Remove && entry.by == entry.device {
                is_due = true;
                has_left |= entry.device == id;
            } else if is_due || entry.action.takes_off() {
                return false;
            }
        }
        has_left
    }

    /// The id that a device has now or had last: new keys give it another one.
    pub fn now_of(&self, device: &Id) -> Id {
        let mut id = *device;
        for (entry, _) in &self.entries {
            if entry.action == Action::Replace && entry.by == id {
                id = entry.device;
            }
        }
        id
    }

    /// The number of the entry with which a device came. New keys do not make it a later one.
    pub fn came_at(&self, device: &Id) -> Option<u32> {
        let (mut id, mut at) = (*device, None);
        for (entry, _) in self.entries.iter().rev() {
            if entry.action.brings() && entry.device == id {
                at = Some(entry.number);
                if entry.action == Action::Replace {
                    id = entry.by;
                }
            }
        }
        at
    }

    /// The devices as they were at a number.
    pub fn at(&self, number: u32) -> Option<Vec<Listed>> {
        if number == 0 || number > self.number() {
            return None;
        }
        let mut devices: Vec<Listed> = Vec::new();
        let mut time = 0;
        for (entry, _) in &self.entries[..number as usize] {
            time = time.max(entry.time);
            moved(&mut devices, entry, time);
        }
        Some(devices)
    }
}

/// Who is on the list after an entry that was allowed. `time` is that of the list with it.
fn moved(devices: &mut Vec<Listed>, entry: &Entry, time: u64) {
    match entry.action {
        Action::Remove | Action::RecoveryRemove => devices.retain(|d| d.device != entry.device),
        // New keys, and the same place and age as before.
        Action::Replace => {
            let mut own = devices.iter_mut().filter(|d| d.device == entry.by);
            if let Some(own) = own.next() {
                *own = listed(entry, own.since, (own.came, own.by_came));
            }
            return;
        }
        Action::RecoveryReplace | Action::Swap => devices.retain(|d| Some(d.device) != entry.gone),
        _ => {}
    }
    if entry.signer_copy.is_some() {
        let signer = devices.iter_mut().find(|d| d.device == entry.by);
        signer.into_iter().for_each(|d| d.has_copy = true);
    }
    if entry.action.brings() {
        let by = devices.iter().find(|d| d.device == entry.by);
        let by_came = by.map_or(entry.number, |by| by.came);
        devices.push(listed(entry, time, (entry.number, by_came)));
    }
}

fn listed(entry: &Entry, since: u64, (came, by_came): (u32, u32)) -> Listed {
    Listed {
        device: entry.device,
        class: entry.class,
        key: entry.key.clone(),
        since,
        by: entry.by,
        contract: entry.contract,
        has_copy: entry.copy.is_some(),
        came,
        by_came,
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
