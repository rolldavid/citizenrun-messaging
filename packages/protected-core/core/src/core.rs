//! One device of one account: its keys, its lists and what it knows of other people.

use std::collections::{BTreeMap, HashMap};

use openmls::prelude::tls_codec::Serialize as _;
use openmls::prelude::*;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};

use crate::binding::{Lists, EXTENSION, ROSTER_CHANGE};
use crate::books::{Book, Shelf, Told};
use crate::chats::Chat;
use crate::copy::Seed;
use crate::crypto::{Crypto, Key};
use crate::error::{Error, Result};
pub use crate::in_log::{InLog, InLogView, LogSays, Named};
use crate::json::{json_of, Hex, Raw, Uid};
use crate::limits::*;
use crate::lists::{self, Action, Class, Comer, Entry, List, Listed};
use crate::log::{History, Log, LogEntry, LogName, LogProof, LogValue, ProofType, SignedState};
use crate::names::{read_package, Name, SUITE};
use crate::proof::DeviceProof;
use crate::recovery::{EntryWithCopy, Opened, RecoveryRecord, Touch};
use crate::state::*;
use crate::text::{LogState, LogWord};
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
    /// Whose place was taken.
    pub gone: Option<Uid>,
    /// The recovery key whose passkey was touched for it, beside the device that signed.
    pub touched_by: Option<Uid>,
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
    /// Of the own account with `fraud`: an entry this device signed and gave up is one of the two.
    pub is_own_second: bool,
    /// Of somebody whose list is known, when this device has the keys of a log.
    pub log: Option<InLogView>,
}

