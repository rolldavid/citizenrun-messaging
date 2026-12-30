//! The checks of a server: device lists, proofs of a device and packages. Everything here is
//! public. There is no call that makes a key, signs or decrypts.

use protected_core::crypto::Crypto;
use protected_core::error::{Error, Result};
use protected_core::lists::{hash_of, Entry, Head, List};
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

fn js<T>(result: Result<T>) -> std::result::Result<T, JsError> {
    result.map_err(|error| JsError::new(error.code()))
}

fn json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Internal)
}

fn view(crypto: &Crypto, head: &Head, newest: &Entry) -> Result<String> {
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
            time: newest.time,
            request: newest.request.as_ref().map(id_text),
            signature_key: hex(&newest.key),
        },
        state: hex(&head.bytes(crypto)?),
    })
}

/// Reads a whole list from entry 1 on and answers what it says now, as JSON. The error's message is one
/// of the codes of the interface.
#[wasm_bindgen(js_name = checkList)]
pub fn check_list(account: &str, entries: Entries) -> std::result::Result<String, JsError> {
    js((|| {
        let crypto = Crypto::default();
        let list = List::read(&crypto, id_from(account)?, &entries.0)?;
        view(&crypto, &list, &list.entries[list.entries.len() - 1].0)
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
) -> std::result::Result<String, JsError> {
    js((|| {
        let crypto = Crypto::default();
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
            newest = Some(head.next(&crypto, entry)?);
        }
        view(&crypto, &head, &newest.ok_or(Error::ListInvalid)?)
    })())
}

/// Throws when the signature is not that of this device for this value, account and session.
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

/// Throws when a package is not one of this device.
#[wasm_bindgen(js_name = checkPackage)]
pub fn check_package(
    account: &str,
    device: &str,
    signature_key: &[u8],
    package: &[u8],
) -> std::result::Result<(), JsError> {
    js((|| {
        let (package, name) = read_package(&Crypto::default(), package)?;
        let ours = name.account == id_from(account)?
            && name.device == id_from(device)?
            && package.leaf_node().signature_key().as_slice() == signature_key;
        if ours {
            Ok(())
        } else {
            Err(Error::NotAMember)
        }
    })())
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
