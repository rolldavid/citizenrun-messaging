//! The checks of a server: device lists, proofs of a device and packages. Everything here is
//! public. There is no call that makes a key, signs or decrypts.

use protected_core::binding::{Role, Roster};
use protected_core::copy::{self, Sealing};
use protected_core::crypto::Crypto;
use protected_core::error::{Error, Result};
use protected_core::limits::{COUNT_MAX, LIST_AHEAD_HERE, LIST_ENTRIES};
use protected_core::lists::{claims, hash_of, not_ahead, Entry, Head};
use protected_core::names::{read_package, Name};
use protected_core::proof::DeviceProof;
use protected_core::wire::{hex, id_from, id_text};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EntryView {
    number: u32,
    hash: String,
    action: protected_core::lists::Action,
    device: String,
    device_class: protected_core::lists::Class,
    by: String,
    gone: Option<String>,
    touched_by: Option<String>,
    /// Of a passkey that is taken off: whether a device added it that came after the one that signs.
    added_later: bool,
    time: u64,
    request: Option<String>,
    signature_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeviceView {
    device: String,
    device_class: protected_core::lists::Class,
    signature_key: String,
    /// Whether the list names its key for the copy. Nobody can seal one for a device without.
    has_copy_key: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListView {
    account: String,
    identity: String,
    number: u32,
    hash: String,
    devices: Vec<DeviceView>,
    newest: EntryView,
    state: String,
}

#[derive(Serialize)]
struct FrontView {
    revision: u32,
    hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SealedView {
    is: &'static str,
    copy: String,
    version: u32,
    by: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    to: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    key_hash: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    front: Option<FrontView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    number: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<u32>,
}

#[derive(Serialize)]
struct PersonView {
    account: String,
    role: Role,
    since: u32,
}

fn js<T>(result: Result<T>) -> std::result::Result<T, JsError> {
    result.map_err(|error| JsError::new(error.code()))
}

fn json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Internal)
}

/// The next entry, and whether it takes a passkey off that a later device added: that alone needs no touch.
fn after(crypto: &Crypto, head: &mut Head, bytes: &[u8]) -> Result<(Entry, bool)> {
    let added_later = claims(bytes).is_ok_and(|(entry, _)| head.is_added_later(&entry));
    Ok((head.next(crypto, bytes)?, added_later))
}

fn view(crypto: &Crypto, head: &Head, (newest, added_later): &(Entry, bool)) -> Result<String> {
    json(&ListView {
        account: id_text(&head.account),
        identity: hex(&head.identity),
        number: head.number(),
        hash: hex(&head.hash()),
        devices: head
            .devices
            .iter()
            .map(|d| DeviceView {
                device: id_text(&d.device),
                device_class: d.class,
                signature_key: hex(&d.key),
                has_copy_key: d.has_copy,
            })
            .collect(),
        newest: EntryView {
            number: newest.number,
            hash: hex(&head.hash()),
            action: newest.action,
            device: id_text(&newest.device),
            device_class: newest.class,
            by: id_text(&newest.by),
            gone: newest.gone.as_ref().map(id_text),
            touched_by: newest.touch.as_ref().map(id_text),
            added_later: *added_later,
            time: newest.time,
            request: newest.request.as_ref().map(id_text),
            signature_key: hex(&newest.key),
        },
        state: hex(&head.bytes(crypto)?),
    })
}

/// The seconds of the server's clock. Anything else is no time.
fn seconds(now: f64) -> Result<u64> {
    if now >= 0.0 && now <= COUNT_MAX as f64 && now.fract() == 0.0 {
        Ok(now as u64)
    } else {
        Err(Error::Malformed)
    }
}

/// Reads a whole list from entry 1 on and answers what it says now, as JSON. The error's message is one
/// of the codes of the interface.
#[wasm_bindgen(js_name = checkList)]
pub fn check_list(
    account: &str,
    entries: Entries,
    now: f64,
) -> std::result::Result<String, JsError> {
    js((|| {
        let (crypto, account, now) = (Crypto::default(), id_from(account)?, seconds(now)?);
        let (first, rest) = entries.0.split_first().ok_or(Error::ListInvalid)?;
        // Before a single signature is looked at.
        if entries.0.len() > LIST_ENTRIES {
            return Err(Error::ListFull);
        }
        let (mut head, newest) = Head::begin(&crypto, account, first)?;
        let mut newest = (newest, false);
        not_ahead(newest.0.time, now, LIST_AHEAD_HERE)?;
        for entry in rest {
            newest = after(&crypto, &mut head, entry)?;
            not_ahead(newest.0.time, now, LIST_AHEAD_HERE)?;
        }
        view(&crypto, &head, &newest)
    })())
}

/// Reads what follows the entry that `state` was given out with, and answers as if the whole list had
/// been read. The rules are those of the whole list, and the cost is that of the new entries alone.
/// `state_old` when the state is not one of this version, or not that of this list.
#[wasm_bindgen(js_name = checkNext)]
pub fn check_next(
    account: &str,
    identity: &str,
    number: f64,
    hash: &str,
    state: &[u8],
    entries: Entries,
    now: f64,
) -> std::result::Result<String, JsError> {
    js((|| {
        let (crypto, now) = (Crypto::default(), seconds(now)?);
        let mut head = Head::read(&crypto, state)?;
        let is_of_this_list = head.account == id_from(account)?
            && hex(&head.identity) == identity
            && f64::from(head.number()) == number
            && hex(&head.hash()) == hash;
        if !is_of_this_list {
            return Err(Error::StateOld);
        }
        let mut newest = None;
        for entry in &entries.0 {
            let entry = after(&crypto, &mut head, entry)?;
            not_ahead(entry.0.time, now, LIST_AHEAD_HERE)?;
            newest = Some(entry);
        }
        view(&crypto, &head, &newest.ok_or(Error::ListInvalid)?)
    })())
}

/// Throws when the signature is not that of this device for this value, account and session.
/// A sealed key of the copy, a piece of it, or its front, against the list as `state` has it.
#[wasm_bindgen(js_name = checkSealed)]
pub fn check_sealed(state: &[u8], bytes: &[u8]) -> std::result::Result<String, JsError> {
    js((|| {
        let crypto = Crypto::default();
        let found = copy::check(&crypto, &Head::read(&crypto, state)?, bytes)?;
        let (to, key_hash, front, number, revision) = match found.what {
            Sealing::Key {
                to,
                key_hash,
                front,
            } => (Some(id_text(&to)), Some(hex(&key_hash)), front, None, None),
            Sealing::Piece { number, revision } => (None, None, None, Some(number), Some(revision)),
        };
        json(&SealedView {
            is: if to.is_some() { "key" } else { "piece" },
            copy: id_text(&found.copy),
            version: found.version,
            by: id_text(&found.by),
            to,
            key_hash,
            front: front.map(|front| FrontView {
                revision: front.revision,
                hash: hex(&front.hash.0),
            }),
            number,
            revision,
        })
    })())
}

#[wasm_bindgen(js_name = checkProof)]
pub fn check_proof(
    account: &str,
    device: &str,
    signature_key: &[u8],
    session: &str,
    value: &[u8],
    signature: &[u8],
) -> std::result::Result<(), JsError> {
    js((|| {
        let proof = DeviceProof {
            value: value.try_into().map_err(|_| Error::Malformed)?,
            name: Name {
                account: id_from(account)?,
                device: id_from(device)?,
            },
            session: id_from(session)?,
        };
        proof.check(&Crypto::default(), signature_key, signature)
    })())
}

/// When a package ends. Throws when it is not one of this device, or not good by the clock of the server.
#[wasm_bindgen(js_name = checkPackage)]
pub fn check_package(
    account: &str,
    device: &str,
    signature_key: &[u8],
    package: &[u8],
    now: f64,
) -> std::result::Result<f64, JsError> {
    js((|| {
        let (package, name) = read_package(&Crypto::default(), package, seconds(now)?)?;
        let ours = name.account == id_from(account)?
            && name.device == id_from(device)?
            && package.leaf_node().signature_key().as_slice() == signature_key;
        if ours {
            Ok(package.life_time().not_after() as f64)
        } else {
            Err(Error::NotAMember)
        }
    })())
}

/// Who is in a group, as what and since which change, as a roster says, by account id. Whether it is the
/// roster of that group only a device can tell: its hash stands in the keys, encrypted.
#[wasm_bindgen(js_name = readRoster)]
pub fn read_roster(roster: &[u8]) -> std::result::Result<String, JsError> {
    js(Roster::read(roster).and_then(|roster| {
        let people = roster.0.iter().map(|(account, person)| PersonView {
            account: id_text(account),
            role: person.role,
            since: person.since,
        });
        json(&people.collect::<Vec<_>>())
    }))
}

/// The hash of an entry, for the log. It does not check the entry.
#[wasm_bindgen(js_name = entryHash)]
pub fn entry_hash(entry: &[u8]) -> std::result::Result<String, JsError> {
    js(hash_of(&Crypto::default(), entry).map(|hash| hex(&hash)))
}

/// The entries of a list in their order. A call takes it and frees it.
#[wasm_bindgen]
pub struct Entries(Vec<Vec<u8>>);

#[wasm_bindgen]
impl Entries {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Entries {
        Entries(Vec::new())
    }
    pub fn add(&mut self, entry: &[u8]) {
        self.0.push(entry.to_vec());
    }
}