pub struct SignedEntry {
    pub entry: Vec<u8>,
    pub view: EntryView,
}
pub struct Learned {
    pub contact: ContactView,
    pub news: Vec<EntryView>,
    /// There was a proof of the list that holds now, whatever it says.
    pub is_proved: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandleProof {
    pub handle: String,
    /// None: it is to be confirmed, and the server gave nothing for it.
    pub proof: Option<LogProof>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecallNote {
    pub account: Uid,
    pub identity: Hex<48>,
    pub list_number: u32,
    pub list_hash: Hex<48>,
    pub first_seen: u64,
    pub compared_at: Option<u64>,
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

/// What a proof says of a name.
pub(crate) enum Said {
    Nothing,
    Value(Option<LogValue>),
    /// It stands on a state of which the log signed another one.
    Split,
}
impl Said {
    pub(crate) fn of_list(&self, list: &List, log: &mut InLog, now: u64) {
        let value = match self {
            Self::Nothing => return,
            Self::Split => return log.is_split(),
            Self::Value(value) => value,
        };
        match value {
            Some(LogValue::Account {
                identity,
                number,
                list_hash,
            }) if identity.0 == list.identity => {
                let at = (*number as usize).checked_sub(1);
                let entry = at.and_then(|at| list.entries.get(at));
                if entry.is_none_or(|(_, hash)| *hash != list_hash.0) {
                    log.is_other();
                } else if *number == list.number() {
                    log.agree(&list.identity, *number, now);
                } else {
                    log.is_late(&list.identity, now);
                }
            }
            _ => log.is_unnamed(&list.identity, now),
        }
    }
    /// `of`: the hash of the handle, in lower case.
    fn of_handle(&self, of: &Hash, account: Id, log: &mut InLog, now: u64) {
        match self {
            Self::Nothing => log.want_handle(of, now),
            Self::Split => log.is_split(),
            Self::Value(value) => {
                let theirs = Some(LogValue::Handle {
                    account: Uid(account),
                });
                log.answer_handle(of, *value == theirs, now);
            }
        }
    }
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

pub struct Contact {
    pub record: ContactRecord,
    pub list: List,
    /// As `former` of the record: the list, and whether two were shown.
    pub former: Vec<(List, bool)>,
}

impl Contact {
    fn open(
        crypto: &Crypto,
        sealer: &Sealer,
        key: &str,
        id: &str,
        value: &[u8],
    ) -> Result<(Id, Self)> {
        let id = crate::wire::id_from(id)?;
        let record: ContactRecord = sealer.open_json(crypto, key, value)?;
        let list = List::kept(crypto, id, &record.entries)?;
        let former = record.former.iter();
        let former = former.map(|one| Ok((List::kept(crypto, id, &one.entries)?, one.fraud)));
        let former = former.collect::<Result<_>>()?;
        Ok((
            id,
            Self {
                record,
                list,
                former,
            },
        ))
    }
}

/// The lists a device goes by: its own and those of its contacts.
pub struct Known {
    pub account: Id,
    pub own: Option<List>,
    pub contacts: HashMap<Id, Contact>,
    /// People this device was told of and has not met.
    pub recalled: HashMap<Id, Recalled>,
}
impl Known {
    /// Whether one state of a person's list came before another: a former identity, or a smaller number.
    pub fn is_older(&self, account: &Id, one: (Hash, u32), other: (Hash, u32)) -> bool {
        if one.0 == other.0 {
            return one.1 < other.1;
        }
        let place = |identity: &Hash| {
            let contact = self.contacts.get(account)?;
            let past = contact.record.past.iter().map(|past| &past.identity.0);
            let former = contact.former.iter().map(|(list, _)| &list.identity);
            past.chain(former)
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
    pub(crate) is_new_log: bool,
    pub(crate) log: Option<Log>,
    pub(crate) writes: BTreeMap<String, Option<Vec<u8>>>,
    pub(crate) requests: crate::link::Requests,
    pub(crate) files: crate::files::Files,
    pub(crate) recovery: RecoveryRecord,
    /// What a passkey gave, and a former copy it opened. Neither is ever stored.
    pub(crate) held: Vec<crate::recovery::Held>,
    pub(crate) former: Option<crate::recovery::Former>,
    fresh: bool,
    /// Records of contacts that could not be read: they go with the next beginning.
    lost: Vec<String>,
}

fn recalled_key(account: &Id) -> String {
    format!("recalled/{}", crate::wire::id_text(account))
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
        touched_by: entry.touch.map(Uid),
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
        let mut recalled = HashMap::new();
        let mut packages_saved = Saved::default();
        let mut recovery = RecoveryRecord::default();
        let mut lost = Vec::new();
        for Record { key, value } in &records {
            let value = &value.0;
            if key == "device" {
                device = Some(sealer.open_json(&crypto, key, value)?);
            } else if key == "recovery" {
                // What it says of the copy can be asked for again.
                match sealer.open_json::<RecoveryRecord>(&crypto, key, value) {
                    Ok(record) if !record.is_empty() => {
                        recovery = record;
                        recovery.starts_again();
                    }
                    // An empty one that was stored before goes with the next `begin`, as a damaged one does.
                    _ => lost.push(key.clone()),
                }
            } else if key.starts_with("package/") {
                packages_saved.read(&crypto, &sealer, key, value)?;
            } else if let Some(id) = key.strip_prefix("contact/") {
                match Contact::open(&crypto, &sealer, key, id, value) {
                    Ok((id, contact)) => drop(contacts.insert(id, contact)),
                    // One person less, and not the whole device: this one is learned anew.
                    Err(_) => lost.push(key.clone()),
                }
            } else if let Some(id) = key.strip_prefix("recalled/") {
                match sealer.open_json(&crypto, key, value) {
                    Ok(one) => drop(recalled.insert(crate::wire::id_from(id)?, one)),
                    Err(_) => lost.push(key.clone()),
                }
            } else {
                return Err(Error::StateDamaged);
            }
        }
        // Records without the device they belong to are not a new device: something is missing.
        if device.is_none() && !records.is_empty() {
            return Err(Error::StateDamaged);
        }
        let fresh = device.as_ref().is_none_or(|device| device.copy.is_none());
        let mut device = match device {
            Some(device) => device,
            None => DeviceRecord {
                device: Uid(crypto.id()?),
                state: DeviceState::New,
                keys: Keys::of(&crypto.new_keys()?)?,
                next: None,
                copy: None,
                next_copy: None,
                expects: None,
                entries: Vec::new(),
                states: Vec::new(),
                states_of: None,
                unsettled: Vec::new(),
                own_seen: None,
                handle_seen: None,
                learned_at: None,
                link: None,
                past: Vec::new(),
                turns: 0,
                identity: None,
                was: None,
                changed_at: None,
                lost: Vec::new(),
                fraud: false,
                signed: None,
                released: Vec::new(),
                is_own_second: false,
            },
        };
        if device.copy.is_none() {
            device.copy = Some(Seed::new(&crypto)?);
        }
        let is_new_log = match (&log, device.states_of) {
            (Some(log), known) => known.is_none_or(|known| known.0 != *log.name()),
            (None, _) => false,
        };
        if let Some(log) = log.as_ref().filter(|_| is_new_log) {
            device.states_of = Some(Hex(*log.name()));
            device.states.clear();
            device.unsettled.clear();
            device.own_seen = None;
            device.handle_seen = None;
            device.learned_at = None;
            for contact in contacts.values_mut() {
                contact.record.log = InLog::default();
            }
        }
        let lost_ids = lost.iter().filter_map(|key| key.split_once('/'));
        let lost_ids = lost_ids.map(|(_, id)| id);
        let lost_ids = lost_ids.filter_map(|id| crate::wire::id_from(id).ok());
        device.lost.extend(lost_ids.map(Uid));
        let own = if device.entries.is_empty() {
            None
        } else {
            Some(List::kept(&crypto, account, &device.entries).map_err(|_| Error::StateDamaged)?)
        };
        let packages = OpenMlsRustCrypto::default();
        packages_saved.restore(&packages)?;
        let mut core = Self {
            crypto,
            sealer,
            class,
            device,
            known: Known {
                account,
                own,
                contacts,
                recalled,
            },
            chats: HashMap::new(),
            packages,
            packages_saved,
            log,
            writes: BTreeMap::new(),
            requests: Default::default(),
            files: Default::default(),
            recovery,
            held: Vec::new(),
            former: None,
            fresh,
            is_new_log,
            lost,
        };
        if let Some(own) = core.known.own.take() {
            core.find_identity(&own);
            core.judge_place(&own);
            core.known.own = Some(own);
        }
        Ok(core)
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
        if std::mem::take(&mut self.is_new_log) {
            let all: Vec<Id> = self.known.contacts.keys().copied().collect();
            for account in all {
                self.save_contact(&account)?;
            }
            self.save_device()?;
        }
        let is_over = |shown: &crate::link::Shown| shown.is_over(now);
        let is_over = self.device.link.as_ref().is_some_and(is_over);
        if is_over {
            self.device.link = None;
        }
        let lost = std::mem::take(&mut self.lost);
        if std::mem::take(&mut self.fresh) || is_over || !lost.is_empty() {
            self.save_device()?;
        }
        self.writes.extend(lost.into_iter().map(|key| (key, None)));
        Ok((self.device.state, self.own_list(now)))
    }

    pub(crate) fn must_be_active(&self) -> Result<()> {
        match self.device.state {
            DeviceState::Active => Ok(()),
            DeviceState::StateOld => Err(Error::StateOld),
            _ => Err(Error::DeviceNotActive),
        }
    }

    /// Nothing is built on an own list there are two of: a new device or a recovery key would stand on one
    /// of them alone.
    pub(crate) fn must_be_one_list(&self) -> Result<()> {
        if self.device.fraud {
            return Err(Error::OwnListFraud);
        }
        Ok(())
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

    /// The entries of the own list after a number, for a server that has lost them. Only what the list
    /// holds: nothing that waits to be taken or was given up, and nothing of a list there are two of.
    pub fn list_own_from(&self, after: u32) -> Vec<Raw> {
        if self.device.fraud {
            return Vec::new();
        }
        let known = self.device.entries.iter();
        known.skip(after as usize).cloned().collect()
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
                identity_changed_at: self
                    .device
                    .changed_at
                    .filter(|_| *account == self.known.account),
                first_seen: None,
                compared: None,
                is_own_second: *account == self.known.account && self.device.is_own_second,
                log: None,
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
                    && !c.is_over
                    && c.turns == self.device.turns
                    && c.identity.0 == contact.list.identity
                    && self
                        .known
                        .own
                        .as_ref()
                        .is_some_and(|l| l.identity == c.own.0),
            }),
            is_own_second: false,
            log: (self.log.is_some()).then(|| record.log.view(contact.list.number())),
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
            touch: None,
            expects: None,
            copy: None,
            signer_copy: None,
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

    /// The entry that was signed for the next number of the list, unless it was given up.
    pub(crate) fn entry_pending(&self, list: &List) -> Option<&SignedOnce> {
        let signed = self.device.signed.as_ref();
        signed.filter(|s| s.identity.0 == list.identity && s.number > list.number())
    }

    /// The last step of every call that signs one, stored with whatever else the call gives out.
    pub(crate) fn note_signed(&mut self, entry: &[u8]) -> Result<()> {
        let (claim, _) = lists::claims(entry)?;
        self.device.signed = Some(SignedOnce {
            identity: Hex(claim.identity.ok_or(Error::Internal)?),
            number: claim.number,
            hash: Hex(lists::hash_of(&self.crypto, entry)?),
            entry: Raw(entry.to_vec()),
        });
        self.save_device()
    }

    /// The entry never left the device, or the server has refused it for good. The next one gets the same
    /// number, so whoever holds this one can show two.
    pub fn list_release(&mut self, entry: &[u8]) -> Result<()> {
        let hash = Hex(lists::hash_of(&self.crypto, entry)?);
        let is_known = self.device.released.contains(&hash);
        if self.device.signed.as_ref().is_none_or(|s| s.hash != hash) {
            return if is_known {
                Ok(())
            } else {
                Err(Error::ListInvalid)
            };
        }
        // The same words may have been signed and given up before.
        self.device.signed = None;
        self.device.released.retain(|one| *one != hash);
        self.device.released.push(hash);
        let over = self.device.released.len().saturating_sub(RELEASED);
        self.device.released.drain(..over);
        self.save_device()
    }

    /// Signs the next entry of the own list. The caller ends with `note_signed`.
    pub(crate) fn sign_own(
        &self,
        action: Action,
        device: Id,
        class: Class,
        key: &[u8],
        comer: Option<Comer<'_>>,
        now: u64,
    ) -> Result<SignedEntry> {
        self.sign_with(action, device, class, key, comer, None, None, now)
    }
    /// The same, for one that comes in the place of another, or with the touch of a passkey.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn sign_with(
        &self,
        action: Action,
        device: Id,
        class: Class,
        key: &[u8],
        comer: Option<Comer<'_>>,
        gone: Option<Id>,
        touch: Option<&Opened>,
        now: u64,
    ) -> Result<SignedEntry> {
        if self.entry_pending(self.own()?).is_some() {
            return Err(Error::EntryPending);
        }
        let mut entry = self.entry(action, device, class, key, now);
        entry.request = comer.as_ref().and_then(|comer| comer.request);
        entry.expects = comer.as_ref().map(|comer| comer.expects);
        entry.copy = comer.as_ref().map(|comer| comer.copy.to_vec());
        entry.gone = gone;
        entry.touch = touch.map(|touch| touch.device);
        let own = self.own()?;
        let by = own.device(&self.device.device.0);
        if by.is_some_and(|by| own.wants_copy_of(by, action)) {
            entry.signer_copy = Some(self.device.copy_public(&self.crypto)?);
        }
        if by.is_some_and(|by| own.needs_touch(by, &entry)) {
            return Err(Error::PasskeyNeeded);
        }
        let signature = comer.map(|comer| comer.signature);
        let touch = touch.map(|touch| &touch.keys);
        let keys = self.device.keys.pair()?;
        self.signed(entry.put(&self.crypto, &keys, signature, touch)?)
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
        self.device.next_copy = Some(Seed::new(&self.crypto)?);
        self.save_device()?;
        Ok(signed)
    }

    pub fn list_remove(
        &mut self,
        device: Id,
        touch: Option<&Touch>,
        now: u64,
    ) -> Result<EntryWithCopy> {
        self.must_be_active()?;
        let touch = self.touch(touch, now)?;
        let of = self.own()?.device(&device).ok_or(Error::ListInvalid)?;
        let Listed { class, key, .. } = of.clone();
        let (action, touch) = (Action::Remove, touch.as_ref());
        let signed = self.sign_with(action, device, class, &key, None, None, touch, now)?;
        self.with_copy(signed)
    }

    /// Fresh keys for this device, signed by the old ones. Allowed for one whose place is lost.
    pub fn list_replace(&mut self, now: u64) -> Result<EntryWithCopy> {
        if !matches!(
            self.device.state,
            DeviceState::Active | DeviceState::StateOld
        ) {
            return Err(Error::DeviceNotActive);
        }
        let (id, keys) = (self.crypto.id()?, self.crypto.new_keys()?);
        let expects = self.own()?.identity;
        let seed = Seed::new(&self.crypto)?;
        let copy = seed.pair(&self.crypto)?.public;
        let signature = lists::sign_comer(
            &self.crypto,
            &keys,
            self.known.account,
            id,
            self.class,
            None,
            expects,
            &copy,
        )?;
        let comer = Comer {
            signature: &signature,
            request: None,
            expects,
            copy: &copy,
        };
        let signed = self.sign_own(
            Action::Replace,
            id,
            self.class,
            keys.public(),
            Some(comer),
            now,
        )?;
        self.device.next = Some((Uid(id), Keys::of(&keys)?));
        self.device.next_copy = Some(seed);
        self.with_copy(signed)
    }

    pub fn list_accepted(&mut self, entry: &[u8], now: u64) -> Result<ListView> {
        self.recovery_came_back(entry)?;
        // Said twice, as after an answer that was lost.
        if self.device.next.is_none() && self.device.entries.last().is_some_and(|e| e.0 == entry) {
            return self.own_list(now).ok_or(Error::Internal);
        }
        let (claim, first) = lists::claims(entry)?;
        let hash = lists::hash_of(&self.crypto, entry)?;
        let own = self.known.own.as_ref();
        let known = own.filter(|own| own.entries.iter().any(|(_, known)| *known == hash));
        let is_known = known.is_some();
        // On a foreign list nothing of this device is taken, even if its entry stands there.
        if !first && self.device.state == DeviceState::Replaced {
            return Err(Error::ListInvalid);
        }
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
            let seed = self.device.next_copy.take();
            self.device.copy = Some(seed.ok_or(Error::Internal)?);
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
            // Ended by this device itself, so it knows for certain that it is over.
            let before = self.shelf(&self.known.account).book;
            if let Some(before) = before.filter(|b| b.list.identity != list.identity) {
                self.device.past.push(before.past(true));
                self.device.turns += 1;
            }
            // While the server shows a foreign list, the one this device came onto is not that one.
            for past in &mut self.device.past {
                past.is_out |= Some(past.identity) == self.device.identity;
            }
            crate::books::forget(&mut self.device.past, None);
            self.device.identity = Some(Hex(list.identity));
            self.device.was = None;
            self.device.changed_at = None;
            self.device.entries.clear();
            self.device.own_seen = None;
            self.device.fraud = false;
            self.device.is_own_second = false;
            self.recovery_forget()?;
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
        self.judge_place(&list);
        if self.device.state != DeviceState::Linking {
            self.device.link = None;
        }
        self.requests
            .retain(|_, (offer, _)| list.device(&offer.name.device).is_none());
        self.known.own = Some(list);
        self.recovery_follow()
    }

    /// Whether the list this device goes by is the one it came onto.
    pub(crate) fn is_on_own_list(&self) -> bool {
        let own = self.known.own.as_ref();
        own.is_some_and(|own| self.device.identity == Some(Hex(own.identity)))
    }

    /// A store of an older core does not say whose list this device came onto. It is the one with an entry
    /// that brought this very key.
    fn find_identity(&mut self, list: &List) {
        if self.device.identity.is_some() {
            return;
        }
        let brought = |entry: &Entry| {
            entry.device == self.device.device.0
                && entry.key == self.device.keys.public()
                && entry.action.brings()
        };
        if list.entries.iter().any(|(entry, _)| brought(entry)) {
            self.device.identity = Some(Hex(list.identity));
        }
    }

    /// What this device is on the list it came onto, by its id and its key. On any other list nothing is
    /// judged.
    fn judge_place(&mut self, list: &List) {
        if self.device.identity != Some(Hex(list.identity)) {
            return;
        }
        let stands = list
            .device(&self.device.device.0)
            .is_some_and(|d| d.key == self.device.keys.public() && d.class == self.class);
        let is_out = [
            DeviceState::New,
            DeviceState::Linking,
            DeviceState::Replaced,
        ];
        if !stands && !is_out.contains(&self.device.state) {
            self.device.state = DeviceState::Removed;
        }
        // Nobody comes onto a list twice. An older core took a foreign list for the end of this device.
        if stands && self.device.state == DeviceState::Removed {
            self.device.state = DeviceState::Active;
        }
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
        // One that is dated ahead would stay fresh for as long as it says.
        if given.state.epoch < newest || now.abs_diff(given.time) > LOG_STATE_FRESH {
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

    /// What a proof says, if it says anything: what the log did not sign, or signed long ago, is nothing.
    pub(crate) fn said(&self, name: &LogName, proof: Option<&LogProof>, now: u64) -> Result<Said> {
        let Some(proof) = proof else {
            return Ok(Said::Nothing);
        };
        self.log()?;
        match self.newest_value(name, proof, now) {
            Ok(value) => Ok(Said::Value(value)),
            Err(Error::LogSplit) => Ok(Said::Split),
            Err(Error::LogProofInvalid | Error::ListOlder | Error::TooNew) => Ok(Said::Nothing),
            Err(error) => Err(error),
        }
    }

    /// People out of the copy, or as another own device knows them. Whoever this device has met stays as it
    /// knows them. `is_former`: the copy is of an identity this account had before. The number that was
    /// compared then is made of both identities, so that comparison is over.
    pub fn recall(&mut self, notes: Vec<RecallNote>, is_former: bool) -> Result<()> {
        let own = self.known.own.as_ref().ok_or(Error::DeviceNotActive)?;
        let own = Hex(own.identity);
        if notes.iter().any(|note| note.list_number == 0) {
            return Err(Error::Malformed);
        }
        for note in notes {
            let account = note.account.0;
            let is_met =
                account == self.known.account || self.known.contacts.contains_key(&account);
            // Of one identity the longest list counts, whoever tells of it.
            let is_older = self.known.recalled.get(&account).is_some_and(|known| {
                known.identity == note.identity && known.number > note.list_number
            });
            if is_met || is_older {
                continue;
            }
            let compared = note.compared_at.map(|at| Compared {
                at,
                identity: note.identity,
                own,
                is_over: is_former,
                turns: self.device.turns,
            });
            let one = Recalled {
                identity: note.identity,
                number: note.list_number,
                hash: note.list_hash,
                first_seen: note.first_seen,
                compared,
            };
            self.save(&recalled_key(&account), &one)?;
            self.known.recalled.insert(account, one);
        }
        Ok(())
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
        let mut states: Vec<LogState> = Vec::new();
        let by_handle = match &handle {
            None => None,
            Some(HandleProof { handle, proof }) => {
                let handle = handle.to_ascii_lowercase();
                let of = self.crypto.hash(handle.as_bytes())?;
                let said = self.said(&LogName::Handle { handle }, proof.as_ref(), now)?;
                if let (Said::Value(_), Some(proof)) = (&said, proof) {
                    states.push(proof.signed.state);
                }
                Some((of, said))
            }
        };
        let name = LogName::Account {
            account: Uid(account),
        };
        let mut said = self.said(&name, proof.as_ref(), now)?;
        if let (Said::Value(_), Some(proof)) = (&said, &proof) {
            let state = proof.signed.state;
            // The two proofs of one answer can be of two logs as well.
            let is_other = |one: &LogState| one.epoch == state.epoch && *one != state;
            if states.iter().any(is_other) {
                said = Said::Split;
            } else {
                states.push(state);
            }
        }
        // Before a single signature is looked at.
        let is_long = |e: &Raw| Ok(lists::claims(&e.0)?.0.number as usize > LIST_ENTRIES);
        let is_long = entries.iter().map(is_long).collect::<Result<Vec<_>>>()?;
        if entries.len() > LIST_ENTRIES || is_long.contains(&true) {
            return Err(Error::ListFull);
        }
        if account == self.known.account && self.known.own.is_none() {
            // A device that is not on the list learns it by linking alone.
            return Err(Error::DeviceNotActive);
        }
        let shelf = self.shelf(&account);
        let told = shelf.told(&self.crypto, account, &entries, now)?;
        // Everything holds: from here on nothing is refused.
        for state in states {
            self.learn_state(state)?;
            self.device.learned_at = Some(now);
        }
        if account == self.known.account {
            // What is known, and what the server shows now: one of the two was given up here.
            let mut is_given_up = false;
            for entry in entries.iter().chain(&told.book.kept) {
                let hash = Hex(lists::hash_of(&self.crypto, &entry.0)?);
                is_given_up |= self.device.released.contains(&hash);
            }
            return self.learn_own(told, is_given_up, now);
        }
        let is_proved = matches!(said, Said::Value(_));
        let mut log = self.known.contacts.get(&account);
        let mut log = log.take().map(|c| c.record.log).unwrap_or_default();
        if told.changed {
            log.is_new_identity(now);
        }
        said.of_list(&told.book.list, &mut log, now);
        if let Some((of, said)) = by_handle {
            said.of_handle(&of, account, &mut log, now);
        }
        let Told {
            book,
            former,
            past,
            news,
            changed,
        } = told;
        // What was known of a person is lost, so nobody can say that nothing has changed.
        let was_lost = self.device.lost.contains(&Uid(account));
        if was_lost {
            self.device.lost.retain(|one| one.0 != account);
        }
        let old = self.known.contacts.remove(&account).map(|c| c.record);
        let recalled = self.known.recalled.remove(&account);
        if recalled.is_some() {
            self.writes.insert(recalled_key(&account), None);
        }
        let is_other = |one: &Recalled| one.identity.0 != book.list.identity;
        let changed = changed || was_lost || recalled.as_ref().is_some_and(is_other);
        let known = old
            .as_ref()
            .map(|old| (old.first_seen, old.compared))
            .or(recalled.map(|one| (one.first_seen, one.compared)));
        let record = ContactRecord {
            entries: book.kept,
            first_seen: known.filter(|_| !changed).map_or(now, |(at, _)| at),
            identity_changed_at: if changed {
                Some(now)
            } else {
                old.as_ref().and_then(|o| o.identity_changed_at)
            },
            compared: known.and_then(|(_, compared)| compared).map(|c| Compared {
                is_over: c.is_over || changed,
                ..c
            }),
            fraud: book.fraud,
            former: former
                .iter()
                .map(|before| FormerRecord {
                    entries: before.kept.clone(),
                    fraud: before.fraud,
                })
                .collect(),
            past,
            log,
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
            is_proved,
        })
    }

    /// What is known of the lists of an account. Of the own ones before, the end alone.
    fn shelf(&self, account: &Id) -> Shelf {
        if *account == self.known.account {
            let own = self.known.own.clone().map(|list| Book {
                list,
                kept: self.device.entries.clone(),
                fraud: self.device.fraud,
            });
            return Shelf {
                book: own,
                former: Vec::new(),
                past: self.device.past.clone(),
                keep: self.device.identity.map(|identity| identity.0),
            };
        }
        let Some(contact) = self.known.contacts.get(account) else {
            let recalled = self.known.recalled.get(account);
            let past = recalled.map(|one| Past {
                identity: one.identity,
                number: one.number,
                hash: one.hash,
                is_out: false,
            });
            return Shelf {
                past: past.into_iter().collect(),
                ..Shelf::default()
            };
        };
        let record = &contact.record;
        let former = contact.former.iter().zip(&record.former);
        let former = former.map(|((list, fraud), before)| Book {
            list: list.clone(),
            kept: before.entries.clone(),
            fraud: *fraud,
        });
        Shelf {
            book: Some(Book {
                list: contact.list.clone(),
                kept: record.entries.clone(),
                fraud: record.fraud,
            }),
            former: former.collect(),
            past: record.past.clone(),
            keep: None,
        }
    }

    fn learn_own(&mut self, told: Told, is_given_up: bool, now: u64) -> Result<Learned> {
        self.device.entries = told.book.kept;
        self.device.fraud = told.book.fraud;
        self.device.is_own_second = told.book.fraud && (self.device.is_own_second || is_given_up);
        self.device.past = told.past;
        let before = told.former.iter().map(|book| book.past(false));
        self.device.past.extend(before);
        if told.changed {
            self.device.turns += 1;
            self.device.changed_at = Some(now);
        }
        let list = told.book.list;
        self.find_identity(&list);
        let keep = self.device.identity.map(|identity| identity.0);
        crate::books::forget(&mut self.device.past, keep);
        if keep == Some(list.identity) {
            self.device.state = self.device.was.take().unwrap_or(self.device.state);
        } else {
            // Out while the account has another identity, whoever stands on that list: and what it was
            // before when that goes.
            self.device.was.get_or_insert(self.device.state);
            self.device.state = DeviceState::Replaced;
        }
        self.set_own(list)?;
        self.save_device()?;
        Ok(Learned {
            contact: self.contact(&self.known.account.clone(), now),
            news: told.news,
            is_proved: false,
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
    pub(crate) fn learn_state(&mut self, state: LogState) -> Result<()> {
        self.not_split(&state)?;
        let is_it = |named: &NamedRoot| named.epoch == state.epoch && named.root == state.start();
        self.device.unsettled.retain(|named| !is_it(&named.state));
        if !self.device.states.contains(&state) {
            self.device.states.push(state);
            self.device.states.sort_by_key(|s| s.epoch);
            if self.device.states.len() > LOG_STATES {
                self.device.states.remove(0);
            }
        }
        Ok(())
    }

    /// The newest state as the own texts name it.
    pub(crate) fn log_word(&self) -> Option<LogWord> {
        let (log, newest) = (self.log.as_ref()?, self.log_newest()?);
        Some(LogWord {
            epoch: newest.epoch,
            log: log.mark(),
            root: newest.start(),
        })
    }

    /// A state that somebody named in a text. Whether it is true is not known yet. Of another log than the one this
    /// application goes by it says nothing: theirs is of another version.
    pub(crate) fn hear_state(
        &mut self,
        word: LogWord,
        chat: Uid,
        account: Uid,
        now: u64,
    ) -> Result<()> {
        let Some(log) = self.log.as_ref().filter(|log| log.mark() == word.log) else {
            return Ok(());
        };
        let known = self.device.states.iter().chain([log.first()]);
        if let Some(known) = known.into_iter().find(|known| known.epoch == word.epoch) {
            return if known.start() == word.root {
                Ok(())
            } else {
                Err(Error::LogSplit)
            };
        }
        let mut named = NamedState {
            state: NamedRoot {
                epoch: word.epoch,
                root: word.root,
            },
            chat,
            account,
            since: now,
        };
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
        self.device.learned_at = Some(now);
        self.save_device()?;
        Ok(value)
    }

    /// The server had nothing that holds for this name, and went on answering for others. A log that gave
    /// this device nothing for hours is silent for everybody, and then nobody is missed.
    pub fn log_missed(&mut self, account: &Id, of: Named, now: u64) -> Result<ContactView> {
        let heard = self.device.learned_at.filter(|_| self.log.is_some());
        let is_there = heard.is_some_and(|at| now.abs_diff(at) <= LOG_STATE_FRESH);
        let contact = self.known.contacts.get_mut(account);
        if let Some(contact) = contact.filter(|_| is_there) {
            let identity = contact.list.identity;
            contact.record.log.missed(&identity, of, now);
            self.save_contact(account)?;
        }
        Ok(self.contact(account, now))
    }

    pub(crate) fn differs(&self, account: &Id) -> bool {
        let contact = self.known.contacts.get(account);
        self.log.is_some()
            && contact.is_some_and(|c| c.record.log.says(c.list.number()) == LogSays::Differs)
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
        if seen.is_none() && !history.is_enough() {
            return Err(Error::LogProofInvalid);
        }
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
            .key_package_lifetime(Lifetime::init(
                now.saturating_sub(PACKAGE_BEGINS_BEFORE),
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
    pub(crate) fn known_package(
        &self,
        bytes: &[u8],
        asked: &Name,
        now: u64,
    ) -> Result<(KeyPackage, Name)> {
        let (package, name) = read_package(&self.crypto, bytes, now)?;
        // Before its list is asked for: no list makes one of somebody else good.
        if name != *asked {
            return Err(Error::ChangeRefused);
        }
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::id_of;

    const NOW: u64 = 1_800_000_000;
    const PEOPLE: [Id; 3] = [id_of([1; 16]), id_of([2; 16]), id_of([3; 16])];

    fn open(account: Id, records: Vec<Record>) -> Result<Core> {
        Core::open(
            account,
            Class::Ios,
            zeroize::Zeroizing::new([5; 32]),
            records,
            None,
        )
    }
    fn first(account: Id) -> (Core, Raw) {
        let mut core = open(account, Vec::new()).unwrap();
        core.begin(NOW).unwrap();
        let entry = core.list_first(NOW).unwrap().entry;
        core.list_accepted(&entry, NOW).unwrap();
        (core, Raw(entry))
    }

    /// As when a rule gets stricter, or a record is damaged.
    #[test]
    fn a_contact_that_does_not_read_costs_that_contact_and_not_the_device() {
        let [ann, ben, cat] = PEOPLE;
        let mut core = first(ann).0;
        let learn = |core: &mut Core, account: Id, entry: &Raw| {
            let entries = vec![entry.clone()];
            core.learn(LearnInput {
                account: Uid(account),
                entries,
                proof: None,
                handle: None,
                now: NOW,
            })
            .unwrap()
            .contact
        };
        let (of_ben, of_cat) = (first(ben).1, first(cat).1);
        learn(&mut core, ben, &of_ben);
        learn(&mut core, cat, &of_cat);
        let mut record = core.known.contacts[&ben].record.clone();
        let last = record.entries[0].0.len() - 1;
        record.entries[0].0.truncate(last);
        core.save(&format!("contact/{}", crate::wire::id_text(&ben)), &record)
            .unwrap();
        let mut store = BTreeMap::new();
        let mut keep = |core: &mut Core| {
            for Write { key, value } in core.take_writes() {
                match value {
                    Some(value) => drop(store.insert(key, value)),
                    None => drop(store.remove(&key)),
                }
            }
            let of = store.iter().map(|(key, value)| Record {
                key: key.clone(),
                value: value.clone(),
            });
            of.collect::<Vec<_>>()
        };
        let mut core = open(ann, keep(&mut core)).unwrap();
        assert_eq!(core.begin(NOW).unwrap().0, DeviceState::Active);
        let mut core = open(ann, keep(&mut core)).unwrap();
        assert!(core.lost.is_empty());
        assert_eq!(core.contact(&ben, NOW).state, ContactState::None);
        assert!(core.contact(&cat, NOW).identity_changed_at.is_none());
        // Learned again, with a line: what was known before is lost.
        let seen = learn(&mut core, ben, &of_ben);
        assert_eq!(seen.identity_changed_at, Some(NOW));
        let mut core = open(ann, keep(&mut core)).unwrap();
        assert_eq!(core.contact(&ben, NOW), seen);
        assert!(core.device.lost.is_empty());
        // The record of the device itself is another matter.
        let mut records = keep(&mut core);
        for one in records.iter_mut().filter(|one| one.key == "device") {
            one.value.0[20] ^= 1;
        }
        assert!(open(ann, records).is_err());
    }

    /// An older core opens nothing beside a record of the recovery that it cannot read. So there is none before
    /// a person uses it, and one that says nothing goes.
    #[test]
    fn what_says_nothing_of_the_recovery_is_not_stored() {
        let mut core = open(PEOPLE[0], Vec::new()).unwrap();
        let mut store = BTreeMap::new();
        let mut keep = |core: &mut Core| {
            for Write { key, value } in core.take_writes() {
                match value {
                    Some(value) => drop(store.insert(key, value)),
                    None => drop(store.remove(&key)),
                }
            }
            let of = store.iter().map(|(key, value)| Record {
                key: key.clone(),
                value: value.clone(),
            });
            of.collect::<Vec<_>>()
        };
        let has = |records: &[Record]| records.iter().any(|one| one.key == "recovery");
        core.begin(NOW).unwrap();
        let entry = core.list_first(NOW).unwrap().entry;
        core.list_accepted(&entry, NOW).unwrap();
        core.packages(1, false, NOW).unwrap();
        assert!(!has(&keep(&mut core)));

        // The core before stored an empty one. It goes with the first `begin`, and nothing else is lost.
        core.save("recovery", &RecoveryRecord::default()).unwrap();
        let records = keep(&mut core);
        assert!(has(&records));
        let mut core = open(PEOPLE[0], records).unwrap();
        assert_eq!(core.begin(NOW).unwrap().0, DeviceState::Active);
        let records = keep(&mut core);
        assert!(!has(&records) && core.device.lost.is_empty());

        // One that says something stays, and goes when that is over.
        let mut core = open(PEOPLE[0], records).unwrap();
        core.begin(NOW).unwrap();
        core.recovery_begin(NOW).unwrap();
        let records = keep(&mut core);
        assert!(has(&records));
        let mut core = open(PEOPLE[0], records).unwrap();
        core.begin(NOW).unwrap();
        assert!(has(&keep(&mut core)));
        core.recovery = RecoveryRecord::default();
        core.save_recovery().unwrap();
        assert!(!has(&keep(&mut core)));
    }

    /// A store of an older core: what it says of the identity goes, and the state is what it had written.
    fn older(core: &mut Core, state: Option<DeviceState>, was: Option<DeviceState>) -> Core {
        core.device.identity = None;
        if let Some(state) = state {
            core.device.state = state;
        }
        core.device.was = was;
        core.save_device().unwrap();
        let writes = core.take_writes().into_iter();
        let records = writes.filter(|w| w.key == "device").map(|w| Record {
            key: w.key,
            value: w.value.unwrap(),
        });
        open(core.account(), records.collect()).unwrap()
    }

    #[test]
    fn a_store_of_an_older_core_knows_its_own_list_by_its_key() {
        use crate::lists::Entry;
        let account = PEOPLE[0];
        let mut core = open(account, Vec::new()).unwrap();
        let first = core.list_first(NOW).unwrap().entry;
        core.list_accepted(&first, NOW).unwrap();
        let home = core.device.identity;
        assert!(home.is_some());
        let keys = core.crypto.new_keys().unwrap();
        let false_one = Entry {
            key: keys.public().to_vec(),
            time: NOW + 1,
            ..core.entry(Action::First, core.device.device.0, Class::Ios, &[], NOW)
        };
        let false_one = false_one.sign(&core.crypto, &keys, None).unwrap();
        let learn = |core: &mut Core, entry: &[u8]| {
            let input = LearnInput {
                account: Uid(account),
                entries: vec![Raw(entry.to_vec())],
                proof: None,
                handle: None,
                now: NOW,
            };
            core.learn(input).unwrap();
            core.state()
        };

        // On its own list: as it was, and as the older core left it after a false list.
        let mut core = older(&mut core, None, None);
        assert_eq!(
            (core.state(), core.device.identity),
            (DeviceState::Active, home)
        );
        let mut core = older(&mut core, Some(DeviceState::Removed), None);
        assert_eq!(
            (core.state(), core.device.identity),
            (DeviceState::Active, home)
        );
        assert_eq!(learn(&mut core, &false_one), DeviceState::Replaced);
        assert_eq!(learn(&mut core, &first), DeviceState::Active);

        // On a foreign one: nothing is known of the own list until it comes.
        for (state, was) in [
            (DeviceState::Removed, None),
            (DeviceState::Replaced, Some(DeviceState::Active)),
        ] {
            learn(&mut core, &false_one);
            core = older(&mut core, Some(state), was);
            assert_eq!((core.state(), core.device.identity), (state, None));
            assert_eq!(learn(&mut core, &false_one), DeviceState::Replaced);
            assert_eq!(learn(&mut core, &first), DeviceState::Active);
            assert_eq!(core.device.identity, home);
        }
    }
}
