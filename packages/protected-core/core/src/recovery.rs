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

use crate::copy::{
    add_older, check_lines, copy_of, front_plain, CopyKey, Named, Piece, SealedKey, Seed, Shelf,
    FRONT,
};
use crate::core::{Core, InLog, LogSays, Said, SignedEntry};
use crate::crypto::{Crypto, Key, Sealed};
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::{max, ARCHIVE_STALE, CONTRACT_VERSION, COPY_COUNT_MAX, PASSKEY_HELD};
use crate::lists::{claims, hash_of, sign_comer, Action, Class, Comer, Entry, List};
use crate::log::{LogName, LogProof, LogValue};
use crate::state::{DeviceState, Keys};
use crate::wire::{Format, Hash, Id, Reader, Writer};

const SEALED_KEY: &str = "recovery key";
const STORE_KEY: &str = "store key";
/// The longest name of a store.
const STORE_NAME: usize = 256;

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
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct RecoveryRecord {
    pub copy: Option<Copy>,
    /// Recovery keys this device made and whose passkey it did not see open everything.
    unchecked: Vec<Uid>,
    /// Copies this device has left. None of them comes back.
    left: Vec<Uid>,
    /// Came back with a passkey, and the server has not said yet that it took the entry.
    is_restoring: bool,
}
impl RecoveryRecord {
    /// Whether the server took what was made before is known to nobody any more.
    pub fn starts_again(&mut self) {
        if let Some(copy) = &mut self.copy {
            copy.shelf.doubt();
        }
    }
    pub fn is_empty(&self) -> bool {
        let Self {
            copy,
            unchecked,
            left,
            is_restoring,
        } = self;
        copy.is_none() && unchecked.is_empty() && left.is_empty() && !is_restoring
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Copy {
    key: CopyKey,
    /// Whether the server has this copy.
    is_taken: bool,
    /// The version the server has. It is another one than that of `key` when the newest does not open here.
    newest: u32,
    /// Whether this device has to turn the key before it writes, though it is the newest: it knows a seed
    /// better than the others or one they lack, or one that came after it made the key. That one could have given a passkey
    /// something else, which nobody sees but whoever comes back with it.
    #[serde(default)]
    is_split: bool,
    /// The key as it is once an entry stands that this device signed.
    next: Option<(Hex<48>, CopyKey)>,
    /// What to go back to when the server did not take the key made here. It may have taken the entry alone:
    /// somebody goes, whatever is wrong with the keys.
    #[serde(default)]
    before: Before,
    shelf: Shelf,
    /// The time of the front that the server has, and 0 while there is none or nobody can read that one.
    written_at: u64,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Before {
    /// The server has shown the key there is.
    #[default]
    Over,
    Nothing,
    Was(Box<Copy>),
}
impl Copy {
    fn new(key: CopyKey) -> Self {
        Self {
            newest: key.version(),
            key,
            is_taken: false,
            is_split: false,
            next: None,
            before: Before::Over,
            shelf: Shelf::default(),
            written_at: 0,
        }
    }
}
impl Copy {
    fn is_of_now(&self, left_at: u32) -> bool {
        self.is_newest(left_at) && !self.is_split
    }
    fn is_newest(&self, left_at: u32) -> bool {
        self.key.at >= left_at && self.key.version() == self.newest
    }
    /// Whether something newer than this front is missing, and else whether only its writer has left. In doubt
    /// it is missing: a key that is not here may name another front. `from`: the server's version.
    fn doubts(&self, list: &List, piece: &Piece, from: u32) -> (bool, bool) {
        let is_of_gone = self.shelf.is_of_gone(&self.key, piece);
        let is_whole = self.is_of_now(0) && from == self.key.version();
        let is_harmless = is_whole && list.has_left_alone(&piece.by.0, self.key.at);
        let is_behind = self.shelf.is_ahead_of(piece) || is_of_gone && !is_harmless;
        (is_behind, is_of_gone && !is_behind)
    }
    /// Whether the key names another front than the one there is, and none that is older. The server has that one
    /// no more: it was the last but one of a device that has gone. Or it keeps it back. The one there is counts
    /// then, and the person is told, for without it nothing would ever be written again. What this device saw
    /// itself of a device on the list binds all the same.
    fn is_named_missing(&self, list: &List, piece: Option<&Piece>) -> bool {
        let Some(named) = self.key.front else {
            return false;
        };
        let is_closed = |one: &Piece| matches!(one.plain, Err(Error::CopyKeyUnavailable));
        let is_past = piece.is_none_or(|one| {
            one.is != named && one.is.revision <= named.revision && !is_closed(one)
        });
        let binding = self.shelf.binding(list);
        is_past && binding.is_none_or(|is| piece.is_some_and(|one| one.is.revision >= is.revision))
    }
    /// Of a device that has gone, and this device never saw it. It may have been written after that.
    fn is_strange(&self, piece: &Piece) -> bool {
        !piece.is_here && self.shelf.front != Some(piece.is)
    }
    /// What opened a piece of its version is the seed of it, by the word of whoever wrote it.
    fn learn_from(&mut self, list: &List, by: &Uid, opens: Option<(u32, Seed)>) {
        if let Some((version, seed)) = opens {
            self.is_split |= self.key.proved(version, &seed, came_at(list, &by.0));
        }
    }
    /// The server's key of this version is not one that this device has: whatever it has instead is written
    /// with no more.
    fn close(&mut self, version: u32) {
        if version >= self.key.version() {
            self.newest = self.newest.max(version);
            self.is_split = true;
        }
    }
}
/// The passkey that goes onto the list, and one that allows it.
const HELD: usize = 2;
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
    /// The device that added it, by the id it has now, or had last.
    pub added_by: Uid,
    pub is_checked: bool,
}
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyView {
    pub version: u32,
    pub is_key_old: bool,
    pub front: Option<u32>,
    /// The numbers of the pieces of which this device does not know whether the server has them.
    pub in_doubt: Vec<u32>,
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
pub struct StoreKey {
    pub device: Uid,
    pub sealed: Raw,
}
#[derive(Serialize)]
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
#[serde(rename_all = "camelCase")]
pub struct FrontView {
    pub data: String,
    pub revision: u32,
    /// The highest number first.
    pub pieces: Vec<PieceView>,
    /// A device of the list wrote what nobody can read, or nothing opens the copy here. The rest is what was
    /// known before it.
    pub is_damaged: bool,
    /// Something newer was given or named and is missing, or this device knew a newer one.
    pub is_behind: bool,
    /// Its writer left by itself, and nobody turned the key since. Nothing says that something is missing.
    pub is_unconfirmed: bool,
}
#[derive(Clone, Debug, Serialize)]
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
    /// What the log of keys has under the own account, if it was there.
    pub proof: Option<LogProof>,
    /// The sealed signing key.
    pub passkey: &'a [u8],
    /// The key of the copy as it was sealed for this passkey, with the version it is of, and the front:
    /// the newest first.
    pub copies: Vec<(u32, &'a [u8])>,
    pub fronts: Vec<&'a [u8]>,
}
/// A passkey that was touched, and the signing key the server keeps for it.
#[derive(Deserialize)]
pub struct Touch {
    pub held: Uid,
    pub passkey: Raw,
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

/// What a passkey opens of a copy.
#[derive(Default)]
struct Found {
    key: Option<CopyKey>,
    /// The version the server has.
    newest: u32,
    is_split: bool,
    shelf: Shelf,
    front: Option<FrontView>,
    written_at: u64,
}
/// What counts of the time of a front: nothing when nobody can read it, for a copy is ready when the server has
/// one that would open.
fn opened_at<T>(time: u64, front: &Option<T>) -> u64 {
    front.as_ref().map_or(0, |_| time)
}
fn came_at(list: &List, device: &Id) -> u32 {
    list.came_at(device).unwrap_or(u32::MAX)
}
/// None for what a device of the list made for nobody. That the list is too short stays an error.
fn readable<T>(read: Result<T>) -> Result<Option<T>> {
    match read {
        Err(Error::ArchiveDamaged | Error::Malformed) => Ok(None),
        read => read.map(Some),
    }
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
pub(crate) struct Opened {
    pub(crate) device: Id,
    identity: Hash,
    pub(crate) keys: SignatureKeyPair,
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

fn store_head(account: &Id, passkey: &Id, name: &str) -> Vec<u8> {
    let head = Writer::new(Format::StoreKey).raw(account).raw(passkey);
    head.vec(name.as_bytes()).done()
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
    fn view(&self, data: Option<String>) -> FrontView {
        let pieces = self.index.iter().rev();
        FrontView {
            is_damaged: data.is_none(),
            is_behind: false,
            is_unconfirmed: false,
            data: data.unwrap_or_default(),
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
    /// Nothing is stored while there is nothing to say, for an older core cannot read this record and opens
    /// nothing beside it. One that was there goes.
    pub(crate) fn save_recovery(&mut self) -> Result<()> {
        if self.recovery.is_empty() {
            self.writes.insert("recovery".to_owned(), None);
            return Ok(());
        }
        let record = std::mem::take(&mut self.recovery);
        let saved = self.save("recovery", &record);
        self.recovery = record;
        saved
    }

    /// The copy, when its key is the one of now: the newest, and nobody has gone from the list since.
    fn copy_now(&self) -> Result<&Copy> {
        let left_at = self.own()?.left_at();
        let copy = self.recovery.copy.as_ref();
        copy.filter(|copy| self.is_on_own_list() && copy.is_of_now(left_at))
            .ok_or(Error::CopyKeyUnavailable)
    }
    fn copy_mut(&mut self) -> Result<&mut Copy> {
        let copy = self.recovery.copy.as_mut();
        copy.ok_or(Error::CopyKeyUnavailable)
    }
    fn has_left(&self, copy: &Id) -> bool {
        self.recovery.left.contains(&Uid(*copy))
    }
    /// Puts another copy in the place of the one before, which never comes back.
    /// While the server has not taken the new one, the one before can come back.
    fn put_copy(&mut self, mut copy: Option<Copy>) {
        let record = &mut self.recovery;
        let was = record.copy.take();
        let mut gone = Vec::new();
        match (&mut copy, was) {
            (Some(copy), was) if !copy.is_taken => {
                copy.before = match was {
                    None => Before::Nothing,
                    Some(was) if matches!(was.before, Before::Over) => Before::Was(Box::new(was)),
                    Some(was) => {
                        gone.push(was.key.copy);
                        was.before
                    }
                };
            }
            (_, Some(was)) => {
                gone.push(was.key.copy);
                if let Before::Was(before) = was.before {
                    gone.push(before.key.copy);
                }
            }
            (_, None) => {}
        }
        let now = copy.as_ref().map(|copy| copy.key.copy);
        record.left.retain(|id| Some(*id) != now);
        record.copy = copy;
        for id in gone {
            if Some(id) != now && !record.left.contains(&id) {
                record.left.push(id);
            }
        }
        let over = record.left.len().saturating_sub(LEFT);
        record.left.drain(..over);
    }
    /// What a refused call changed is stored nowhere, so nothing of it stays in the memory either.
    fn whole<T>(&mut self, work: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let before = self.recovery.clone();
        let done = work(self);
        if done.is_err() {
            self.recovery = before;
        }
        done
    }
    /// The server never took the key made here: back to the one before.
    fn undo_key(&mut self) {
        let Some(copy) = self.recovery.copy.take() else {
            return;
        };
        self.recovery.copy = match copy.before {
            Before::Over => Some(copy),
            Before::Nothing => None,
            Before::Was(was) if was.key.copy == copy.key.copy => Some(Copy {
                shelf: copy.shelf,
                written_at: copy.written_at,
                ..*was
            }),
            Before::Was(was) => Some(*was),
        };
    }
    /// The server has shown the key there is, so nobody goes back behind it.
    fn confirm_key(&mut self) {
        let Some(copy) = &mut self.recovery.copy else {
            return;
        };
        if let Before::Was(was) = std::mem::take(&mut copy.before) {
            if was.key.copy != copy.key.copy {
                self.recovery.left.push(was.key.copy);
            }
        }
    }

    pub fn recovery_state(&self, now: u64) -> Result<RecoveryView> {
        let list = self.own()?;
        let passkeys = list.recovery().map(|d| PasskeyView {
            device: Uid(d.device),
            since: d.since,
            added_by: Uid(list.now_of(&d.by)),
            is_checked: !self.recovery.unchecked.contains(&Uid(d.device)),
        });
        let passkeys: Vec<PasskeyView> = passkeys.collect();
        let copy = self.recovery.copy.as_ref();
        let is_key_old = !copy.is_some_and(|copy| copy.is_taken) || self.copy_now().is_err();
        // Also one of a time that is far ahead, by a clock that was wrong.
        let is_stale = |copy: &Copy| now.abs_diff(copy.written_at) > ARCHIVE_STALE;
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
            in_doubt: copy.shelf.doubts.keys().copied().collect(),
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
        if self.held.len() >= HELD {
            self.held.remove(0);
        }
        self.held.push(Held {
            id,
            until: now.saturating_add(PASSKEY_HELD),
            passkey,
        });
        Ok((id, credential))
    }
    pub fn recovery_let_go(&mut self, held: &Id) {
        self.held.retain(|one| one.id != *held);
    }
    /// Takes it out for one call. Whoever is not done with it puts it back.
    fn held(&mut self, held: &Id, now: u64) -> Result<Held> {
        // Nor does it live longer when the clock is put back.
        let times = now..=now.saturating_add(PASSKEY_HELD);
        self.held.retain(|one| times.contains(&one.until));
        let place = self.held.iter().position(|one| one.id == *held);
        Ok(self.held.remove(place.ok_or(Error::PasskeyCancelled)?))
    }
    /// The signing key of a passkey that was touched and is on the own list.
    pub(crate) fn touch(&mut self, touch: Option<&Touch>, now: u64) -> Result<Option<Opened>> {
        let Some(Touch { held, passkey }) = touch else {
            return Ok(None);
        };
        let held = self.held(&held.0, now)?;
        let opened = open_key(&self.crypto, &self.known.account, &passkey.0, &held.passkey);
        self.held.push(held);
        let opened = opened?;
        if !opened.is_on(self.own()?) {
            return Err(Error::ArchiveDamaged);
        }
        Ok(Some(opened))
    }

    /// A passkey comes onto the list. The first one begins the copy, unless there is one already.
    pub fn recovery_create(
        &mut self,
        held: &Id,
        touch: Option<&Touch>,
        now: u64,
    ) -> Result<RecoverySetup> {
        let touch = self.touch(touch, now)?;
        let held = self.held(held, now)?;
        let made = self.create(&held.passkey, touch.as_ref(), now);
        self.held.push(held);
        made
    }
    fn create(
        &mut self,
        passkey: &FromPasskey,
        touch: Option<&Opened>,
        now: u64,
    ) -> Result<RecoverySetup> {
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
        let signed = self.sign_with(add, device, class, public, Some(comer), None, touch, now)?;
        let sealed = seal_key(&self.crypto, &account, &device, &expects, &keys, passkey)?;
        if self.recovery.copy.is_none() {
            let key = CopyKey::new(&self.crypto, self.own()?.number())?;
            self.put_copy(Some(Copy::new(key)));
        }
        let copy = self.keys_for(&signed.entry)?;
        self.recovery.unchecked.push(Uid(device));
        self.save_recovery()?;
        self.note_signed(&signed.entry)?;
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
        self.held.push(held);
        let Some((device, key)) = opened? else {
            return Ok(false);
        };
        // Whoever has none, or an older one, has it now.
        let opens = self.take_key(key) == Ok(true);
        if opens {
            self.recovery.unchecked.retain(|one| one.0 != device);
        }
        self.save_recovery()?;
        Ok(opens)
    }
    fn opens(
        &self,
        passkey: &FromPasskey,
        sealed: &[u8],
        copy: &[u8],
    ) -> Result<Option<(Id, CopyKey)>> {
        let own = self.own()?;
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
        let opens = verified.is_ok() && opened.is_on(own);
        Ok(key.ok().filter(|_| opens).map(|key| (opened.device, key)))
    }

    /// A key of the client's own store, sealed for every passkey of the own list. It stays beside that
    /// store: with one of them it opens there without a server. `name` says which store it is for.
    pub fn recovery_seal_here(&self, name: &str, key: &Key) -> Result<Vec<StoreKey>> {
        self.must_be_active()?;
        if name.len() > STORE_NAME {
            return Err(Error::Malformed);
        }
        let (own, account) = (self.own()?, self.known.account);
        let mut sealed = Vec::new();
        for passkey in own.recovery() {
            // One of an older core has none.
            let Some(public) = own.copy_key(&passkey.device) else {
                continue;
            };
            let head = store_head(&account, &passkey.device, name);
            let one = self
                .crypto
                .hpke_seal(public, STORE_KEY, &head, key.as_slice())?;
            let bytes = Writer::default().raw(&head).vec(&one.kem).vec(&one.sealed);
            sealed.push(StoreKey {
                device: Uid(passkey.device),
                sealed: Raw(bytes.done()),
            });
        }
        Ok(sealed)
    }
    /// Asks nothing of the list: the records of this device may lie in the very store that is closed.
    pub fn recovery_open_here(
        &mut self,
        held: &Id,
        name: &str,
        sealed: &[u8],
        now: u64,
    ) -> Result<Key> {
        let mut r = Reader::new(Format::StoreKey, sealed, max::STORE_KEY)?;
        let (account, device) = (r.id()?, r.id()?);
        let theirs = r.vec()? != name.as_bytes() || account != self.known.account;
        let one = Sealed {
            kem: r.vec()?.to_vec(),
            sealed: r.vec()?.to_vec(),
        };
        r.end()?;
        let held = self.held(held, now)?;
        let head = store_head(&self.known.account, &device, name);
        let private = &held.passkey.pair.private;
        let plain = self.crypto.hpke_open(private, STORE_KEY, &head, &one);
        self.held.push(held);
        let plain = Zeroizing::new(plain.filter(|_| !theirs).ok_or(Error::ArchiveDamaged)?);
        let key = <[u8; 32]>::try_from(plain.as_slice()).map_err(|_| Error::ArchiveDamaged)?;
        Ok(Zeroizing::new(key))
    }

    pub fn recovery_remove(
        &mut self,
        device: &Id,
        touch: Option<&Touch>,
        now: u64,
    ) -> Result<EntryWithCopy> {
        self.must_be_active()?;
        let touch = self.touch(touch, now)?;
        let key = self.own()?.device(device).cloned();
        let key = key.filter(|d| d.class == Class::Recovery);
        let key = key.ok_or(Error::ListInvalid)?;
        let away = Action::RecoveryRemove;
        let (device, class, touch) = (key.device, key.class, touch.as_ref());
        let signed = self.sign_with(away, device, class, &key.key, None, None, touch, now)?;
        self.with_copy(signed)
    }

    // --------------------------------------------------------------------------- the key of the copy

    /// Ends every call that signs an entry of the own list. The entry is noted at the end, so that none is
    /// pending after a failure.
    pub(crate) fn with_copy(&mut self, signed: SignedEntry) -> Result<EntryWithCopy> {
        let copy = self.keys_for(&signed.entry)?;
        if copy.is_some() {
            self.save_recovery()?;
        }
        self.note_signed(&signed.entry)?;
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

    /// The keys that go with an entry of this device. Nobody stays on a list, and nobody who comes back with
    /// a passkey stays away, because something is wrong with the copy: that entry goes without keys then.
    fn keys_for(&mut self, entry: &[u8]) -> Result<Option<CopyKeys>> {
        let goes_first = self.recovery.is_restoring || claims(entry)?.0.action.takes_off();
        match self.keys_with(entry) {
            Err(_) if goes_first => Ok(None),
            keys => keys,
        }
    }
    /// None: it does not have the key of now, it goes itself and would know the next one, or the copy ends
    /// with the last passkey.
    fn keys_with(&mut self, entry: &[u8]) -> Result<Option<CopyKeys>> {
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
        let goes = entry.action == Action::Remove && entry.device == entry.by;
        let comer = entry.device;
        let is_restoring = self.recovery.is_restoring;
        let copy = self.recovery.copy.as_ref().filter(|_| !is_last && !goes);
        let Some(copy) = copy.filter(|copy| is_restoring || copy.is_newest(left_at)) else {
            return Ok(None);
        };
        // A device that comes back with a passkey turns a key that is due as well.
        let turns = entry.action.takes_off() || !copy.is_of_now(left_at);
        // Asked for once more, it is the same key.
        let known = copy
            .next
            .as_ref()
            .filter(|(of, key)| *of == hash && (key.follows(&copy.key) || !copy.is_taken));
        let key = match known {
            Some((_, key)) => key.clone(),
            None if turns && copy.is_taken => {
                let front = copy.shelf.front.or(copy.key.front);
                copy.key.turned(&self.crypto, copy.newest, number, front)?
            }
            // Nobody has a copy that the server never had, and whoever goes may have seen its key.
            None if turns => CopyKey::new(&self.crypto, number)?,
            None => copy.key.clone(),
        };
        let from = if copy.is_taken { copy.newest } else { 0 };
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
    pub fn recovery_begin(&mut self, _now: u64) -> Result<CopyKeys> {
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
        self.put_copy(Some(Copy::new(key)));
        self.save_recovery()?;
        Ok(CopyKeys {
            version,
            from: 0,
            keys,
        })
    }

    /// The next version of the key for everybody on the list, without an entry: somebody has gone who could
    /// not make it, or the newest does not open here. `from` is the version the server has. It counts when
    /// `recovery_open` took it as the server gives it back.
    pub fn recovery_turn(
        &mut self,
        from: u32,
        front: Option<&[u8]>,
    ) -> Result<(CopyKeys, Option<FrontView>)> {
        self.whole(|core| core.turn(from, front))
    }
    fn turn(&mut self, from: u32, front: Option<&[u8]>) -> Result<(CopyKeys, Option<FrontView>)> {
        self.must_be_active()?;
        self.must_be_one_list()?;
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let own = self.own()?.clone();
        let id = front.and_then(copy_of).map(|(_, id)| id);
        let is_behind =
            |copy: &Copy| from < copy.key.version() || id.is_some_and(|id| id != copy.key.copy.0);
        if self.recovery.copy.as_ref().is_some_and(is_behind) {
            self.undo_key();
        }
        // Nothing opens the copy here, and its front says which one it is.
        let unknown = match id {
            Some(id) if self.recovery.copy.is_none() && !self.has_left(&id) => {
                Some(CopyKey::unknown(id))
            }
            _ => None,
        };
        let piece = match (front, &unknown) {
            (Some(bytes), Some(key)) => Some(key.open_piece(&self.crypto, &own, FRONT, bytes)?),
            (Some(bytes), None) => Some(self.open_own(FRONT, bytes)?),
            (None, _) => None,
        };
        if let Some(key) = unknown {
            let mut copy = Copy::new(key);
            copy.is_taken = true;
            self.put_copy(Some(copy));
        }
        let copy = self.copy_mut()?;
        if !copy.is_taken {
            return Err(Error::CopyKeyUnavailable);
        }
        let version = copy.key.version();
        let is_due = copy.key.at < own.left_at() || version != copy.newest || from != version;
        // One of a device that has gone and that nobody knows: the next key names none of it, and the server goes
        // back behind it.
        let is_passed = !is_due
            && copy.is_named_missing(&own, piece.as_ref())
            && piece.as_ref().is_some_and(|one| copy.is_strange(one));
        let piece = piece.filter(|_| !is_passed);
        let is_none = piece.is_none();
        let view = match piece {
            None => {
                copy.shelf.doubt();
                None
            }
            Some(piece) => {
                let (time, by, opens) = (piece.time, piece.by, piece.opens.clone());
                let (mut is_behind, is_unconfirmed) = copy.doubts(&own, &piece, from);
                let mut taken = copy
                    .shelf
                    .take_front(&own, &copy.key, piece.clone(), is_due);
                // What the key says of a later one was wrong, or the server keeps that one back. The next key
                // names the one there is.
                let is_missing = copy.key.front.is_some()
                    && matches!(taken, Err(Error::ArchiveOlder | Error::ArchiveDamaged));
                if is_missing {
                    let mut without = copy.key.clone();
                    without.front = None;
                    taken = copy.shelf.take_front(&own, &without, piece, is_due);
                    is_behind = true;
                }
                let data = taken?;
                copy.written_at = opened_at(time, &data);
                let mut view = copy.shelf.view(data);
                view.is_behind = is_behind;
                view.is_unconfirmed = is_unconfirmed && !is_behind;
                copy.learn_from(&own, &by, opens);
                Some(view)
            }
        };
        // Without a front at the server the key names none of a device that has gone.
        let front = if is_none {
            copy.shelf.binding(&own)
        } else {
            copy.shelf.front
        };
        let key = copy.key.clone();
        let key = key.turned(&self.crypto, from, own.number(), front)?;
        let to: Vec<Id> = own.devices.iter().map(|d| d.device).collect();
        let keys = self.seal_for(&own, &key, &to)?;
        self.save_recovery()?;
        let version = key.version();
        Ok((
            CopyKeys {
                version,
                from,
                keys,
            },
            view,
        ))
    }

    /// The key as the server has it for this device. `copy_key_unavailable`: nothing is written before this
    /// device made the next one. This refusal alone changes what is stored, and `call` answers it as `opens`.
    pub fn recovery_open(&mut self, sealed: &[u8], _now: u64) -> Result<()> {
        let opens = self.whole(|core| core.open_key(sealed))?;
        opens.then_some(()).ok_or(Error::CopyKeyUnavailable)
    }
    /// Whatever comes out of it is written down: after a new start nothing is written with a key that the
    /// server has no more.
    fn open_key(&mut self, sealed: &[u8]) -> Result<bool> {
        self.must_be_active()?;
        if !self.is_on_own_list() {
            return Err(Error::DeviceNotActive);
        }
        let own = self.device.device.0;
        let private = self.device.copy_private(&self.crypto)?;
        let sealed = SealedKey::read(&self.crypto, self.own()?, &own, sealed);
        let Some(sealed) = readable(sealed)? else {
            if let Some(copy) = self.recovery.copy.as_mut().filter(|copy| copy.is_taken) {
                copy.close(copy.newest);
                self.save_recovery()?;
            }
            return Ok(false);
        };
        if let Some(copy) = &self.recovery.copy {
            if sealed.is_instead_of(&self.crypto, &copy.key)? {
                self.undo_key();
            }
        }
        let Some(key) = readable(sealed.open(&self.crypto, &private))? else {
            let has_left = self.has_left(&sealed.copy());
            match &mut self.recovery.copy {
                Some(copy) if copy.key.copy.0 == sealed.copy() => copy.close(sealed.version()),
                Some(copy) => copy.close(copy.newest),
                // Whoever has none at all knows now which copy it is, and makes the next key of it.
                None if has_left => {}
                None => {
                    let mut copy = Copy::new(CopyKey::unknown(sealed.copy()));
                    (copy.newest, copy.is_taken) = (sealed.version(), true);
                    self.put_copy(Some(copy));
                }
            }
            self.save_recovery()?;
            return Ok(false);
        };
        let opens = self.take_key(key)?;
        self.save_recovery()?;
        Ok(opens)
    }

    /// False: it contradicts what is sure. It is taken in all the same, so that the next one lacks nothing, and
    /// this device makes that one.
    fn take_key(&mut self, key: CopyKey) -> Result<bool> {
        if self.has_left(&key.copy.0) {
            return Err(Error::ArchiveOlder);
        }
        let own = self.own()?;
        let left_at = own.left_at();
        let own_came = came_at(own, &self.device.device.0);
        let came = key.by.map_or(own_came, |by| came_at(own, &by.0));
        let is_of_later = came > own_came;
        // Whoever made it may have gone since. It is no reason to give up one that is there.
        let is_past = key.at < left_at;
        match &mut self.recovery.copy {
            Some(copy) if copy.key.copy == key.copy => {
                let is_later = key.version() > copy.key.version();
                // Nor is it one from before the newest there was, though that did not open.
                if key.version() < copy.newest || is_later && is_past && copy.is_of_now(left_at) {
                    return Err(Error::ArchiveOlder);
                }
                let at = copy.key.at;
                let shows_own = key.has(&copy.key);
                let is_whole = copy.key.is_whole_in(&key);
                // Its own one from before it learned better says nothing against that.
                let came = if came == own_came { u32::MAX } else { came };
                let has_gone = copy.key.at < left_at;
                let Some((joined, contradicts)) = key.joined(&copy.key, came, has_gone) else {
                    copy.close(key.version());
                    return Ok(false);
                };
                copy.key = joined;
                // The same version is sealed for others at other places of the list.
                if !is_later {
                    copy.key.at = copy.key.at.max(at);
                }
                copy.newest = copy.key.version();
                copy.is_taken = true;
                if is_later {
                    copy.is_split = is_of_later || !is_whole;
                }
                copy.is_split |= contradicts;
                copy.next = None;
                // It may open the front that nothing here could read. What that names would be left out.
                if !contradicts {
                    copy.shelf.is_known &= copy.written_at > 0 || copy.shelf.front.is_none();
                }
                if shows_own {
                    self.confirm_key();
                }
                return Ok(!contradicts);
            }
            Some(copy) if copy.is_taken && is_past => return Err(Error::ArchiveOlder),
            _ => {
                let mut copy = Copy::new(key);
                (copy.is_taken, copy.is_split) = (true, is_of_later);
                self.put_copy(Some(copy));
            }
        }
        Ok(true)
    }

    // ------------------------------------------------------------------------------------ the pieces

    /// The front as the server has it, or its word that there is none.
    pub fn recovery_seen(&mut self, front: Option<&[u8]>) -> Result<Option<FrontView>> {
        self.must_be_active()?;
        self.copy_now()?;
        let piece = front.map(|bytes| self.open_own(FRONT, bytes)).transpose()?;
        let own = self.own()?.clone();
        let copy = self.copy_mut()?;
        let is_missing = copy.is_named_missing(&own, piece.as_ref());
        let mut key = copy.key.clone();
        if is_missing {
            key.front = None;
        }
        let seen = match piece {
            None => {
                copy.shelf.take_none(&own, &key)?;
                // So it is stale, whatever front there was before.
                copy.written_at = 0;
                None
            }
            Some(mut piece) => {
                // Only its place is taken, for the next one follows on it. Nothing of what it says is.
                let is_strange = is_missing && copy.is_strange(&piece);
                if is_strange {
                    (piece.plain, piece.opens) = (Err(Error::ArchiveDamaged), None);
                }
                let (time, by, opens) = (piece.time, piece.by, piece.opens.clone());
                let (is_behind, is_unconfirmed) = copy.doubts(&own, &piece, copy.newest);
                let data = copy.shelf.take_front(&own, &key, piece, is_strange)?;
                copy.learn_from(&own, &by, opens);
                copy.written_at = opened_at(time, &data);
                Some(FrontView {
                    is_behind: is_behind || is_missing,
                    is_unconfirmed: is_unconfirmed && !is_missing,
                    ..copy.shelf.view(data)
                })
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
        let identity = copy_of(bytes).map(|(identity, _)| identity);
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
        let (by, opens) = (piece.by, piece.opens.clone());
        let own = self.own()?.clone();
        let copy = self.copy_mut()?;
        let read = copy.shelf.take_piece(number, piece)?;
        copy.learn_from(&own, &by, opens);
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
        let is_count = number.max(revision) <= COPY_COUNT_MAX;
        if number == FRONT || !is_count || lines.len() > max::ARCHIVE_LINES {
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
        shelf.made.insert(number, Named { revision, hash });
        self.save_recovery()?;
        Ok(written)
    }

    /// What the server has now under the number of a piece this device made. Nobody has to be able to read it.
    pub fn recovery_found(&mut self, number: u32, bytes: Option<&[u8]>) -> Result<()> {
        if number == FRONT {
            return Err(Error::Malformed);
        }
        let shelf = &self.copy_mut()?.shelf;
        // Asked before the read, for that may end the doubt itself.
        let was_in_doubt = shelf.doubts.contains_key(&number);
        if !was_in_doubt && !shelf.made.contains_key(&number) {
            return Ok(());
        }
        // The very one, one made before it under the same revision, or one of another device.
        let read = bytes.map(|bytes| readable(self.recovery_read(number, bytes)));
        match read.transpose() {
            Ok(_) | Err(Error::ArchiveOlder | Error::CopyKeyUnavailable) => {}
            Err(error) => return Err(error),
        }
        self.copy_mut()?.shelf.settle(number, was_in_doubt);
        self.save_recovery()
    }

    /// The front names every piece this device knows of. It counts when the server has taken it.
    pub fn recovery_front(&mut self, data: &str, now: u64) -> Result<WrittenPiece> {
        self.must_be_active()?;
        let shelf = &self.copy_now()?.shelf;
        if !shelf.is_known {
            return Err(Error::ArchiveOlder);
        }
        if !shelf.doubts.is_empty() {
            return Err(Error::PieceInDoubt);
        }
        let revision = shelf.front.map_or(0, |is| is.revision) + 1;
        if revision > COPY_COUNT_MAX {
            return Err(Error::ArchiveFull);
        }
        let named = shelf.named();
        let written = self.write(FRONT, revision, &front_plain(&named, data), now)?;
        if written.bytes.0.len() > max::ARCHIVE_FRONT {
            return Err(Error::ArchiveFull);
        }
        let hash = Hex(self.crypto.hash(&written.bytes.0)?);
        let copy = self.copy_mut()?;
        copy.shelf.written = Some((Named { revision, hash }, named));
        copy.shelf.written_at = now;
        self.save_recovery()?;
        Ok(written)
    }

    pub fn recovery_taken(&mut self, revision: u32) -> Result<()> {
        let by = self.device.device;
        let copy = self.copy_mut()?;
        let shelf = &mut copy.shelf;
        // Said twice.
        if shelf.front.is_some_and(|is| is.revision == revision) {
            return Ok(());
        }
        let written = shelf.written.take_if(|(is, _)| is.revision == revision);
        let (front, index) = written.ok_or(Error::ArchiveOlder)?;
        shelf.set(front, by, index);
        copy.written_at = shelf.written_at;
        self.confirm_key();
        self.save_recovery()
    }

    // -------------------------------------------------------------------------------- coming back

    /// A new device without any other one. `entries` is the whole list as the server has it. Until the
    /// server has taken the entry this is called again, with the list as it is then. `gone` is the device
    /// the person gives up for this one, and a full list wants it. When the copy or its front was written on
    /// a longer list, nothing is signed.
    pub fn recovery_restore(
        &mut self,
        held: &Id,
        given: Given<'_>,
        gone: Option<Id>,
        now: u64,
    ) -> Result<Restored> {
        let held = self.held(held, now)?;
        let restored = self.restore(&held.passkey, given, gone, now);
        self.held.push(held);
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
        self.is_as_logged(&list, given.proof.as_ref(), now)?;
        let found = self.open_all(&list, &opened, passkey, &given)?;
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
        let front = found.front;
        let copy = found.key.map(|key| Copy {
            next,
            newest: found.newest,
            is_split: found.is_split,
            is_taken: true,
            shelf: found.shelf,
            written_at: found.written_at,
            ..Copy::new(key)
        });
        self.put_copy(copy);
        self.recovery.is_restoring = true;
        self.set_own(list)?;
        let copy = if is_on_it {
            None
        } else {
            self.keys_for(&entry)?
        };
        self.save_recovery()?;
        self.note_signed(&entry)?;
        Ok(Restored { entry, copy, front })
    }

    /// Somebody without any other device has no memory of the list. The log has one: an older list, or another
    /// one, is not signed for. Nor is an identity the log does not name: it may be minutes old, or not the newest.
    /// What the log did not sign holds nobody up.
    fn is_as_logged(&mut self, list: &List, proof: Option<&LogProof>, now: u64) -> Result<()> {
        let account = Uid(self.known.account);
        let said = self.said(&LogName::Account { account }, proof, now)?;
        let mut log = InLog::default();
        said.of_list(list, &mut log, now);
        let is_of_it = |value: &LogValue| matches!(value, LogValue::Account { identity, .. } if identity.0 == list.identity);
        match (&said, proof) {
            (Said::Split, _) => Err(Error::LogSplit),
            (Said::Value(Some(value)), _) if !is_of_it(value) => Err(Error::LogBehind),
            // A name that was given up speaks for no other list. That a name has no entry the log cannot prove:
            // then there is no proof, and nobody is refused for that.
            _ if log.says(list.number()) == LogSays::Differs => Err(Error::ListOlder),
            (Said::Value(_), Some(proof)) => self.learn_state(proof.signed.state),
            _ => Ok(()),
        }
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
    ///
    /// A device of the list may have signed keys and fronts that say something false. Each that opens counts,
    /// and none of them stands in the way of the others.
    fn open_all(
        &self,
        list: &List,
        opened: &Opened,
        passkey: &FromPasskey,
        given: &Given<'_>,
    ) -> Result<Found> {
        if !opened.is_on(list) {
            return Err(Error::ArchiveDamaged);
        }
        let Some((newest, _)) = given.copies.first() else {
            if !given.fronts.is_empty() {
                return Err(Error::Malformed);
            }
            return Ok(Found::default());
        };
        let crypto = &self.crypto;
        let private = &passkey.pair.private;
        let (mut sealed, mut keys) = (Vec::new(), Vec::new());
        for (_, bytes) in &given.copies {
            if let Some(one) = readable(SealedKey::read(crypto, list, &opened.device, bytes))? {
                if let Some(key) = readable(one.open(crypto, private))? {
                    keys.push((key, one.by()));
                }
                sealed.push(one);
            }
        }
        // It is one copy, and whoever began it came before a thief.
        let oldest = keys.iter().min_by_key(|(key, _)| key.version());
        let copy = oldest.map(|(key, _)| key.copy);
        let copy = copy.or(sealed.first().map(|one| Uid(one.copy())));
        let copy = copy.ok_or(Error::ArchiveDamaged)?;
        keys.retain(|(key, _)| key.copy == copy);
        let of_copy = sealed.iter().filter(|one| one.copy() == copy.0);
        let named = of_copy.map(|one| (one.version(), one.key_hash()));
        let hints: Vec<(Named, bool)> = keys
            .iter()
            .filter_map(|(key, _)| Some((key.front?, key.at >= list.left_at())))
            .collect();
        let all = CopyKey::of_all(crypto, list, keys, &named.collect())?;
        // Nothing opens it: then the next version begins with nothing older, and nothing is deleted by it.
        let (mut key, mut is_split) = all.unwrap_or((CopyKey::unknown(copy.0), false));
        if *newest < key.version() {
            return Err(Error::Malformed);
        }

        // One of a device that has gone counts when a key made since names it, or when nobody has made one.
        let is_due = *newest != key.version() || key.at < list.left_at();
        let mut fronts = Vec::new();
        for bytes in &given.fronts {
            let piece = readable(key.open_piece(crypto, list, FRONT, bytes))?;
            let counts =
                |piece: &Piece| piece.is_here || is_due || hints.contains(&(piece.is, true));
            fronts.extend(piece.filter(counts));
        }
        if fronts.is_empty() && !given.fronts.is_empty() {
            return Err(Error::ArchiveDamaged);
        }
        // The server's word is the first one, unless somebody on the list wrote a later one. After a device was
        // taken off there may be later ones of that device behind it.
        let first = fronts.first().map_or(0, |piece| piece.is.revision);
        let is_now = |piece: &Piece| piece.is_here && piece.is.revision > first;
        let now = fronts.iter().filter(|piece| is_now(piece));
        let now = now.max_by_key(|piece| piece.is.revision).or(fronts.first());
        let now = now.cloned();
        fronts.sort_by_key(|piece| std::cmp::Reverse(piece.is.revision));
        fronts.splice(0..0, now.clone());
        let mut shelf = Shelf::default();
        let mut data = None;
        for piece in &fronts {
            if let Some((version, seed)) = &piece.opens {
                is_split |= key.proved(*version, seed, came_at(list, &piece.by.0));
            }
            if let Some((index, words)) = piece.front() {
                add_older(&mut shelf.index, &index);
                data.get_or_insert((piece.is, words));
            }
        }
        shelf.is_known = true;
        (shelf.front, shelf.by) = now
            .as_ref()
            .map_or((None, None), |piece| (Some(piece.is), Some(piece.by)));
        let is_missing = |(hint, _): &(Named, bool)| {
            let there = shelf.front.filter(|is| is.revision >= hint.revision);
            there.is_none_or(|is| is.revision == hint.revision && is != *hint)
        };
        // Nobody who is there still stands for the front of a device that has gone.
        let is_of_gone = |piece: &Piece| !piece.is_here && !hints.contains(&(piece.is, true));
        let gone = now.as_ref().filter(|piece| is_of_gone(piece));
        let has_left = |piece: &Piece| !is_split && list.has_left_alone(&piece.by.0, key.at);
        let is_behind = *newest != key.version()
            || gone.is_some_and(|piece| !has_left(piece))
            || data.as_ref().map(|(is, _)| *is) != shelf.front
            || hints.iter().any(is_missing);
        let is_unconfirmed = gone.is_some() && !is_behind;
        let newest_front = now.as_ref();
        let written_at = newest_front.map_or(0, |piece| opened_at(piece.time, &piece.front()));
        key.front = shelf.front;
        let front = (shelf.front.is_some() || is_behind).then(|| FrontView {
            is_behind,
            is_unconfirmed,
            ..shelf.view(data.map(|(_, words)| words))
        });
        Ok(Found {
            key: Some(key),
            newest: *newest,
            is_split,
            shelf,
            front,
            written_at,
        })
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
        if gone.is_none() && list.is_full() {
            return Err(Error::TooManyDevices);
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
            touch: None,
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
        self.held.clear();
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
        self.held.push(held);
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
        let found = self.open_all(&list, &opened, passkey, given)?;
        let key = found.key.ok_or(Error::Malformed)?;
        let front = found.front.ok_or(Error::Malformed)?;
        let shelf = found.shelf;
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
                    if is_same && matches!(copy.before, Before::Over) {
                        copy.before = Before::Was(Box::new(Copy {
                            shelf: Shelf::default(),
                            ..copy.clone()
                        }));
                    }
                    copy.newest = key.version();
                    copy.key = key;
                    copy.is_split = false;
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

#[cfg(test)]
#[path = "robbed.rs"]
mod robbed;
