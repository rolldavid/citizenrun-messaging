//! Writes one short made-up conversation as JSON, with the private keys of its receiver, for
//! `check/independent.mjs`, which reads it with other cryptography and no MLS library.

use openmls::prelude::tls_codec::Serialize;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use private_chat_core::{Device, OpenMlsRustCrypto, SUITE};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() {
    let provider = OpenMlsRustCrypto::default();
    let keys = SignatureKeyPair::generate(provider.crypto(), SUITE.signature_algorithm()).unwrap();
    let bundle = KeyPackage::builder()
        .leaf_node_capabilities(Capabilities::new(
            None,
            Some(&[SUITE]),
            None,
            None,
            Some(&[CredentialType::Basic]),
        ))
        .build(
            SUITE,
            &provider,
            &keys,
            CredentialWithKey {
                credential: BasicCredential::new(b"ben/1".to_vec()).into(),
                signature_key: keys.public().into(),
            },
        )
        .unwrap();
    let package = MlsMessageOut::from(bundle.key_package().clone()).tls_serialize_detached().unwrap();

    let mut ada = Device::<OpenMlsRustCrypto>::new(b"ada/1").unwrap();
    ada.start(b"room-1").unwrap();
    let made = ada.change(b"room-1", &[package.clone()], &[]).unwrap();
    ada.accepted(b"room-1").unwrap();
    let message = ada.send(b"room-1", b"checked by somebody else").unwrap();
    println!(
        "{}",
        serde_json::json!({
            "keyPackage": hex(&package),
            "initPrivateKey": serde_json::to_value(bundle.init_private_key()).unwrap(),
            "senderPublicKey": hex(ada.public_key()),
            "welcome": hex(&made.welcome.unwrap()),
            "message": hex(&message),
            "epochAuthenticator": hex(&ada.agreement(b"room-1").unwrap()),
            "text": "checked by somebody else",
        })
    );
}
