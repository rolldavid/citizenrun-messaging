//! The core of one device for a browser. It lives in a worker of its own; no page and no other script
//! of the application gets at its memory. No call gives a key out.

use protected_core::core::{Core, Record};
use protected_core::error::Error;
use protected_core::json::Uid;
use protected_core::lists::Class;
use protected_core::log::{Log, LogKeys};
use serde::Deserialize;
use wasm_bindgen::prelude::*;
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Open {
    account: Uid,
    device_class: Class,
    records: Vec<Record>,
    log: Option<LogKeys>,
}

fn js(error: Error) -> JsError {
    JsError::new(error.code())
}

#[wasm_bindgen]
pub struct Device(Core);

#[wasm_bindgen]
impl Device {
    /// `key` is that of the records. The caller overwrites its copy after the call.
    #[wasm_bindgen(constructor)]
    pub fn new(input: &str, key: Vec<u8>) -> Result<Device, JsError> {
        let key = Zeroizing::new(key);
        let key: [u8; 32] = key
            .as_slice()
            .try_into()
            .map_err(|_| js(Error::KeysUnavailable))?;
        let open: Open = serde_json::from_str(input).map_err(|_| js(Error::Malformed))?;
        let log = open.log.as_ref().map(Log::new).transpose().map_err(js)?;
        Core::open(
            open.account.0,
            open.device_class,
            Zeroizing::new(key),
            open.records,
            log,
        )
        .map(Device)
        .map_err(js)
    }

    /// One call: its name, its input as JSON, and JSON back. The error's message is a code.
    pub fn call(&mut self, name: &str, input: &str) -> Result<String, JsError> {
        let input = serde_json::from_str(input).map_err(|_| js(Error::Malformed))?;
        let answer = self.0.call(name, input).map_err(js)?;
        serde_json::to_string(&answer).map_err(|_| js(Error::Internal))
    }

    pub fn device(&self) -> String {
        protected_core::wire::id_text(&self.0.name().device)
    }
}
