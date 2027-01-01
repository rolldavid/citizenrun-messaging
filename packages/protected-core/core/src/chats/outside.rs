//! What no program of today sends. MLS lets somebody come in without being asked, with what a member gives
//! out about the group: nobody here gives that out, and what such a person sends is refused. And a later
//! version writes what this one does not know.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use super::*;
use crate::lists::Class;
use crate::names::read_package;
use crate::wire::id_of;
use openmls_rust_crypto::RustCrypto;
use openmls_traits::types::{
    AeadType, CryptoError, ExporterSecret, HashType, HpkeCiphertext, HpkeConfig, HpkeKeyPair,
    KemOutput,
};
use zeroize::Zeroizing;

const CHAT: Uid = Uid(id_of([3; 16]));

fn now() -> u64 {
    UNIX_EPOCH.elapsed().unwrap().as_secs()
}
fn device(account: u8) -> (Core, Raw) {
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open(id_of([account; 16]), Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    (core, Raw(entry))
}
fn learn(core: &mut Core, account: u8, entry: &Raw) {
    let input = crate::core::LearnInput {
        account: Uid(id_of([account; 16])),
        entries: vec![entry.clone()],
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap();
}

/// Ann in a chat with Ben, who has not entered it yet, and Eve, who is in none.
fn chat() -> (Core, Core, Core, PreparedStart) {
    let ((mut ann, anns), (mut ben, bens)) = (device(1), device(2));
    let (eve, _) = device(9);
    learn(&mut ann, 2, &bens);
    learn(&mut ben, 1, &anns);
    let (package, _, _) = ben.packages(1, false, now()).unwrap().remove(0);
    let role = |account| RoleOf {
        account: Uid(id_of([account; 16])),
        role: Role::Member,
        since: None,
    };
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(1), role(2)],
        packages: vec![DevicePackage {
            account: Uid(id_of([2; 16])),
            device: Uid(ben.name().device),
            package: Raw(package),
        }],
        previous_place: None,
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let (prepared, _) = ann.chat_start(start).unwrap();
    ann.chat_started(&CHAT.0, prepared.attempt, now()).unwrap();

    (ann, ben, eve, prepared)
}

/// Ben enters the chat Ann has started.
fn enter(ben: &mut Core, prepared: &PreparedStart) {
    let invitation = prepared.invitation.as_ref().unwrap();
    let join = JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: invitation.devices[0].secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place: 1,
        expected: Expected {
            chat: CHAT,
            kind: Kind::Dm,
            period: 1,
            people: None,
        },
        now: now(),
    };
    ben.chat_join(join).unwrap();
}

/// A text of Ann as another version of the program writes it: only the encryption is that of today.
fn write(ann: &mut Core, place: u64, change: impl FnOnce(&mut Text) -> Vec<u8>) -> Envelope {
    let own = ann.own().unwrap();
    let own_list = (own.number(), own.hash());
    let keys = ann.device.keys.pair().unwrap();
    let chat = ann.chats.get_mut(&CHAT.0).unwrap();
    chat.meta.running += 1;
    let mut text = Text {
        time: now(),
        reply_to: None,
        running: chat.meta.running,
        before: chat.meta.total,
        own_list,
        seen: Seen::Text(None),
        log: None,
        files: Vec::new(),
        body: Vec::new(),
        mark_key: Some([3; 32]),
        reply_mark: None,
        read_of_other: None,
        missed_of_other: 0,
    };
    chat.meta.total += 1;
    let bytes = change(&mut text);
    let message = Uid(id_of([place as u8; 16]));
    let group = chat.group.as_mut().unwrap();
    group.set_aad(open_part(&CHAT.0, 1, Some(&message.0)));
    let signer = keys.signer(chat.provider.crypto());
    let sealed = group.create_message(&chat.provider, &signer, &bytes);
    Envelope {
        chat: CHAT,
        period: 1,
        place,
        kind: EnvelopeKind::Text,
        message: Some(message),
        bytes: Raw(sealed.unwrap().tls_serialize_detached().unwrap()),
    }
}

