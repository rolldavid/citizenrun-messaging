//! One device of one account: its keys, its lists and what it knows of other people.

use std::collections::{BTreeMap, HashMap};

use openmls::prelude::tls_codec::Serialize as _;
use openmls::prelude::*;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};

use crate::binding::{Lists, EXTENSION, ROSTER_CHANGE};
use crate::chats::Chat;
use crate::crypto::{Crypto, Key};
use crate::error::{Error, Result};
use crate::json::{json_of, Hex, Raw, Uid};
use crate::limits::*;
use crate::lists::{self, Action, Class, Entry, List, Listed};
use crate::log::{History, Log, LogEntry, LogName, LogProof, LogValue, ProofType, SignedState};
use crate::names::{read_package, Name, SUITE};
use crate::proof::DeviceProof;
use crate::state::*;
use crate::text::LogState;
use crate::wire::{Hash, Id};

pub type Writes = Vec<Write>;

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Write {
    pub key: String,
    pub value: Option<Raw>,
}
#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct Record {
    pub key: String,
    pub value: Raw,
}

#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub device: Uid,
    pub device_class: Class,
    pub since: u64,
    pub added_by: Uid,
    pub is_new: bool,
}
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ListView {
    pub account: Uid,
    pub identity: Hex<48>,
    pub number: u32,
    pub hash: Hex<48>,
    pub devices: Vec<DeviceView>,
    pub has_recovery_key: bool,
}
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EntryView {
    pub account: Uid,
    pub identity: Hex<48>,
    pub number: u32,
    pub previous: Option<Hex<48>>,
    pub hash: Hex<48>,
    pub action: Action,
    pub device: Uid,
    pub device_class: Class,
    pub by: Uid,
    /// Whose place was taken with the recovery key.
    pub gone: Option<Uid>,
    pub time: u64,
}
#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ContactState {
    None,
    FirstSeen,
    Known,
    Fraud,
}
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ComparedView {
    pub at: u64,
    pub still_true: bool,
}
#[derive(Debug, Serialize, PartialEq, Eq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ContactView {
    pub account: Uid,
    pub state: ContactState,
    pub list: Option<ListView>,
    pub identity_changed_at: Option<u64>,
    pub first_seen: Option<u64>,
    pub compared: Option<ComparedView>,
}

