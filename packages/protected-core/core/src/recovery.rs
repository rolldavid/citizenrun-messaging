//! Coming back with a passkey after every device is lost: recovery keys on the device list, one for each
//! passkey, and a sealed copy of the chats that the passkeys and the devices of the list open.
//!
//! The secret of a passkey gives, by HKDF and the key derivation of HPKE, a key pair whose public half stands
//! in its entry of the list: the key of the copy is sealed for it like for a device. The signing key of the
//! recovery is random. It lies on the server, sealed by HPKE for that pair and with a second value of the
//! passkey's secret as the pre-shared key: whoever knows the public key alone, as everybody with the list
//! does, cannot make another one.

use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use openmls_basic_credential::SignatureKeyPair;
use openmls_traits::types::HpkeKeyPair;

use crate::copy::{check_lines, front_plain, identity_of, CopyKey, Named, Piece, Shelf, FRONT};
use crate::core::{Core, SignedEntry};
use crate::crypto::{Crypto, Key, Sealed};
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::{max, ARCHIVE_STALE, CONTRACT_VERSION, PASSKEY_HELD};
use crate::lists::{claims, hash_of, sign_comer, Action, Class, Comer, Entry, List};
use crate::state::{DeviceState, Keys};
use crate::wire::{Format, Hash, Id, Reader, Writer};

const SEALED_KEY: &str = "recovery key";

/// What the passkey gave for the fixed input.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PasskeySecret {
    Prf {
        credential: String,
        output: Raw,
    },
    /// Only the module of a phone has it, and puts it in before a call comes here.
    Asked {},
}
impl Drop for PasskeySecret {
    fn drop(&mut self) {
        if let Self::Prf { output, .. } = self {
            output.0.zeroize();
        }
    }
}

