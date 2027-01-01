//! Chats of two people from the first key on, with a server that keeps bytes and an order. Everything
//! goes through the calls an app makes.

mod pair;

use pair::*;
use protected_core::binding::Kind;
use protected_core::chats::*;
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::limits::DAY;
use protected_core::wire::id_of;
use serde_json::json;

#[test]
fn two_people_write_the_second_after_accepting() {
    let (mut ann, mut ben, mut queue) = pair();
    assert_eq!(
        (ann.state(), ben.state()),
        (ChatState::Active, ChatState::Request)
    );
    let hello = ann.seal(1, "hello").unwrap();
    queue.text(&hello);
    assert_eq!(bodies(&ben.read(&queue)), ["hello"]);
    assert_eq!(ben.seal(2, "too early").err(), Some(Error::Held));
    ben.core
        .chat_accept(
            &CHAT.0,
            ben.core
                .chat_status(&CHAT.0, None, now())
                .unwrap()
                .brief
                .request,
            now(),
        )
        .unwrap();
    queue.text(&ben.seal(2, "hello back").unwrap());
    // Ann reads her own text at its place, too.
    assert_eq!(bodies(&ann.read(&queue)), ["hello", "hello back"]);
    assert_eq!(bodies(&ben.read(&queue)), ["hello back"]);
    println!("a short text is {} bytes", hello.envelope.0.len());
}

#[test]
fn the_longest_text_fits_and_one_sign_more_does_not() {
    let (mut ann, mut ben, mut queue) = pair();
    let longest = "🏛".repeat(2_000);
    let sealed = ann.seal(1, &longest).unwrap();
    println!("the longest text is {} bytes", sealed.envelope.0.len());
    assert!(sealed.envelope.0.len() <= protected_core::limits::max::TEXT);
    queue.text(&sealed);
    assert_eq!(bodies(&ben.read(&queue)), [longest]);
    let longer = "🏛".repeat(2_001);
    assert_eq!(ann.seal(2, &longer).err(), Some(Error::Malformed));
}

#[test]
fn the_first_text_waits_without_a_package_and_goes_with_the_start_otherwise() {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    assert_eq!(start(&mut ann, Vec::new()).err(), Some(Error::Held));
    let package = ben.package();
    start(&mut ann, vec![package]).unwrap();
    assert_eq!(ann.state(), ChatState::Starting);
    ann.seal(1, "first").unwrap();
}

#[test]
fn a_package_of_another_device_than_the_one_asked_for_is_refused() {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    let mut package = ben.package();
    package.device = Uid(id_of([9; 16]));
    assert_eq!(
        start(&mut ann, vec![package]).err(),
        Some(Error::ChangeRefused)
    );
    // One the server made up under Ben's name, with a key that is not on his list.
    let mut false_ben = Phone::new(BEN);
    let made_up = false_ben.package();
    assert_eq!(
        start(&mut ann, vec![made_up]).err(),
        Some(Error::ChangeRefused)
    );
}

#[test]
fn goes_on_after_a_restart_from_what_was_stored() {
    let (mut ann, mut ben, mut queue) = accepted();
    queue.text(&ann.seal(1, "one").unwrap());
    ben.read(&queue);
    (ann, ben) = (ann.again(), ben.again());
    queue.text(&ann.seal(2, "two").unwrap());
    queue.text(&ben.seal(3, "three").unwrap());
    assert_eq!(bodies(&ann.read(&queue)), ["one", "two", "three"]);
    let read = ben.read(&queue);
    assert_eq!(bodies(&read), ["two", "three"]);
    assert_eq!(missing(&read[0]), 0);
    // What was read once opens for nobody again, not even with the records of before.
    let mut stored = ben.again();
    let mut old = queue.at(3);
    old.place = 5;
    let (item, _) = stored.core.chat_open(old, now()).unwrap();
    assert!(matches!(item, Item::Unreadable { .. }));
}