pub struct SignedEntry {
    pub entry: Vec<u8>,
    pub view: EntryView,
}
pub struct Learned {
    pub contact: ContactView,
    pub news: Vec<EntryView>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandleProof {
    pub handle: String,
    pub proof: LogProof,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnInput {
    pub account: Uid,
    pub entries: Vec<Raw>,
    pub proof: Option<LogProof>,
    pub handle: Option<HandleProof>,
    pub now: u64,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnLog {
    Fine,
    NotThereYet,
    ForeignEntry,
}

/// Who made an entry of the own name in the log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Whose {
    Own,
    /// Another identity of this account, or another account under this handle. Nothing is wrong with
    /// one that stands before the first own entry.
    Former,
    /// Of this identity, and none of its devices made it.
    False,
    Nobodys,
}

/// All a device knows of the lists of one account.
#[derive(Clone)]
struct Book {
    list: List,
    kept: Vec<Raw>,
    /// Two true entries under one number were seen.
    fraud: bool,
}
impl Book {
    /// Whether another true entry stands under a number of this list. Only a true signature makes it a
    /// proof: anybody can write a false one. `None`: the list does not reach that far yet.
    fn differs(
        &self,
        crypto: &Crypto,
        number: u32,
        hash: Hash,
        bytes: &[u8],
    ) -> Result<Option<bool>> {
        if number == 0 || number > self.list.number() {
            return Ok(None);
        }
        let before = number as usize - 1;
        if self.list.entries[before].1 == hash {
            return Ok(Some(false));
        }
        List::read(crypto, self.list.account, &self.kept[..before])?.next(crypto, bytes)?;
        Ok(Some(true))
    }
}
/// What an answer comes to, when all of it holds.
struct Told {
    book: Book,
    /// Lists of identities given up, the newest last, and before them those kept by name alone.
    former: Vec<Book>,
    left: Vec<Hex<48>>,
    news: Vec<EntryView>,
    changed: bool,
}

pub struct Contact {
    pub record: ContactRecord,
    pub list: List,
    /// As `former` of the record: the list, and whether two were shown.
    pub former: Vec<(List, bool)>,
}

/// The lists a device goes by: its own and those of its contacts.
pub struct Known {
    pub account: Id,
    pub own: Option<List>,
    pub contacts: HashMap<Id, Contact>,
}
impl Known {
    /// Whether one state of a person's list came before another: a former identity, or a smaller number.
    pub fn is_older(&self, account: &Id, one: (Hash, u32), other: (Hash, u32)) -> bool {
        if one.0 == other.0 {
            return one.1 < other.1;
        }
        let place = |identity: &Hash| {
            let contact = self.contacts.get(account)?;
            let left = contact.record.left.iter().map(|left| &left.0);
            let former = contact.former.iter().map(|(list, _)| &list.identity);
            left.chain(former)
                .chain([&contact.list.identity])
                .position(|known| known == identity)
        };
        let places = place(&one.0).zip(place(&other.0));
        places.is_some_and(|(one, other)| one < other)
    }
}
impl Lists for Known {
    fn list(&self, account: &Id) -> Option<&List> {
        if *account == self.account {
            return self.own.as_ref();
        }
        self.contacts
            .get(account)
            .filter(|c| !c.record.fraud)
            .map(|c| &c.list)
    }
    fn former(&self, account: &Id, identity: &Hash) -> Option<(&List, bool)> {
        let former = &self.contacts.get(account)?.former;
        let found = former.iter().find(|(list, _)| list.identity == *identity);
        found.map(|(list, fraud)| (list, *fraud))
    }
}

pub struct Core {
    pub(crate) crypto: Crypto,
    pub(crate) sealer: Sealer,
    pub(crate) class: Class,
    pub(crate) device: DeviceRecord,
    pub(crate) known: Known,
    pub(crate) chats: HashMap<Id, Chat>,
    /// Private parts of the packages, until somebody has used one.
    pub(crate) packages: OpenMlsRustCrypto,
    pub(crate) packages_saved: Saved,
    pub(crate) log: Option<Log>,
    pub(crate) writes: BTreeMap<String, Option<Vec<u8>>>,
    pub(crate) requests: crate::link::Requests,
    pub(crate) files: crate::files::Files,
    pub(crate) recovery: Option<crate::recovery::RecoveryRecord>,
    fresh: bool,
}

pub(crate) fn entry_view(entry: &Entry, hash: &Hash) -> EntryView {
    EntryView {
        account: Uid(entry.account),
        identity: Hex(entry.identity.unwrap_or(*hash)),
        number: entry.number,
        previous: entry.previous.map(Hex),
        hash: Hex(*hash),
        action: entry.action,
        device: Uid(entry.device),
        device_class: entry.class,
        by: Uid(entry.by),
        gone: entry.gone.map(Uid),
        time: entry.time,
    }
}

impl Core {
    /// `key` is that of the records. It comes out of the system's store, or is new for a session.
    pub fn open(
        account: Id,
        class: Class,
        key: Key,
        records: Vec<Record>,
        log: Option<Log>,
    ) -> Result<Self> {
        if class == Class::Recovery {
            return Err(Error::Malformed);
        }
        let crypto = Crypto::default();
        let sealer = Sealer { key, account };
        let mut device: Option<DeviceRecord> = None;
        let mut contacts = HashMap::new();
        let mut packages_saved = Saved::default();
        let mut recovery = None;
        for Record { key, value } in &records {
            let value = &value.0;
            if key == "device" {
                device = Some(sealer.open_json(&crypto, key, value)?);
            } else if key == "recovery" {
                recovery = Some(sealer.open_json(&crypto, key, value)?);
            } else if key.starts_with("package/") {
                packages_saved.read(&crypto, &sealer, key, value)?;
            } else if let Some(id) = key.strip_prefix("contact/") {
                let id = crate::wire::id_from(id).map_err(|_| Error::StateDamaged)?;
                let record: ContactRecord = sealer.open_json(&crypto, key, value)?;
                let list =
                    List::kept(&crypto, id, &record.entries).map_err(|_| Error::StateDamaged)?;
                let former = record.former.iter().map(|before| {
                    let list = List::kept(&crypto, id, &before.entries);
                    Ok((list.map_err(|_| Error::StateDamaged)?, before.fraud))
                });
                let former = former.collect::<Result<_>>()?;
                contacts.insert(
                    id,
                    Contact {
                        record,
                        list,
                        former,
                    },
                );
            } else {
                return Err(Error::StateDamaged);
            }
        }
        // Records without the device they belong to are not a new device: something is missing.
        if device.is_none() && !records.is_empty() {
            return Err(Error::StateDamaged);
        }
        let fresh = device.is_none();
        let device = match device {
            Some(device) => device,
            None => DeviceRecord {
                device: Uid(crypto.id()?),
                state: DeviceState::New,
                keys: Keys::of(&crypto.new_keys()?)?,
                next: None,
                entries: Vec::new(),
                states: Vec::new(),
                unsettled: Vec::new(),
                own_seen: None,
                handle_seen: None,
                learned_at: None,
                link: None,
                former: Vec::new(),
                fraud: false,
                archive: None,
            },
        };
        let own = if device.entries.is_empty() {
            None
        } else {
            Some(List::kept(&crypto, account, &device.entries).map_err(|_| Error::StateDamaged)?)
        };
        let packages = OpenMlsRustCrypto::default();
        packages_saved.restore(&packages)?;
        Ok(Self {
            crypto,
            sealer,
            class,
            device,
            known: Known {
                account,
                own,
                contacts,
            },
            chats: HashMap::new(),
            packages,
            packages_saved,
            log,
            writes: BTreeMap::new(),
            requests: Default::default(),
            files: Default::default(),
            recovery,
            fresh,
        })
    }

    /// What has to be stored after a call, before anything leaves the device.
    pub fn take_writes(&mut self) -> Writes {
        std::mem::take(&mut self.writes)
            .into_iter()
            .map(|(key, value)| Write {
                key,
                value: value.map(Raw),
            })
            .collect()
    }

    /// Of a call that was refused nothing is stored.
    pub fn drop_writes(&mut self) {
        self.writes.clear();
    }

    pub fn account(&self) -> Id {
        self.known.account
    }
    pub fn name(&self) -> Name {
        Name {
            account: self.known.account,
            device: self.device.device.0,
        }
    }
    pub fn class(&self) -> Class {
        self.class
    }
    pub fn state(&self) -> DeviceState {
        self.device.state
    }

    pub(crate) fn save<T: Serialize>(&mut self, name: &str, value: &T) -> Result<()> {
        let plain = json_of(value)?;
        let sealed = self.sealer.seal(&self.crypto, name, &plain)?;
        self.writes.insert(name.to_owned(), Some(sealed));
        Ok(())
    }
    pub(crate) fn save_device(&mut self) -> Result<()> {
        let plain = json_of(&self.device)?;
        let sealed = self.sealer.seal(&self.crypto, "device", &plain)?;
        self.writes.insert("device".to_owned(), Some(sealed));
        Ok(())
    }
    pub(crate) fn remember_compared(&mut self, account: &Id, compared: Compared) -> Result<()> {
        let contact = self.known.contacts.get_mut(account);
        contact.ok_or(Error::UnknownChat)?.record.compared = Some(compared);
        self.save_contact(account)
    }
    fn save_contact(&mut self, account: &Id) -> Result<()> {
        let Some(contact) = self.known.contacts.get(account) else {
            return Ok(());
        };
        let record = contact.record.clone();
        self.save(
            &format!("contact/{}", crate::wire::id_text(account)),
            &record,
        )
    }
    pub(crate) fn save_packages(&mut self) -> Result<()> {
        self.packages_saved.changes(
            &self.packages,
            &self.crypto,
            &self.sealer,
            "package/",
            &mut self.writes,
        )
    }

    pub fn begin(&mut self, now: u64) -> Result<(DeviceState, Option<ListView>)> {
        let is_over = |shown: &crate::link::Shown| shown.is_over(now);
        let is_over = self.device.link.as_ref().is_some_and(is_over);
        if is_over {
            self.device.link = None;
        }
        if std::mem::take(&mut self.fresh) || is_over {
            self.save_device()?;
        }
        Ok((self.device.state, self.own_list(now)))
    }

    pub(crate) fn must_be_active(&self) -> Result<()> {
        match self.device.state {
            DeviceState::Active => Ok(()),
            DeviceState::StateOld => Err(Error::StateOld),
            _ => Err(Error::DeviceNotActive),
        }
    }

    pub(crate) fn own(&self) -> Result<&List> {
        self.known.own.as_ref().ok_or(Error::DeviceNotActive)
    }

    // ------------------------------------------------------------------------------------- lists

    pub(crate) fn view_list(&self, list: &List, now: u64) -> ListView {
        let view = |d: &Listed| DeviceView {
            device: Uid(d.device),
            device_class: d.class,
            since: d.since,
            added_by: Uid(d.by),
            is_new: is_new(d, now),
        };
        ListView {
            account: Uid(list.account),
            identity: Hex(list.identity),
            number: list.number(),
            hash: Hex(list.hash()),
            devices: list.chatting().map(view).collect(),
            has_recovery_key: list.devices.iter().any(|d| d.class == Class::Recovery),
        }
    }

    pub fn own_list(&self, now: u64) -> Option<ListView> {
        let list = self.known.own.as_ref()?;
        Some(self.view_list(list, now))
    }

    pub(crate) fn list_view(&self, account: &Id, now: u64) -> Option<ListView> {
        if *account == self.known.account {
            return self.own_list(now);
        }
        let contact = self.known.contacts.get(account)?;
        Some(self.view_list(&contact.list, now))
    }

    pub fn contact(&self, account: &Id, now: u64) -> ContactView {
        let list = self.list_view(account, now);
        let Some(contact) = self.known.contacts.get(account) else {
            return ContactView {
                account: Uid(*account),
                state: if *account == self.known.account && self.device.fraud {
                    ContactState::Fraud
                } else if list.is_some() {
                    ContactState::Known
                } else {
                    ContactState::None
                },
                list,
                identity_changed_at: None,
                first_seen: None,
                compared: None,
            };
        };
        let record = &contact.record;
        ContactView {
            account: Uid(*account),
            state: if record.fraud {
                ContactState::Fraud
            } else if now.saturating_sub(record.first_seen) < DAY {
                ContactState::FirstSeen
            } else {
                ContactState::Known
            },
            list,
            identity_changed_at: record.identity_changed_at,
            first_seen: Some(record.first_seen),
            compared: record.compared.map(|c| ComparedView {
                at: c.at,
                still_true: !record.fraud
                    && c.identity.0 == contact.list.identity
                    && self
                        .known
                        .own
                        .as_ref()
                        .is_some_and(|l| l.identity == c.own.0),
            }),
        }
    }

    fn entry(&self, action: Action, device: Id, class: Class, key: &[u8], now: u64) -> Entry {
        let list = self.known.own.as_ref().filter(|_| action != Action::First);
        let by = if action == Action::First {
            device
        } else {
            self.device.device.0
        };
        Entry {
            account: self.known.account,
            identity: list.map(|l| l.identity),
            number: list.map_or(1, |l| l.number() + 1),
            previous: list.map(|l| l.hash()),
            action,
            device,
            class,
            key: key.to_vec(),
            by,
            // The time never goes back, whatever this device's clock says.
            time: list.map_or(now, |l| now.max(l.entries[l.entries.len() - 1].0.time)),
            request: None,
            contract: CONTRACT_VERSION,
            gone: None,
        }
    }

    /// Reads an entry this device made as everybody else will, before it goes out.
    pub(crate) fn signed(&self, bytes: Vec<u8>) -> Result<SignedEntry> {
        let (entry, first) = lists::claims(&bytes)?;
        let list = if first {
            List::begin(&self.crypto, self.known.account, &bytes)?
        } else {
            let mut list = self.own()?.clone();
            list.next(&self.crypto, &bytes)?;
            list
        };
        Ok(SignedEntry {
            view: entry_view(&entry, &list.hash()),
            entry: bytes,
        })
    }

    pub(crate) fn sign_own(
        &self,
        action: Action,
        device: Id,
        class: Class,
        key: &[u8],
        comer: Option<(&[u8], Option<Id>)>,
        now: u64,
    ) -> Result<SignedEntry> {
        let mut entry = self.entry(action, device, class, key, now);
        entry.request = comer.and_then(|(_, request)| request);
        let signature = comer.map(|(signature, _)| signature);
        self.signed(entry.put(&self.crypto, &self.device.keys.pair()?, signature)?)
    }

    pub fn list_first(&mut self, now: u64) -> Result<SignedEntry> {
        if self.known.own.is_some() {
            return Err(Error::ListInvalid);
        }
        let keys = self.device.keys.pair()?;
        let entry = self.entry(
            Action::First,
            self.device.device.0,
            self.class,
            keys.public(),
            now,
        );
        self.signed(entry.sign(&self.crypto, &keys, None)?)
    }

    /// A new identity under fresh keys. It counts when `list_accepted` is called with the entry.
    pub fn list_reset(&mut self, now: u64) -> Result<SignedEntry> {
        let (id, keys) = (self.crypto.id()?, self.crypto.new_keys()?);
        let entry = self.entry(Action::First, id, self.class, keys.public(), now);
        let signed = self.signed(entry.sign(&self.crypto, &keys, None)?)?;
        self.device.next = Some((Uid(id), Keys::of(&keys)?));
        self.save_device()?;
        Ok(signed)
    }

    pub fn list_remove(&mut self, device: Id, now: u64) -> Result<SignedEntry> {
        self.must_be_active()?;
        let list = self.own()?;
        let place = |id: &Id| list.devices.iter().position(|d| &d.device == id);
        let own = place(&self.device.device.0).ok_or(Error::DeviceNotActive)?;
        let other = place(&device).ok_or(Error::ListInvalid)?;
        if other < own && is_new(&list.devices[own], now) {
            return Err(Error::ChangeRefused);
        }
        let Listed { class, key, .. } = list.devices[other].clone();
        self.sign_own(Action::Remove, device, class, &key, None, now)
    }

    /// Fresh keys for this device, signed by the old ones. Allowed for one whose place is lost.
    pub fn list_replace(&mut self, now: u64) -> Result<SignedEntry> {
        if !matches!(
            self.device.state,
            DeviceState::Active | DeviceState::StateOld
        ) {
            return Err(Error::DeviceNotActive);
        }
        let (id, keys) = (self.crypto.id()?, self.crypto.new_keys()?);
        let comer = lists::sign_comer(
            &self.crypto,
            &keys,
            self.known.account,
            id,
            self.class,
            None,
        )?;
        let signed = self.sign_own(
            Action::Replace,
            id,
            self.class,
            keys.public(),
            Some((&comer, None)),
            now,
        )?;
        self.device.next = Some((Uid(id), Keys::of(&keys)?));
        self.save_device()?;
        Ok(signed)
    }

    pub fn list_accepted(&mut self, entry: &[u8], now: u64) -> Result<ListView> {
        // Said twice, as after an answer that was lost.
        if self.device.next.is_none() && self.device.entries.last().is_some_and(|e| e.0 == entry) {
            return self.own_list(now).ok_or(Error::Internal);
        }
        let (claim, first) = lists::claims(entry)?;
        let hash = lists::hash_of(&self.crypto, entry)?;
        let own = self.known.own.as_ref();
        let known = own.filter(|own| own.entries.iter().any(|(_, known)| *known == hash));
        let is_known = known.is_some();
        let next = self.device.next.as_ref();
        let fresh = next.is_some_and(|(id, _)| id.0 == claim.device);
        if fresh && next.is_none_or(|(_, keys)| keys.public() != claim.key) {
            return Err(Error::ListInvalid);
        }
        // It stood on the list already, as when the list was learned before the answer came.
        if is_known && !fresh {
            return self.own_list(now).ok_or(Error::Internal);
        }
        // Another identity comes with new keys alone, once there is one.
        if first && !fresh && (own.is_some() || claim.device != self.device.device.0) {
            return Err(Error::ListInvalid);
        }
        let list = match known {
            Some(own) => own.clone(),
            None if first => List::begin(&self.crypto, self.known.account, entry)?,
            None => {
                let mut list = self.own()?.clone();
                list.next(&self.crypto, entry)?;
                list
            }
        };
        if fresh {
            // Under new keys nothing of the old ones is left: no chat and no package.
            let (id, keys) = self.device.next.take().ok_or(Error::Internal)?;
            self.device.device = id;
            self.device.keys = keys;
            self.forget_keys()?;
            self.device.state = if first {
                DeviceState::Active
            } else {
                DeviceState::Waiting
            };
        } else if first {
            self.device.state = DeviceState::Active;
        }
        if first {
            let before = self.known.own.as_ref().map(|own| Hex(own.identity));
            self.device
                .former
                .extend(before.filter(|b| b.0 != list.identity));
            self.device.entries.clear();
            self.device.own_seen = None;
            self.device.fraud = false;
        }
        if !is_known || first {
            self.device.entries.push(Raw(entry.to_vec()));
        }
        self.set_own(list)?;
        self.save_device()?;
        self.own_list(now).ok_or(Error::Internal)
    }

    /// The own list has moved. What went by the one before goes with it.
    pub(crate) fn set_own(&mut self, list: List) -> Result<()> {
        let stands = list
            .device(&self.device.device.0)
            .is_some_and(|d| d.key == self.device.keys.public() && d.class == self.class);
        if !stands && !matches!(self.device.state, DeviceState::New | DeviceState::Linking) {
            self.device.state = DeviceState::Removed;
        }
        if self.device.state != DeviceState::Linking {
            self.device.link = None;
        }
        self.requests
            .retain(|_, (offer, _)| list.device(&offer.name.device).is_none());
        let before = self.known.own.replace(list);
        self.recovery_follow(before.as_ref())
    }

    /// Codes that nobody can use any more. The secret of a code this device shows goes with the record.
    pub(crate) fn forget_codes(&mut self, now: u64) {
        self.requests
            .retain(|_, (offer, _)| offer.expires_at >= now);
    }

    /// The caller deletes every record of the chats: their keys belong to a device that is gone.
    fn forget_keys(&mut self) -> Result<()> {
        self.chats.clear();
        self.packages = OpenMlsRustCrypto::default();
        self.save_packages()
    }

    fn log(&self) -> Result<&Log> {
        self.log.as_ref().ok_or(Error::LogProofInvalid)
    }

    /// A state a proof may stand on: signed, no older than the newest one known, and made lately. An
    /// older one is no lie. It says nothing about now, so the server is asked again.
    fn fresh(&self, given: &SignedState, now: u64) -> Result<&Log> {
        let log = self.log()?;
        log.signed(&self.crypto, given)?;
        self.not_split(&given.state)?;
        let newest = self
            .log_newest()
            .map_or(0, |s| s.epoch)
            .max(log.first().epoch);
        if given.state.epoch < newest || now.saturating_sub(given.time) > LOG_STATE_FRESH {
            return Err(Error::ListOlder);
        }
        Ok(log)
    }

    /// The newest value of a name, out of either kind of proof. None when the name was given up.
    fn newest_value(&self, name: &LogName, proof: &LogProof, now: u64) -> Result<Option<LogValue>> {
        let proofs = self.fresh(&proof.signed, now)?.proofs();
        let state = &proof.signed.state;
        match proof.kind {
            ProofType::Lookup => Ok(proofs.lookup(state, name, &proof.bytes.0)?.value),
            ProofType::History => {
                let history = proofs.history(state, name, &proof.bytes.0, None)?;
                Ok(history.entries.first().ok_or(Error::LogProofInvalid)?.value)
            }
        }
    }

    pub fn learn(&mut self, input: LearnInput) -> Result<Learned> {
        let LearnInput {
            account,
            entries,
            proof,
            handle,
            now,
        } = input;
        let account = account.0;
        let mut states = Vec::new();
        if let Some(HandleProof { handle, proof }) = &handle {
            let value = self.newest_value(
                &LogName::Handle {
                    handle: handle.clone(),
                },
                proof,
                now,
            )?;
            if value
                != Some(LogValue::Handle {
                    account: Uid(account),
                })
            {
                return Err(Error::LogProofInvalid);
            }
            states.push(proof.signed.state);
        }
        let named = match &proof {
            None => None,
            Some(proof) => {
                states.push(proof.signed.state);
                match self.newest_value(
                    &LogName::Account {
                        account: Uid(account),
                    },
                    proof,
                    now,
                )? {
                    Some(LogValue::Account {
                        identity,
                        number,
                        list_hash,
                    }) => Some((identity.0, number, list_hash.0)),
                    // Of another name, or of an account that is gone.
                    _ => return Err(Error::LogProofInvalid),
                }
            }
        };
        // Before a single signature is looked at.
        let is_long = |e: &Raw| Ok(lists::claims(&e.0)?.0.number as usize > LIST_ENTRIES);
        let is_long = entries.iter().map(is_long).collect::<Result<Vec<_>>>()?;
        if entries.len() > LIST_ENTRIES || is_long.contains(&true) {
            return Err(Error::ListFull);
        }
        let is_named = |identity: &Hash| match &named {
            Some((named, _, _)) => named == identity,
            None => self.log.is_none(),
        };
        let told = self.told(&account, &entries, is_named, now)?;
        let list = &told.book.list;
        if let (Some((identity, number, hash)), false) = (named, told.book.fraud) {
            if identity != list.identity {
                return Err(Error::ListInvalid);
            }
            if number > list.number() {
                return Err(Error::ListOlder);
            }
            if number == 0 || list.entries[number as usize - 1].1 != hash {
                return Err(Error::ListFraud);
            }
        }
        // Everything holds: from here on nothing is refused.
        for state in states {
            self.learn_state(state)?;
            self.device.learned_at = Some(now);
        }
        if account == self.known.account {
            return self.learn_own(told, now);
        }
        let Told {
            book,
            former,
            left,
            news,
            changed,
        } = told;
        let old = self.known.contacts.remove(&account).map(|c| c.record);
        let record = ContactRecord {
            entries: book.kept,
            first_seen: old
                .as_ref()
                .filter(|_| !changed)
                .map_or(now, |o| o.first_seen),
            identity_changed_at: if changed {
                Some(now)
            } else {
                old.as_ref().and_then(|o| o.identity_changed_at)
            },
            compared: old.as_ref().and_then(|o| o.compared),
            fraud: book.fraud,
            former: former
                .iter()
                .map(|before| FormerRecord {
                    entries: before.kept.clone(),
                    fraud: before.fraud,
                })
                .collect(),
            left,
        };
        self.known.contacts.insert(
            account,
            Contact {
                record,
                list: book.list,
                former: former
                    .into_iter()
                    .map(|before| (before.list, before.fraud))
                    .collect(),
            },
        );
        self.save_contact(&account)?;
        self.save_device()?;
        Ok(Learned {
            contact: self.contact(&account, now),
            news,
        })
    }

    /// Reads an answer about somebody's lists, beside what is known of them. **Nothing known is given up
    /// for something that came in:** an identity that was left never comes back, whatever stands in front
    /// of it; a list gets longer and never shorter; two true entries under one number stay a proof. An
    /// answer that would undo any of that counts for nothing, but for the proof that may be in it.
    fn told(
        &self,
        account: &Id,
        entries: &[Raw],
        is_named: impl Fn(&Hash) -> bool,
        now: u64,
    ) -> Result<Told> {
        let (known, known_former, known_left) = self.books(account);
        let (mut book, mut former) = (known.clone(), known_former.clone());
        let mut news = Vec::new();
        let (mut changed, mut goes_back) = (false, false);
        let mut proof = None;
        for bytes in entries {
            let (claim, first) = lists::claims(&bytes.0)?;
            let hash = lists::hash_of(&self.crypto, &bytes.0)?;
            let identity = claim.identity.unwrap_or(hash);
            let is_current = book.as_ref().is_some_and(|b| b.list.identity == identity);
            if known_left.iter().any(|left| left.0 == identity) {
                goes_back = true;
                continue;
            }
            let of_it = former.iter().chain(&book);
            if let Some(of_it) = of_it.rev().find(|b| b.list.identity == identity) {
                match of_it.differs(&self.crypto, claim.number, hash, &bytes.0)? {
                    Some(true) => {
                        proof = Some(identity);
                        break;
                    }
                    Some(false) => {
                        // Said again: nothing new, unless another identity was named in between.
                        goes_back |= changed && !is_current;
                        continue;
                    }
                    None if !is_current => {
                        goes_back = true;
                        continue;
                    }
                    None => {}
                }
            }
            if let (Some(book), true) = (&mut book, is_current) {
                book.list.next(&self.crypto, &bytes.0)?;
                lists::not_ahead(claim.time, now)?;
                book.kept.push(bytes.clone());
            } else {
                // The first keys of a person, or another identity. Only the log makes them count.
                // Before there is a log, the server's word has to do: comparing finds a false one.
                if !first {
                    return Err(Error::ListInvalid);
                }
                if !is_named(&identity) {
                    return Err(Error::LogProofInvalid);
                }
                let begun = Book {
                    list: List::begin(&self.crypto, *account, &bytes.0)?,
                    kept: vec![bytes.clone()],
                    fraud: false,
                };
                lists::not_ahead(claim.time, now)?;
                if let Some(before) = book.replace(begun) {
                    former.push(before);
                    changed = true;
                }
                news.clear();
            }
            news.push(entry_view(&claim, &hash));
        }
        if let Some(identity) = proof {
            let is_it = |b: &Book| b.list.identity == identity;
            if !book.as_ref().is_some_and(is_it) {
                // Of an identity that this answer went away from: the proof is all that is kept of it.
                (book, former) = (known, known_former);
                news.clear();
                changed = false;
            }
            let mut of_it = book.iter_mut().chain(&mut former);
            let of_it = of_it.find(|b| is_it(b)).ok_or(Error::ListInvalid)?;
            of_it.fraud = true;
        } else if goes_back {
            return Err(Error::ListOlder);
        }
        let mut left = known_left;
        let by_name = former.len().saturating_sub(FORMER_LISTS);
        left.extend(former.drain(..by_name).map(|b| Hex(b.list.identity)));
        if left.len() + former.len() >= IDENTITIES {
            return Err(Error::ListFull);
        }
        Ok(Told {
            book: book.ok_or(Error::ListInvalid)?,
            former,
            left,
            news,
            changed,
        })
    }

    /// The list of an account, those before it, and the names of the ones before those.
    fn books(&self, account: &Id) -> (Option<Book>, Vec<Book>, Vec<Hex<48>>) {
        if *account == self.known.account {
            let own = self.known.own.clone().map(|list| Book {
                list,
                kept: self.device.entries.clone(),
                fraud: self.device.fraud,
            });
            return (own, Vec::new(), self.device.former.clone());
        }
        let Some(contact) = self.known.contacts.get(account) else {
            return (None, Vec::new(), Vec::new());
        };
        let record = &contact.record;
        let book = Book {
            list: contact.list.clone(),
            kept: record.entries.clone(),
            fraud: record.fraud,
        };
        let former = contact.former.iter().zip(&record.former);
        let former = former.map(|((list, fraud), before)| Book {
            list: list.clone(),
            kept: before.entries.clone(),
            fraud: *fraud,
        });
        (Some(book), former.collect(), record.left.clone())
    }

    fn learn_own(&mut self, told: Told, now: u64) -> Result<Learned> {
        if self.known.own.is_none() {
            // A device that is not on the list learns it by linking alone.
            return Err(Error::DeviceNotActive);
        }
        self.device.entries = told.book.kept;
        self.device.fraud = told.book.fraud;
        self.device.former = told.left;
        let before = told.former.iter().map(|b| Hex(b.list.identity));
        self.device.former.extend(before);
        self.set_own(told.book.list)?;
        if told.changed {
            self.device.state = DeviceState::Replaced;
        }
        self.save_device()?;
        Ok(Learned {
            contact: self.contact(&self.known.account.clone(), now),
            news: told.news,
        })
    }

    // ----------------------------------------------------------------------------------- the log

    /// Two roots of one epoch are two logs. Neither is taken back, so that both are found again. Only
    /// what the log signed counts here: a state that somebody named could be false.
    fn not_split(&self, state: &LogState) -> Result<()> {
        let mut known = self.device.states.iter();
        if known.any(|known| known.epoch == state.epoch && known.root != state.root) {
            return Err(Error::LogSplit);
        }
        Ok(())
    }

    /// A state the log signed. Who named another root of the epoch stays noted until `log_settle` tells.
    fn learn_state(&mut self, state: LogState) -> Result<()> {
        self.not_split(&state)?;
        self.device.unsettled.retain(|named| named.state != state);
        if !self.device.states.contains(&state) {
            self.device.states.push(state);
            self.device.states.sort_by_key(|s| s.epoch);
            if self.device.states.len() > LOG_STATES {
                self.device.states.remove(0);
            }
        }
        Ok(())
    }

    /// A state that somebody named in a text. Whether it is true is not known yet.
    pub(crate) fn hear_state(&mut self, mut named: NamedState) -> Result<()> {
        self.not_split(&named.state)?;
        if self.device.states.contains(&named.state) {
            return Ok(());
        }
        let unsettled = &mut self.device.unsettled;
        let before = unsettled
            .iter()
            .position(|before| (before.chat, before.account) == (named.chat, named.account));
        if let Some(at) = before {
            named.since = unsettled.remove(at).since;
        }
        if unsettled.len() >= NAMED_STATES {
            unsettled.remove(0);
        }
        unsettled.push(named);
        Ok(())
    }

    pub fn log_lookup(
        &mut self,
        name: &LogName,
        proof: &LogProof,
        now: u64,
    ) -> Result<Option<LogValue>> {
        let value = self.newest_value(name, proof, now)?;
        self.learn_state(proof.signed.state)?;
        self.save_device()?;
        Ok(value)
    }

    /// The daily look at the own name. An entry of a list this device has not learned yet is
    /// `list_older`: the own list is learned first, and then the same proof is checked again.
    pub fn log_own(
        &mut self,
        name: &LogName,
        proof: &LogProof,
        now: u64,
    ) -> Result<(OwnLog, Vec<LogEntry>)> {
        let is_foreign_name =
            matches!(name, LogName::Account { account } if account.0 != self.known.account);
        if proof.kind != ProofType::History || is_foreign_name {
            return Err(Error::LogProofInvalid);
        }
        let seen = self.log_checked(name);
        let state = proof.signed.state;
        let log = self.fresh(&proof.signed, now)?;
        let history = log.proofs().history(&state, name, &proof.bytes.0, seen)?;
        let result = self.judge_own(name, &history, seen, proof.signed.time)?;
        self.learn_state(state)?;
        // Until the log has an entry of this device's own identity, everything in it is old.
        let is_begun = seen.is_some()
            || history
                .entries
                .iter()
                .any(|entry| matches!(self.whose(name, entry), Ok(Whose::Own)));
        if is_begun {
            match name {
                LogName::Account { .. } => self.device.own_seen = Some(history.newest),
                LogName::Handle { handle } => {
                    let handle = handle.to_ascii_lowercase();
                    self.device.handle_seen = Some((handle, history.newest));
                }
            }
        }
        self.device.learned_at = Some(now);
        self.save_device()?;
        Ok((result, history.entries))
    }

    fn whose(&self, name: &LogName, entry: &LogEntry) -> Result<Whose> {
        let own = self.own()?;
        Ok(match entry.value {
            None if matches!(name, LogName::Handle { .. }) => Whose::Nobodys,
            None => Whose::Former,
            Some(LogValue::Handle { account }) if account.0 == own.account => Whose::Own,
            Some(LogValue::Handle { .. }) => Whose::Former,
            Some(LogValue::Account { identity, .. }) if identity.0 != own.identity => Whose::Former,
            Some(LogValue::Account {
                number, list_hash, ..
            }) => {
                if number > own.number() {
                    return Err(Error::ListOlder);
                }
                let at = (number as usize).checked_sub(1);
                match at.and_then(|at| own.entries.get(at)) {
                    Some((_, hash)) if *hash == list_hash.0 => Whose::Own,
                    _ => Whose::False,
                }
            }
        })
    }

    fn judge_own(
        &self,
        name: &LogName,
        history: &History,
        seen: Option<u64>,
        time: u64,
    ) -> Result<OwnLog> {
        // Those that came since, and always the newest.
        let since = seen.map_or(usize::MAX, |seen| {
            usize::try_from(history.newest.saturating_sub(seen)).unwrap_or(usize::MAX)
        });
        let count = history.entries.len().min(since.max(1));
        let whose: Vec<Whose> = history.entries[..count]
            .iter()
            .map(|entry| self.whose(name, entry))
            .collect::<Result<_>>()?;
        let newest = *whose.first().ok_or(Error::LogProofInvalid)?;
        // What stands before the first own entry is of whoever had the name before, or of the identity
        // that this one took the place of. After it nobody but this identity may write there.
        let own_from = if seen.is_some() {
            count
        } else {
            whose
                .iter()
                .rposition(|one| *one == Whose::Own)
                .map_or(0, |at| at + 1)
        };
        let is_account = matches!(name, LogName::Account { .. });
        if whose.contains(&Whose::False)
            || whose[..own_from].contains(&Whose::Former)
            || (!is_account && newest == Whose::Former)
        {
            return Ok(OwnLog::ForeignEntry);
        }
        let own = self.own()?;
        let is_there = if is_account {
            let entry = own.entries.last().ok_or(Error::Internal)?;
            let hash = Hex(own.hash());
            // By the time of the state and not by this device's clock: a log that stands still says
            // nothing about the list.
            matches!(history.entries[0].value, Some(LogValue::Account { list_hash, .. }) if list_hash == hash)
                || time.saturating_sub(entry.0.time) < OWN_ENTRY_IN_LOG
        } else {
            newest == Whose::Own || seen.is_none()
        };
        Ok(if is_there {
            OwnLog::Fine
        } else {
            OwnLog::NotThereYet
        })
    }

    /// The number of the newest entry that was checked, for the next question. None for a handle
    /// this device has not asked for before.
    pub fn log_checked(&self, name: &LogName) -> Option<u64> {
        match name {
            LogName::Account { account } if account.0 == self.known.account => self.device.own_seen,
            LogName::Account { .. } => None,
            LogName::Handle { handle } => {
                let (known, number) = self.device.handle_seen.as_ref()?;
                known.eq_ignore_ascii_case(handle).then_some(*number)
            }
        }
    }

    pub fn log_unsettled(&self) -> &[NamedState] {
        &self.device.unsettled
    }
    /// The log's own word on an epoch that a text named. It may be of long ago. Gives those who named
    /// another root, once.
    pub fn log_settle(&mut self, given: &SignedState) -> Result<Vec<NamedState>> {
        self.log()?.signed(&self.crypto, given)?;
        self.learn_state(given.state)?;
        let unsettled = std::mem::take(&mut self.device.unsettled);
        let (split, others) = unsettled
            .into_iter()
            .partition(|named| named.state.epoch == given.state.epoch);
        self.device.unsettled = others;
        self.save_device()?;
        Ok(split)
    }
    pub fn log_newest(&self) -> Option<LogState> {
        self.device.states.last().copied()
    }

    // ---------------------------------------------------------------------------- packages

    pub(crate) fn capabilities() -> Capabilities {
        Capabilities::new(
            None,
            Some(&[SUITE]),
            Some(&[ExtensionType::Unknown(EXTENSION), ExtensionType::LastResort]),
            Some(&[ProposalType::Custom(ROSTER_CHANGE)]),
            Some(&[CredentialType::Basic]),
        )
    }

    pub(crate) fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: self.name().credential(),
            signature_key: self.device.keys.public().into(),
        }
    }

