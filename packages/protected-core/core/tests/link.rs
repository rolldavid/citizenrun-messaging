//! A second device: the code from screen to camera, and a server between them that would like to have a
//! device of its own on the list.

use std::time::{SystemTime, UNIX_EPOCH};

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, Record};
use protected_core::error::Error;
use protected_core::json::{base64, Raw, Uid};
use protected_core::link::{LinkApproval, LinkCode};
use protected_core::lists::Class;
use protected_core::recovery::{PasskeySecret, RecoveryState};
use protected_core::state::DeviceState;
use serde_json::json;
use zeroize::Zeroizing;

const ANN: Uid = Uid([1; 16]);
const OWN: Uid = Uid([8; 16]);

fn now() -> u64 {
    let time = SystemTime::now().duration_since(UNIX_EPOCH);
    time.unwrap().as_secs()
}
fn device(account: Uid) -> Core {
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open(account.0, Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    core
}

/// A first device with its own group, and the entries of its list.
fn first(account: Uid) -> (Core, Vec<Raw>) {
    let mut core = device(account);
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    let role = Role::Owner;
    core.chat_start(StartInput {
        chat: OWN,
        kind: Kind::Own,
        period: 1,
        roster: vec![RoleOf { account, role }],
        packages: Vec::new(),
        previous_place: None,
        now: now(),
    })
    .unwrap();
    core.chat_started(&OWN.0, now()).unwrap();
    (core, vec![Raw(entry)])
}

/// What a server hands to the new device after the approval.
fn join_of(approval: &LinkApproval) -> JoinInput {
    let invitation = approval.own_change.invitation.as_ref().unwrap();
    JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: invitation.devices[0].secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place: 2,
        expected: Expected {
            chat: OWN,
            kind: Kind::Own,
            period: 1,
            people: Some(vec![ANN]),
        },
        now: now(),
    }
}
fn read(old: &mut Core, code: &LinkCode) -> Result<(), Error> {
    old.link_read(&code.text, &code.offer.0, now()).map(|_| ())
}
fn envelope(place: u64, kind: EnvelopeKind, message: Option<Uid>, bytes: Raw) -> Envelope {
    Envelope {
        chat: OWN,
        period: 1,
        place,
        kind,
        message,
        bytes,
    }
}
fn seal(core: &mut Core, message: u8, content: serde_json::Value) -> Result<SealedText, Error> {
    core.chat_seal(SealInput {
        chat: OWN,
        message: Uid([message; 16]),
        time: now(),
        reply_to: None,
        content: content.to_string(),
        files: Vec::new(),
    })
}

#[test]
fn a_device_comes_in_by_its_code_and_reads_the_own_group() {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(now()).unwrap();
    println!("an offer is {} bytes", code.offer.0.len());
    assert!(code.text.starts_with("pc-link1:") && code.text.len() < 180);
    // It is still there after a restart.
    let kept = |core: &mut Core| -> Vec<Record> {
        let writes = core.take_writes().into_iter();
        writes
            .filter_map(|w| w.value.map(|value| Record { key: w.key, value }))
            .collect()
    };
    let key = || Zeroizing::new([5; 32]);
    let records = kept(&mut new);
    let mut new = Core::open(ANN.0, Class::Ios, key(), records, None).unwrap();
    assert_eq!(new.state(), DeviceState::Linking);

    let view = old.link_read(&code.text, &code.offer.0, now()).unwrap();
    assert_eq!(view.device.0, new.name().device);
    let approval = old.link_approve(&code.request.0, now()).unwrap();
    println!("an answer is {} bytes", approval.answer.len());
    // The own list moves when the server has taken the entry, not before.
    assert_eq!(old.own_list(now()).unwrap().number, 1);
    entries.push(Raw(approval.entry.entry.clone()));
    let list = old.list_accepted(&entries[1].0, now()).unwrap();
    assert_eq!(list.devices.len(), 2);
    let change = envelope(
        2,
        EnvelopeKind::Change,
        None,
        approval.own_change.change.clone(),
    );
    let (item, _) = old.chat_open(change, now()).unwrap();
    assert!(matches!(item, Item::Change { is_own: true, .. }));

    let (list, brief) = new
        .link_finish(&entries, &approval.answer, join_of(&approval))
        .unwrap();
    assert_eq!((list.number, brief.epoch), (2, 1));
    assert_eq!(new.state(), DeviceState::Waiting);
    // It writes nothing but the few things a newcomer has to say, until it was told everything.
    let words = json!({ "t": "own_draft", "chat": OWN, "body": "too early", "time": now() });
    assert_eq!(seal(&mut new, 1, words).err(), Some(Error::DeviceNotActive));
    let summary = json!({ "t": "own_summary", "contacts": 0, "chats": 0 });
    let sealed = seal(&mut old, 2, summary).unwrap();
    let text = envelope(3, EnvelopeKind::Text, Some(sealed.message), sealed.envelope);
    let (item, _) = new.chat_open(text, now()).unwrap();
    assert!(matches!(item, Item::Text { .. }), "{item:?}");
    assert_eq!(new.state(), DeviceState::Active);
    both_write_to_the_archive(&mut old, &mut new);
    // A code is used once.
    assert_eq!(
        new.link_finish(&entries, &approval.answer, join_of(&approval))
            .unwrap_err(),
        Error::LinkMismatch
    );
    assert!(old.link_approve(&code.request.0, now()).is_err());
}