#[test]
fn a_refused_text_is_not_missing_and_a_lost_one_is() {
    let (mut ann, mut ben, mut queue) = accepted();
    queue.text(&ann.seal(1, "one").unwrap());
    // Refused, and sealed again under the same id.
    let refused = ann.seal(2, "two").unwrap();
    queue.text(&ann.seal(2, "two").unwrap());
    // Refused and given up.
    ann.seal(3, "never").unwrap();
    ann.core.chat_unsent(&CHAT.0, Uid(id_of([3; 16]))).unwrap();
    ann.core.chat_unsent(&CHAT.0, Uid(id_of([3; 16]))).unwrap();
    ann.keep();
    ann = ann.again();
    queue.text(&ann.seal(4, "four").unwrap());
    let read = ben.read(&queue);
    assert_eq!(bodies(&read), ["one", "two", "four"]);
    assert!(read.iter().all(|item| missing(item) == 0));
    // The server said no and delivers it all the same: its id was seen.
    queue.text(&refused);
    assert_eq!(bodies(&ben.read(&queue)), ["unreadable: repeated"]);
    // One that the server took and keeps back is missed by the next.
    ann.seal(5, "kept back").unwrap();
    queue.text(&ann.seal(6, "six").unwrap());
    let read = ben.read(&queue);
    assert_eq!(
        (bodies(&read), missing(&read[0])),
        (vec!["six".to_owned()], 1)
    );
}

#[test]
fn a_refused_text_that_arrives_after_all_is_shown_once() {
    let (mut ann, mut ben, mut queue) = accepted();
    let refused = ann.seal(1, "refused").unwrap();
    ann.core.chat_unsent(&CHAT.0, refused.message).unwrap();
    queue.text(&refused);
    queue.text(&ann.seal(2, "next").unwrap());
    queue.text(&refused);
    let read = ben.read(&queue);
    assert_eq!(bodies(&read), ["refused", "next", "unreadable: repeated"]);
    assert_eq!(missing(&read[1]), 0);
    assert_eq!(
        bodies(&ann.read(&queue)),
        ["refused", "next", "unreadable: repeated"]
    );
}

#[test]
fn the_first_change_of_an_epoch_counts_and_the_other_is_dropped() {
    let (mut ann, mut ben, mut queue) = accepted();
    let (first, second) = (ann.renew(), ben.renew());
    assert!(first.is_renewal && first.invitation.is_none());
    assert_eq!(
        ann.seal(1, "one is on its way").err(),
        Some(Error::ChangePending)
    );
    queue.change(&first);
    ben.core.chat_dropped(&CHAT.0, second.attempt).unwrap();
    assert_eq!(bodies(&ann.read(&queue)), ["change, own true"]);
    assert_eq!(bodies(&ben.read(&queue)), ["change, own false"]);
    queue.text(&ben.seal(2, "after it").unwrap());
    assert_eq!(bodies(&ann.read(&queue)), ["after it"]);
    ben.read(&queue);
    // The server lets the second one in as well: it is of an epoch that is over.
    queue.change(&second);
    assert_eq!(bodies(&ann.read(&queue)), ["unreadable: wrong_epoch"]);
    assert_eq!(ann.state(), ChatState::Broken);
    println!(
        "a renewal between two devices is {} bytes",
        first.change.0.len()
    );
}

#[test]
fn the_same_words_have_the_same_hash_and_others_another() {
    let (mut ann, mut ben, mut queue) = accepted();
    let hash = |item: &Item| match item {
        Item::Text { content_hash, .. } => *content_hash,
        _ => panic!("no text"),
    };
    for (message, body) in [(1, "same"), (1, "same"), (1, "other")] {
        queue.text(&ann.seal(message, body).unwrap());
    }
    let read = ben.read(&queue);
    assert_eq!(bodies(&read), ["same", "same", "other"]);
    assert_eq!(hash(&read[0]), hash(&read[1]));
    assert_ne!(hash(&read[0]), hash(&read[2]));
    assert_eq!(hash(&ann.read(&queue)[0]), hash(&read[0]));
}

