//! The checks of a server: device lists, confirmations, signed acts and packages. Everything here is
//! public. There is no call that makes a key, signs or decrypts.

use protected_core::acts::Act;
use protected_core::crypto::Crypto;
use protected_core::error::{Error, Result};
use protected_core::lists::{confirmed, hash_of, List};
use protected_core::names::read_package;
use protected_core::wire::{hex, id_from, id_text, unhex};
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
}

fn js<T>(result: Result<T>) -> std::result::Result<T, JsError> {
    result.map_err(|error| JsError::new(error.code()))
}

fn json(value: &impl Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|_| Error::Internal)
}

fn read_list(crypto: &Crypto, account: &str, entries: Vec<Vec<u8>>) -> Result<List> {
    List::read(crypto, id_from(account)?, &entries)
}

/// Reads a whole list from entry 1 on and answers what it says now, as JSON. The error's message is one
/// of the codes of the interface.
#[wasm_bindgen(js_name = checkList)]
pub fn check_list(account: &str, entries: Entries) -> std::result::Result<String, JsError> {
    js((|| {
        let crypto = Crypto::default();
        let list = read_list(&crypto, account, entries.0)?;
        let (entry, hash) = &list.entries[list.entries.len() - 1];
        json(&ListView {
            account: id_text(&list.account),
            identity: hex(&list.identity),
            number: list.number(),
            hash: hex(&list.hash()),
            devices: list
                .devices
                .iter()
                .map(|d| DeviceView {
                    device: id_text(&d.device),
                    device_class: d.class,
                    signature_key: hex(&d.key),
                })
                .collect(),
            newest: EntryView {
                number: entry.number,
                hash: hex(hash),
                action: entry.action,
                device: id_text(&entry.device),
                device_class: entry.class,
                by: id_text(&entry.by),
                time: entry.time,
                request: entry.request.as_ref().map(id_text),
                signature_key: hex(&entry.key),
            },
        })
    })())
}

/// The time of a confirmation of the newest list, never later than `now`. `undefined` for one of an
/// older list.
#[wasm_bindgen(js_name = checkConfirmation)]
pub fn check_confirmation(
    account: &str,
    entries: Entries,
    confirmation: &[u8],
    now: f64,
) -> std::result::Result<Option<f64>, JsError> {
    js((|| {
        let crypto = Crypto::default();
        let list = read_list(&crypto, account, entries.0)?;
        Ok(confirmed(&crypto, &list, confirmation, now as u64)?.map(|time| time as f64))
    })())
}

/// Throws when the signature is not that of this device for this act.
#[wasm_bindgen(js_name = checkAct)]
#[allow(clippy::too_many_arguments)]
pub fn check_act(
    signature_key: &[u8],
    act: &str,
    chat: Option<String>,
    challenge: &[u8],
    count: u32,
    body_hash: &str,
    signature: &[u8],
) -> std::result::Result<(), JsError> {
    js((|| {
        let act = Act {
            act: Act::code(act)?,
            chat: chat.as_deref().map(id_from).transpose()?,
            challenge: challenge.try_into().map_err(|_| Error::Malformed)?,
            count,
            body: unhex(body_hash)?,
        };
        act.check(&Crypto::default(), signature_key, signature)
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
