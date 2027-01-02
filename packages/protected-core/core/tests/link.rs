//! A second device: the code from screen to camera, and a server between them that would like to have a
//! device of its own on the list.

use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{ContactState, ContactView, Core, LearnInput, Record};
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::json::{base64, unbase64, Raw, Uid};
use protected_core::link::{LinkApproval, LinkCode, Offer};
use protected_core::lists::{claims, hash_of, sign_comer, Action, Class, NO_LIST};
use protected_core::recovery::{
    CopyKeys, EntryWithCopy, Given, PasskeySecret, RecoverySetup, RecoveryState, Restored,
    SealedPasskey, Touch,
};
use protected_core::state::{DeviceRecord, DeviceState, Sealer};
use protected_core::wire::{id_of, Reader};
use serde_json::json;
use zeroize::Zeroizing;

const ANN: Uid = Uid(id_of([1; 16]));
const OWN: Uid = Uid(id_of([8; 16]));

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
    let (begun, _) = core
        .chat_start(StartInput {
            chat: OWN,
            kind: Kind::Own,
            period: 1,
            roster: vec![RoleOf {
                account,
                role,
                since: None,
            }],
            packages: Vec::new(),
            previous_place: None,
            is_accepted: false,
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        })
        .unwrap();
    core.chat_started(&OWN.0, begun.attempt, now()).unwrap();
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
        message: Uid(id_of([message; 16])),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: content.to_string(),
        files: Vec::new(),
    })
}

#[test]
fn a_device_comes_in_by_its_code_and_reads_the_own_group() {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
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
    // The copy begins with the first device that comes in.
    old.recovery_begin(now()).unwrap();
    let approval = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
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
    both_write_to_the_copy(&mut old, &mut new, &approval.copy);
    // A code is used once.
    assert_eq!(
        new.link_finish(&entries, &approval.answer, join_of(&approval))
            .unwrap_err(),
        Error::LinkMismatch
    );
    assert!(old
        .link_approve(&code.request.0, None, None, now())
        .is_err());
}

fn create(core: &mut Core, byte: u8) -> Result<RecoverySetup, Error> {
    let (held, _) = core.recovery_hold(&with_passkey(byte), now()).unwrap();
    core.recovery_create(&held, None, now())
}
/// Its own touch takes the passkey off.
fn without(core: &mut Core, byte: u8, setup: &RecoverySetup) -> Result<EntryWithCopy, Error> {
    let touch = Touch {
        held: Uid(core.recovery_hold(&with_passkey(byte), now()).unwrap().0),
        passkey: setup.passkey.sealed.clone(),
    };
    core.recovery_remove(&setup.passkey.device.0, Some(&touch), now())
}
fn check(core: &mut Core, byte: u8, setup: &RecoverySetup) -> Result<bool, Error> {
    let (held, _) = core.recovery_hold(&with_passkey(byte), now()).unwrap();
    let copy = key_for(&setup.made.copy, setup.passkey.device);
    core.recovery_check(&held, &setup.passkey.sealed.0, &copy, now())
}
fn key_for(copy: &Option<CopyKeys>, to: Uid) -> Vec<u8> {
    let keys = &copy.as_ref().unwrap().keys;
    let one = keys.iter().find(|one| one.to == to).unwrap();
    one.sealed.0.clone()
}
fn restore(
    core: &mut Core,
    byte: u8,
    (sealed, version, copy): (&SealedPasskey, u32, &[u8]),
    list: &[Raw],
    front: Option<&[u8]>,
) -> Result<Restored, Error> {
    let (held, _) = core.recovery_hold(&with_passkey(byte), now()).unwrap();
    let given = Given {
        proof: None,
        entries: list.to_vec(),
        passkey: &sealed.sealed.0,
        copies: vec![(version, copy)],
        fronts: front.into_iter().collect(),
    };
    core.recovery_restore(&held, given, None, now())
}
fn state(core: &Core) -> RecoveryState {
    core.recovery_state(now()).unwrap().state
}