    pub(crate) fn package(&mut self, last_resort: bool, now: u64) -> Result<Vec<u8>> {
        let keys = self.device.keys.pair()?;
        let mut builder = KeyPackage::builder()
            .leaf_node_capabilities(Self::capabilities())
            // An hour back, for a clock that is a little ahead.
            .key_package_lifetime(Lifetime::init(
                now.saturating_sub(3_600),
                now + PACKAGE_LASTS,
            ));
        if last_resort {
            builder = builder.mark_as_last_resort();
        }
        let bundle = builder
            .build(
                SUITE,
                &self.packages,
                &keys.signer(self.packages.crypto()),
                self.credential(),
            )
            .map_err(|_| Error::Internal)?;
        MlsMessageOut::from(bundle.key_package().clone())
            .tls_serialize_detached()
            .map_err(|_| Error::Internal)
    }

    pub fn packages(
        &mut self,
        count: usize,
        last_resort: bool,
        now: u64,
    ) -> Result<Vec<(Vec<u8>, bool, u64)>> {
        if count > PACKAGES_AT_ONCE {
            return Err(Error::Malformed);
        }
        if !matches!(
            self.device.state,
            DeviceState::Active | DeviceState::Waiting
        ) {
            return Err(Error::DeviceNotActive);
        }
        let mut out = Vec::new();
        for at in 0..count + usize::from(last_resort) {
            out.push((
                self.package(at == count, now)?,
                at == count,
                now + PACKAGE_LASTS,
            ));
        }
        self.save_packages()?;
        Ok(out)
    }

