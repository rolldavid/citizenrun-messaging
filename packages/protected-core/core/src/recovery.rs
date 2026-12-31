//! Coming back with a passkey after every device is lost: a recovery key on the device list, and an
//! archive that only the passkey opens.
//!
//! The secret of the passkey gives, by HKDF and the key derivation of HPKE, the key pair the archive is
//! written to. The signing key of the recovery is random. It lies on the server, sealed by HPKE for that
//! pair and with a second value of the passkey's secret as the pre-shared key: whoever knows the public
//! key alone, as every own device does, cannot make another one.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, Zeroizing};

use openmls_basic_credential::SignatureKeyPair;
use openmls_traits::types::HpkeKeyPair;

use crate::core::{Core, SignedEntry};
use crate::crypto::{Crypto, Key, Sealed};
use crate::error::{Error, Result};
use crate::json::{unbase64, Hex, Raw, Uid};
use crate::limits::{max, ARCHIVE_STALE, CONTRACT_VERSION};
use crate::lists::{claims, sign_comer, Action, Class, Comer, Entry, List};
use crate::state::{DeviceState, Keys};
use crate::wire::{Format, Hash, Id, Reader, Writer};

const SEALED_KEY: &str = "recovery key";
const PIECE: &str = "archive piece";
const PIECE_SIGNED: &str = "ArchivePiece";

/// What the passkey gave for the fixed input.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PasskeySecret {
    Prf {
        credential: String,
        output: Raw,
    },
    /// Only the module of a phone can ask, and it has done so before a call comes here.
    Ask {},
}
impl Drop for PasskeySecret {
    fn drop(&mut self) {
        if let Self::Prf { output, .. } = self {
            output.0.zeroize();
        }
    }
}

/// What this device knows of the archive.
#[derive(Serialize, Deserialize)]
pub struct RecoveryRecord {
    /// The recovery key on the device list.
    pub device: Uid,
    /// What the archive is written to.
    pub key: Raw,
    pub credential: String,
    /// Whether the passkey was seen to open it.
    pub is_checked: bool,
    /// Another own device said it, and this one never saw the passkey.
    #[serde(default)]
    pub is_heard: bool,
    pub written_at: u64,
    /// The last piece that was read while a device is restored, and what opens them.
    pub read: u32,
    pub private: Option<Raw>,
}
impl Drop for RecoveryRecord {
    fn drop(&mut self) {
        if let Some(private) = &mut self.private {
            private.0.zeroize();
        }
    }
}