/// A device that came by its code gets the key of the copy with the approval, and both write.
fn both_write_to_the_copy(old: &mut Core, new: &mut Core, copy: &Option<CopyKeys>) {
    let copy_of = |core: &Core| core.recovery_state(now()).unwrap().copy;
    assert!(copy_of(new).is_none());
    let sealed = key_for(copy, Uid(new.name().device));
    new.recovery_open(&sealed, now()).unwrap();
    assert_eq!(copy_of(new).unwrap().version, 1);
    old.recovery_seen(None).unwrap();
    let piece = old.recovery_piece(1, 1, "[]", now()).unwrap();
    let front = old.recovery_front("one", now()).unwrap();
    old.recovery_taken(1).unwrap();
    assert_eq!(new.recovery_read(1, &piece.bytes.0).unwrap().1, "[]");
    let seen = new.recovery_seen(Some(&front.bytes.0)).unwrap().unwrap();
    assert_eq!(seen.data, "one");
    let piece = new.recovery_piece(1, 2, r#"[{"a":"x"}]"#, now()).unwrap();
    let front = new.recovery_front("two", now()).unwrap();
    assert_eq!(
        old.recovery_read(1, &piece.bytes.0).unwrap().1,
        r#"[{"a":"x"}]"#
    );
    let seen = old.recovery_seen(Some(&front.bytes.0)).unwrap().unwrap();
    assert_eq!((&seen.data[..], seen.pieces[0].revision), ("two", 2));
}

#[test]
fn a_server_cannot_put_a_device_of_its_own_in_the_place_of_the_new_one() {
    let (mut old, entries) = first(ANN);
    let code = device(ANN).link_show(&entries, now()).unwrap();
    let false_one = device(ANN).link_show(&entries, now()).unwrap();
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
        old.link_approve(&code.request.0, None, None, now()).err(),
        Some(Error::LinkMismatch)
    );
    // A code of somebody else's account, scanned by mistake.
    let (_, of_theirs) = first(Uid(id_of([2; 16])));
    let mut theirs = device(Uid(id_of([2; 16])));
    let theirs = theirs.link_show(&of_theirs, now()).unwrap();
    assert_eq!(read(&mut old, &theirs), Err(Error::LinkMismatch));
    let late = old.link_read(&code.text, &code.offer.0, now() + 700);
    assert_eq!(late.unwrap_err(), Error::LinkExpired);
}

/// The server gives the list of the account when a device asks. If it gives one of its own, the phone that
/// reads the code says no, and the words of the device count on no other list.
#[test]
fn a_new_device_signs_for_one_list_alone() {
    let (mut old, entries) = first(ANN);
    let identity = old.own_list(now()).unwrap().identity.0;
    let (mut server, theirs) = first(ANN);
    let mut new = device(ANN);
    assert!(new.link_show(&[], now()).is_err());
    let (_, of_ben) = first(Uid(id_of([2; 16])));
    assert!(new.link_show(&of_ben, now()).is_err());
    assert_eq!(new.state(), DeviceState::New);
    let code = new.link_show(&theirs, now()).unwrap();
    assert_eq!(read(&mut old, &code), Err(Error::LinkMismatch));
    let seen = new_code_with_another_secret(&code);
    read(&mut server, &seen).unwrap();

    // It would stand on both lists now. So it shows no code for the true one, also when the time of the first
    // is over: a device begun anew does, with another name and another key.
    for later in [now(), now() + 3_000] {
        new.begin(later).unwrap();
        let second = new.link_show(&entries, later).map(|_| ());
        assert_eq!(second, Err(Error::LinkMismatch));
    }
    new.link_show(&theirs, now()).unwrap();
    let mut new = device(ANN);
    new.link_show(&entries, now()).unwrap();
    let code = new.link_show(&entries, now()).unwrap();
    read(&mut old, &code).unwrap();
    let approval = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    let all = [entries[0].clone(), Raw(approval.entry.entry.clone())];
    let (entry, _) = claims(&all[1].0).unwrap();
    assert_eq!(entry.expects, Some(identity));
    new.link_finish(&all, &approval.answer, join_of(&approval))
        .unwrap();
}

#[test]
fn a_server_cannot_answer_for_the_old_device() {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
    read(&mut old, &code).unwrap();
    let approval = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    entries.push(Raw(approval.entry.entry.clone()));

    // The server makes an account of its own, gives that list to a device, and takes its offer, code unseen.
    let (mut server, mut theirs) = first(ANN);
    let mut asked = device(ANN);
    let offered = asked.link_show(&theirs, now()).unwrap();
    let seen = new_code_with_another_secret(&offered);
    read(&mut server, &seen).unwrap();
    let forged = server
        .link_approve(&offered.request.0, None, None, now())
        .unwrap();
    theirs.push(Raw(forged.entry.entry.clone()));
    let error = asked.link_finish(&theirs, &forged.answer, join_of(&forged));
    assert_eq!(error.err(), Some(Error::LinkMismatch));
    assert_eq!(asked.state(), DeviceState::Linking);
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
    // Ten minutes for the old device to answer, and ten more to fetch it.
    late.now += 1_300;
    let error = refused(&entries, &approval.answer, late);
    assert_eq!(error, Error::LinkExpired);
    // The true one still counts after all of that.
    new.link_finish(&entries, &approval.answer, join_of(&approval))
        .unwrap();
}