/// The server refuses a text of an epoch that is over. What answers it must find it all the same.
#[test]
fn a_text_sealed_again_keeps_its_mark() {
    let (mut ann, mut ben, mut queue) = accepted();
    let mark_of = |item: &Item| match item {
        Item::Text { mark, .. } => **mark.as_ref().unwrap(),
        _ => panic!("no text"),
    };
    let late = ann.seal(1, "when?").unwrap();
    queue.change(&ben.renew());
    ann.read(&queue);
    let again = ann.seal(1, "when?").unwrap();
    assert_eq!(again.mark, late.mark);
    assert_ne!(again.envelope.0, late.envelope.0);
    // The same words once more are another text, and so are those of the other person.
    let twice = ann.seal(2, "when?").unwrap();
    let bens = {
        ben.read(&queue);
        ben.seal(1, "when?").unwrap()
    };
    queue.text(&again);
    queue.text(&twice);
    queue.text(&bens);
    let all = [again.mark, twice.mark, bens.mark];
    assert!(all[0] != all[1] && all[0] != all[2] && all[1] != all[2]);
    for one in [&mut ann, &mut ben] {
        let read = one.read(&queue);
        let texts = read.iter().filter(|item| matches!(item, Item::Text { .. }));
        assert_eq!(texts.map(mark_of).collect::<Vec<_>>(), all);
    }
}

#[test]
fn a_text_from_before_a_change_opens_for_nobody_after_it() {
    let (mut ann, mut ben, mut queue) = accepted();
    let late = ann.seal(1, "late").unwrap();
    queue.change(&ben.renew());
    queue.text(&late);
    assert_eq!(
        bodies(&ben.read(&queue)),
        ["change, own true", "unreadable: wrong_epoch"]
    );
}

#[test]
fn a_device_that_was_taken_out_reads_nothing_after_it() {
    let (mut ann, mut ben, mut queue) = accepted();
    // Somebody has a copy of everything Ben's phone holds.
    let mut copy = ben.again();
    let entry = ben.core.list_replace(now()).unwrap().signed.entry;
    ben.core.list_accepted(&entry, now()).unwrap();
    ben.entries.push(entry);
    ann.learn(&ben);
    assert_eq!(ann.state(), ChatState::ChangeNeeded);
    assert_eq!(ann.seal(1, "held").err(), Some(Error::Held));
    let needed = ann
        .core
        .chat_status(&CHAT.0, None, now())
        .unwrap()
        .needed
        .unwrap();
    let old = DeviceRef::from(copy.core.name());
    assert_eq!((needed.add.len(), &needed.remove), (1, &vec![old]));
    let package = ben.package();
    let change = ann
        .core
        .chat_change(ChangeInput {
            chat: CHAT,
            add: vec![package.clone()],
            remove: needed.remove,
            roster: vec![],
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        })
        .unwrap();
    queue.change(&change);
    assert_eq!(bodies(&ann.read(&queue)), ["change, own true"]);
    queue.text(&ann.seal(2, "only for the new one").unwrap());

    // The copy learns that it is out. A copy that does not follow the change reads nothing either.
    let mut deaf = copy.again();
    deaf.core.chat_skip(&CHAT.0, 2, false, now()).unwrap();
    let (item, _) = deaf.core.chat_open(queue.at(3), now()).unwrap();
    assert_eq!(bodies(&[item]), ["unreadable: wrong_epoch"]);
    copy.learn(&ben);
    assert_eq!(
        bodies(&copy.read(&queue)),
        ["out", "unreadable: not_a_member"]
    );
    assert!(!copy.store.keys().any(|key| key.contains("/m/")));

    let mut input = join_input(
        &PreparedStart {
            attempt: change.attempt,
            chat: CHAT,
            period: 1,
            epoch: 0,
            place: 2,
            invitation: change.invitation,
            roster: None,
            unusable: vec![],
        },
        package.device,
    );
    input.place = 2;
    ben.core.chat_join(input).unwrap();
    assert_eq!(bodies(&ben.read(&queue)), ["only for the new one"]);
}