/// What another own device says the archive is written to: for the one recovery key it names.
#[derive(Serialize, Deserialize)]
pub struct Said {
    device: Uid,
    key: Raw,
    credential: String,
    at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryState {
    Off,
    OnlyThisDevice,
    /// This device made the recovery key on the list and has not seen the passkey open it.
    Unfinished,
    Ready,
    Stale,
    UnavailableHere,
}

pub struct RecoverySetup {
    pub entry: Vec<u8>,
    /// The id of the recovery key on the list.
    pub device: Id,
    pub key: Vec<u8>,
    pub sealed: Vec<u8>,
    pub credential: String,
}

struct FromPasskey {
    pair: HpkeKeyPair,
    /// Shows that the sealed key was made with this very passkey.
    proof: Key,
    credential: String,
}

fn from_passkey(crypto: &Crypto, account: &Id, secret: &PasskeySecret) -> Result<FromPasskey> {
    let PasskeySecret::Prf { credential, output } = secret else {
        return Err(Error::PasskeyUnsupported);
    };
    if output.0.len() != 32 {
        return Err(Error::PasskeyUnsupported);
    }
    let seed = crypto.derive(&output.0, &[], "recovery archive key", account)?;
    Ok(FromPasskey {
        pair: crypto.hpke_keys(seed.as_slice())?,
        proof: crypto.derive(&output.0, &[], "recovery proof", account)?,
        credential: credential.clone(),
    })
}

/// The signing key of the recovery and the identity it was made for.
struct Opened {
    device: Id,
    identity: Hash,
    keys: SignatureKeyPair,
}

fn seal_key(
    crypto: &Crypto,
    account: &Id,
    device: &Id,
    identity: &Hash,
    keys: &SignatureKeyPair,
    passkey: &FromPasskey,
) -> Result<Vec<u8>> {
    let head = Writer::new(Format::RecoveryKey).raw(account).raw(device);
    // The library's form of a pair: the private key, the public one, the number of the scheme.
    let plain = Writer::default().raw(identity).raw(Keys::of(keys)?.bytes());
    let plain = Zeroizing::new(plain.done());
    let aad = head.done();
    let sealed = crypto.hpke_seal_psk(
        &passkey.pair.public,
        SEALED_KEY,
        &aad,
        &plain,
        &passkey.proof,
        device,
    )?;
    Ok(Writer::default()
        .raw(&aad)
        .vec(&sealed.kem)
        .vec(&sealed.sealed)
        .done())
}

fn open_key(crypto: &Crypto, account: &Id, bytes: &[u8], passkey: &FromPasskey) -> Result<Opened> {
    let damaged = |_| Error::ArchiveDamaged;
    let mut r = Reader::new(Format::RecoveryKey, bytes, max::RECOVERY_KEY)?;
    let (theirs, device) = (r.id()?, r.id()?);
    let sealed = Sealed {
        kem: r.vec()?.to_vec(),
        sealed: r.vec()?.to_vec(),
    };
    r.end()?;
    let aad = Writer::new(Format::RecoveryKey).raw(account).raw(&device);
    let plain = crypto.hpke_open_psk(
        &passkey.pair.private,
        SEALED_KEY,
        &aad.done(),
        &sealed,
        &passkey.proof,
        &device,
    );
    let plain = Zeroizing::new(plain.ok_or(Error::ArchiveDamaged)?);
    if theirs != *account {
        return Err(Error::ArchiveDamaged);
    }
    let mut r = Reader::plain(&plain);
    let identity = r.array().map_err(damaged)?;
    let keys = Keys::read(r.rest()).map_err(damaged)?;
    Ok(Opened {
        device,
        identity,
        keys,
    })
}

impl Opened {
    /// Whether it is the recovery key that stands on this list.
    fn is_on(&self, list: &List) -> bool {
        list.identity == self.identity
            && list
                .device(&self.device)
                .is_some_and(|d| d.class == Class::Recovery && d.key == self.keys.public())
    }
}

/// One JSON array of objects. What stands in them is the client's.
fn check_lines(lines: &str) -> Result<()> {
    let lines: Vec<Value> = serde_json::from_str(lines).map_err(|_| Error::Malformed)?;
    if lines.iter().all(Value::is_object) {
        Ok(())
    } else {
        Err(Error::Malformed)
    }
}

/// The lines and the number of a piece that a device of this list wrote for this recovery key.
fn open_piece(
    crypto: &Crypto,
    list: &List,
    recovery: &Id,
    private: &[u8],
    bytes: &[u8],
) -> Result<(String, u32)> {
    let damaged = |_| Error::ArchiveDamaged;
    let mut r = Reader::new(Format::ArchivePiece, bytes, max::ARCHIVE_PIECE)?;
    let account = r.id().map_err(damaged)?;
    let identity: Hash = r.array().map_err(damaged)?;
    let list_number = r.u32().map_err(damaged)?;
    let list_hash: Hash = r.array().map_err(damaged)?;
    let device = r.id().map_err(damaged)?;
    let number = r.u32().map_err(damaged)?;
    let writer = r.id().map_err(damaged)?;
    let head = &bytes[..bytes.len() - r.rest().len()];
    let sealed = Sealed {
        kem: r.vec().map_err(damaged)?.to_vec(),
        sealed: r.vec().map_err(damaged)?.to_vec(),
    };
    let content = &bytes[..bytes.len() - r.rest().len()];
    let signature = r.vec().map_err(damaged)?;
    r.end().map_err(damaged)?;
    if account != list.account || identity != list.identity || device != *recovery || number == 0 {
        return Err(Error::ArchiveDamaged);
    }
    let plain = crypto.hpke_open(private, PIECE, head, &sealed);
    let plain = plain.ok_or(Error::ArchiveDamaged)?;

    // Only the own devices know the key it was sealed for, and what it says of the list stands under the
    // seal. So this is asked before the signature: the writer may stand on the missing part alone.
    let at = (list_number as usize).checked_sub(1);
    let at = at.ok_or(Error::ArchiveDamaged)?;
    if list
        .entries
        .get(at)
        .is_none_or(|(_, hash)| *hash != list_hash)
    {
        return Err(Error::ListOlder);
    }
    let writers = list.at(list_number).ok_or(Error::ArchiveDamaged)?;
    let mut writers = writers.iter().filter(|d| d.class != Class::Recovery);
    let writer = writers.find(|d| d.device == writer);
    crypto
        .verify(
            &writer.ok_or(Error::ArchiveDamaged)?.key,
            PIECE_SIGNED,
            content,
            signature,
        )
        .map_err(damaged)?;
    let lines = String::from_utf8(plain).map_err(|_| Error::ArchiveDamaged)?;
    check_lines(&lines).map_err(damaged)?;
    Ok((lines, number))
}

impl Core {
    fn save_recovery(&mut self) -> Result<()> {
        let record = self.recovery.take();
        match &record {
            Some(record) => self.save("recovery", record)?,
            None => {
                self.writes.insert("recovery".to_owned(), None);
            }
        }
        self.recovery = record;
        Ok(())
    }

