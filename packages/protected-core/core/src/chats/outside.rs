//! What no program of today sends. MLS lets somebody come in without being asked, with what a member gives
//! out about the group: nobody here gives that out, and what such a person sends is refused. And a later
//! version writes what this one does not know.

use std::time::UNIX_EPOCH;

use super::*;
use crate::lists::Class;
use crate::names::read_package;
use crate::wire::id_of;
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
        now: now(),
    };
    let (prepared, _) = ann.chat_start(start).unwrap();
    ann.chat_started(&CHAT.0, now()).unwrap();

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