/// What this device knows of the copy.
#[derive(Default, Serialize, Deserialize)]
pub struct RecoveryRecord {
    pub copy: Option<Copy>,
    /// Recovery keys this device made and whose passkey it did not see open everything.
    unchecked: Vec<Uid>,
    /// Copies this device has left. None of them comes back.
    left: Vec<Uid>,
    /// Came back with a passkey, and the server has not said yet that it took the entry.
    is_restoring: bool,
}
#[derive(Serialize, Deserialize)]
pub struct Copy {
    key: CopyKey,
    /// Whether the server has this copy.
    is_taken: bool,
    /// The key as it is once an entry stands that this device signed.
    next: Option<(Hex<48>, CopyKey)>,
    shelf: Shelf,
    written_at: u64,
}
impl Copy {
    fn new(key: CopyKey, now: u64) -> Self {
        Self {
            key,
            is_taken: false,
            next: None,
            shelf: Shelf::default(),
            written_at: now,
        }
    }
}
/// So many copies that were left are remembered.
const LEFT: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryState {
    Off,
    OnlyThisDevice,
    /// This device made every recovery key on the list and has not seen a passkey open the copy.
    Unfinished,
    Ready,
    Stale,
    UnavailableHere,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasskeyView {
    pub device: Uid,
    pub since: u64,
    pub is_checked: bool,
}
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyView {
    pub version: u32,
    pub is_key_old: bool,
    pub front: Option<u32>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryView {
    pub state: RecoveryState,
    pub passkeys: Vec<PasskeyView>,
    pub copy: Option<CopyView>,
}

/// The key of the copy for those who need it, as it goes with an entry.
#[derive(Debug, Serialize)]
pub struct CopyKeys {
    pub version: u32,
    pub from: u32,
    pub keys: Vec<KeyFor>,
}
#[derive(Debug, Serialize)]
pub struct KeyFor {
    pub to: Uid,
    pub sealed: Raw,
}
pub struct EntryWithCopy {
    pub signed: SignedEntry,
    pub copy: Option<CopyKeys>,
}
#[derive(Debug, Serialize)]
pub struct SealedPasskey {
    pub device: Uid,
    pub credential: String,
    pub sealed: Raw,
}
pub struct RecoverySetup {
    pub made: EntryWithCopy,
    pub passkey: SealedPasskey,
}
#[derive(Debug, Serialize)]
pub struct PieceView {
    pub number: u32,
    pub revision: u32,
}
#[derive(Debug, Serialize)]
pub struct FrontView {
    pub data: String,
    pub revision: u32,
    /// The highest number first.
    pub pieces: Vec<PieceView>,
}
#[derive(Debug, Serialize)]
pub struct WrittenPiece {
    pub number: u32,
    pub revision: u32,
    /// The version of the key it is sealed for.
    pub key: u32,
    pub bytes: Raw,
}
/// What the server gives a device that comes back with a passkey.
pub struct Given<'a> {
    pub entries: Vec<Raw>,
    /// The sealed signing key.
    pub passkey: &'a [u8],
    pub copy: Option<&'a [u8]>,
    pub front: Option<&'a [u8]>,
}
pub struct Restored {
    pub entry: Vec<u8>,
    pub copy: Option<CopyKeys>,
    pub front: Option<FrontView>,
}

/// What a passkey gave, in the memory alone.
pub struct Held {
    id: Id,
    until: u64,
    passkey: FromPasskey,
}
/// The copy of a former identity, in the memory alone.
pub struct Former {
    list: List,
    key: CopyKey,
    shelf: Shelf,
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

impl Shelf {
    fn view(&self, data: String) -> FrontView {
        let pieces = self.index.iter().rev();
        FrontView {
            data,
            revision: self.front.map_or(0, |is| is.revision),
            pieces: pieces
                .map(|(number, is)| PieceView {
                    number: *number,
                    revision: is.revision,
                })
                .collect(),
        }
    }
}

impl Core {
    fn save_recovery(&mut self) -> Result<()> {
        let record = std::mem::take(&mut self.recovery);
        let saved = self.save("recovery", &record);
        self.recovery = record;
        saved
    }

    /// The copy, when its key is the one of now: nobody has gone from the list since.
    fn copy_now(&self) -> Result<&Copy> {
        let left_at = self.own()?.left_at();
        let copy = self.recovery.copy.as_ref();
        copy.filter(|copy| self.is_on_own_list() && copy.key.at >= left_at)
            .ok_or(Error::CopyKeyUnavailable)
    }
    fn copy_mut(&mut self) -> Result<&mut Copy> {
        let copy = self.recovery.copy.as_mut();
        copy.ok_or(Error::CopyKeyUnavailable)
    }
    /// Puts another copy in the place of the one before, which never comes back.
    fn put_copy(&mut self, copy: Option<Copy>) {
        let record = &mut self.recovery;
        if let Some(copy) = &copy {
            record.left.retain(|id| *id != copy.key.copy);
        }
        if let Some(before) = std::mem::replace(&mut record.copy, copy) {
            let id = before.key.copy;
            if record.copy.as_ref().is_none_or(|now| now.key.copy != id) {
                record.left.push(id);
                let over = record.left.len().saturating_sub(LEFT);
                record.left.drain(..over);
            }
        }
    }

    pub fn recovery_state(&self, now: u64) -> Result<RecoveryView> {
        let list = self.own()?;
        let passkeys = list.recovery().map(|d| PasskeyView {
            device: Uid(d.device),
            since: d.since,
            is_checked: !self.recovery.unchecked.contains(&Uid(d.device)),
        });
        let passkeys: Vec<PasskeyView> = passkeys.collect();
        let copy = self.recovery.copy.as_ref();
        let is_key_old = !copy.is_some_and(|copy| copy.is_taken) || self.copy_now().is_err();
        let is_stale = |copy: &Copy| now.saturating_sub(copy.written_at) > ARCHIVE_STALE;
        let state = if passkeys.is_empty() {
            if list.chatting().count() > 1 {
                RecoveryState::Off
            } else {
                RecoveryState::OnlyThisDevice
            }
        // Nobody is told "ready" before a passkey was seen to open it.
        } else if passkeys.iter().all(|one| !one.is_checked) {
            RecoveryState::Unfinished
        } else if is_key_old {
            RecoveryState::UnavailableHere
        } else if copy.is_some_and(is_stale) {
            RecoveryState::Stale
        } else {
            RecoveryState::Ready
        };
        let copy = copy.map(|copy| CopyView {
            version: copy.key.version(),
            is_key_old,
            front: (copy.shelf.is_known).then(|| copy.shelf.front.map_or(0, |is| is.revision)),
        });
        Ok(RecoveryView {
            state,
            passkeys,
            copy,
        })
    }

    // ------------------------------------------------------------------------------- the passkey

    /// What a passkey gave is taken in once, for all calls that follow.
    pub fn recovery_hold(&mut self, secret: &PasskeySecret, now: u64) -> Result<(Id, String)> {
        let passkey = from_passkey(&self.crypto, &self.known.account, secret)?;
        let credential = passkey.credential.clone();
        let id = self.crypto.id()?;
        self.held = Some(Held {
            id,
            until: now.saturating_add(PASSKEY_HELD),
            passkey,
        });
        Ok((id, credential))
    }
    pub fn recovery_let_go(&mut self, held: &Id) {
        self.held.take_if(|one| one.id == *held);
    }
    /// Takes it out for one call. Whoever is not done with it puts it back.
    fn held(&mut self, held: &Id, now: u64) -> Result<Held> {
        // Nor does it live longer when the clock is put back.
        self.held
            .take_if(|one| one.until < now || one.until > now + PASSKEY_HELD);
        let held = self.held.take_if(|one| one.id == *held);
        held.ok_or(Error::PasskeyCancelled)
    }

    /// A passkey comes onto the list. The first one begins the copy, unless there is one already.
    pub fn recovery_create(&mut self, held: &Id, now: u64) -> Result<RecoverySetup> {
        let held = self.held(held, now)?;
        let made = self.create(&held.passkey, now);
        self.held = Some(held);
        made
    }
    fn create(&mut self, passkey: &FromPasskey, now: u64) -> Result<RecoverySetup> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        // One that the server never had stands in nobody's way.
        let is_over = self.copy_now().is_err();
        if is_over && self.recovery.copy.as_ref().is_some_and(|c| !c.is_taken) {
            self.put_copy(None);
        }
        if self.recovery.copy.is_some() {
            self.copy_now()?;
        }
        let account = self.known.account;
        let (device, keys) = (self.crypto.id()?, self.crypto.new_keys()?);
        let expects = self.own()?.identity;
        let copy = &passkey.pair.public;
        let class = Class::Recovery;
        let crypto = &self.crypto;
        let signature = sign_comer(crypto, &keys, account, device, class, None, expects, copy)?;
        let comer = Comer {
            signature: &signature,
            request: None,
            expects,
            copy,
        };
        let public = keys.public();
        let add = Action::RecoveryAdd;
        let signed = self.sign_own(add, device, class, public, Some(comer), now)?;
        let sealed = seal_key(&self.crypto, &account, &device, &expects, &keys, passkey)?;
        self.note_signed(&signed.entry)?;
        if self.recovery.copy.is_none() {
            let key = CopyKey::new(&self.crypto, self.own()?.number())?;
            self.put_copy(Some(Copy::new(key, now)));
        }
        self.recovery.unchecked.push(Uid(device));
        let copy = self.keys_for(&signed.entry)?;
        self.save_recovery()?;
        Ok(RecoverySetup {
            made: EntryWithCopy { signed, copy },
            passkey: SealedPasskey {
                device: Uid(device),
                credential: passkey.credential.clone(),
                sealed: Raw(sealed),
            },
        })
    }

    /// Whether this passkey opens what the server gave back: its signing key, which stands on the own list,
    /// and the key of the copy.
    pub fn recovery_check(
        &mut self,
        held: &Id,
        sealed: &[u8],
        copy: &[u8],
        now: u64,
    ) -> Result<bool> {
        self.must_be_active()?;
        let held = self.held(held, now)?;
        let opened = self.opens(&held.passkey, sealed, copy);
        self.held = Some(held);
        let Some(device) = opened? else {
            return Ok(false);
        };
        self.recovery.unchecked.retain(|one| one.0 != device);
        self.save_recovery()?;
        Ok(true)
    }
    fn opens(&self, passkey: &FromPasskey, sealed: &[u8], copy: &[u8]) -> Result<Option<Id>> {
        let own = self.own()?;
        let ours = self.recovery.copy.as_ref();
        let Ok(opened) = open_key(&self.crypto, &self.known.account, sealed, passkey) else {
            return Ok(None);
        };
        // The two halves have to belong together, else the key would not sign.
        let signature = self
            .crypto
            .sign(&opened.keys, SEALED_KEY, &opened.identity)?;
        let public = opened.keys.public();
        let verified = self
            .crypto
            .verify(public, SEALED_KEY, &opened.identity, &signature);
        let private = &passkey.pair.private;
        let key = CopyKey::open(&self.crypto, own, &opened.device, private, copy);
        let is_ours = |key: CopyKey| ours.is_some_and(|ours| ours.key.is_same(&key));
        let opens = verified.is_ok() && opened.is_on(own) && key.is_ok_and(is_ours);
        Ok(opens.then_some(opened.device))
    }

    pub fn recovery_remove(&mut self, device: &Id, now: u64) -> Result<EntryWithCopy> {
        self.must_be_active()?;
        let key = self.own()?.device(device).cloned();
        let key = key.filter(|d| d.class == Class::Recovery);
        let key = key.ok_or(Error::ListInvalid)?;
        let away = Action::RecoveryRemove;
        let signed = self.sign_own(away, key.device, key.class, &key.key, None, now)?;
        self.with_copy(signed)
    }

    // --------------------------------------------------------------------------- the key of the copy

    /// Ends every call that signs an entry of the own list.
    pub(crate) fn with_copy(&mut self, signed: SignedEntry) -> Result<EntryWithCopy> {
        self.note_signed(&signed.entry)?;
        let copy = self.keys_for(&signed.entry)?;
        if copy.is_some() {
            self.save_recovery()?;
        }
        Ok(EntryWithCopy { signed, copy })
    }

    /// The own list as it is with an entry this device signed.
    fn after(&self, entry: &[u8]) -> Result<List> {
        let mut after = self.own()?.clone();
        // One that brings this device back stands there before the server has taken it.
        if after.entries.last().map(|(_, hash)| *hash) != Some(hash_of(&self.crypto, entry)?) {
            after.next(&self.crypto, entry)?;
        }
        Ok(after)
    }

    /// The keys that go with an entry of this device. None: it does not have the key of now, or the copy
    /// ends with the last passkey.
    fn keys_for(&mut self, entry: &[u8]) -> Result<Option<CopyKeys>> {
        let after = self.after(entry)?;
        let hash = Hex(after.hash());
        let (entry, _) = after.entries.last().ok_or(Error::Internal)?;
        let number = entry.number;
        // Whoever goes with this entry is no reason against the key there is.
        let left_at = {
            let mut before = after.entries.iter().rev().skip(1);
            let last = before.find(|(entry, _)| entry.action.takes_off());
            last.map_or(0, |(entry, _)| entry.number)
        };
        let is_last = entry.action == Action::RecoveryRemove && after.recovery().next().is_none();
        let turns = entry.action.takes_off();
        let comer = entry.device;
        let copy = self.recovery.copy.as_ref();
        let Some(copy) = copy.filter(|copy| copy.key.at >= left_at && !is_last) else {
            return Ok(None);
        };
        // Asked for once more, it is the same key.
        let known = copy
            .next
            .as_ref()
            .filter(|(of, key)| *of == hash && (key.follows(&copy.key) || !copy.is_taken));
        let key = match known {
            Some((_, key)) => key.clone(),
            None if turns && copy.is_taken => {
                let front = copy.shelf.front.or(copy.key.front);
                copy.key.turned(&self.crypto, number, front)?
            }
            // Nobody has a copy that the server never had, and whoever goes may have seen its key.
            None if turns => CopyKey::new(&self.crypto, number)?,
            None => copy.key.clone(),
        };
        let from = if copy.is_taken { copy.key.version() } else { 0 };
        let is_for_all = turns || !copy.is_taken;
        let to: Vec<Id> = if is_for_all {
            after.devices.iter().map(|d| d.device).collect()
        } else {
            vec![comer]
        };
        let keys = self.seal_for(&after, &key, &to)?;
        let version = key.version();
        self.copy_mut()?.next = is_for_all.then_some((hash, key));
        Ok(Some(CopyKeys {
            version,
            from,
            keys,
        }))
    }

    fn seal_for(&self, list: &List, key: &CopyKey, to: &[Id]) -> Result<Vec<KeyFor>> {
        // With new keys of its own this device signs with those, for the others know it by them.
        let next = self.device.next.as_ref();
        let next = next.filter(|(id, _)| list.device(&id.0).is_some());
        let (by, keys) = match next {
            Some((id, keys)) => (id.0, keys.pair()?),
            None => (self.device.device.0, self.device.keys.pair()?),
        };
        let own = self.device.copy_public(&self.crypto)?;
        let mut sealed = Vec::with_capacity(to.len());
        for to in to {
            let named = list.copy_key(to);
            // A device of an older core has none.
            let Some(public) = named.or((*to == by).then_some(own.as_slice())) else {
                continue;
            };
            let key = key.seal(&self.crypto, list, (to, public), (&by, &keys))?;
            sealed.push(KeyFor {
                to: Uid(*to),
                sealed: Raw(key),
            });
        }
        Ok(sealed)
    }

    /// Begins a copy that nobody but the devices opens, or a new one after the last.
    pub fn recovery_begin(&mut self, now: u64) -> Result<CopyKeys> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let own = self.own()?.clone();
        let key = CopyKey::new(&self.crypto, own.number())?;
        let to: Vec<Id> = own.devices.iter().map(|d| d.device).collect();
        let keys = self.seal_for(&own, &key, &to)?;
        let version = key.version();
        self.put_copy(Some(Copy::new(key, now)));
        self.save_recovery()?;
        Ok(CopyKeys {
            version,
            from: 0,
            keys,
        })
    }

    pub fn recovery_keys_for(&mut self, entry: &[u8]) -> Result<CopyKeys> {
        let hash = Hex(hash_of(&self.crypto, entry)?);
        if self.device.signed.as_ref().is_none_or(|s| s.hash != hash) {
            return Err(Error::ListInvalid);
        }
        let keys = self.keys_for(entry)?;
        self.save_recovery()?;
        keys.ok_or(Error::CopyKeyUnavailable)
    }

    /// The key as the server has it for this device.
    pub fn recovery_open(&mut self, sealed: &[u8], now: u64) -> Result<()> {
        self.must_be_active()?;
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let own = self.device.device.0;
        let private = self.device.copy_private(&self.crypto)?;
        let key = CopyKey::open(&self.crypto, self.own()?, &own, &private, sealed);
        let key = key.map_err(|error| match error {
            Error::ArchiveDamaged | Error::Malformed => Error::CopyKeyUnavailable,
            other => other,
        })?;
        self.take_key(key, now)?;
        self.save_recovery()
    }

    fn take_key(&mut self, key: CopyKey, now: u64) -> Result<()> {
        if self.recovery.left.contains(&key.copy) {
            return Err(Error::ArchiveOlder);
        }
        match &mut self.recovery.copy {
            Some(copy) if copy.key.copy == key.copy => {
                if key.version() < copy.key.version() {
                    return Err(Error::ArchiveOlder);
                }
                if !key.follows(&copy.key) {
                    return Err(Error::CopyKeyUnavailable);
                }
                // The same version is sealed for others at other places of the list.
                let at = copy.key.at;
                copy.key = key;
                copy.key.at = copy.key.at.max(at);
                copy.is_taken = true;
                copy.next = None;
            }
            _ => {
                let mut copy = Copy::new(key, now);
                copy.is_taken = true;
                self.put_copy(Some(copy));
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------------------------------ the pieces

    /// The front as the server has it, or its word that there is none.
    pub fn recovery_seen(&mut self, front: Option<&[u8]>) -> Result<Option<FrontView>> {
        self.must_be_active()?;
        self.copy_now()?;
        let piece = front.map(|bytes| self.open_own(FRONT, bytes)).transpose()?;
        let copy = self.copy_mut()?;
        let seen = match piece {
            None => {
                copy.shelf.take_none(&copy.key)?;
                None
            }
            Some(piece) => {
                let time = piece.time;
                let data = copy.shelf.take_front(&copy.key, piece)?;
                copy.written_at = time;
                Some(copy.shelf.view(data))
            }
        };
        self.save_recovery()?;
        Ok(seen)
    }
    fn open_own(&self, number: u32, bytes: &[u8]) -> Result<Piece> {
        let copy = self.recovery.copy.as_ref();
        let copy = copy.ok_or(Error::CopyKeyUnavailable)?;
        copy.key
            .open_piece(&self.crypto, self.own()?, number, bytes)
    }

    /// The lines of a piece as they were written, and its revision.
    pub fn recovery_read(&mut self, number: u32, bytes: &[u8]) -> Result<(u32, String)> {
        if number == FRONT {
            return Err(Error::Malformed);
        }
        let identity = identity_of(bytes);
        if let Some(former) = &mut self.former {
            if identity == Some(former.list.identity) {
                let Former { list, key, shelf } = former;
                let piece = key.open_piece(&self.crypto, list, number, bytes)?;
                return shelf.take_piece(number, piece);
            }
        }
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let piece = self.open_own(number, bytes)?;
        let read = self.copy_mut()?.shelf.take_piece(number, piece)?;
        self.save_recovery()?;
        Ok(read)
    }

    fn write(
        &mut self,
        number: u32,
        revision: u32,
        plain: &[u8],
        now: u64,
    ) -> Result<WrittenPiece> {
        self.must_be_active()?;
        let copy = self.copy_now()?;
        if !copy.is_taken {
            return Err(Error::CopyKeyUnavailable);
        }
        let keys = self.device.keys.pair()?;
        let by = (&self.device.device.0, &keys);
        let of = (number, revision);
        let list = self.own()?;
        let bytes = copy
            .key
            .seal_piece(&self.crypto, list, of, plain, by, now)?;
        Ok(WrittenPiece {
            number,
            revision,
            key: copy.key.version(),
            bytes: Raw(bytes),
        })
    }

    /// A new piece, or a known one written again.
    pub fn recovery_piece(
        &mut self,
        number: u32,
        revision: u32,
        lines: &str,
        now: u64,
    ) -> Result<WrittenPiece> {
        if number == FRONT || lines.len() > max::ARCHIVE_LINES {
            return Err(Error::Malformed);
        }
        check_lines(lines)?;
        self.must_be_active()?;
        let named = self.copy_now()?.shelf.index.get(&number);
        if revision <= named.map_or(0, |named| named.revision) {
            return Err(Error::ArchiveOlder);
        }
        let written = self.write(number, revision, lines.as_bytes(), now)?;
        let hash = Hex(self.crypto.hash(&written.bytes.0)?);
        let shelf = &mut self.copy_mut()?.shelf;
        shelf.ahead.insert(number, Named { revision, hash });
        self.save_recovery()?;
        Ok(written)
    }

    /// The front names every piece this device knows of. It counts when the server has taken it.
    pub fn recovery_front(&mut self, data: &str, now: u64) -> Result<WrittenPiece> {
        self.must_be_active()?;
        let shelf = &self.copy_now()?.shelf;
        if !shelf.is_known {
            return Err(Error::ArchiveOlder);
        }
        let revision = shelf.front.map_or(0, |is| is.revision) + 1;
        let named = shelf.named();
        let written = self.write(FRONT, revision, &front_plain(&named, data), now)?;
        if written.bytes.0.len() > max::ARCHIVE_FRONT {
            return Err(Error::ArchiveFull);
        }
        let hash = Hex(self.crypto.hash(&written.bytes.0)?);
        let copy = self.copy_mut()?;
        copy.shelf.written = Some((Named { revision, hash }, named));
        copy.written_at = now;
        self.save_recovery()?;
        Ok(written)
    }

    pub fn recovery_taken(&mut self, revision: u32) -> Result<()> {
        let shelf = &mut self.copy_mut()?.shelf;
        // Said twice.
        if shelf.front.is_some_and(|is| is.revision == revision) {
            return Ok(());
        }
        let written = shelf.written.take_if(|(is, _)| is.revision == revision);
        let (front, index) = written.ok_or(Error::ArchiveOlder)?;
        shelf.set(front, index);
        self.save_recovery()
    }

    // -------------------------------------------------------------------------------- coming back

    /// A new device without any other one. `entries` is the whole list as the server has it. Until the
    /// server has taken the entry this is called again, with the list as it is then. `gone` is the device
    /// the person gives up for this one, and only a full list allows it. When the copy or its front was
    /// written on a longer list, nothing is signed.
    pub fn recovery_restore(
        &mut self,
        held: &Id,
        given: Given<'_>,
        gone: Option<Id>,
        now: u64,
    ) -> Result<Restored> {
        let held = self.held(held, now)?;
        let restored = self.restore(&held.passkey, given, gone, now);
        self.held = Some(held);
        restored
    }
    fn restore(
        &mut self,
        passkey: &FromPasskey,
        given: Given<'_>,
        gone: Option<Id>,
        now: u64,
    ) -> Result<Restored> {
        let may = match self.state() {
            DeviceState::New | DeviceState::Linking => true,
            DeviceState::Waiting => self.recovery.is_restoring,
            _ => false,
        };
        if !may {
            return Err(Error::DeviceNotActive);
        }
        let account = self.known.account;
        let opened = open_key(&self.crypto, &account, given.passkey, passkey)?;
        let mut list = List::new_here(&self.crypto, account, &given.entries, now)?;
        self.is_no_shorter(&list)?;
        let (key, shelf, front) = self.open_all(&list, &opened, passkey, &given)?;
        let own = self.device.device.0;
        let keys = self.device.keys.pair()?;
        let mut entries = given.entries;
        let is_on_it = list.device(&own).is_some_and(|d| d.key == keys.public());
        let entry = if is_on_it {
            // The server took it, and its answer was lost.
            let of_own = |bytes: &&Raw| claims(&bytes.0).is_ok_and(|(e, _)| e.device == own);
            let taken = entries.iter().find(of_own).ok_or(Error::Internal)?;
            taken.0.clone()
        } else {
            let entry = self.comes_back(&list, &opened, &keys, gone, now)?;
            list.next(&self.crypto, &entry)?;
            entries.push(Raw(entry.clone()));
            entry
        };
        self.device.entries = entries;
        self.device.state = DeviceState::Waiting;
        self.device.identity = Some(Hex(list.identity));
        // Made a second time, the new key of the copy is the same.
        let next = self
            .recovery
            .copy
            .as_mut()
            .and_then(|copy| copy.next.take());
        let copy = key.map(|key| Copy {
            next,
            is_taken: true,
            shelf,
            ..Copy::new(key, now)
        });
        self.put_copy(copy);
        self.recovery.is_restoring = true;
        self.set_own(list)?;
        self.note_signed(&entry)?;
        let copy = if is_on_it {
            None
        } else {
            self.keys_for(&entry)?
        };
        self.save_recovery()?;
        Ok(Restored { entry, copy, front })
    }

    /// Made a second time: nothing the server showed before is missing now, but for the own entry, which it
    /// had not taken.
    fn is_no_shorter(&self, list: &List) -> Result<()> {
        let Some(before) = &self.known.own else {
            return Ok(());
        };
        let own = self.device.device;
        let of_others = before.entries.iter().filter(|(e, _)| e.device != own.0);
        for (entry, hash) in of_others {
            match list.entries.get(entry.number as usize - 1) {
                None => return Err(Error::ListOlder),
                Some((_, now)) if now != hash => return Err(Error::ListFraud),
                Some(_) => {}
            }
        }
        Ok(())
    }

    /// What a passkey opens of a copy, by the list it belongs to. The signing key comes first: nobody but
    /// the passkey can have sealed it, so it says that the list is a true one.
    #[allow(clippy::type_complexity)]
    fn open_all(
        &self,
        list: &List,
        opened: &Opened,
        passkey: &FromPasskey,
        given: &Given<'_>,
    ) -> Result<(Option<CopyKey>, Shelf, Option<FrontView>)> {
        if !opened.is_on(list) {
            return Err(Error::ArchiveDamaged);
        }
        let mut shelf = Shelf::default();
        let private = &passkey.pair.private;
        let open = |bytes| CopyKey::open(&self.crypto, list, &opened.device, private, bytes);
        let key = given.copy.map(open).transpose()?;
        let front = match (&key, given.front) {
            (Some(key), Some(bytes)) => {
                let piece = key.open_piece(&self.crypto, list, FRONT, bytes)?;
                let data = shelf.take_front(key, piece)?;
                Some(shelf.view(data))
            }
            (Some(key), None) => {
                shelf.take_none(key)?;
                None
            }
            (None, None) => None,
            (None, Some(_)) => return Err(Error::Malformed),
        };
        Ok((key, shelf, front))
    }

    /// The entry of a device that comes back, signed with the recovery key and with its own.
    fn comes_back(
        &self,
        list: &List,
        opened: &Opened,
        keys: &SignatureKeyPair,
        gone: Option<Id>,
        now: u64,
    ) -> Result<Vec<u8>> {
        match gone {
            None if list.is_full() => return Err(Error::TooManyDevices),
            Some(_) if !list.is_full() => return Err(Error::ListInvalid),
            _ => {}
        }
        // Signed before, and the server has not taken it yet, or says so.
        if let Some(signed) = self.entry_pending(list) {
            if claims(&signed.entry.0)?.0.gone != gone {
                return Err(Error::EntryPending);
            }
            return Ok(signed.entry.0.clone());
        }
        let last = &list.entries[list.entries.len() - 1].0;
        let entry = Entry {
            account: list.account,
            identity: Some(list.identity),
            number: list.number() + 1,
            previous: Some(list.hash()),
            action: if gone.is_some() {
                Action::RecoveryReplace
            } else {
                Action::Add
            },
            device: self.device.device.0,
            class: self.class,
            key: keys.public().to_vec(),
            by: opened.device,
            time: now.max(last.time),
            request: None,
            contract: CONTRACT_VERSION,
            gone,
            expects: Some(list.identity),
            copy: Some(self.device.copy_public(&self.crypto)?),
            signer_copy: None,
        };
        entry.sign(&self.crypto, &opened.keys, Some(keys))
    }

    /// The server took the entry with which this device came back.
    pub(crate) fn recovery_came_back(&mut self, entry: &[u8]) -> Result<()> {
        let (claim, _) = claims(entry)?;
        if !self.recovery.is_restoring || claim.device != self.device.device.0 {
            return Ok(());
        }
        self.recovery.is_restoring = false;
        self.held = None;
        self.device.state = DeviceState::Active;
        self.save_device()?;
        self.recovery_follow()?;
        self.save_recovery()
    }

    /// The copy of a former identity, to read alone.
    pub fn recovery_read_former(
        &mut self,
        held: &Id,
        given: Given<'_>,
        now: u64,
    ) -> Result<FrontView> {
        let held = self.held(held, now)?;
        let former = self.former_of(&held.passkey, &given, now);
        self.held = Some(held);
        let (former, front) = former?;
        self.former = Some(former);
        Ok(front)
    }
    fn former_of(
        &self,
        passkey: &FromPasskey,
        given: &Given<'_>,
        now: u64,
    ) -> Result<(Former, FrontView)> {
        let account = self.known.account;
        let opened = open_key(&self.crypto, &account, given.passkey, passkey)?;
        let list = List::new_here(&self.crypto, account, &given.entries, now)?;
        // What this device knows of that identity is not missing now.
        let mut past = self.device.past.iter();
        if let Some(past) = past.find(|past| past.identity.0 == list.identity) {
            match list.entries.get(past.number as usize - 1) {
                None => return Err(Error::ListOlder),
                Some((_, hash)) if *hash != past.hash.0 => return Err(Error::ListFraud),
                Some(_) => {}
            }
        }
        let (key, shelf, front) = self.open_all(&list, &opened, passkey, given)?;
        let key = key.ok_or(Error::Malformed)?;
        let front = front.ok_or(Error::Malformed)?;
        Ok((Former { list, key, shelf }, front))
    }
    pub fn recovery_leave_former(&mut self) {
        self.former = None;
    }

    // ----------------------------------------------------------------------------- the list has moved

    /// The own list has moved. The key that was made for an entry counts once the entry stands, and the copy
    /// goes with this device and with the last passkey. While the server shows a foreign list, all stays.
    pub(crate) fn recovery_follow(&mut self) -> Result<()> {
        if !self.is_on_own_list() || self.recovery.is_restoring {
            return Ok(());
        }
        let own = self.known.own.as_ref().ok_or(Error::Internal)?;
        let is_out = own.device(&self.device.device.0).is_none();
        // Whoever signed for the list with a recovery key had opened it with the passkey.
        let was = self.recovery.unchecked.len();
        self.recovery.unchecked.retain(|one| {
            let mut entries = own.entries.iter().map(|(entry, _)| entry);
            let went = entries
                .clone()
                .any(|e| e.device == one.0 && e.action.takes_off());
            !went && !entries.any(|e| e.by == one.0)
        });
        let mut has_moved = self.recovery.unchecked.len() != was;
        if let Some(copy) = &mut self.recovery.copy {
            let stands = |of: &Hex<48>| own.entries.iter().any(|(_, hash)| *hash == of.0);
            if let Some((_, key)) = copy.next.take_if(|(of, _)| stands(of)) {
                let is_same = key.copy == copy.key.copy;
                // The server may have shown a later one meanwhile.
                if !is_same || key.version() >= copy.key.version() {
                    copy.key = key;
                }
                copy.is_taken = true;
                if !is_same {
                    copy.shelf = Shelf::default();
                }
                // Nobody has written to a copy before it was there.
                copy.shelf.is_known |= copy.key.version() == 1;
                has_moved = true;
            }
            let at = copy.key.at;
            let ends = |(entry, _): &(Entry, Hash)| {
                let after = own.at(entry.number).unwrap_or_default();
                entry.action == Action::RecoveryRemove
                    && entry.number > at
                    && after.iter().all(|d| d.class != Class::Recovery)
            };
            if is_out || own.entries.iter().any(ends) {
                self.put_copy(None);
                has_moved = true;
            }
        }
        if has_moved {
            self.save_recovery()?;
        }
        Ok(())
    }

    /// With a new identity the recovery keys and the copy of the one before are over.
    pub(crate) fn recovery_forget(&mut self) -> Result<()> {
        self.put_copy(None);
        self.recovery.unchecked.clear();
        self.recovery.is_restoring = false;
        self.save_recovery()
    }
}