#[test]
fn what_a_later_version_writes_is_too_new_and_holds_no_text_after_it() {
    let (mut ann, mut ben, _, prepared) = chat();
    enter(&mut ben, &prepared);
    let says = |body: &'static str| {
        move |text: &mut Text| {
            text.body = body.into();
            text.bytes()
        }
    };
    let hello = r#"{"t":"text","body":"hello","files":[]}"#;
    let texts = [
        write(&mut ann, 2, says(hello)),
        write(&mut ann, 3, says(r#"{"t":"poll","question":"when"}"#)),
        write(
            &mut ann,
            4,
            says(
                r#"{"t":"shared","body":null,"kind":"campaign",
                    "id":"01010101-0101-4101-8101-010101010101"}"#,
            ),
        ),
        write(&mut ann, 5, says(r#"{"t":"shared","body":7}"#)),
        write(&mut ann, 6, |text| {
            text.body = hello.into();
            let mut bytes = text.bytes();
            bytes[3] += 1; // the version of the format
            bytes
        }),
        write(&mut ann, 7, says(hello)),
    ];
    let read = texts.map(|envelope| match ben.chat_open(envelope, now()).unwrap().0 {
        Item::Text { missing_before, .. } => format!("a text, {missing_before} missing"),
        Item::Unreadable { error, from, .. } => {
            assert_eq!(from.unwrap().account, Uid(id_of([1; 16])));
            error.to_owned()
        }
        _ => panic!(),
    });
    // Of a text in another format nothing is known, not even its number: it counts as missing.
    let wanted = [
        "a text, 0 missing",
        "too_new",
        "too_new",
        "malformed",
        "too_new",
        "a text, 1 missing",
    ];
    assert_eq!(read, wanted);
    let missed = |ben: &Core| ben.chats.get(&CHAT.0).unwrap().meta.missed_of_other;
    assert_eq!(missed(&ben), 1);
    // A hole before a text whose words nobody can show here is a hole all the same.
    write(&mut ann, 99, says(hello));
    let next = write(&mut ann, 8, says(r#"{"t":"poll","question":"where"}"#));
    let item = ben.chat_open(next, now()).unwrap().0;
    assert!(matches!(item, Item::Unreadable { .. }));
    assert_eq!(missed(&ben), 2);
}

/// Who reads it sees that no mark is there: in a group such a text answers nothing that is here.
#[test]
fn a_text_of_the_version_before_has_no_mark_and_names_none() {
    let (mut ann, mut ben, _, prepared) = chat();
    enter(&mut ben, &prepared);
    let same = Uid(id_of([2; 16]));
    let take_back = format!(r#"{{"t":"remove","message":"{}"}}"#, id_text(&same.0));
    for (place, body) in [
        (2, r#"{"t":"text","body":"yes","files":[]}"#),
        (3, &take_back),
    ] {
        let old = write(&mut ann, place, |text| {
            text.body = body.into();
            text.reply_to = Some(same.0);
            text.mark_key = None;
            text.bytes()
        });
        let Item::Text {
            reply_to,
            reply_mark,
            mark,
            content,
            ..
        } = ben.chat_open(old, now()).unwrap().0
        else {
            panic!("a text")
        };
        assert_eq!((reply_to, reply_mark, mark), (Some(same), None, None));
        assert_eq!(content, body);
    }
}

/// The group as Ann's program would have it if it were not honest: in any epoch.
fn at_epoch(ann: &mut Core, epoch: u64) {
    let chat = ann.chats.get_mut(&CHAT.0).unwrap();
    let mut values = chat.provider.storage().values.write().unwrap();
    let mut changed = 0;
    for value in values.values_mut() {
        let text = String::from_utf8(value.clone()).unwrap();
        let of = |epoch: u64| format!("\"epoch\":{epoch},");
        if text.contains(&of(1)) {
            *value = text.replace(&of(1), &of(epoch)).into_bytes();
            changed += 1;
        }
    }
    drop(values);
    assert!(changed > 0);
    let id = group_id(&CHAT.0, 1);
    chat.group = MlsGroup::load(chat.provider.storage(), &id).unwrap();
    assert_eq!(chat.group().unwrap().epoch().as_u64(), epoch);
}

#[test]
fn a_group_in_an_epoch_no_group_can_have_is_not_entered() {
    for (epoch, is_known) in [
        (TURN_MAX - 1, true),
        (TURN_MAX, false),
        (u64::MAX - 1, false),
    ] {
        let (mut ann, _, mut cat, _) = chat();
        at_epoch(&mut ann, epoch);
        let (package, _, _) = cat.packages(1, false, now()).unwrap().remove(0);
        let (package, _) = read_package(&cat.crypto, &package, now()).unwrap();
        // Ann's own change stops at the last epoch.
        let own = ann.chat_change(ChangeInput {
            chat: CHAT,
            add: Vec::new(),
            remove: Vec::new(),
            roster: Vec::new(),
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        });
        assert_eq!(own.err() == Some(Error::Malformed), !is_known);
        if !is_known {
            // A call that is refused leaves the group as it was stored.
            at_epoch(&mut ann, epoch);
        }
        let keys = ann.device.keys.pair().unwrap();
        let chat = ann.chats.get_mut(&CHAT.0).unwrap();
        let group = chat.group.as_mut().unwrap();
        let signer = keys.signer(chat.provider.crypto());
        group.clear_pending_commit(chat.provider.storage()).unwrap();
        let (_, welcome, _) = group
            .add_members(&chat.provider, &signer, &[package])
            .unwrap();
        group.merge_pending_commit(&chat.provider).unwrap();
        let welcome = cut_welcome(&welcome.tls_serialize_detached().unwrap()).unwrap();
        let tree = group
            .export_ratchet_tree()
            .tls_serialize_detached()
            .unwrap();
        let join = JoinInput {
            welcome: Raw(welcome.common),
            secrets: Raw(welcome.each[0].1.clone()),
            tree: cut_tree(&tree).unwrap().into_iter().map(Raw).collect(),
            roster: Raw(chat.roster.bytes()),
            place: 2,
            expected: Expected {
                chat: CHAT,
                kind: Kind::Dm,
                period: 1,
                people: None,
            },
            now: now(),
        };
        // Cat is on no roster, so the first one is refused as well, but for that.
        let refused = cat.chat_join(join).err().unwrap();
        assert_eq!(refused == Error::Malformed, !is_known, "{refused:?}");
        assert!(cat.chats.is_empty());
    }
}

#[test]
fn whoever_comes_in_without_being_asked_is_refused() {
    let (mut ann, _, eve, _) = chat();
    // As if Ann's program gave away what it takes.
    let chat = ann.chat(&CHAT.0).unwrap();
    let group = chat.group().unwrap();
    let keys = ann.device.keys.pair().unwrap();
    let signer = keys.signer(chat.provider.crypto());
    let info = group.export_group_info(chat.provider.crypto(), &signer, true);
    let info = info.unwrap().tls_serialize_detached().unwrap();
    let info = MlsMessageIn::tls_deserialize_exact_bytes(&info).unwrap();
    let MlsMessageBodyIn::GroupInfo(info) = info.extract() else {
        panic!("no group info")
    };
    let provider = OpenMlsRustCrypto::default();
    let eves = eve.device.keys.pair().unwrap();
    let leaf = LeafNodeParameters::builder()
        .with_capabilities(Core::capabilities())
        .build();
    let (_, bundle) = MlsGroup::external_commit_builder()
        .with_config(join_config())
        .build_group(&provider, info, eve.credential())
        .unwrap()
        .leaf_node_parameters(leaf)
        .load_psks(provider.storage())
        .unwrap()
        .build(
            provider.rand(),
            provider.crypto(),
            &eves.signer(provider.crypto()),
            |_| true,
        )
        .unwrap()
        .finalize(&provider)
        .unwrap();
    let commit = bundle.into_commit().tls_serialize_detached().unwrap();

    for kind in [EnvelopeKind::Text, EnvelopeKind::Change] {
        let place = ann.chat(&CHAT.0).unwrap().meta.place + 1;
        let envelope = Envelope {
            chat: CHAT,
            period: 1,
            place,
            kind,
            message: (kind == EnvelopeKind::Text).then_some(Uid(id_of([7; 16]))),
            bytes: Raw(commit.clone()),
        };
        let (item, _) = ann.chat_open(envelope, now()).unwrap();
        assert!(
            matches!(
                item,
                Item::Unreadable {
                    error: "malformed",
                    ..
                }
            ),
            "{item:?}"
        );
        let chat = ann.chat(&CHAT.0).unwrap();
        assert_eq!(chat.members().unwrap().len(), 2);
        assert_eq!(chat.group().unwrap().epoch().as_u64(), 1);
    }
}

/// A package that lacks what every one of our chats demands: whoever takes it into a change loses the whole
/// change. The check of a server refuses it, which is the same function.
#[test]
fn a_package_that_could_bring_nobody_in_is_refused_at_once() {
    let (cat, _) = device(3);
    let keys = cat.device.keys.pair().unwrap();
    let ours = [ExtensionType::Unknown(EXTENSION), ExtensionType::LastResort];
    let proposals = [ProposalType::Custom(ROSTER_CHANGE)];
    let basic = [CredentialType::Basic];
    let read = |extensions: &[ExtensionType], proposals: &[ProposalType]| {
        let able = Capabilities::new(
            None,
            Some(&[SUITE]),
            Some(extensions),
            Some(proposals),
            Some(&basic),
        );
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(able)
            .key_package_lifetime(Lifetime::init(now() - 60, now() + 80 * DAY))
            .build(
                SUITE,
                &cat.packages,
                &keys.signer(cat.packages.crypto()),
                cat.credential(),
            )
            .unwrap();
        let bytes = MlsMessageOut::from(bundle.key_package().clone());
        let bytes = bytes.tls_serialize_detached().unwrap();
        read_package(&cat.crypto, &bytes, now()).err()
    };
    assert_eq!(read(&ours, &proposals), None);
    assert_eq!(read(&ours[1..], &proposals), Some(Error::Malformed));
    assert_eq!(read(&ours, &[]), Some(Error::Malformed));
}

/// One vector with its length in front, as MLS writes it: where it starts and ends.
fn vector(bytes: &[u8], at: &mut usize) -> std::ops::Range<usize> {
    let head = 1 << (bytes[*at] >> 6);
    let first = usize::from(bytes[*at] & 0x3f);
    let rest = &bytes[*at + 1..*at + head];
    let length = rest.iter().fold(first, |n, b| n << 8 | usize::from(*b));
    let from = *at + head;
    *at = from + length;
    from..*at
}
fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    let length = VLBytes::from(bytes.to_vec());
    out.extend(length.tls_serialize_detached().unwrap());
}
/// A package with another key in its leaf, signed anew by its true owner.
fn with_key(core: &Core, package: &[u8], key: &[u8]) -> Raw {
    let keys = core.device.keys.pair().unwrap();
    let signer = keys.signer(core.packages.crypto());
    let sign = |label: &str, content: &[u8]| {
        let mut all = Vec::new();
        put(&mut all, format!("MLS 1.0 {label}").as_bytes());
        put(&mut all, content);
        openmls_traits::signatures::Signer::sign(&signer, &all).unwrap()
    };
    // Version, kind of message, version, suite, and the key for the first message.
    let mut at = 8;
    vector(package, &mut at);
    let leaf_from = at;
    vector(package, &mut at);
    let rest_from = at;
    vector(package, &mut at);
    // The kind of the name and the name, then five lists of what it can.
    at += 2;
    for _ in 0..6 {
        vector(package, &mut at);
    }
    // Its time, and what it adds.
    at += 1 + 16;
    vector(package, &mut at);
    let rest_to = at;
    vector(package, &mut at);
    let adds_from = at;
    vector(package, &mut at);
    let adds_to = at;
    vector(package, &mut at);
    assert_eq!(at, package.len());

    let mut leaf = Vec::new();
    put(&mut leaf, key);
    leaf.extend(&package[rest_from..rest_to]);
    let signature = sign("LeafNodeTBS", &leaf);
    put(&mut leaf, &signature);
    let mut whole = package[4..leaf_from].to_vec();
    whole.extend(&leaf);
    whole.extend(&package[adds_from..adds_to]);
    let signature = sign("KeyPackageTBS", &whole);
    put(&mut whole, &signature);
    Raw([&package[..4], &whole].concat())
}
fn key_of(package: &[u8]) -> Vec<u8> {
    let mut at = 8;
    vector(package, &mut at);
    package[vector(package, &mut at)].to_vec()
}

/// Such a package is good alone, and the library refuses every step it is part of. It must keep out nobody
/// but its own device, or one person could stop a group.
#[test]
fn a_package_with_the_key_of_somebody_else_is_named_and_left_out() {
    let mut phones: Vec<(Core, Raw)> = (1..=5).map(device).collect();
    let entries: Vec<Raw> = phones.iter().map(|(_, entry)| entry.clone()).collect();
    for (who, (core, _)) in (1..).zip(&mut phones) {
        for (other, entry) in (1..).zip(&entries).filter(|(other, _)| *other != who) {
            learn(core, other, entry);
        }
    }
    let mut phones: Vec<Core> = phones.into_iter().map(|(core, _)| core).collect();
    let package = |core: &mut Core| DevicePackage {
        account: Uid(core.name().account),
        device: Uid(core.name().device),
        package: Raw(core.packages(1, false, now()).unwrap().remove(0).0),
    };
    let role = |who: u8, role| RoleOf {
        account: Uid(id_of([who; 16])),
        role,
        since: None,
    };
    let start = |people: u8, packages, period| StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period,
        roster: (1..=people)
            .map(|who| role(who, if who == 1 { Role::Owner } else { Role::Member }))
            .collect(),
        packages,
        previous_place: (period > 1).then_some(2),
        is_accepted: false,
        invites: (1..=people).map(|who| Uid(id_of([who; 16]))).collect(),
        roles_given: Vec::new(),
        now: now(),
    };
    let given = (1..4).map(|who| package(&mut phones[who])).collect();
    let (begun, _) = phones[0].chat_start(start(4, given, 1)).unwrap();
    phones[0]
        .chat_started(&CHAT.0, begun.attempt, now())
        .unwrap();
    // New keys of hers fill the branches above her.
    let renewal = ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: vec![],
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let renewal = phones[0].chat_change(renewal).unwrap();
    let own = Envelope {
        chat: CHAT,
        period: 1,
        place: 2,
        kind: EnvelopeKind::Change,
        message: None,
        bytes: renewal.change,
    };
    phones[0].chat_open(own, now()).unwrap();

    let good = package(&mut phones[4]);
    let copied = |phones: &[Core], key: &[u8]| DevicePackage {
        package: with_key(&phones[4], &good.package.0, key),
        ..good.clone()
    };
    // Made by hand with its own key it is as good as before.
    let same = copied(&phones, &key_of(&good.package.0));
    phones[0]
        .read_package_of(&same, &BTreeSet::new(), now())
        .unwrap();
    // The key of a leaf, and one of a branch, which only those would refuse whom the change brings in.
    let group = phones[0].chat(&CHAT.0).unwrap().group.as_ref().unwrap();
    let as_written = |bytes: Vec<u8>| bytes[vector(&bytes, &mut 0)].to_vec();
    let leaf = group.own_leaf_node().unwrap().encryption_key();
    let leaf = as_written(leaf.tls_serialize_detached().unwrap());
    let (_, branch) = group.treesync().full_parents().next().unwrap();
    let branch = as_written(branch.tls_serialize_detached().unwrap());
    let cat = phones[2].name();
    for key in [leaf, branch] {
        let bad = copied(&phones, &key);
        phones[0]
            .read_package_of(&bad, &BTreeSet::new(), now())
            .unwrap();
        let change = |add, remove, roster| ChangeInput {
            chat: CHAT,
            add,
            remove,
            roster,
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        };
        let alone = phones[0].chat_change(change(vec![bad.clone()], vec![], vec![]));
        assert_eq!(alone.err(), Some(Error::ChangeRefused));
        // Whoever has to go goes all the same.
        let gone = RoleChange {
            account: Uid(cat.account),
            role: None,
        };
        let made = phones[0].chat_change(change(vec![bad], vec![cat.into()], vec![gone]));
        let made = made.unwrap();
        assert_eq!(made.removed, [cat.into()]);
        let [named] = &made.unusable[..] else {
            panic!("{:?}", made.unusable)
        };
        assert_eq!(
            (named.account, named.error),
            (Uid(id_of([5; 16])), "change_refused")
        );
        phones[0].chat_dropped(&CHAT.0, made.attempt).unwrap();
    }

    // Beside the package it was copied from nobody can say whose the key is, and neither comes in.
    let mut given: Vec<_> = (1..4).map(|who| package(&mut phones[who])).collect();
    given.push(copied(&phones, &key_of(&given[0].package.0)));
    let hash = {
        let asked = phones[0].chat_start(start(5, given.clone(), 2));
        assert_eq!(asked.err(), Some(Error::RosterDiffers));
        let status = phones[0].chat_status(&CHAT.0, None, now()).unwrap();
        status.offered.unwrap().hash
    };
    phones[0]
        .chat_ask_again(&CHAT.0, Some(hash), now())
        .unwrap();
    let (made, _) = phones[0].chat_start(start(5, given, 2)).unwrap();
    let named: Vec<Uid> = made.unusable.iter().map(|one| one.account).collect();
    assert_eq!(named, [Uid(id_of([2; 16])), Uid(id_of([5; 16]))]);
    assert_eq!(made.invitation.unwrap().devices.len(), 2);
}

/// Everything in it is signed as it should be. One of its two keys is none, and nobody could write a change
/// for a group it is in.
#[test]
fn a_package_whose_keys_nothing_can_be_sealed_for_is_refused() {
    use openmls_traits::signatures::Signer;

    use crate::wire::{Reader, Writer};
    let (mut ann, _) = device(1);
    let good = ann.package(false, now()).unwrap();
    let keys = ann.device.keys.pair().unwrap();
    let crypto = Crypto::default();
    let signed = |label: &str, content: &[u8]| {
        let label = format!("MLS 1.0 {label}");
        let content = Writer::default().vec(label.as_bytes()).vec(content).done();
        keys.signer(crypto.0.crypto()).sign(&content).unwrap()
    };
    let with = |init: Option<&[u8]>, own: Option<&[u8]>| {
        let mut r = Reader::plain(&good);
        let (message, head) = (r.take(4).unwrap(), r.take(4).unwrap());
        let init_key = r.vec().unwrap();
        let own_key = r.vec().unwrap();
        let leaf = r.rest();
        // The key it signs with, the credential, what it is able to, its time, its extensions.
        r.vec().unwrap();
        assert_eq!(r.u16().unwrap(), 1);
        r.vec().unwrap();
        for _ in 0..5 {
            r.vec().unwrap();
        }
        assert_eq!(r.u8().unwrap(), 1);
        r.take(16).unwrap();
        r.vec().unwrap();
        let leaf = &leaf[..leaf.len() - r.rest().len()];
        r.vec().unwrap();
        let extensions = r.rest();
        r.vec().unwrap();
        let extensions = &extensions[..extensions.len() - r.rest().len()];
        let leaf = Writer::default()
            .vec(own.unwrap_or(own_key))
            .raw(leaf)
            .done();
        let leaf = Writer::default()
            .raw(&leaf)
            .vec(&signed("LeafNodeTBS", &leaf));
        let package = Writer::default().raw(head).vec(init.unwrap_or(init_key));
        let package = package.raw(&leaf.done()).raw(extensions).done();
        let signature = signed("KeyPackageTBS", &package);
        let whole = Writer::default().raw(message).raw(&package);
        whole.vec(&signature).done()
    };
    assert!(read_package(&crypto, &with(None, None), now()).is_ok());
    let bad = vec![0xff; crypto.new_hpke_keys().unwrap().public.len()];
    for one in [with(Some(&bad), None), with(None, Some(&bad))] {
        assert_eq!(
            read_package(&crypto, &one, now()).err(),
            Some(Error::Malformed)
        );
    }
}

/// A member's own program takes a device in with a leaf that nothing can be sealed for. Whoever let it stand
/// could write no change any more: so nobody who reads it does, and the group goes on with a new period.
#[test]
fn a_change_that_brings_in_a_leaf_nobody_can_seal_for_is_refused() {
    brings_in(true);
    brings_in(false);
}
/// So many people with a device each, who know each other.
fn people(count: u8) -> Vec<Core> {
    let mut phones: Vec<(Core, Raw)> = (1..=count).map(device).collect();
    let entries: Vec<Raw> = phones.iter().map(|(_, entry)| entry.clone()).collect();
    for (who, (core, _)) in (1..).zip(&mut phones) {
        for (other, entry) in (1..).zip(&entries).filter(|(other, _)| *other != who) {
            learn(core, other, entry);
        }
    }
    phones.into_iter().map(|(core, _)| core).collect()
}
fn package_of(core: &mut Core) -> DevicePackage {
    DevicePackage {
        account: Uid(core.name().account),
        device: Uid(core.name().device),
        package: Raw(core.packages(1, false, now()).unwrap().remove(0).0),
    }
}
fn brings_in(is_good: bool) {
    let mut phones = people(4);
    let package = package_of;
    let role = |who: u8, role| RoleOf {
        account: Uid(id_of([who; 16])),
        role,
        since: None,
    };
    let roster = vec![
        role(1, Role::Owner),
        role(2, Role::Admin),
        role(3, Role::Member),
    ];
    let packages = vec![package(&mut phones[1]), package(&mut phones[2])];
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 1,
        roster,
        packages,
        previous_place: None,
        is_accepted: false,
        invites: (1..=3).map(|who| Uid(id_of([who; 16]))).collect(),
        roles_given: vec![RoleGiven {
            account: Uid(id_of([2; 16])),
            role: Role::Admin,
        }],
        now: now(),
    };
    let (begun, _) = phones[0].chat_start(start).unwrap();
    phones[0]
        .chat_started(&CHAT.0, begun.attempt, now())
        .unwrap();
    let invitation = begun.invitation.unwrap();
    for who in [1, 2] {
        let device = Uid(phones[who].name().device);
        let mut secrets = invitation.devices.iter();
        let secrets = secrets.find(|one| one.device == device).unwrap();
        let join = JoinInput {
            welcome: invitation.welcome.clone(),
            secrets: secrets.secrets.clone(),
            tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
            roster: invitation.roster.clone(),
            place: 1,
            expected: Expected {
                chat: CHAT,
                kind: Kind::Group,
                period: 1,
                people: None,
            },
            now: now(),
        };
        phones[who].chat_join(join).unwrap();
        let shown = phones[who]
            .chat_status(&CHAT.0, None, now())
            .unwrap()
            .brief
            .request;
        // The record names the invitation as long as it is open, and not a day longer.
        let notes = |core: &Core| serde_json::to_value(&core.chat(&CHAT.0).unwrap().meta).unwrap();
        assert_eq!(notes(&phones[who])["asked_at"], 1);
        phones[who].chat_accept(&CHAT.0, shown, now()).unwrap();
        assert_eq!(notes(&phones[who]).get("asked_at"), None);
    }
    let good = package(&mut phones[3]);
    let none = vec![0xff; key_of(&good.package.0).len()];
    let bad = DevicePackage {
        package: with_key(&phones[3], &good.package.0, &none),
        ..good.clone()
    };
    let one = if is_good { good } else { bad };
    let input = || ChangeInput {
        chat: CHAT,
        add: vec![one.clone()],
        remove: vec![],
        roster: vec![RoleChange {
            account: Uid(id_of([4; 16])),
            role: Some(Role::Member),
        }],
        invites: vec![Uid(id_of([4; 16]))],
        roles_given: Vec::new(),
        now: now(),
    };
    // An honest program looks itself, and leaves such a package out.
    let kept = phones[1].chat_change(input()).unwrap();
    assert_eq!(kept.unusable.is_empty(), is_good);
    phones[1].chat_dropped(&CHAT.0, kept.attempt).unwrap();
    let made = crate::names::careless::runs(|| phones[1].chat_change(input())).unwrap();
    let envelope = || Envelope {
        chat: CHAT,
        period: 1,
        place: 2,
        kind: EnvelopeKind::Change,
        message: None,
        bytes: made.change.clone(),
    };
    // Its own reader as well, or that one would be alone in the group.
    for who in [0, 2, 1] {
        let stored = phones[who].chat(&CHAT.0).unwrap().group().unwrap().epoch();
        assert_eq!(stored.as_u64(), 1);
        let (item, _) = phones[who].chat_open(envelope(), now()).unwrap();
        let is_taken = matches!(item, Item::Change { .. });
        assert_eq!(is_taken, is_good, "{who}: {item:?}");
    }
    for phone in &phones[..3] {
        let status = phone.chat_status(&CHAT.0, None, now()).unwrap();
        assert_eq!(status.brief.state == ChatState::Broken, !is_good);
    }
}

/// The same with the start of a chat, by a program that does not look.
#[test]
fn a_start_with_a_leaf_nobody_can_seal_for_is_refused() {
    for is_good in [true, false] {
        let mut phones = people(3);
        let (ben, mut cat) = (package_of(&mut phones[1]), package_of(&mut phones[2]));
        if !is_good {
            let none = vec![0xff; key_of(&cat.package.0).len()];
            cat.package = with_key(&phones[2], &cat.package.0, &none);
        }
        let role = |who: u8, role| RoleOf {
            account: Uid(id_of([who; 16])),
            role,
            since: None,
        };
        let start = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 1,
            roster: vec![
                role(1, Role::Owner),
                role(2, Role::Member),
                role(3, Role::Member),
            ],
            packages: vec![ben, cat],
            previous_place: None,
            is_accepted: false,
            invites: (1..=3).map(|who| Uid(id_of([who; 16]))).collect(),
            roles_given: Vec::new(),
            now: now(),
        };
        let made = crate::names::careless::runs(|| phones[0].chat_start(start));
        let invitation = made.unwrap().0.invitation.unwrap();
        let join = JoinInput {
            welcome: invitation.welcome.clone(),
            secrets: invitation.devices[0].secrets.clone(),
            tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
            roster: invitation.roster.clone(),
            place: 1,
            expected: Expected {
                chat: CHAT,
                kind: Kind::Group,
                period: 1,
                people: None,
            },
            now: now(),
        };
        let at = usize::from(invitation.devices[0].device != Uid(phones[1].name().device)) + 1;
        let joined = phones[at].chat_join(join);
        assert_eq!(joined.err(), (!is_good).then_some(Error::ChangeRefused));
        assert_eq!(phones[at].chat(&CHAT.0).is_ok(), is_good);
    }
}

/// The algorithms as they are, but for the lowest new key of a branch: a program of somebody's own puts one
/// there that is none.
pub(super) struct Branches<'a> {
    crypto: &'a RustCrypto,
    is_false: bool,
    /// The first secret of the path, and what the key of its branch is made from.
    first: Mutex<(Vec<u8>, Vec<u8>)>,
}
thread_local!(static HAS_FALSE_BRANCH: Cell<bool> = const { Cell::new(false) });
impl<'a> Branches<'a> {
    pub fn of(crypto: &'a RustCrypto) -> Self {
        Self {
            crypto,
            is_false: HAS_FALSE_BRANCH.get(),
            first: Mutex::default(),
        }
    }
    fn are_false<T>(is_false: bool, work: impl FnOnce() -> T) -> T {
        HAS_FALSE_BRANCH.set(is_false);
        let done = work();
        HAS_FALSE_BRANCH.set(false);
        done
    }
}
type Made<T> = std::result::Result<T, CryptoError>;
impl OpenMlsCrypto for Branches<'_> {
    fn hkdf_expand(
        &self,
        hash: HashType,
        prk: &[u8],
        info: &[u8],
        len: usize,
    ) -> Made<SecretVLBytes> {
        let made = self.crypto.hkdf_expand(hash, prk, info, len)?;
        let is_for = |label: &[u8]| info.windows(label.len()).any(|part| part == label);
        let mut first = self.first.lock().unwrap();
        if first.0.is_empty() && is_for(b"MLS 1.0 path") {
            first.0 = prk.to_vec();
        }
        if first.0 == prk && is_for(b"MLS 1.0 node") {
            first.1 = made.as_slice().to_vec();
        }
        Ok(made)
    }
    fn derive_hpke_keypair(&self, config: HpkeConfig, ikm: &[u8]) -> Made<HpkeKeyPair> {
        let mut pair = self.crypto.derive_hpke_keypair(config, ikm)?;
        if self.is_false && self.first.lock().unwrap().1 == ikm {
            pair.public.fill(0xff);
        }
        Ok(pair)
    }
    // All else as it is.
    fn supports(&self, suite: Ciphersuite) -> Made<()> {
        self.crypto.supports(suite)
    }
    fn supported_ciphersuites(&self) -> Vec<Ciphersuite> {
        self.crypto.supported_ciphersuites()
    }
    fn hkdf_extract(&self, hash: HashType, salt: &[u8], ikm: &[u8]) -> Made<SecretVLBytes> {
        self.crypto.hkdf_extract(hash, salt, ikm)
    }
    fn hmac(&self, hash: HashType, key: &[u8], message: &[u8]) -> Made<SecretVLBytes> {
        self.crypto.hmac(hash, key, message)
    }
    fn hash(&self, hash: HashType, data: &[u8]) -> Made<Vec<u8>> {
        self.crypto.hash(hash, data)
    }
    fn aead_encrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        data: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Made<Vec<u8>> {
        self.crypto.aead_encrypt(alg, key, data, nonce, aad)
    }
    fn aead_decrypt(
        &self,
        alg: AeadType,
        key: &[u8],
        data: &[u8],
        nonce: &[u8],
        aad: &[u8],
    ) -> Made<Vec<u8>> {
        self.crypto.aead_decrypt(alg, key, data, nonce, aad)
    }
    fn signature_key_gen(&self, alg: SignatureScheme) -> Made<(Vec<u8>, Vec<u8>)> {
        self.crypto.signature_key_gen(alg)
    }
    fn verify_signature(
        &self,
        alg: SignatureScheme,
        data: &[u8],
        key: &[u8],
        signature: &[u8],
    ) -> Made<()> {
        self.crypto.verify_signature(alg, data, key, signature)
    }
    fn sign(&self, alg: SignatureScheme, data: &[u8], key: &[u8]) -> Made<Vec<u8>> {
        self.crypto.sign(alg, data, key)
    }
    fn hpke_seal(
        &self,
        config: HpkeConfig,
        key: &[u8],
        info: &[u8],
        aad: &[u8],
        text: &[u8],
    ) -> Made<HpkeCiphertext> {
        self.crypto.hpke_seal(config, key, info, aad, text)
    }
    fn hpke_open(
        &self,
        config: HpkeConfig,
        input: &HpkeCiphertext,
        key: &[u8],
        info: &[u8],
        aad: &[u8],
    ) -> Made<Vec<u8>> {
        self.crypto.hpke_open(config, input, key, info, aad)
    }
    fn hpke_setup_sender_and_export(
        &self,
        config: HpkeConfig,
        key: &[u8],
        info: &[u8],
        context: &[u8],
        len: usize,
    ) -> Made<(KemOutput, ExporterSecret)> {
        self.crypto
            .hpke_setup_sender_and_export(config, key, info, context, len)
    }
    fn hpke_setup_receiver_and_export(
        &self,
        config: HpkeConfig,
        enc: &[u8],
        key: &[u8],
        info: &[u8],
        context: &[u8],
        len: usize,
    ) -> Made<ExporterSecret> {
        self.crypto
            .hpke_setup_receiver_and_export(config, enc, key, info, context, len)
    }
    fn hpke_open_psk(
        &self,
        config: HpkeConfig,
        input: &HpkeCiphertext,
        key: &[u8],
        info: &[u8],
        aad: &[u8],
        psk: &[u8],
        id: &[u8],
    ) -> Made<Vec<u8>> {
        self.crypto
            .hpke_open_psk(config, input, key, info, aad, psk, id)
    }
    fn hpke_seal_psk(
        &self,
        config: HpkeConfig,
        key: &[u8],
        info: &[u8],
        aad: &[u8],
        text: &[u8],
        psk: &[u8],
        id: &[u8],
    ) -> Made<HpkeCiphertext> {
        self.crypto
            .hpke_seal_psk(config, key, info, aad, text, psk, id)
    }
}