#[test]
fn a_change_that_names_a_list_not_known_here_waits_for_it() {
    let (mut ann, mut ben, mut queue) = accepted();
    let old = ben.again();
    let entry = ben.core.list_replace(now()).unwrap().signed.entry;
    ben.core.list_accepted(&entry, now()).unwrap();
    ben.entries.push(entry);
    ann.learn(&ben);
    let remove = vec![DeviceRef::from(old.core.name())];
    let add = vec![ben.package()];
    let input = ChangeInput {
        chat: CHAT,
        add,
        remove,
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    queue.change(&ann.core.chat_change(input).unwrap());
    let mut copy = old.again();
    assert_eq!(
        copy.core.chat_open(queue.at(2), now()).err(),
        Some(Error::ListOlder)
    );
    assert_eq!(copy.core.brief(&CHAT.0, now()).unwrap().place, 1);
    copy.learn(&ben);
    assert_eq!(bodies(&copy.read(&queue)), ["out"]);
}

#[test]
fn no_byte_and_no_name_of_an_envelope_can_be_changed() {
    let (mut ann, mut ben, mut queue) = accepted();
    let sealed = ann.seal(1, "exact").unwrap();
    queue.text(&sealed);
    let len = sealed.envelope.0.len();
    for at in (0..len).step_by(len / 60) {
        let mut copy = ben.again();
        let mut envelope = queue.at(2);
        envelope.bytes.0[at] ^= 1;
        let (item, _) = copy.core.chat_open(envelope, now()).unwrap();
        assert!(matches!(item, Item::Unreadable { .. }), "byte {at}");
    }
    // The right bytes under another message id.
    let mut envelope = queue.at(2);
    envelope.message = Some(Uid(id_of([8; 16])));
    let (item, _) = ben.again().core.chat_open(envelope, now()).unwrap();
    assert_eq!(bodies(&[item]), ["unreadable: text_mismatch"]);
    assert_eq!(bodies(&ben.read(&queue)), ["exact"]);

    queue.change(&ann.renew());
    let mut envelope = queue.at(3);
    envelope.bytes.0[len / 2] ^= 1;
    let (item, brief) = ben.core.chat_open(envelope, now()).unwrap();
    assert!(matches!(item, Item::Unreadable { .. }));
    assert_eq!(brief.state, ChatState::Broken);
}

#[test]
fn an_invitation_holds_only_whole_and_for_the_chat_it_is_for() {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    ben.learn(&ann);
    let package = ben.package();
    let prepared = start(&mut ann, vec![package.clone()]).unwrap();
    let input = || join_input(&prepared, package.device);
    let mut refuses = |change: &dyn Fn(&mut JoinInput)| {
        let mut input = input();
        change(&mut input);
        assert!(ben.core.chat_join(input).is_err());
    };
    refuses(&|i| i.expected.chat = Uid(id_of([7; 16])));
    refuses(&|i| i.expected.kind = Kind::Group);
    refuses(&|i| i.expected.period = 2);
    refuses(&|i| i.expected.people = Some(vec![BEN, Uid(id_of([7; 16]))]));
    refuses(&|i| i.tree.clear());
    for at in (0..prepared.invitation.as_ref().unwrap().tree[0].bytes.0.len()).step_by(211) {
        refuses(&|i| i.tree[0].0[at] ^= 1);
    }
    for at in 0..prepared.invitation.as_ref().unwrap().roster.0.len() {
        refuses(&|i| i.roster.0[at] ^= 1);
    }
    for at in (0..1_000).step_by(37) {
        refuses(&|i| i.welcome.0[at] ^= 1);
        refuses(&|i| i.secrets.0[at] ^= 1);
    }
    // Nothing of that has used the package up.
    ben.core.chat_join(input()).unwrap();
}

#[test]
fn random_bytes_are_refused_everywhere() {
    let (_, mut ben, _) = accepted();
    let mut state = 7_u64;
    let mut noise = |len: usize| -> Vec<u8> {
        let mut next = || {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) as u8
        };
        (0..len).map(|_| next()).collect()
    };
    for len in 0..1_500 {
        // Half of them begin as an MLS message does.
        let mut bytes = noise(len % 400);
        if len % 2 == 0 {
            bytes.splice(0..0, [0, 1, 0, (len % 6) as u8]);
        }
        let place = ben.core.brief(&CHAT.0, now()).unwrap().place + 1;
        let kind = if len % 3 == 0 {
            EnvelopeKind::Change
        } else {
            EnvelopeKind::Text
        };
        let message = Some(Uid(id_of([1; 16])));
        let envelope = Envelope {
            chat: CHAT,
            period: 1,
            place,
            kind,
            message,
            bytes: Raw(bytes.clone()),
        };
        let (item, _) = ben.core.chat_open(envelope, now()).unwrap();
        assert!(matches!(item, Item::Unreadable { .. }));
        let expected = Expected {
            chat: Uid(id_of([4; 16])),
            kind: Kind::Dm,
            period: 1,
            people: None,
        };
        let join = JoinInput {
            welcome: Raw(noise(len % 300)),
            secrets: Raw(noise(len % 200)),
            tree: vec![Raw(noise(len % 500))],
            roster: Raw(noise(len % 90)),
            place: 1,
            expected,
            now: now(),
        };
        assert!(ben.core.chat_join(join).is_err());
        assert!(protected_core::tree::cut_tree(&bytes).is_err() || bytes.len() < 2);
        assert!(protected_core::tree::cut_welcome(&bytes).is_err());
        assert!(protected_core::text::Text::read(&bytes).is_err());
        assert!(protected_core::binding::Binding::read(&bytes).is_err());
        assert!(protected_core::binding::Roster::read(&bytes).is_err());
    }
}