    /// For a device that still has its keys and signs in again.
    pub fn prove(&self, value: &[u8], account: Id, session: Id) -> Result<Vec<u8>> {
        if account != self.known.account || self.known.own.is_none() {
            return Err(Error::NotAMember);
        }
        let value = value.try_into().map_err(|_| Error::Malformed)?;
        let proof = DeviceProof {
            value,
            name: self.name(),
            session,
        };
        proof.sign(&self.crypto, &self.device.keys.pair()?)
    }

    /// Who a package is of, when that device is on its person's list with that key.
    pub(crate) fn known_package(&self, bytes: &[u8]) -> Result<(KeyPackage, Name)> {
        let (package, name) = read_package(&self.crypto, bytes)?;
        let list = self.known.list(&name.account).ok_or(Error::ListOlder)?;
        let listed = list.device(&name.device).ok_or(Error::ChangeRefused)?;
        let key = package.leaf_node().signature_key().as_slice();
        if listed.key != key || listed.class == Class::Recovery {
            return Err(Error::ChangeRefused);
        }
        Ok((package, name))
    }

    // ---------------------------------------------------------------------------- client's records

    pub fn seal_records(&self, records: Vec<Record>) -> Result<Vec<Record>> {
        records
            .into_iter()
            .map(|Record { key, value }| {
                app_name(&key)?;
                let sealed = self.sealer.seal(&self.crypto, &key, &value.0)?;
                Ok(Record {
                    key,
                    value: Raw(sealed),
                })
            })
            .collect()
    }

    pub fn open_records(&self, records: Vec<Record>) -> Result<Vec<Record>> {
        records
            .into_iter()
            .map(|Record { key, value }| {
                app_name(&key)?;
                let plain = self.sealer.open(&self.crypto, &key, &value.0)?;
                Ok(Record {
                    key,
                    value: Raw(plain.to_vec()),
                })
            })
            .collect()
    }
}

fn app_name(key: &str) -> Result<()> {
    if key.starts_with("app/") {
        Ok(())
    } else {
        Err(Error::Malformed)
    }
}

fn is_new(device: &Listed, now: u64) -> bool {
    device.by != device.device && now.saturating_sub(device.since) < NEW_DEVICE_NOTICE
}