    /// The record, if it is of the recovery key that stands on the own list. A foreign list says nothing
    /// of it.
    fn recovery_now(&self) -> Result<Option<&RecoveryRecord>> {
        if !self.is_on_own_list() {
            return Ok(None);
        }
        let on_list = self.own()?.devices.iter();
        let on_list = on_list.filter(|d| d.class == Class::Recovery);
        let here = self.recovery.as_ref();
        Ok(on_list
            .filter_map(|d| here.filter(|r| r.device.0 == d.device))
            .next())
    }

    pub fn recovery_state(&self, now: u64) -> Result<RecoveryState> {
        let list = self.own()?;
        let has_key = list.devices.iter().any(|d| d.class == Class::Recovery);
        let without = if list.chatting().count() > 1 {
            RecoveryState::Off
        } else {
            RecoveryState::OnlyThisDevice
        };
        Ok(match self.recovery_now()? {
            None if has_key => RecoveryState::UnavailableHere,
            None => without,
            // Nobody is told "ready" before the passkey was seen to open it.
            Some(record) if !record.is_checked => RecoveryState::Unfinished,
            Some(record) if now.saturating_sub(record.written_at) > ARCHIVE_STALE => {
                RecoveryState::Stale
            }
            Some(_) => RecoveryState::Ready,
        })
    }

    pub fn recovery_create(&mut self, secret: &PasskeySecret, now: u64) -> Result<RecoverySetup> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        let account = self.known.account;
        let passkey = from_passkey(&self.crypto, &account, secret)?;
        let (device, keys) = (self.crypto.id()?, self.crypto.new_keys()?);
        let expects = self.own()?.identity;
        let class = Class::Recovery;
        let signature = sign_comer(&self.crypto, &keys, account, device, class, None, expects)?;
        let comer = Comer {
            signature: &signature,
            request: None,
            expects,
        };
        let entry = self.sign_own(
            Action::RecoveryAdd,
            device,
            Class::Recovery,
            keys.public(),
            Some(comer),
            now,
        )?;
        let identity = self.own()?.identity;
        let sealed = seal_key(&self.crypto, &account, &device, &identity, &keys, &passkey)?;
        self.recovery = Some(RecoveryRecord {
            device: Uid(device),
            key: Raw(passkey.pair.public.clone()),
            credential: passkey.credential.clone(),
            is_checked: false,
            is_heard: false,
            written_at: now,
            read: 0,
            private: None,
        });
        self.save_recovery()?;
        self.note_signed(&entry.entry)?;
        Ok(RecoverySetup {
            entry: entry.entry,
            device,
            key: passkey.pair.public,
            sealed,
            credential: passkey.credential,
        })
    }