/// What somebody can make who has the offer, and so its hash and request, and not the secret.
fn new_code_with_another_secret(code: &LinkCode) -> LinkCode {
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
    let (mut old, entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
    read(&mut old, &code).unwrap();
    let refused = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    // The server said no: something else came first.
    old.chat_dropped(&OWN.0, refused.own_change.attempt)
        .unwrap();
    old.link_approve(&code.request.0, None, None, now())
        .unwrap();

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

/// The code as programs of before made it, whose words name no list.
fn that_names_no_list(new: &mut Core, code: LinkCode) -> LinkCode {
    let crypto = Crypto::default();
    let sealer = Sealer {
        key: Zeroizing::new([5; 32]),
        account: ANN.0,
    };
    let mut writes = new.take_writes().into_iter();
    let device = writes.find(|write| write.key == "device").unwrap().value;
    let device: DeviceRecord = sealer
        .open_json(&crypto, "device", &device.unwrap().0)
        .unwrap();
    let mut offer = Offer::read(&crypto, &code.offer.0, now()).unwrap();
    let (keys, name) = (device.keys.pair().unwrap(), offer.name);
    let request = Some(offer.request);
    let words = sign_comer(
        &crypto,
        &keys,
        name.account,
        name.device,
        offer.class,
        request,
        NO_LIST,
        &offer.copy,
    );
    (offer.expects, offer.comer) = (NO_LIST, words.unwrap());
    let offer = offer.bytes();
    // The code ends with the hash of the offer and the secret.
    let mut text = unbase64(code.text.strip_prefix("pc-link1:").unwrap()).unwrap();
    let hash = text.len() - 32 - 48;
    text[hash..hash + 48].copy_from_slice(&crypto.hash(&offer).unwrap());
    LinkCode {
        text: format!("pc-link1:{}", base64(&text)),
        offer: Raw(offer),
        ..code
    }
}

/// An old device and a new one that was told everything, and the own list.
fn two_devices() -> (Core, Core, Vec<Raw>) {
    two_devices_by(|_, code| code)
}
fn two_devices_by(shown: fn(&mut Core, LinkCode) -> LinkCode) -> (Core, Core, Vec<Raw>) {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
    let code = shown(&mut new, code);
    read(&mut old, &code).unwrap();
    let approval = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    entries.push(Raw(approval.entry.entry.clone()));
    old.list_accepted(&entries[1].0, now()).unwrap();
    let change = approval.own_change.change.clone();
    let change = envelope(2, EnvelopeKind::Change, None, change);
    old.chat_open(change, now()).unwrap();
    new.link_finish(&entries, &approval.answer, join_of(&approval))
        .unwrap();
    let summary = json!({ "t": "own_summary", "contacts": 0, "chats": 0 });
    let sealed = seal(&mut old, 20, summary).unwrap();
    let text = envelope(3, EnvelopeKind::Text, Some(sealed.message), sealed.envelope);
    new.chat_open(text, now()).unwrap();
    assert_eq!(new.state(), DeviceState::Active);
    (old, new, entries)
}

/// The answer is good as long as the server keeps it: ten minutes to say yes, and ten more to fetch it.
#[test]
fn an_answer_of_the_last_minute_is_still_taken() {
    let (mut old, mut entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
    read(&mut old, &code).unwrap();
    let approval = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    entries.push(Raw(approval.entry.entry.clone()));
    let at = |later| JoinInput {
        now: code.expires_at - 600 + later,
        ..join_of(&approval)
    };
    let refused = new.link_finish(&entries, &approval.answer, at(1_201));
    assert_eq!(refused.unwrap_err(), Error::LinkExpired);
    new.link_finish(&entries, &approval.answer, at(1_200))
        .unwrap();
}

/// The server gives a list back that ends before a device was taken off. The archive knows better.
#[test]
fn a_restore_notices_that_the_list_was_cut_off() {
    let (mut old, new, mut list) = two_devices();
    let setup = create(&mut old, 3).unwrap();
    old.list_accepted(&setup.made.signed.entry, now()).unwrap();
    list.push(Raw(setup.made.signed.entry.clone()));
    let cut = list.clone();
    let passkey = &setup.passkey;
    let early_key = key_for(&setup.made.copy, passkey.device);
    let early = old.recovery_front("early", now()).unwrap().bytes.0;
    old.recovery_taken(1).unwrap();
    let gone = old.list_remove(new.name().device, None, now()).unwrap();
    old.list_accepted(&gone.signed.entry, now()).unwrap();
    list.push(Raw(gone.signed.entry.clone()));
    let late_key = key_for(&gone.copy, passkey.device);
    let late = old.recovery_front("late", now()).unwrap().bytes.0;

    // With the newest key nothing is signed over the entry that is missing.
    let mut back = device(ANN);
    let newest = (passkey, 2, &late_key[..]);
    let refused = restore(&mut back, 3, newest, &cut, Some(&late));
    assert_eq!(refused.err(), Some(Error::ListOlder));
    assert_eq!(back.state(), DeviceState::New);
    // With the key of before nobody goes on. Whether there is a later one only the server can say: a device
    // that leaves by itself makes none. So whoever comes makes the next one, and reads what there is.
    let before = (passkey, 1, &early_key[..]);
    let mut other = device(ANN);
    let made = restore(&mut other, 3, before, &list, Some(&early)).unwrap();
    assert_eq!(made.front.unwrap().data, "early");
    let keys = made.copy.unwrap();
    assert_eq!((keys.version, keys.from), (2, 1));
    let done = restore(&mut back, 3, newest, &list, Some(&late)).unwrap();
    assert_eq!(done.front.unwrap().data, "late");

    // When the server keeps all of it back, the entry under its number is another one.
    let mut back = device(ANN);
    let done = restore(&mut back, 3, before, &cut, Some(&early)).unwrap();
    assert_eq!(back.own_list(now()).unwrap().number, 4);
    back.list_accepted(&done.entry, now()).unwrap();
    let own = Uid(back.name().device);
    assert!(gone.copy.unwrap().keys.iter().all(|one| one.to != own));
    let seen = back.recovery_seen(Some(&late));
    assert_eq!(seen.err(), Some(Error::CopyKeyUnavailable));
}

/// A full list: the person says who goes, and one entry does both.
#[test]
fn a_device_comes_by_its_code_in_the_place_of_another() {
    let (mut old, mut entries) = first(ANN);
    let code_of = |new: &mut Core, entries: &[Raw]| new.link_show(entries, now()).unwrap();
    old.recovery_begin(now()).unwrap();
    let mut others = Vec::new();
    for place in 2..6 {
        let mut new = device(ANN);
        let code = code_of(&mut new, &entries);
        read(&mut old, &code).unwrap();
        // There is room: nobody has to go for it.
        let gone = Some(old.name().device);
        let early = old.link_approve(&code.request.0, gone, None, now());
        assert_eq!(early.err(), Some(Error::ListInvalid));
        let approval = old
            .link_approve(&code.request.0, None, None, now())
            .unwrap();
        entries.push(Raw(approval.entry.entry.clone()));
        old.list_accepted(&approval.entry.entry, now()).unwrap();
        let change = approval.own_change.change;
        old.chat_open(envelope(place, EnvelopeKind::Change, None, change), now())
            .unwrap();
        others.push(new.name().device);
    }
    let mut new = device(ANN);
    let code = code_of(&mut new, &entries);
    read(&mut old, &code).unwrap();
    let full = old.link_approve(&code.request.0, None, None, now());
    assert_eq!(full.err(), Some(Error::TooManyDevices));
    // Neither itself nor somebody who is not there.
    for gone in [old.name().device, new.name().device] {
        let refused = old.link_approve(&code.request.0, Some(gone), None, now());
        assert_eq!(refused.err(), Some(Error::ListInvalid));
    }
    let gone = others[1];
    let approval = old
        .link_approve(&code.request.0, Some(gone), None, now())
        .unwrap();
    let view = &approval.entry.view;
    assert_eq!((view.action, view.gone), (Action::Swap, Some(Uid(gone))));
    assert_eq!(view.device.0, new.name().device);
    // Another one in its place is another entry under the same number.
    old.chat_dropped(&OWN.0, approval.own_change.attempt)
        .unwrap();
    let other = old.link_approve(&code.request.0, Some(others[2]), None, now());
    assert_eq!(other.err(), Some(Error::EntryPending));
    let approval = old
        .link_approve(&code.request.0, Some(gone), None, now())
        .unwrap();

    // The one that goes has no key of the copy any more, and no place in the own group.
    let copy = approval.copy.as_ref().unwrap();
    assert_eq!((copy.version, copy.from, copy.keys.len()), (2, 1, 5));
    assert!(copy.keys.iter().all(|one| one.to.0 != gone));
    entries.push(Raw(approval.entry.entry.clone()));
    let list = old.list_accepted(&approval.entry.entry, now()).unwrap();
    assert_eq!(list.devices.len(), 5);
    assert!(list.devices.iter().all(|d| d.device.0 != gone));
    let change = approval.own_change.change.clone();
    old.chat_open(envelope(6, EnvelopeKind::Change, None, change), now())
        .unwrap();
    let needed = old.chat_status(&OWN.0, None, now()).unwrap().needed;
    assert!(needed.is_none(), "{needed:?}");
    let join = JoinInput {
        place: 6,
        ..join_of(&approval)
    };
    new.link_finish(&entries, &approval.answer, join).unwrap();
    assert_eq!(new.state(), DeviceState::Waiting);
}

fn with_passkey(output: u8) -> PasskeySecret {
    PasskeySecret::Prf {
        credential: "Yw".into(),
        output: Raw(vec![output; 32]),
    }
}
/// The device after a restart, from what was stored before anything was sent.
fn restarted(core: &mut Core, kept: &mut BTreeMap<String, Raw>) -> Core {
    for write in core.take_writes() {
        match write.value {
            Some(value) => kept.insert(write.key, value),
            None => kept.remove(&write.key),
        };
    }
    let all = kept.iter().map(|(key, value)| Record {
        key: key.clone(),
        value: value.clone(),
    });
    let records = all.filter(|r| !r.key.starts_with("chat/")).collect();
    let mut core = Core::open(ANN.0, Class::Ios, Zeroizing::new([5; 32]), records, None).unwrap();
    core.begin(now()).unwrap();
    core
}
fn learnt(core: &mut Core, entries: &[Raw]) -> ContactView {
    let input = LearnInput {
        account: ANN,
        entries: entries.to_vec(),
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap().contact
}

/// Closed between signing and sending, or before the answer: the stored bytes go out again, and no call
/// puts a second signature under the number.
#[test]
fn a_device_signs_one_entry_for_each_number() {
    let (mut old, new, mut list) = two_devices();
    let mut kept = BTreeMap::new();
    let first = create(&mut old, 1).unwrap();
    for _ in 0..2 {
        let second = create(&mut old, 1);
        assert_eq!(second.err(), Some(Error::EntryPending));
        let second = old.list_remove(new.name().device, None, now());
        assert_eq!(second.err(), Some(Error::EntryPending));
        assert_eq!(old.list_replace(now()).err(), Some(Error::EntryPending));
        old = restarted(&mut old, &mut kept);
    }
    // The own keys are still the ones on the list: a refused call has changed nothing.
    old.list_accepted(&first.made.signed.entry, now()).unwrap();
    assert_eq!(old.state(), DeviceState::Active);
    list.push(Raw(first.made.signed.entry.clone()));
    // The list has come as far, so the next number is free.
    let gone = old
        .list_remove(new.name().device, None, now())
        .unwrap()
        .signed
        .entry;

    let refused = without(&mut old, 1, &first).err();
    assert_eq!(refused, Some(Error::EntryPending));
    old = restarted(&mut old, &mut kept);
    // The server took it, and its answer was lost: it stands on the list that is learned.
    list.push(Raw(gone));
    assert_eq!(learnt(&mut old, &list).list.unwrap().number, 4);
    without(&mut old, 1, &first).unwrap();
}

#[test]
fn an_entry_that_was_refused_is_given_up_by_name_and_remembered() {
    let (mut old, _, list) = two_devices();
    let mut kept = BTreeMap::new();
    let first = create(&mut old, 1).unwrap();
    // Any other bytes give up nothing.
    for other in [&list[1].0, &first.passkey.sealed.0] {
        assert!(old.list_release(other).is_err());
    }
    assert_eq!(create(&mut old, 1).err(), Some(Error::EntryPending));
    old = restarted(&mut old, &mut kept);
    old.list_release(&first.made.signed.entry).unwrap();
    old = restarted(&mut old, &mut kept);
    old.list_release(&first.made.signed.entry).unwrap();
    let second = create(&mut old, 1).unwrap();
    assert_ne!(first.made.signed.entry, second.made.signed.entry);
    old.list_accepted(&second.made.signed.entry, now()).unwrap();
    assert_eq!(old.contact(&ANN.0, now()).state, ContactState::Known);

    // The server had kept the one it refused, and shows it now. The device knows both for its own.
    let mut two = list.clone();
    two.push(Raw(first.made.signed.entry));
    let seen = learnt(&mut old, &two);
    assert_eq!(
        (seen.state, seen.is_own_second),
        (ContactState::Fraud, true)
    );
    old = restarted(&mut old, &mut kept);
    assert!(old.contact(&ANN.0, now()).is_own_second);
    assert_eq!(
        without(&mut old, 1, &second).err(),
        None,
        "taking something off stays possible"
    );
    // A new identity begins without it.
    let reset = old.list_reset(now()).unwrap().entry;
    old.list_accepted(&reset, now()).unwrap();
    let seen = old.contact(&ANN.0, now());
    assert_eq!(
        (seen.state, seen.is_own_second),
        (ContactState::Known, false)
    );
}

#[test]
fn an_entry_of_another_device_under_the_number_frees_the_next_one() {
    let (mut old, mut new, mut list) = two_devices();
    let mine = create(&mut old, 1).unwrap();
    let theirs = new.list_replace(now()).unwrap().signed;
    let (new, theirs) = (theirs.view.device.0, theirs.entry);
    list.push(Raw(theirs));
    let seen = learnt(&mut old, &list);
    assert_eq!(
        (seen.state, seen.list.unwrap().number),
        (ContactState::Known, 3)
    );
    // Its own one can no longer be taken. What comes next has another number.
    assert!(old.list_accepted(&mine.made.signed.entry, now()).is_err());
    let next = old.list_remove(new, None, now()).unwrap();
    assert_eq!(next.signed.view.number, 4);
}

/// Another change of the own group was faster: the same entry goes out with a new change.
#[test]
fn an_approval_made_again_has_the_same_entry() {
    let (mut old, mut entries) = first(ANN);
    let (mut new, mut third) = (device(ANN), device(ANN));
    let (code, other) = (
        new.link_show(&entries, now()).unwrap(),
        third.link_show(&entries, now()).unwrap(),
    );
    read(&mut old, &code).unwrap();
    read(&mut old, &other).unwrap();
    let one = old
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    old.chat_dropped(&OWN.0, one.own_change.attempt).unwrap();
    let refused = old.link_approve(&other.request.0, None, None, now());
    assert_eq!(refused.err(), Some(Error::EntryPending));
    let again = old
        .link_approve(&code.request.0, None, None, now() + 5)
        .unwrap();
    assert_eq!(one.entry.entry, again.entry.entry);
    assert_ne!(one.own_change.change.0, again.own_change.change.0);
    entries.push(Raw(again.entry.entry.clone()));
    old.list_accepted(&entries[1].0, now()).unwrap();
    new.link_finish(&entries, &again.answer, join_of(&again))
        .unwrap();
}

#[test]
fn a_restore_made_again_signs_nothing_new() {
    let (mut old, _, mut list) = two_devices();
    let setup = create(&mut old, 3).unwrap();
    old.list_accepted(&setup.made.signed.entry, now()).unwrap();
    list.push(Raw(setup.made.signed.entry.clone()));
    let mut kept = BTreeMap::new();
    let mut back = device(ANN);
    let copy = key_for(&setup.made.copy, setup.passkey.device);
    let by = (&setup.passkey, 1, &copy[..]);
    let one = restore(&mut back, 3, by, &list, None).unwrap().entry;
    back = restarted(&mut back, &mut kept);
    let same = restore(&mut back, 3, by, &list, None).unwrap().entry;
    assert_eq!(same, one);
    back.list_release(&one).unwrap();
    let later = now() + 120;
    let (held, _) = back.recovery_hold(&with_passkey(3), later).unwrap();
    let given = Given {
        proof: None,
        entries: list.clone(),
        passkey: &setup.passkey.sealed.0,
        copies: vec![(1, &copy)],
        fronts: Vec::new(),
    };
    let two = back.recovery_restore(&held, given, None, later).unwrap();
    assert_ne!(one, two.entry);
}

/// Connecting a device ends in an entry on one of the two versions alone, whenever they are found.
#[test]
fn no_device_is_approved_on_a_list_in_two_versions() {
    let (mut old, mut entries) = first(ANN);
    let mut kept = BTreeMap::new();
    let mut thief = restarted(&mut old, &mut kept);
    let mine = create(&mut old, 1).unwrap().made.signed.entry;
    old.list_accepted(&mine, now()).unwrap();
    let theirs = create(&mut thief, 2).unwrap().made.signed.entry;
    let mut new = device(ANN);
    let code = new.link_show(&entries, now()).unwrap();
    // The code was read before the server showed the second version.
    read(&mut old, &code).unwrap();
    entries.push(Raw(theirs));
    let seen = learnt(&mut old, &entries);
    assert_eq!(
        (seen.state, seen.is_own_second),
        (ContactState::Fraud, false)
    );
    let approved = old.link_approve(&code.request.0, None, None, now());
    assert_eq!(approved.err(), Some(Error::OwnListFraud));
}

/// The word by which a device came onto a list, out of the entry that brought it.
fn word_of(entry: &[u8]) -> Vec<u8> {
    let mut r = Reader::plain(entry);
    let (_content, _signer) = (r.vec().unwrap(), r.vec().unwrap());
    r.vec().unwrap().to_vec()
}
/// What a server can make of that word: a list of its own that has this very device on it.
fn list_around(entry: &[u8]) -> Vec<Raw> {
    let crypto = Crypto::default();
    let (keys, server) = (crypto.new_keys().unwrap(), id_of([0xbd; 16]));
    let (came, _) = claims(entry).unwrap();
    let mut first = came.clone();
    (first.identity, first.previous, first.number) = (None, None, 1);
    (first.action, first.device, first.class) = (Action::First, server, Class::Web);
    (first.key, first.by, first.request) = (keys.public().to_vec(), server, None);
    (first.expects, first.copy, first.signer_copy) = (None, None, None);
    let first = first.sign(&crypto, &keys, None).unwrap();
    let hash = hash_of(&crypto, &first).unwrap();
    let mut second = came;
    (second.identity, second.previous, second.number) = (Some(hash), Some(hash), 2);
    (second.action, second.by, second.gone) = (Action::Add, server, None);
    // The server's device names its own key as every first one does, where the entry has a place for it.
    second.signer_copy = second.copy.clone();
    let second = second
        .put(&crypto, &keys, Some(&word_of(entry)), None)
        .unwrap();
    vec![Raw(first), Raw(second)]
}
fn told(core: &mut Core, entries: &[Raw]) -> Result<DeviceState, Error> {
    let input = LearnInput {
        account: ANN,
        entries: entries.to_vec(),
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).map(|_| core.state())
}
fn again(core: &mut Core, store: &mut BTreeMap<String, Raw>) {
    for write in core.take_writes() {
        match write.value {
            Some(value) => drop(store.insert(write.key, value)),
            None => drop(store.remove(&write.key)),
        }
    }
    let of = store.iter().filter(|(key, _)| !key.starts_with("chat/"));
    let records = of.map(|(key, value)| Record {
        key: key.clone(),
        value: value.clone(),
    });
    let key = Zeroizing::new([5; 32]);
    *core = Core::open(ANN.0, Class::Ios, key, records.collect(), None).unwrap();
}

/// The word of a device that names its list makes no other one. Nothing happens to the device.
fn is_no_list(core: &mut Core, entries: &[Raw]) {
    let before = core.state();
    assert_eq!(told(core, entries), Err(Error::ListInvalid));
    assert_eq!(core.state(), before);
}

/// A device that came by a code of an older program did not name its list. A list in which the server has used
/// that word once more is a foreign one: nothing is signed there, and nothing is lost by it.
#[test]
fn a_device_stays_with_the_list_it_came_onto() {
    let nothing = |core: &mut Core| {
        let own = core.name().device;
        assert_eq!(core.state(), DeviceState::Replaced);
        let signed = [
            core.list_replace(now()).err(),
            core.list_remove(id_of([0xbd; 16]), None, now()).err(),
            core.list_remove(own, None, now()).err(),
            create(core, 3).err(),
        ];
        assert_eq!(signed, [Some(Error::DeviceNotActive); 4]);
    };

    // By a code.
    let mut store = BTreeMap::new();
    let (_, mut new, list) = two_devices();
    is_no_list(&mut new, &list_around(&list[1].0));
    let (mut old, mut new, mut list) = two_devices_by(that_names_no_list);
    let false_one = list_around(&list[1].0);
    for _ in 0..3 {
        told(&mut new, &false_one).unwrap();
        nothing(&mut new);
        assert_eq!(told(&mut new, &list), Ok(DeviceState::Active));
    }
    // Nor is there a second entry under a number that was signed before.
    let own = new.name().device;
    let signed = new.list_remove(own, None, now()).unwrap().signed.entry;
    told(&mut new, &false_one).unwrap();
    again(&mut new, &mut store);
    nothing(&mut new);
    assert_eq!(told(&mut new, &list), Ok(DeviceState::Active));
    let second = create(&mut new, 3);
    assert_eq!(second.err(), Some(Error::EntryPending));
    new.list_release(&signed).unwrap();

    // With new keys, which come onto the same list by a word of their own. That names the list.
    let entry = new.list_replace(now()).unwrap().signed.entry;
    let with_new_keys = list_around(&entry);
    is_no_list(&mut new, &with_new_keys);
    assert!(new.list_accepted(&with_new_keys[1].0, now()).is_err());
    // Shown the other one before the server's answer.
    told(&mut new, &false_one).unwrap();
    assert!(new.list_accepted(&entry, now()).is_err());
    nothing(&mut new);
    assert_eq!(told(&mut new, &list), Ok(DeviceState::Active));
    new.list_accepted(&entry, now()).unwrap();
    list.push(Raw(entry));
    assert_eq!(new.state(), DeviceState::Waiting);
    is_no_list(&mut new, &with_new_keys);
    told(&mut new, &false_one).unwrap();
    again(&mut new, &mut store);
    nothing(&mut new);
    assert_eq!(told(&mut new, &list), Ok(DeviceState::Waiting));

    // By the recovery key.
    old.list_accepted(&list[2].0, now()).unwrap();
    let setup = create(&mut old, 3).unwrap();
    list.push(Raw(setup.made.signed.entry.clone()));
    let mut back = device(ANN);
    let copy = key_for(&setup.made.copy, setup.passkey.device);
    let by = (&setup.passkey, 1, &copy[..]);
    let entry = restore(&mut back, 3, by, &list, None).unwrap().entry;
    list.push(Raw(entry.clone()));
    let mut store = BTreeMap::new();
    for _ in 0..2 {
        is_no_list(&mut back, &list_around(&entry));
        told(&mut back, &false_one).unwrap();
        again(&mut back, &mut store);
        nothing(&mut back);
        assert_eq!(told(&mut back, &list), Ok(DeviceState::Waiting));
    }
}

/// A recovery key belongs to the list this device came onto. What another list says of it counts nothing.
#[test]
fn a_false_list_costs_no_recovery_key() {
    let (mut old, _, mut list) = two_devices_by(that_names_no_list);
    let mut store = BTreeMap::new();
    let false_one = list_around(&list[1].0);
    let away_and_back = |core: &mut Core, store: &mut BTreeMap<String, Raw>, list: &[Raw]| {
        told(core, &false_one).unwrap();
        again(core, store);
        assert_eq!(core.state(), DeviceState::Replaced);
        assert_ne!(state(core), RecoveryState::Ready);
        let back = told(core, list);
        again(core, store);
        back.unwrap()
    };

    // Signed and not taken yet.
    let setup = create(&mut old, 1).unwrap();
    away_and_back(&mut old, &mut store, &list);
    let second = create(&mut old, 1);
    assert_eq!(second.err(), Some(Error::EntryPending));
    old.list_accepted(&setup.made.signed.entry, now()).unwrap();
    list.push(Raw(setup.made.signed.entry.clone()));
    // Taken, and nobody has opened it yet.
    away_and_back(&mut old, &mut store, &list);
    assert_eq!(state(&old), RecoveryState::Unfinished);
    let opens = check(&mut old, 1, &setup);
    assert_eq!(opens, Ok(true));
    // Whole, but for the front.
    away_and_back(&mut old, &mut store, &list);
    assert_eq!(state(&old), RecoveryState::Stale);
    let piece = old.recovery_piece(1, 1, "[]", now()).unwrap().bytes.0;
    assert_eq!(check(&mut old, 1, &setup), Ok(true));

    // In the middle of a restore.
    let mut back = device(ANN);
    let copy = key_for(&setup.made.copy, setup.passkey.device);
    let by = (&setup.passkey, 1, &copy[..]);
    let entry = restore(&mut back, 1, by, &list, None).unwrap().entry;
    list.push(Raw(entry.clone()));
    let mut store = BTreeMap::new();
    is_no_list(&mut back, &list_around(&entry));
    told(&mut back, &false_one).unwrap();
    assert_eq!(back.recovery_read(1, &piece), Err(Error::DeviceNotActive));
    assert_eq!(
        away_and_back(&mut back, &mut store, &list),
        DeviceState::Waiting
    );
    assert_eq!(back.recovery_read(1, &piece).unwrap().1, "[]");
    back.list_accepted(&entry, now()).unwrap();
    assert_eq!(back.state(), DeviceState::Active);
    assert_eq!(state(&back), RecoveryState::Stale);

    // Taken off the true list while the false one is shown: that counts.
    told(&mut old, &list).unwrap();
    told(&mut old, &false_one).unwrap();
    let away = without(&mut back, 1, &setup);
    let away = away.unwrap().signed.entry;
    list.push(Raw(away));
    assert_eq!(told(&mut old, &list), Ok(DeviceState::Active));
    assert_eq!(state(&old), RecoveryState::Off);

    // A new beginning on the false list ends the key with the rest.
    told(&mut back, &false_one).unwrap();
    let reset = back.list_reset(now()).unwrap().entry;
    back.list_accepted(&reset, now()).unwrap();
    again(&mut back, &mut store);
    assert_eq!(state(&back), RecoveryState::OnlyThisDevice);
    assert!(back.recovery_state(now()).unwrap().copy.is_none());
}

/// The server keeps the sealed key back from the device that made it, and gives it to another one. Whoever
/// has signed for the list with that key has opened it.
#[test]
fn a_recovery_key_that_has_brought_a_device_back_is_whole() {
    let (mut old, _, mut list) = two_devices();
    let setup = create(&mut old, 1).unwrap();
    old.list_accepted(&setup.made.signed.entry, now()).unwrap();
    list.push(Raw(setup.made.signed.entry.clone()));
    let mut back = device(ANN);
    let copy = key_for(&setup.made.copy, setup.passkey.device);
    let by = (&setup.passkey, 1, &copy[..]);
    let back = restore(&mut back, 1, by, &list, None).unwrap();
    list.push(Raw(back.entry));
    told(&mut old, &list[..3]).unwrap();
    assert_eq!(state(&old), RecoveryState::Unfinished);
    told(&mut old, &list).unwrap();
    assert_eq!(state(&old), RecoveryState::Stale);
    let mut store = BTreeMap::new();
    again(&mut old, &mut store);
    assert_eq!(state(&old), RecoveryState::Stale);
}

#[test]
fn a_phone_with_a_wrong_clock_hears_that_it_is_the_clock() {
    let day = 86_400;
    let (mut old, entries) = first(ANN);
    let mut new = device(ANN);
    let code = new.link_show(&entries, now() + 3 * day).unwrap();
    assert_eq!(read(&mut old, &code), Err(Error::ClockWrong));
    let code = new.link_show(&entries, now() + day).unwrap();
    read(&mut old, &code).unwrap();
}
