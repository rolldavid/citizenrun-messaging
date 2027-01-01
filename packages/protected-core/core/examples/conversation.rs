//! Prints a short made-up conversation of two devices as JSON, with the private keys of the one that
//! reads it, for `check/node/conversation.mjs`, which has no MLS library and other mathematics.

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput};
use protected_core::crypto::Crypto;
use protected_core::json::{Hex, Raw, Uid};
use protected_core::lists::Class;
use protected_core::state::{Saved, Sealer};
use protected_core::wire::{hex, id_of, Hash};
use serde_json::{json, Value};
use zeroize::Zeroizing;

const ANN: Uid = Uid(id_of([0xa1; 16]));
const BEN: Uid = Uid(id_of([0xb2; 16]));
const CHAT: Uid = Uid(id_of([0xc3; 16]));
const RECORDS: [u8; 32] = [5; 32];

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}
fn device(account: Uid) -> (Core, Raw) {
    let key = Zeroizing::new(RECORDS);
    let mut core = Core::open(account.0, Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    (core, Raw(entry))
}
fn learn(core: &mut Core, account: Uid, entry: &Raw) {
    let input = LearnInput {
        account,
        entries: vec![entry.clone()],
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap();
}
/// The private keys of the package just made, out of the records.
fn keys_of_package(core: &mut Core, account: Uid) -> Value {
    let sealer = Sealer {
        key: Zeroizing::new(RECORDS),
        account: account.0,
    };
    let mut saved = Saved::default();
    for write in core.take_writes() {
        if let (true, Some(value)) = (write.key.starts_with("package/"), write.value) {
            saved
                .read(&Crypto::default(), &sealer, &write.key, &value.0)
                .unwrap();
        }
    }
    let mut bundles = saved.0.values().filter_map(|value| {
        let value: Value = serde_json::from_slice(value).ok()?;
        value.get("private_init_key").is_some().then_some(value)
    });
    let bundle = bundles.next().unwrap();
    json!({ "init": bundle["private_init_key"], "leaf": bundle["private_encryption_key"] })
}

/// A sealed file, as it goes into a text.
fn file(core: &mut Core, plain: &[u8]) -> (Raw, Hash) {
    let (stream, _) = core.file_seal(plain.len() as u64).unwrap();
    let sealed = core.file_piece(stream, plain).unwrap();
    let handle = core.file_sealed(stream).unwrap();
    (Raw(handle), Crypto::default().hash(&sealed).unwrap())
}

fn main() {
    let ((mut ann, anns), (mut ben, bens)) = (device(ANN), device(BEN));
    learn(&mut ann, BEN, &bens);
    learn(&mut ben, ANN, &anns);
    ben.take_writes();
    let (package, _, _) = ben.packages(1, false, now()).unwrap().remove(0);
    let keys = keys_of_package(&mut ben, BEN);
    let role = |account| RoleOf {
        account,
        role: Role::Member,
        since: None,
    };
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(ANN), role(BEN)],
        packages: vec![DevicePackage {
            account: BEN,
            device: Uid(ben.name().device),
            package: Raw(package.clone()),
        }],
        previous_place: None,
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let (prepared, _) = ann.chat_start(start).unwrap();
    ann.chat_started(&CHAT.0, prepared.attempt, now()).unwrap();
    let invitation = prepared.invitation.unwrap();

    // Ben writes three texts and the server keeps the second back.
    let ours = &invitation.devices[0];
    ben.chat_join(JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: ours.secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place: 1,
        expected: Expected {
            chat: CHAT,
            kind: Kind::Dm,
            period: 1,
            people: Some(vec![ANN, BEN]),
        },
        now: now(),
    })
    .unwrap();
    ben.chat_accept(
        &CHAT.0,
        ben.chat_status(&CHAT.0, None, now()).unwrap().brief.request,
        now(),
    )
    .unwrap();
    let mut bens = Vec::new();
    for number in 0..3_u8 {
        let sealed = ben.chat_seal(SealInput {
            chat: CHAT,
            message: Uid(id_of([number + 101; 16])),
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "text", "body": "yes", "files": [] }).to_string(),
            files: Vec::new(),
        });
        bens.push(sealed.unwrap());
    }
    bens.remove(1);

    let mut place = 1;
    let mut messages = Vec::new();
    // The second text has two files, and each text but the first answers the one before it.
    let (handles, hashes): (Vec<Raw>, Vec<Hash>) = [&b"first file"[..], b"second"]
        .map(|plain| file(&mut ann, plain))
        .into_iter()
        .unzip();
    let mut last: Option<(Uid, Hex<48>)> = None;
    for turn in 0..3_u8 {
        if turn > 0 {
            let change = ann
                .chat_change(ChangeInput {
                    chat: CHAT,
                    add: Vec::new(),
                    remove: Vec::new(),
                    roster: Vec::new(),
                    invites: Vec::new(),
                    roles_given: Vec::new(),
                    now: now(),
                })
                .unwrap()
                .change;
            messages.push(json!({ "kind": "change", "bytes": hex(&change.0) }));
            place += 1;
            ann.chat_open(
                Envelope {
                    chat: CHAT,
                    period: 1,
                    place,
                    kind: EnvelopeKind::Change,
                    message: None,
                    bytes: change,
                },
                now(),
            )
            .unwrap();
        }
        let body = format!("checked by somebody else, {turn}");
        let message = Uid(id_of([turn + 1; 16]));
        let has_files = turn == 1;
        let files = if has_files {
            handles.clone()
        } else {
            Vec::new()
        };
        let hashes = if has_files { &hashes[..] } else { &[] };
        let notes: Vec<Value> = (0..files.len())
            .map(|at| {
                json!({ "kind": "file", "file": at, "name": "a.pdf",
                "contentType": "application/pdf", "bytes": ([10, 6][at]) })
            })
            .collect();
        let sealed = ann
            .chat_seal(SealInput {
                chat: CHAT,
                message,
                time: now(),
                reply_to: last.map(|(id, _)| id),
                reply_mark: last.map(|(_, mark)| mark),
                content: json!({ "t": "text", "body": body, "files": notes,
                    "stored": vec![Uid(id_of([0xf1; 16])); files.len()] })
                .to_string(),
                files,
            })
            .unwrap();
        let envelope = sealed.envelope;
        last = Some((message, sealed.mark));
        messages.push(
            json!({ "kind": "text", "body": body, "message": hex(&message.0),
            "bytes": hex(&envelope.0), "mark": hex(&sealed.mark.0),
            "files": hashes.iter().map(|hash| hex(hash)).collect::<Vec<_>>() }),
        );
        place += 1;
        ann.chat_open(
            Envelope {
                chat: CHAT,
                period: 1,
                place,
                kind: EnvelopeKind::Text,
                message: Some(message),
                bytes: envelope,
            },
            now(),
        )
        .unwrap();
        if turn > 0 {
            continue;
        }
        for (missed, sealed) in std::mem::take(&mut bens).into_iter().enumerate() {
            place += 1;
            messages.push(
                json!({ "kind": "of the other", "message": hex(&sealed.message.0),
                "mark": hex(&sealed.mark.0), "missed": missed }),
            );
            ann.chat_open(
                Envelope {
                    chat: CHAT,
                    period: 1,
                    place,
                    kind: EnvelopeKind::Text,
                    message: Some(sealed.message),
                    bytes: sealed.envelope,
                },
                now(),
            )
            .unwrap();
        }
    }
    let tree: Vec<String> = invitation.tree.iter().map(|p| hex(&p.bytes.0)).collect();
    println!(
        "{}",
        json!({
            "account": hex(&ANN.0),
            "chat": hex(&CHAT.0),
            "package": hex(&package),
            "keys": keys,
            "welcome": hex(&invitation.welcome.0),
            "secrets": hex(&invitation.devices[0].secrets.0),
            "tree": tree,
            "messages": messages,
        })
    );
}