    /// Whether this passkey opens what the server gave back, and it is the key on the own list.
    pub fn recovery_check(&mut self, secret: &PasskeySecret, sealed: &[u8]) -> Result<bool> {
        self.must_be_active()?;
        let passkey = from_passkey(&self.crypto, &self.known.account, secret)?;
        let opened = open_key(&self.crypto, &self.known.account, sealed, &passkey);
        let own = self.own()?;
        let opens = opened.is_ok_and(|o| {
            // The two halves have to belong together, else the key would not sign.
            let signed = self.crypto.sign(&o.keys, SEALED_KEY, &o.identity);
            let holds = signed.is_ok_and(|signature| {
                let key = o.keys.public();
                let verified = self.crypto.verify(key, SEALED_KEY, &o.identity, &signature);
                verified.is_ok()
            });
            let ours = self.recovery.as_ref();
            holds
                && o.is_on(own)
                && ours.is_some_and(|r| r.device.0 == o.device && r.key.0 == passkey.pair.public)
        });
        if opens {
            self.recovery_opened()?;
        }
        Ok(opens)
    }

    /// Another own device set the recovery up and says what the archive is written to. It counts for the
    /// recovery key it names alone, and a later word takes the place of an earlier one.
    pub(crate) fn recovery_heard(&mut self, body: &[u8], now: u64) -> Result<()> {
        #[derive(Deserialize)]
        struct Word {
            device: Uid,
            key: String,
            credential: String,
        }
        let word: Word = serde_json::from_slice(body).map_err(|_| Error::Malformed)?;
        self.device.archive = Some(Said {
            device: word.device,
            key: Raw(unbase64(&word.key)?),
            credential: word.credential,
            at: now,
        });
        self.recovery_said()?;
        self.save_device()
    }

    /// The newest word counts once its key stands on the own list. Until then it waits.
    fn recovery_said(&mut self) -> Result<()> {
        if !self.is_on_own_list() {
            return Ok(());
        }
        let is_on = |device: &Uid| {
            let listed = self
                .known
                .own
                .as_ref()
                .and_then(|own| own.device(&device.0));
            listed.is_some_and(|d| d.class == Class::Recovery)
        };
        let Some(said) = self.device.archive.take_if(|said| is_on(&said.device)) else {
            return Ok(());
        };
        // What this device made or opened with the passkey itself it knows better.
        let here = self.recovery.as_ref();
        if here.is_some_and(|r| r.device == said.device && (!r.is_heard || r.key == said.key)) {
            return Ok(());
        }
        self.recovery = Some(RecoveryRecord {
            device: said.device,
            key: said.key,
            credential: said.credential,
            is_checked: true,
            is_heard: true,
            written_at: said.at,
            read: 0,
            private: None,
        });
        self.save_recovery()
    }

    /// A piece of the archive. It names its writer, whose signature stands over all of it.
    pub fn recovery_add(&mut self, lines: &str, number: u32, now: u64) -> Result<Vec<u8>> {
        self.must_be_active()?;
        if number == 0 || lines.len() > max::ARCHIVE_LINES {
            return Err(Error::Malformed);
        }
        check_lines(lines)?;
        let record = self.recovery_now()?.ok_or(Error::ArchiveDamaged)?;
        let own = self.own()?;
        let head = Writer::new(Format::ArchivePiece)
            .raw(&self.known.account)
            .raw(&own.identity)
            .u32(own.number())
            .raw(&own.hash())
            .raw(&record.device.0)
            .u32(number)
            .raw(&self.device.device.0)
            .done();
        let sealed = self
            .crypto
            .hpke_seal(&record.key.0, PIECE, &head, lines.as_bytes())?;
        let content = Writer::default()
            .raw(&head)
            .vec(&sealed.kem)
            .vec(&sealed.sealed)
            .done();
        let keys = self.device.keys.pair()?;
        let signature = self.crypto.sign(&keys, PIECE_SIGNED, &content)?;
        if let Some(record) = &mut self.recovery {
            record.written_at = now;
        }
        self.save_recovery()?;
        Ok(Writer::default().raw(&content).vec(&signature).done())
    }

