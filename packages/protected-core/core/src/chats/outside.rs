//! MLS lets somebody come in without being asked, with what a member gives out about the group. Nobody
//! here gives that out, and what such a person sends is refused.

use std::time::UNIX_EPOCH;

use super::*;
use crate::lists::Class;
use zeroize::Zeroizing;

const CHAT: Uid = Uid([3; 16]);

fn now() -> u64 {
    UNIX_EPOCH.elapsed().unwrap().as_secs()
}
fn device(account: u8) -> (Core, Raw) {
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open([account; 16], Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    (core, Raw(entry))
}
fn learn(core: &mut Core, account: u8, entry: &Raw) {
    let input = crate::core::LearnInput {
        account: Uid([account; 16]),
        entries: vec![entry.clone()],
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap();
}

#[test]
fn whoever_comes_in_without_being_asked_is_refused() {
    let ((mut ann, anns), (mut ben, bens)) = (device(1), device(2));
    let (eve, _) = device(9);
    learn(&mut ann, 2, &bens);
    learn(&mut ben, 1, &anns);
    let (package, _, _) = ben.packages(1, false, now()).unwrap().remove(0);
    let role = |account| RoleOf {
        account: Uid([account; 16]),
        role: Role::Member,
    };
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(1), role(2)],
        packages: vec![DevicePackage {
            account: Uid([2; 16]),
            device: Uid(ben.name().device),
            package: Raw(package),
        }],
        previous_place: None,
        now: now(),
    };
    ann.chat_start(start).unwrap();
    ann.chat_started(&CHAT.0, now()).unwrap();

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
            message: (kind == EnvelopeKind::Text).then_some(Uid([7; 16])),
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