#[test]
fn a_new_identity_takes_the_place_of_the_lost_device() {
    let (mut ann, mut ben, mut queue) = accepted();
    // The last text of the lost phone is on its way when Ann hears of the new identity.
    queue.text(&ben.seal(1, "on the train").unwrap());
    let mut again = Phone::new(BEN);
    ann.learn(&again);
    ann = ann.again();
    assert_eq!(bodies(&ann.read(&queue)), ["on the train"]);

    // Ann writes nothing before the lost phone is out and the new one in.
    let status = ann.core.chat_status(&CHAT.0, None, now()).unwrap();
    let needed = status.needed.unwrap();
    assert_eq!(needed.remove[0].device.0, ben.core.name().device);
    assert_eq!(needed.add[0].device.0, again.core.name().device);
    assert_eq!(ann.seal(2, "are you back").err(), Some(Error::Held));
    let change = ann.core.chat_change(ChangeInput {
        chat: CHAT,
        add: vec![again.package()],
        remove: needed.remove,
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    });
    let change = change.unwrap();
    ann.keep();
    queue.change(&change);
    ann.read(&queue);

    again.learn(&ann);
    let prepared = PreparedStart {
        attempt: change.attempt,
        chat: CHAT,
        period: 1,
        place: 0,
        epoch: 0,
        invitation: change.invitation,
        roster: None,
        unusable: vec![],
    };
    let mut join = join_input(&prepared, Uid(again.core.name().device));
    join.place = 3;
    again.core.chat_join(join).unwrap();
    queue.text(&ann.seal(3, "are you back").unwrap());
    again.keep();
    assert_eq!(bodies(&again.read(&queue)), ["are you back"]);
    // The lost phone hears of it as well, and is out.
    ben.learn(&again);
    assert_eq!(bodies(&ben.read(&queue))[1], "out");
}

/// The new phone has left no package yet, so the lost one goes alone. Neither that change nor one that
/// brings nothing but new keys is held up by the list that has moved.
#[test]
fn a_lost_phone_goes_from_a_chat_of_two_before_the_new_one_can_come() {
    let (mut ann, ben, mut queue) = accepted();
    let again = Phone::new(BEN);
    ann.learn(&again);
    let new = again.core.name().into();
    ann.core
        .chat_absent(&CHAT.0, vec![new], None, now())
        .unwrap();
    ann.keep();
    let change = ann.renew();
    queue.change(&change);
    ann.read(&queue);
    let needed = ann.core.chat_status(&CHAT.0, None, now()).unwrap().needed;
    let needed = needed.unwrap();
    assert_eq!(needed.remove[0].device.0, ben.core.name().device);
    assert!(needed.add.is_empty() && needed.roster.is_empty());
    let change = ann.core.chat_change(ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: needed.remove,
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    });
    let change = change.unwrap();
    ann.keep();
    queue.change(&change);
    ann.read(&queue);
    let status = ann.core.chat_status(&CHAT.0, None, now()).unwrap();
    assert!(status.needed.is_none());
    assert_eq!(status.binding.roster.len(), 2);
}

/// The id a server gave a stored file.
const STORED: Uid = Uid(id_of([0xf1; 16]));