    /// A new device without any other one. `entries` is the whole list as the server has it. Until the
    /// server has taken the entry this is called again, with the list as it is then. `gone` is the device
    /// the person gives up for this one, and only a full list allows it. `newest` is the last piece of the
    /// archive, if there is one: when it was written on a longer list, nothing is signed.
    pub fn recovery_restore(
        &mut self,
        secret: &PasskeySecret,
        entries: Vec<Raw>,
        sealed: &[u8],
        newest: Option<&[u8]>,
        gone: Option<Id>,
        now: u64,
    ) -> Result<Vec<u8>> {
        let is_restoring = self.recovery.as_ref().is_some_and(|r| r.private.is_some());
        let may = match self.state() {
            DeviceState::New | DeviceState::Linking => true,
            DeviceState::Waiting => is_restoring,
            _ => false,
        };
        if !may {
            return Err(Error::DeviceNotActive);
        }
        let account = self.known.account;
        let passkey = from_passkey(&self.crypto, &account, secret)?;
        let opened = open_key(&self.crypto, &account, sealed, &passkey)?;
        let mut list = List::new_here(&self.crypto, account, &entries, now)?;
        // Made a second time: nothing the server showed before is missing now, but for the own entry,
        // which it had not taken.
        if let Some(before) = &self.known.own {
            let of_others = before
                .entries
                .iter()
                .filter(|(e, _)| e.device != self.device.device.0);
            for (entry, hash) in of_others {
                match list.entries.get(entry.number as usize - 1) {
                    None => return Err(Error::ListOlder),
                    Some((_, now)) if now != hash => return Err(Error::ListFraud),
                    Some(_) => {}
                }
            }
        }
        if !opened.is_on(&list) {
            return Err(Error::ArchiveDamaged);
        }
        if let Some(newest) = newest {
            let private = &passkey.pair.private;
            open_piece(&self.crypto, &list, &opened.device, private, newest)?;
        }
        let own = self.device.device.0;
        let keys = self.device.keys.pair()?;
        let mut entries = entries;
        let is_on_it = list.device(&own).is_some_and(|d| d.key == keys.public());
        let entry = if is_on_it {
            // The server took it, and its answer was lost.
            let of_own = |bytes: &&Raw| claims(&bytes.0).is_ok_and(|(e, _)| e.device == own);
            let taken = entries.iter().find(of_own).ok_or(Error::Internal)?;
            taken.0.clone()
        } else {
            match gone {
                None if list.is_full() => return Err(Error::TooManyDevices),
                Some(_) if !list.is_full() => return Err(Error::ListInvalid),
                _ => {}
            }
            // Signed before, and the server has not taken it yet, or says so.
            let pending = match self.entry_pending(&list) {
                Some(signed) if claims(&signed.entry.0)?.0.gone != gone => {
                    return Err(Error::EntryPending)
                }
                signed => signed.map(|signed| signed.entry.0.clone()),
            };
            let last = &list.entries[list.entries.len() - 1].0;
            let entry = Entry {
                account,
                identity: Some(list.identity),
                number: list.number() + 1,
                previous: Some(list.hash()),
                action: if gone.is_some() {
                    Action::RecoveryReplace
                } else {
                    Action::Add
                },
                device: own,
                class: self.class,
                key: keys.public().to_vec(),
                by: opened.device,
                time: now.max(last.time),
                request: None,
                contract: CONTRACT_VERSION,
                gone,
                expects: Some(list.identity),
            };
            let bytes = match pending {
                Some(signed) => signed,
                None => entry.sign(&self.crypto, &opened.keys, Some(&keys))?,
            };
            list.next(&self.crypto, &bytes)?;
            entries.push(Raw(bytes.clone()));
            bytes
        };
        self.device.entries = entries;
        self.device.state = DeviceState::Waiting;
        self.device.identity = Some(Hex(list.identity));
        self.set_own(list)?;
        self.recovery = Some(RecoveryRecord {
            device: Uid(opened.device),
            key: Raw(passkey.pair.public.clone()),
            credential: passkey.credential.clone(),
            is_checked: true,
            is_heard: false,
            written_at: now,
            read: 0,
            private: Some(Raw(passkey.pair.private.to_vec())),
        });
        self.save_recovery()?;
        self.note_signed(&entry)?;
        Ok(entry)
    }