/// One device sets the recovery up and tells the other what the archive is written to.
fn both_write_to_the_archive(old: &mut Core, new: &mut Core) {
    let secret = PasskeySecret::Prf {
        credential: "YQ".into(),
        output: Raw(vec![3; 32]),
    };
    let setup = old.recovery_create(&secret, now()).unwrap();
    old.list_accepted(&setup.entry, now()).unwrap();
    assert!(old.recovery_check(&secret, &setup.sealed).unwrap());
    new.list_accepted(&setup.entry, now()).unwrap();
    let state = |core: &Core| core.recovery_state(now()).unwrap();
    assert_eq!(state(new), RecoveryState::UnavailableHere);
    let said = json!({
        "t": "own_archive", "key": base64(&setup.key), "credential": setup.credential,
    });
    let sealed = seal(old, 3, said).unwrap();
    let text = envelope(4, EnvelopeKind::Text, Some(sealed.message), sealed.envelope);
    new.chat_open(text, now()).unwrap();
    assert_eq!(
        (state(old), state(new)),
        (RecoveryState::Ready, RecoveryState::Ready)
    );
    old.recovery_add("[]", 1, now()).unwrap();
    new.recovery_add("[]", 2, now()).unwrap();
}

#[test]
fn a_server_cannot_put_a_device_of_its_own_in_the_place_of_the_new_one() {
    let (mut old, _) = first(ANN);
    let code = device(ANN).link_show(now()).unwrap();
    let false_one = device(ANN).link_show(now()).unwrap();
    let mixed = LinkCode {
        text: code.text.clone(),
        ..false_one
    };
    assert_eq!(read(&mut old, &mixed), Err(Error::LinkMismatch));
    // Every changed byte of the offer is noticed, and nothing is asked of the person.
    for at in (0..code.offer.0.len()).step_by(97) {
        let mut offer = code.offer.0.clone();
        offer[at] ^= 1;
        let read = old.link_read(&code.text, &offer, now());
        assert_eq!(read.unwrap_err(), Error::LinkMismatch);
    }
    assert_eq!(
        old.link_approve(&code.request.0, now()).err(),
        Some(Error::LinkMismatch)
    );
    // A code of somebody else's account, scanned by mistake.
    let theirs = device(Uid([2; 16])).link_show(now()).unwrap();
    assert_eq!(read(&mut old, &theirs), Err(Error::LinkMismatch));
    let late = old.link_read(&code.text, &code.offer.0, now() + 700);
    assert_eq!(late.unwrap_err(), Error::LinkExpired);
}

#[test]
fn a_server_cannot_answer_for_the_old_device() {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(now()).unwrap();
    read(&mut old, &code).unwrap();
    let approval = old.link_approve(&code.request.0, now()).unwrap();
    entries.push(Raw(approval.entry.entry.clone()));

    // The server makes an account of its own out of the same offer, code unseen.
    let (mut server, mut theirs) = first(ANN);
    let seen = new_code_with_another_secret(&code);
    read(&mut server, &seen).unwrap();
    let forged = server.link_approve(&code.request.0, now()).unwrap();
    theirs.push(Raw(forged.entry.entry.clone()));
    let mut refused = |entries: &[Raw], answer: &[u8], join| {
        let error = new.link_finish(entries, answer, join).unwrap_err();
        assert_eq!(new.state(), DeviceState::Linking);
        error
    };
    let error = refused(&theirs, &forged.answer, join_of(&forged));
    assert_eq!(error, Error::LinkMismatch);
    // Parts of the true answer with parts of its own.
    let error = refused(&theirs, &approval.answer, join_of(&approval));
    assert_eq!(error, Error::LinkMismatch);
    let error = refused(&entries, &approval.answer, join_of(&forged));
    assert_eq!(error, Error::LinkMismatch);
    let error = refused(&entries[..1], &approval.answer, join_of(&approval));
    assert_eq!(error, Error::LinkMismatch);
    let mut group = join_of(&approval);
    group.expected.kind = Kind::Group;
    let error = refused(&entries, &approval.answer, group);
    assert_eq!(error, Error::LinkMismatch);
    let mut late = join_of(&approval);
    late.now += 700;
    let error = refused(&entries, &approval.answer, late);
    assert_eq!(error, Error::LinkExpired);
    // The true one still counts after all of that.
    new.link_finish(&entries, &approval.answer, join_of(&approval))
        .unwrap();
}

/// What somebody can make who has the offer, and so its hash and request, and not the secret.
fn new_code_with_another_secret(code: &LinkCode) -> LinkCode {
    use protected_core::json::{base64, unbase64};
    let text = code.text.strip_prefix("pc-link1:").unwrap();
    let mut bytes = unbase64(text).unwrap();
    let from = bytes.len() - 32;
    bytes[from..].fill(9);
    LinkCode {
        request: code.request,
        text: format!("pc-link1:{}", base64(&bytes)),
        offer: code.offer.clone(),
        expires_at: code.expires_at,
    }
}

#[test]
fn a_refused_entry_is_made_again_and_random_bytes_are_refused() {
    let (mut old, _) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(now()).unwrap();
    read(&mut old, &code).unwrap();
    old.link_approve(&code.request.0, now()).unwrap();
    // The server said no: something else came first.
    old.chat_dropped(&OWN.0).unwrap();
    old.link_approve(&code.request.0, now()).unwrap();

    let mut seed = 7u32;
    for length in 0..400 {
        let bytes: Vec<u8> = (0..length)
            .map(|_| {
                seed = seed.wrapping_mul(48_271).wrapping_add(11);
                (seed >> 16) as u8
            })
            .collect();
        let text = format!("pc-link1:{}", protected_core::json::base64(&bytes));
        assert!(old.link_read(&text, &bytes, now()).is_err());
        assert!(old.link_read(&code.text, &bytes, now()).is_err());
    }
}
