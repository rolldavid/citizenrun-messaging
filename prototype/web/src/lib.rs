//! Prototype. The core for a web worker. Keys stay in the memory of the worker; what crosses to
//! the page is ciphertext, public keys and decrypted text.

use private_chat_core::{Device, OpenMlsRustCrypto, Received};
use wasm_bindgen::prelude::*;

fn failed(e: private_chat_core::Error) -> JsError {
    JsError::new(&e.to_string())
}

#[wasm_bindgen]
pub struct Chat(Device<OpenMlsRustCrypto>);

#[wasm_bindgen]
pub struct Change {
    #[wasm_bindgen(getter_with_clone)]
    pub commit: Vec<u8>,
    #[wasm_bindgen(getter_with_clone)]
    pub welcome: Option<Vec<u8>>,
}

#[wasm_bindgen]
pub struct Incoming {
    #[wasm_bindgen(getter_with_clone)]
    pub kind: String,
    #[wasm_bindgen(getter_with_clone)]
    pub from: Option<Vec<u8>>,
    #[wasm_bindgen(getter_with_clone)]
    pub body: Option<Vec<u8>>,
}

#[wasm_bindgen]
impl Chat {
    #[wasm_bindgen(constructor)]
    pub fn new(name: &[u8]) -> Result<Chat, JsError> {
        Device::new(name).map(Chat).map_err(failed)
    }

    pub fn restore(state: &[u8]) -> Result<Chat, JsError> {
        Device::restore(state).map(Chat).map_err(failed)
    }

    pub fn save(&self) -> Result<Vec<u8>, JsError> {
        self.0.save().map_err(failed)
    }

    #[wasm_bindgen(js_name = keyPackage)]
    pub fn key_package(&self) -> Result<Vec<u8>, JsError> {
        self.0.key_package().map_err(failed)
    }

    pub fn start(&mut self, group: &[u8]) -> Result<(), JsError> {
        self.0.start(group).map_err(failed)
    }

    /// Adds one device, takes one out, or, with neither, renews the keys of this one.
    pub fn change(
        &mut self,
        group: &[u8],
        add: Option<Vec<u8>>,
        remove: Option<Vec<u8>>,
    ) -> Result<Change, JsError> {
        let add: Vec<Vec<u8>> = add.into_iter().collect();
        let remove: Vec<&[u8]> = remove.as_deref().into_iter().collect();
        let made = self.0.change(group, &add, &remove).map_err(failed)?;
        Ok(Change { commit: made.commit, welcome: made.welcome })
    }

    pub fn accepted(&mut self, group: &[u8]) -> Result<(), JsError> {
        self.0.accepted(group).map_err(failed)
    }

    pub fn tree(&self, group: &[u8]) -> Result<Vec<u8>, JsError> {
        self.0.tree(group).map_err(failed)
    }

    pub fn join(&mut self, welcome: &[u8], tree: &[u8]) -> Result<Vec<u8>, JsError> {
        self.0.join(welcome, tree).map_err(failed)
    }

    pub fn send(&mut self, group: &[u8], text: &[u8]) -> Result<Vec<u8>, JsError> {
        self.0.send(group, text).map_err(failed)
    }

    /// The prototype lets every change pass. A client has to compare it with the directory.
    pub fn receive(&mut self, group: &[u8], bytes: &[u8]) -> Result<Incoming, JsError> {
        let (kind, from, body) = match self.0.receive(group, bytes, |_| true).map_err(failed)? {
            Received::Text { from, body } => ("text", Some(from), Some(body)),
            Received::Changed(roster) => ("changed", roster.by, None),
            Received::Removed => ("removed", None, None),
            Received::Ours => ("ours", None, None),
        };
        Ok(Incoming { kind: kind.into(), from, body })
    }

    pub fn agreement(&self, group: &[u8]) -> Result<Vec<u8>, JsError> {
        self.0.agreement(group).map_err(failed)
    }
}