    /// The lines of a piece, as they were written. Whatever holds not is `archive_damaged`, and the
    /// caller goes on with the next one. `list_older`: the piece was written when the list had an entry
    /// that this device was not shown, so the list the server gave was cut off.
    pub fn recovery_read(&mut self, bytes: &[u8]) -> Result<String> {
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let own = self.own()?;
        let record = self.recovery.as_ref().ok_or(Error::ArchiveDamaged)?;
        let private = record.private.as_ref().ok_or(Error::ArchiveDamaged)?;
        let (lines, number) = open_piece(&self.crypto, own, &record.device.0, &private.0, bytes)?;
        if number <= record.read {
            return Err(Error::ArchiveDamaged);
        }
        if let Some(record) = &mut self.recovery {
            record.read = number;
        }
        self.save_recovery()?;
        Ok(lines)
    }

    /// After the last piece. What opens the archive is forgotten.
    pub fn recovery_done(&mut self) -> Result<()> {
        let record = self.recovery.as_mut().ok_or(Error::DeviceNotActive)?;
        if self.device.state != DeviceState::Waiting || record.private.is_none() {
            return Err(Error::DeviceNotActive);
        }
        if let Some(mut private) = record.private.take() {
            private.0.zeroize();
        }
        self.device.state = DeviceState::Active;
        self.save_recovery()?;
        self.save_device()
    }

    /// The record goes when the entry is accepted.
    pub fn recovery_remove(&mut self, now: u64) -> Result<SignedEntry> {
        self.must_be_active()?;
        let mut on_list = self.own()?.devices.iter();
        let key = on_list.find(|d| d.class == Class::Recovery).cloned();
        let key = key.ok_or(Error::ListInvalid)?;
        let signed = self.sign_own(
            Action::RecoveryRemove,
            key.device,
            key.class,
            &key.key,
            None,
            now,
        )?;
        self.note_signed(&signed.entry)?;
        Ok(signed)
    }

    /// The own list has moved. A record goes with its key; one that was made and not taken yet stays, and
    /// all of them do while the server shows a foreign list.
    pub(crate) fn recovery_follow(&mut self) -> Result<()> {
        if !self.is_on_own_list() {
            return Ok(());
        }
        let own = self.own()?;
        if let Some(record) = &self.recovery {
            let mut entries = own.entries.iter().map(|(entry, _)| entry);
            let came = entries.any(|e| e.device == record.device.0 && e.action.brings());
            if came && own.device(&record.device.0).is_none() {
                self.recovery = None;
                self.save_recovery()?;
            } else if !record.is_checked {
                // Whoever signed for the list with this key had opened it with the passkey.
                let mut entries = own.entries.iter().map(|(entry, _)| entry);
                if entries.any(|e| e.by == record.device.0) {
                    self.recovery_opened()?;
                }
            }
        }
        self.recovery_said()
    }

    fn recovery_opened(&mut self) -> Result<()> {
        if let Some(record) = &mut self.recovery {
            record.is_checked = true;
        }
        self.save_recovery()
    }

    /// With a new identity the recovery key of the one before is over.
    pub(crate) fn recovery_forget(&mut self) -> Result<()> {
        if self.recovery.take().is_some() {
            self.save_recovery()?;
        }
        Ok(())
    }
}