/// How one of them comes in with an invitation.
fn comes_in(core: &mut Core, invitation: &Invitation, place: u64) -> Result<ChatBrief> {
    let device = Uid(core.name().device);
    let ours = invitation.devices.iter().find(|one| one.device == device);
    core.chat_join(JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: ours.unwrap().secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place,
        expected: Expected {
            chat: CHAT,
            kind: Kind::Group,
            period: 1,
            people: None,
        },
        now: now(),
    })
}

/// A member's own program renews its branches, and the key of the lowest is none. Only the devices below it can
/// compare that key. All the others would have to seal for it later, and could write no change any more: so they
/// refuse it as well, and so does whoever comes in and finds it in the tree.
#[test]
fn a_change_with_the_key_of_a_branch_nobody_can_seal_for_is_refused() {
    for is_good in [true, false] {
        let mut phones = people(5);
        let role = |who: u8, role| RoleOf {
            account: Uid(id_of([who; 16])),
            role,
            since: None,
        };
        let packages = phones[1..4].iter_mut().map(package_of).collect();
        let (begun, _) = phones[0]
            .chat_start(StartInput {
                chat: CHAT,
                kind: Kind::Group,
                period: 1,
                roster: vec![
                    role(1, Role::Owner),
                    role(2, Role::Member),
                    role(3, Role::Member),
                    role(4, Role::Member),
                ],
                packages,
                previous_place: None,
                is_accepted: false,
                invites: (1..=4).map(|who| Uid(id_of([who; 16]))).collect(),
                roles_given: Vec::new(),
                now: now(),
            })
            .unwrap();
        phones[0]
            .chat_started(&CHAT.0, begun.attempt, now())
            .unwrap();
        for phone in &mut phones[1..4] {
            comes_in(phone, begun.invitation.as_ref().unwrap(), 1).unwrap();
        }
        // One goes and another comes, so there are new branches and somebody who is shown the whole tree.
        let of = |who: u8, role| RoleChange {
            account: Uid(id_of([who; 16])),
            role,
        };
        let input = ChangeInput {
            chat: CHAT,
            add: vec![package_of(&mut phones[4])],
            remove: vec![phones[2].name().into()],
            roster: vec![of(3, None), of(5, Some(Role::Member))],
            invites: vec![Uid(id_of([5; 16]))],
            roles_given: Vec::new(),
            now: now(),
        };
        let made = Branches::are_false(!is_good, || phones[0].chat_change(input)).unwrap();
        // Ben is below that branch, Dan is not. Ann reads her own as well, or she would be alone in the group.
        for who in [1, 3, 0] {
            let change = Envelope {
                chat: CHAT,
                period: 1,
                place: 2,
                kind: EnvelopeKind::Change,
                message: None,
                bytes: made.change.clone(),
            };
            let (item, _) = phones[who].chat_open(change, now()).unwrap();
            assert_eq!(
                matches!(item, Item::Change { .. }),
                is_good,
                "{who}: {item:?}"
            );
        }
        let came = comes_in(&mut phones[4], made.invitation.as_ref().unwrap(), 2);
        assert_eq!(came.err(), (!is_good).then_some(Error::ChangeRefused));
    }
}
