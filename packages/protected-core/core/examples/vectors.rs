//! Prints a list, a proof of a device and a package that hold, as JSON, for checks elsewhere. The
//! private keys are thrown away.

use openmls::prelude::tls_codec::Serialize;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use protected_core::binding::{EXTENSION, ROSTER_CHANGE};
use protected_core::copy::{front_plain, CopyKey, Index};
use protected_core::crypto::Crypto;
use protected_core::limits::{PACKAGE_BEGINS_BEFORE, PACKAGE_LASTS};
use protected_core::lists::{Action, Class, Entry, List, NO_LIST};
use protected_core::names::{Name, SUITE};
use protected_core::proof::DeviceProof;
use protected_core::wire::{hex, id_text, unhex};

const TIME: u64 = 1_800_000_000;
const STRANGE: [&str; 2] = [
    "deadbeefdeadbeefdeadbeefdeadbeef",
    "000000000000000000000000000000ee",
];

fn main() {
    let c = Crypto::default();
    let account = c.id().unwrap();
    let (phone, tablet) = (c.id().unwrap(), c.id().unwrap());
    let (keys, other) = (c.new_keys().unwrap(), c.new_keys().unwrap());
    let entry = |list: Option<&List>, action, device, class, key: &SignatureKeyPair| Entry {
        account,
        identity: list.map(|l| l.identity),
        number: list.map_or(1, |l| l.number() + 1),
        previous: list.map(|list| list.hash()),
        action,
        device,
        class,
        key: key.public().to_vec(),
        by: phone,
        time: TIME,
        request: None,
        contract: 1,
        gone: None,
        expects: None,
        copy: None,
        signer_copy: None,
        touch: None,
    };
    let first = entry(None, Action::First, phone, Class::Ios, &keys)
        .sign(&c, &keys, None)
        .unwrap();
    let mut list = List::begin(&c, account, &first).unwrap();
    // The second device comes in by a code, so its entry names the request it answers.
    let request = c.id().unwrap();
    let mut add = entry(Some(&list), Action::Add, tablet, Class::Web, &other);
    add.request = Some(request);
    // What it says about the list: the version before did not ask, a device may not know, or it names it.
    // And one that expects another list, which nobody may put it onto.
    let identity = list.identity;
    let [phones, tablets] = [[1; 32], [2; 32]].map(|seed| c.hpke_keys(&seed).unwrap().public);
    let mut kinds = [None, Some(NO_LIST), Some(identity), Some([7; 48])].map(|expects| {
        add.expects = expects;
        // What the key of the copy is sealed for, of both.
        add.copy = expects.map(|_| tablets.clone());
        add.signer_copy = expects.map(|_| phones.clone());
        add.sign(&c, &keys, Some(&other)).unwrap()
    });
    // Of the right length, and nothing can be sealed for it.
    add.expects = Some(identity);
    add.copy = Some(vec![0xff; tablets.len()]);
    let useless = add.sign(&c, &keys, Some(&other)).unwrap();
    let add = std::mem::take(&mut kinds[2]);
    let [silent, unknown, _, of_another] = kinds;
    list.next(&c, &add).unwrap();
    // A sealed key of the copy and its front, as the phone gives them to the server.
    let copy = CopyKey::new(&c, 2).unwrap();
    let copy_key = copy.seal(&c, &list, (&tablet, &tablets), (&phone, &keys));
    let front = front_plain(&Index::new(), "{}");
    let front = copy.seal_piece(&c, &list, (0, 1), &front, (&phone, &keys), TIME);
    // The tablet, on its first day, takes the phone off with the touch of a passkey.
    let (passkey, its_keys) = (c.id().unwrap(), c.new_keys().unwrap());
    let mut with_passkey = list.clone();
    let mut add_passkey = entry(
        Some(&list),
        Action::RecoveryAdd,
        passkey,
        Class::Recovery,
        &its_keys,
    );
    add_passkey.expects = Some(identity);
    add_passkey.copy = Some(tablets.clone());
    let add_passkey = add_passkey.sign(&c, &keys, Some(&its_keys)).unwrap();
    with_passkey.next(&c, &add_passkey).unwrap();
    let with_touch = [None, Some(passkey)].map(|touch| {
        let phones = entry(
            Some(&with_passkey),
            Action::Remove,
            phone,
            Class::Ios,
            &keys,
        );
        let by_tablet = Entry {
            by: tablet,
            touch,
            ..phones
        };
        let touch = touch.map(|_| &its_keys);
        by_tablet.put(&c, &other, None, touch).unwrap()
    });
    // A list from before the passkeys: neither device named a key for the copy. The phone adds a passkey and
    // names its own with it, and seals the first key of the copy for the two that have one.
    let mut before = List::begin(&c, account, &first).unwrap();
    before.next(&c, &silent).unwrap();
    let mut of_before = entry(
        Some(&before),
        Action::RecoveryAdd,
        passkey,
        Class::Recovery,
        &its_keys,
    );
    of_before.expects = Some(identity);
    of_before.copy = Some(tablets.clone());
    of_before.signer_copy = Some(phones.clone());
    let of_before = of_before.sign(&c, &keys, Some(&its_keys)).unwrap();
    before.next(&c, &of_before).unwrap();
    let its_copy = CopyKey::new(&c, before.number()).unwrap();
    let its_copy = [(&phone, &phones[..]), (&passkey, &tablets[..])]
        .map(|to| hex(&its_copy.seal(&c, &before, to, (&phone, &keys)).unwrap()));
    // Eight days later the tablet adds a passkey. The phone came before it and takes that one off without a
    // touch; the tablet cannot.
    let time = TIME + 8 * 86_400;
    let mut of_tablet = list.clone();
    let mut tablet_adds = entry(
        Some(&list),
        Action::RecoveryAdd,
        passkey,
        Class::Recovery,
        &its_keys,
    );
    (tablet_adds.by, tablet_adds.time) = (tablet, time);
    tablet_adds.expects = Some(identity);
    tablet_adds.copy = Some(tablets.clone());
    let tablet_adds = tablet_adds.sign(&c, &other, Some(&its_keys)).unwrap();
    of_tablet.next(&c, &tablet_adds).unwrap();
    let takes_off = [(phone, &keys), (tablet, &other)].map(|(by, signs)| {
        let away = Action::RecoveryRemove;
        let entry = entry(Some(&of_tablet), away, passkey, Class::Recovery, &its_keys);
        let entry = Entry { by, time, ..entry };
        hex(&entry.put(&c, signs, None, None).unwrap())
    });
    let remove = entry(Some(&list), Action::Remove, tablet, Class::Web, &other)
        .sign(&c, &keys, None)
        .unwrap();
    // Signed as they should be, and with an id that no answer of a server can say.
    let strange = STRANGE.map(|id| {
        let id = unhex(id).unwrap();
        Entry {
            by: id,
            ..entry(None, Action::First, id, Class::Web, &other)
        }
        .sign(&c, &other, None)
        .unwrap()
    });
    let proof = DeviceProof {
        value: c.random().unwrap(),
        name: Name {
            account,
            device: phone,
        },
        session: c.id().unwrap(),
    };
    // Whoever reads them says what time it is, so they never run out. The second lasts a second too long, and
    // the third begins an hour before its maker's clock, as the core once made them. The last does not say
    // that it can do what our groups demand.
    let (begins, ends) = (TIME - PACKAGE_BEGINS_BEFORE, TIME + PACKAGE_LASTS);
    let basic = [CredentialType::Basic];
    let able = Capabilities::new(
        None,
        Some(&[SUITE]),
        Some(&[ExtensionType::Unknown(EXTENSION), ExtensionType::LastResort]),
        Some(&[ProposalType::Custom(ROSTER_CHANGE)]),
        Some(&basic),
    );
    let bare = Capabilities::new(None, Some(&[SUITE]), None, None, Some(&basic));
    let kinds = [
        (begins, ends, able.clone()),
        (begins, ends + 1, able.clone()),
        (TIME - 3_600, ends, able),
        (begins, ends, bare),
    ];
    let [package, long, earlier, bare] = kinds.map(|(begins, ends, able)| {
        let package = KeyPackage::builder()
            .leaf_node_capabilities(able)
            .key_package_lifetime(Lifetime::init(begins, ends))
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
        MlsMessageOut::from(package.key_package().clone())
            .tls_serialize_detached()
            .unwrap()
    });
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "note": "All hexadecimal. Made once by the core; the private keys were thrown away.",
            "account": id_text(&account),
            "phone": id_text(&phone),
            "tablet": id_text(&tablet),
            "phoneKey": hex(keys.public()),
            "request": id_text(&request),
            "time": TIME,
            "strange": strange.map(|entry| hex(&entry)),
            "entries": [hex(&first), hex(&add), hex(&remove)],
            "copyKey": hex(&copy_key.unwrap()),
            "front": hex(&front.unwrap()),
            "recovery": id_text(&passkey),
            "addPasskey": hex(&add_passkey),
            "withoutTouch": hex(&with_touch[0]),
            "withTouch": hex(&with_touch[1]),
            "earlierAdd": hex(&silent),
            "uselessAdd": hex(&useless),
            "passkeyOfTablet": {
                "time": time,
                "entry": hex(&tablet_adds),
                "offByPhone": takes_off[0],
                "offByTablet": takes_off[1],
            },
            "listOfBefore": {
                "entries": [hex(&first), hex(&silent), hex(&of_before)],
                "copyKeys": its_copy,
            },
            "unknownAdd": hex(&unknown),
            "addOfAnother": hex(&of_another),
            "proof": {
                "value": hex(&proof.value),
                "session": id_text(&proof.session),
                "signature": hex(&proof.sign(&c, &keys).unwrap()),
            },
            "package": hex(&package),
            "longPackage": hex(&long),
            "earlierPackage": hex(&earlier),
            "barePackage": hex(&bare),
        }))
        .unwrap()
    );
}
