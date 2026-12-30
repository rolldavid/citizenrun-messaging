//! Prints a list, a confirmation, an act and a package that hold, as JSON, for checks elsewhere. The
//! private keys are thrown away.

use openmls::prelude::tls_codec::Serialize;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use protected_core::acts::Act;
use protected_core::crypto::Crypto;
use protected_core::lists::{confirm, Action, Class, Entry, List};
use protected_core::names::{Name, SUITE};
use protected_core::wire::{hex, id_text};

const TIME: u64 = 1_800_000_000;

fn main() {
    let c = Crypto::default();
    let account = c.id().unwrap();
    let (phone, tablet) = (c.id().unwrap(), c.id().unwrap());
    let (keys, other) = (c.new_keys().unwrap(), c.new_keys().unwrap());
    let entry = |list: Option<&List>, action, device, class, key: &SignatureKeyPair| Entry {
        account,
        identity: list.map(|l| l.identity),
        number: list.map_or(1, |l| l.number() + 1),
        previous: list.map(List::hash),
        action,
        device,
        class,
        key: key.public().to_vec(),
        by: phone,
        time: TIME,
        request: None,
        contract: 1,
    };
    let first = entry(None, Action::First, phone, Class::Ios, &keys)
        .sign(&c, &keys, None)
        .unwrap();
    let mut list = List::begin(&c, account, &first).unwrap();
    let add = entry(Some(&list), Action::Add, tablet, Class::Web, &other)
        .sign(&c, &keys, Some(&other))
        .unwrap();
    list.next(&c, &add).unwrap();
    let confirmation = confirm(&c, &other, &list, tablet, TIME).unwrap();
    let remove = entry(Some(&list), Action::Remove, tablet, Class::Web, &other)
        .sign(&c, &keys, None)
        .unwrap();
    let body = r#"{"place":1}"#;
    let act = Act {
        act: Act::code("fetched").unwrap(),
        chat: Some(account),
        challenge: [7; 32],
        count: 1,
        body: c.hash(body.as_bytes()).unwrap(),
    };
    let long = Lifetime::init(TIME - 100_000_000, TIME + 1_000_000_000);
    let package = KeyPackage::builder()
        .key_package_lifetime(long)
        .build(
            SUITE,
            &c.0,
            &keys.signer(c.0.crypto()),
            CredentialWithKey {
                credential: Name {
                    account,
                    device: phone,
                }
                .credential(),
                signature_key: keys.public().into(),
            },
        )
        .unwrap();
    let package = MlsMessageOut::from(package.key_package().clone())
        .tls_serialize_detached()
        .unwrap();
    println!("{}", serde_json::to_string_pretty(&serde_json::json!({
        "note": "All hexadecimal. Made once by the core; the private keys were thrown away.",
        "account": id_text(&account),
        "phone": id_text(&phone),
        "tablet": id_text(&tablet),
        "phoneKey": hex(keys.public()),
        "time": TIME,
        "entries": [hex(&first), hex(&add), hex(&remove)],
        "confirmationOfTwo": hex(&confirmation),
        "act": { "act": "fetched", "chat": id_text(&account), "challenge": hex(&act.challenge), "count": 1, "body": body, "signature": hex(&act.sign(&c, &keys).unwrap()) },
        "package": hex(&package),
    })).unwrap());
}