#[test]
fn a_file_goes_with_a_text_and_opens_on_the_other_side() {
    let (mut ann, mut ben, mut queue) = accepted();
    let (stream, _) = ann.core.file_seal(9).unwrap();
    let sealed = ann.core.file_piece(stream, b"a picture").unwrap();
    let handle = ann.core.file_sealed(stream).unwrap();
    let input = |message: u8, files: Vec<Raw>| SealInput {
        chat: CHAT,
        message: Uid(id_of([message; 16])),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: json!({ "t": "text", "body": null, "files": [{
            "kind": "photo", "file": 0, "thumb": null, "name": null, "contentType": "image/webp",
            "bytes": 9, "width": 1, "height": 1, "durationMs": null
        }], "stored": [STORED] })
        .to_string(),
        files,
    };
    queue.text(
        &ann.core
            .chat_seal(input(1, vec![Raw(handle.clone())]))
            .unwrap(),
    );
    ann.keep();
    let Item::Text { files, content, .. } = ben.read(&queue).remove(0) else {
        panic!("no text")
    };
    let content: serde_json::Value = serde_json::from_str(&content).unwrap();
    assert_eq!(content["stored"], json!([STORED]));
    // Another handle, for this device, of the same file.
    assert_ne!(files[0].0, handle);
    let (stream, size) = ben.core.file_open(&files[0].0).unwrap();
    assert_eq!(
        (size, ben.core.file_piece(stream, &sealed).unwrap()),
        (9, b"a picture".to_vec())
    );
    ben.core.file_opened(stream).unwrap();

    // Ben's handle is not Ann's, and content that counts another number of files is refused.
    let refused = |ann: &mut Phone, files| ann.core.chat_seal(input(2, files)).err();
    assert_eq!(refused(&mut ann, files), Some(Error::FileDamaged));
    assert_eq!(refused(&mut ann, Vec::new()), Some(Error::Malformed));
    // Without the ids of the stored files nobody could find them.
    let mut unnamed = input(2, vec![Raw(handle)]);
    unnamed.content = unnamed.content.replace(&json!([STORED]).to_string(), "[]");
    assert_eq!(ann.core.chat_seal(unnamed).err(), Some(Error::Malformed));
}

/// Every file may have a small picture of its own, so ten files are twenty keys.
#[test]
fn ten_files_with_their_small_pictures_and_the_longest_words_arrive() {
    let (mut ann, mut ben, mut queue) = accepted();
    let mut handles = Vec::new();
    for _ in 0..22 {
        let (stream, _) = ann.core.file_seal(9).unwrap();
        ann.core.file_piece(stream, b"a picture").unwrap();
        handles.push(Raw(ann.core.file_sealed(stream).unwrap()));
    }
    let note = |file: usize| {
        json!({
            "kind": "photo", "file": 2 * file, "thumb": 2 * file + 1, "name": "語".repeat(255),
            "contentType": "a".repeat(255), "bytes": 262_144_000, "width": 100_000,
            "height": 100_000, "durationMs": 9_007_199_254_740_991_u64
        })
    };
    let input = |message: u8, count: usize| {
        SealInput {
        chat: CHAT,
        message: Uid(id_of([message; 16])),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: json!({
            "t": "text", "body": "🏛".repeat(2_000), "files": (0..count).map(note).collect::<Vec<_>>(),
            "stored": vec![STORED; 2 * count]
        })
        .to_string(),
        files: handles[..2 * count].to_vec(),
    }
    };
    let sealed = ann.core.chat_seal(input(1, 10)).unwrap();
    ann.keep();
    println!("the largest text is {} bytes", sealed.envelope.0.len());
    queue.text(&sealed);
    for phone in [&mut ben, &mut ann] {
        let item = phone.read(&queue).remove(0);
        let Item::Text { files, .. } = item else {
            panic!("{item:?}")
        };
        assert_eq!(files.len(), 20);
    }
    // One more is refused where it is written, and not first where it is read.
    assert_eq!(
        ann.core.chat_seal(input(2, 11)).err(),
        Some(Error::Malformed)
    );
}

/// The clock of a device stood far ahead when it renewed its keys. With the right time again it does not
/// wait until then.
#[test]
fn a_clock_that_was_wrong_does_not_put_off_new_keys() {
    let (mut ann, _, mut queue) = accepted();
    let ahead = now() + 400 * DAY;
    queue.change(&ann.renew());
    ann.core
        .chat_open(queue.at(queue.0.len() as u64), ahead)
        .unwrap();
    let brief = |at| ann.core.brief(&CHAT.0, at).unwrap().renew_at;
    let every = brief(ahead) - ahead;
    assert!((7 * DAY..40 * DAY).contains(&every));
    assert_eq!(brief(ahead + DAY), ahead + every);
    // Due now, and not in more than a year.
    assert_eq!(brief(now()), now());
}
