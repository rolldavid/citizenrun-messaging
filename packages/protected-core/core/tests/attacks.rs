//! What a thief with a copy, a server that lies and a partner who sends rubbish can do to a chat of two.

mod pair;

use openmls_basic_credential::SignatureKeyPair;
use pair::*;
use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{ContactState, ContactView, Core, LearnInput, RecallNote};
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::json::{Hex, Raw, Uid};
use protected_core::limits::TURN_MAX;
use protected_core::lists::{Action, Class, Entry};
use protected_core::recovery::{EntryWithCopy, PasskeySecret, Touch};
use protected_core::state::DeviceState;
use protected_core::wire::{id_of, Id};
use serde_json::{json, Value};

const DAY: u64 = 86_400;
const CAT: Uid = Uid(id_of([0xd4; 16]));

fn open(phone: &mut Phone, envelope: Envelope) -> String {
    let (item, _) = phone.core.chat_open(envelope, now()).unwrap();
    phone.keep();
    bodies(&[item]).remove(0)
}
/// The whole chat begun again by `by`, whose device knows that it has to.
fn begin_again(
    by: &mut Phone,
    other: &mut Phone,
    period: u32,
    after: u64,
) -> Result<PreparedStart, Error> {
    let role = |account| RoleOf {
        account,
        role: Role::Member,
        since: None,
    };
    let (prepared, _) = by.core.chat_start(StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period,
        roster: vec![role(ANN), role(BEN)],
        packages: vec![other.package()],
        previous_place: Some(after),
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    })?;
    by.core.chat_started(&CHAT.0, prepared.attempt, now())?;
    by.keep();
    Ok(prepared)
}
fn join_again(
    phone: &mut Phone,
    prepared: &PreparedStart,
    period: u32,
    place: u64,
) -> Result<ChatBrief, Error> {
    let mut input = join_input(prepared, Uid(phone.core.name().device));
    input.expected.period = period;
    input.place = place;
    let joined = phone.core.chat_join(input);
    phone.keep();
    joined
}

#[test]
fn a_text_is_read_while_the_phone_it_came_from_is_gone() {
    let (mut ann, mut ben, mut queue) = accepted();
    queue.text(&ann.seal(1, "read this later").unwrap());
    drop(ann);
    assert_eq!(bodies(&ben.read(&queue)), ["read this later"]);
}

#[test]
fn a_stolen_copy_reads_along_until_the_robbed_phone_changes_its_keys() {
    let (mut ann, mut ben, mut queue) = accepted();
    let mut copy = ben.again();
    // New keys of somebody else do not help against it.
    queue.change(&ann.renew());
    ann.read(&queue);
    queue.text(&ann.seal(1, "the copy hears this").unwrap());
    let heard = ["change, own false", "the copy hears this"];
    assert_eq!(bodies(&copy.read(&queue)), heard);
    assert_eq!(bodies(&ben.read(&queue)), heard);

    let change = ben.renew();
    queue.change(&change);
    assert_eq!(bodies(&ben.read(&queue)), ["change, own true"]);
    ann.read(&queue);
    queue.text(&ann.seal(2, "healed").unwrap());
    assert_eq!(bodies(&ben.read(&queue)), ["healed"]);
    // The copy cannot follow, and it does not come back by reading or by a change of its own.
    let read = copy.read(&queue);
    assert!(read
        .iter()
        .all(|item| matches!(item, Item::Unreadable { .. })));
    assert_eq!(copy.state(), ChatState::Broken);
    assert!(copy.seal(3, "still here").is_err());
}

#[test]
fn what_a_stolen_copy_writes_is_seen_by_the_phone_it_was_taken_from() {
    let (mut ann, mut ben, mut queue) = accepted();
    let mut copy = ben.again();
    queue.text(&copy.seal(1, "I am Ben").unwrap());
    assert_eq!(bodies(&ann.read(&queue)), ["I am Ben"]);
    // Ben's own phone never wrote it: it is not shown as his.
    assert_eq!(bodies(&ben.read(&queue)), ["unreadable: repeated"]);
    // Both write under the same number now, and the second one is not taken for a new text.
    queue.text(&ben.seal(2, "I am Ben too").unwrap());
    assert!(matches!(ann.read(&queue)[0], Item::Unreadable { .. }));
}

#[test]
fn records_of_yesterday_open_a_text_a_second_time() {
    // The danger of a backup that holds live keys: what was forgotten comes back with it. This is why
    // the records are in no backup and their key leaves no device.
    let (mut ann, mut ben, mut queue) = accepted();
    let mut yesterday = ben.again();
    queue.text(&ann.seal(1, "once").unwrap());
    assert_eq!(bodies(&ben.read(&queue)), ["once"]);
    let mut again = ben.again();
    again.core.chat_skip(&CHAT.0, 2, false, now()).unwrap();
    let mut same = queue.at(2);
    same.place = 3;
    assert!(open(&mut again, same).starts_with("unreadable"));
    assert_eq!(bodies(&yesterday.read(&queue)), ["once"]);
}

#[test]
fn whoever_was_away_for_thirty_changes_reads_everything_in_the_order_of_the_server() {
    let (mut ann, mut ben, mut queue) = accepted();
    for day in 0..30 {
        queue.change(&ann.renew());
        ann.read(&queue);
        queue.text(&ann.seal(day + 1, &format!("day {day}")).unwrap());
        ann.read(&queue);
        // His phone starts anew in between.
        ben = ben.again();
    }
    let read = ben.read(&queue);
    let texts = (0..30).flat_map(|day| ["change, own false".to_owned(), format!("day {day}")]);
    assert_eq!(bodies(&read), texts.collect::<Vec<_>>());
    assert!(read
        .iter()
        .all(|item| !matches!(item, Item::Text { .. }) || missing(item) == 0));
}

#[test]
fn whoever_missed_a_change_comes_back_only_with_a_new_period() {
    let (mut ann, mut ben, mut queue) = accepted();
    queue.change(&ann.renew());
    ann.read(&queue);
    queue.text(&ann.seal(1, "in the gap").unwrap());
    ann.read(&queue);
    let brief = ben.core.chat_skip(&CHAT.0, 2, true, now()).unwrap();
    assert_eq!(brief.state, ChatState::Broken);
    assert!(ben.seal(2, "no").is_err());

    // The period that stands cannot be begun once more, and nobody goes back to one before it.
    for period in [0, 1] {
        assert!(begin_again(&mut ann, &mut ben, period, 3).is_err());
    }
    let prepared = begin_again(&mut ann, &mut ben, 2, 3).unwrap();
    assert!(join_again(&mut ben, &prepared, 1, 4).is_err());
    let brief = join_again(&mut ben, &prepared, 2, 4).unwrap();
    assert_eq!((brief.state, brief.period), (ChatState::Active, 2));
    queue.0.push(None);
    queue.text(&ann.seal(3, "good to have you back").unwrap());
    let mut now_read = queue.at(5);
    now_read.period = 2;
    assert_eq!(open(&mut ben, now_read), "good to have you back");
    // What was said in the gap stays closed, under the old period and under the new one.
    for period in [1, 2] {
        let mut gap = queue.at(3);
        (gap.period, gap.place) = (period, 5 + u64::from(period));
        assert!(open(&mut ben, gap).starts_with("unreadable"));
    }
}

/// Under the number that follows, and by a device that lost its place, under any later one.
#[test]
fn a_period_follows_the_one_before_and_the_last_one_ends_nothing_by_an_overflow() {
    let (mut ann, mut ben, _) = accepted();
    let largest = u32::try_from(TURN_MAX).unwrap();
    let mut last = ann.again();
    last.core.chat_skip(&CHAT.0, 2, true, now()).unwrap();
    last.keep();
    for period in [3, 4_000, largest] {
        assert_eq!(
            begin_again(&mut ann, &mut ben, period, 1).err(),
            Some(Error::WrongPeriod)
        );
        let prepared = begin_again(&mut last.again(), &mut ben, period, 2).unwrap();
        let refused = join_again(&mut ben, &prepared, period, 3).err();
        assert_eq!(refused, Some(Error::WrongPeriod));
    }
    let prepared = begin_again(&mut ann, &mut ben, 2, 1).unwrap();
    // A start that says another number than the server does not count.
    assert!(join_again(&mut ben, &prepared, 3, 2).is_err());
    let brief = join_again(&mut ben, &prepared, 2, 2).unwrap();
    assert_eq!(brief.period, 2);

    let prepared = begin_again(&mut last, &mut ben, largest, 2).unwrap();
    ben.core.chat_skip(&CHAT.0, 3, true, now()).unwrap();
    let brief = join_again(&mut ben, &prepared, largest, 4).unwrap();
    assert_eq!(brief.period, largest);
    // What no chat can have is refused before anything is stored.
    for period in [largest + 1, 4_000_000_000, u32::MAX] {
        let refused = begin_again(&mut last, &mut ben, period, 4).err();
        assert_eq!(refused, Some(Error::Malformed));
        let refused = join_again(&mut ben, &prepared, period, 5).err();
        assert_eq!(refused, Some(Error::Malformed));
    }
    assert_eq!(ben.core.brief(&CHAT.0, now()).unwrap().place, 4);
    assert!(last.seal(1, "still here").is_ok());
    assert!(begin_again(&mut last, &mut ben, largest, 4).is_err());
}

/// And takes it off again.
fn without_passkey(ben: &mut Phone, (output, sealed): (u8, Raw)) -> Result<EntryWithCopy, Error> {
    let passkeys = ben.core.recovery_state(now()).unwrap().passkeys;
    let secret = PasskeySecret::Prf {
        credential: String::new(),
        output: Raw(vec![output; 32]),
    };
    let touch = Touch {
        held: Uid(ben.core.recovery_hold(&secret, now()).unwrap().0),
        passkey: sealed,
    };
    ben.core
        .recovery_remove(&passkeys[0].device.0, Some(&touch), now())
}

/// Ben's phone gets another entry on his list: a recovery key.
fn longer_list(ben: &mut Phone, output: u8) -> (u8, Raw) {
    let passkey = PasskeySecret::Prf {
        credential: "Y3JlZGVudGlhbA".into(),
        output: Raw(vec![output; 32]),
    };
    let made = {
        let held = ben.core.recovery_hold(&passkey, now()).unwrap().0;
        ben.core.recovery_create(&held, None, now())
    }
    .unwrap();
    ben.core
        .list_accepted(&made.made.signed.entry, now())
        .unwrap();
    ben.entries.push(made.made.signed.entry);
    ben.keep();
    (output, made.passkey.sealed)
}

/// A lost laptop and a server that helps it: the keys are true, but the chat has long gone on without them.
#[test]
fn a_device_of_a_former_identity_or_of_an_older_list_begins_no_new_period() {
    // Another identity.
    let (mut ann, ben, _) = accepted();
    let mut lost = ben.again();
    lost.core.chat_skip(&CHAT.0, 2, true, now()).unwrap();
    let mut fresh = Phone::new(BEN);
    fresh.learn(&ann);
    ann.learn(&fresh);
    let prepared = begin_again(&mut fresh, &mut ann, 2, 1).unwrap();
    join_again(&mut ann, &prepared, 2, 2).unwrap();
    let theirs = begin_again(&mut lost, &mut ann, 3, 2).unwrap();
    let refused = join_again(&mut ann, &theirs, 3, 3).err();
    assert_eq!(refused, Some(Error::ChangeRefused));
    assert_eq!(ann.core.brief(&CHAT.0, now()).unwrap().period, 2);

    // The same identity with an older number.
    let (mut ann, mut ben, _) = accepted();
    let mut lost = ben.again();
    lost.core.chat_skip(&CHAT.0, 2, true, now()).unwrap();
    longer_list(&mut ben, 1);
    ann.learn(&ben);
    let prepared = begin_again(&mut ben, &mut ann, 2, 1).unwrap();
    join_again(&mut ann, &prepared, 2, 2).unwrap();
    let theirs = begin_again(&mut lost, &mut ann, 3, 2).unwrap();
    let refused = join_again(&mut ann, &theirs, 3, 3).err();
    assert_eq!(refused, Some(Error::ChangeRefused));
}

/// A server hands Ann rubbish, or keeps a change back, so that she has to come in again. Then it gives her a
/// start of the very period she is in, made with the keys of a phone Ben has lost.
#[test]
fn a_device_that_was_taken_off_does_not_bring_anybody_into_the_same_period_again() {
    let lose = |ann: &mut Phone, place, is_rubbish| {
        if is_rubbish {
            let envelope = Envelope {
                chat: CHAT,
                period: 2,
                place,
                kind: EnvelopeKind::Change,
                message: None,
                bytes: Raw(vec![7; 300]),
            };
            assert!(open(ann, envelope).starts_with("unreadable"));
        } else {
            ann.core.chat_skip(&CHAT.0, place, true, now()).unwrap();
            ann.keep();
        }
    };
    for (is_rubbish, is_new_identity) in
        [(true, true), (true, false), (false, true), (false, false)]
    {
        let (mut ann, mut ben, _) = accepted();
        let mut lost = ben.again();
        if is_new_identity {
            ben = Phone::new(BEN);
            ben.learn(&ann);
        } else {
            longer_list(&mut ben, 1);
        }
        ann.learn(&ben);
        let prepared = begin_again(&mut ben, &mut ann, 2, 1).unwrap();
        join_again(&mut ann, &prepared, 2, 2).unwrap();
        lose(&mut ann, 3, is_rubbish);
        assert_eq!(ann.state(), ChatState::Broken);

        lost.core.chat_forget(&CHAT.0).unwrap();
        lost.keep();
        let theirs = begin_again(&mut lost, &mut ann, 2, 3).unwrap();
        for mut ann in [ann.again(), ann] {
            let refused = join_again(&mut ann, &theirs, 2, 4).err();
            assert_eq!(refused, Some(Error::ChangeRefused));
            assert_eq!(ann.state(), ChatState::Broken);
            // The true Ben gets her out of it.
            let prepared = begin_again(&mut ben.again(), &mut ann, 3, 4).unwrap();
            join_again(&mut ann, &prepared, 3, 5).unwrap();
        }
    }
}

/// Whoever opens the app late knows newer lists than those that stood when the period was begun. Its texts
/// were true when they were written, and nothing in the chat goes back.
#[test]
fn a_period_is_entered_although_its_author_has_another_phone_by_now() {
    let (mut ann, mut ben, mut queue) = accepted();
    let prepared = begin_again(&mut ben, &mut ann, 2, 1).unwrap();
    queue.0.push(None);
    queue.text(&ben.seal(1, "written before I lost my phone").unwrap());
    let fresh = Phone::new(BEN);
    ann.learn(&fresh);
    join_again(&mut ann, &prepared, 2, 2).unwrap();
    let mut late = queue.at(3);
    late.period = 2;
    assert_eq!(open(&mut ann, late), "written before I lost my phone");
    // Nothing is written to the lost phone.
    assert_eq!(ann.seal(2, "sorry to hear").err(), Some(Error::Held));
}

#[test]
fn a_new_period_changes_neither_the_kind_nor_the_people_of_a_chat_of_two() {
    let (ann, _, _) = accepted();
    let mut eve = Phone::new(Uid(id_of([0xee; 16])));
    let mut ann = ann.again();
    ann.learn(&eve);
    let role = |account, role| RoleOf {
        account,
        role,
        since: None,
    };
    let start = |kind, roster: Vec<RoleOf>, package| StartInput {
        chat: CHAT,
        kind,
        period: 2,
        roster,
        packages: vec![package],
        previous_place: Some(1),
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let eves = Uid(eve.core.account());
    for (kind, roles) in [
        (
            Kind::Dm,
            vec![role(ANN, Role::Member), role(eves, Role::Member)],
        ),
        (
            Kind::Group,
            vec![role(ANN, Role::Owner), role(eves, Role::Member)],
        ),
    ] {
        let package = eve.package();
        let refused = ann
            .again()
            .core
            .chat_start(start(kind, roles, package))
            .err();
        assert_eq!(refused, Some(Error::BindingMismatch));
    }
}

/// What a text says its author had read last.
fn author_read(phone: &mut Phone, envelope: Envelope) -> Value {
    let input = json!({
        "envelope": {
            "chat": envelope.chat, "period": envelope.period, "place": envelope.place, "kind": "text",
            "message": envelope.message, "bytes": envelope.bytes,
        },
        "now": now(),
    });
    let answer = phone.core.call("chats.open", input).unwrap();
    assert_eq!(answer["item"]["type"], "text");
    answer["item"]["authorRead"].clone()
}

/// Two devices are shown one chat in two orders, by the server's places alone.
#[test]
fn a_text_says_which_text_its_author_had_read_last() {
    let (mut ann, mut ben, queue) = accepted();
    let keep = ann.seal(1, "Shall I keep the house?").unwrap();
    let mut bens = Queue(queue.0.clone());
    bens.text(&keep);
    assert_eq!(author_read(&mut ben, bens.at(2)), Value::Null);
    let yes = ben.seal(2, "Yes").unwrap();
    let sell = ann.seal(3, "Or shall I sell it?").unwrap();
    bens.text(&yes);
    bens.text(&sell);

    let mut anns = Queue(queue.0.clone());
    for text in [&keep, &sell, &yes] {
        anns.text(text);
    }
    let first = json!({ "place": 2, "message": keep.message, "mark": keep.mark });
    assert_eq!(author_read(&mut ann, anns.at(2)), Value::Null);
    assert_eq!(author_read(&mut ann, anns.at(3)), Value::Null);
    // The question about selling stands above the answer, and Ben had not read it.
    assert_eq!(author_read(&mut ann, anns.at(4)), first);
    // To Ben, Ann's own texts count for her as soon as the server has given them back to her.
    assert_eq!(author_read(&mut ben, bens.at(3)), first);
    assert_eq!(author_read(&mut ben, bens.at(4)), Value::Null);

    // A change of keys is no text, and a new period forgets nothing.
    let change = ann.renew();
    anns.change(&change);
    ann.read(&anns);
    let mut ann = ann.again();
    let prepared = begin_again(&mut ann, &mut ben, 2, 5).unwrap();
    ben.core.chat_skip(&CHAT.0, 5, true, now()).unwrap();
    join_again(&mut ben, &prepared, 2, 6).unwrap();
    let mut on = Queue(anns.0.clone());
    on.0.push(None);
    on.text(&ann.seal(4, "So I keep it").unwrap());
    let mut next = on.at(7);
    next.period = 2;
    let last = json!({ "place": 4, "message": yes.message, "mark": yes.mark });
    assert_eq!(author_read(&mut ben, next), last);
}

/// What a text says its author had read of the other person, and how many of theirs were missing.
fn of_other(item: &Item) -> (Option<(Uid, Option<Hex<48>>)>, u32) {
    let Item::Text {
        read_of_other,
        missed_of_other,
        ..
    } = item
    else {
        panic!("{item:?}")
    };
    let read = read_of_other.as_ref().map(|read| (read.message, read.mark));
    (read, *missed_of_other)
}

/// The last text an author has read is often their own, and says nothing of a hole before it.
#[test]
fn a_text_says_what_its_author_has_read_of_the_other_person_and_how_much_was_missing() {
    let (mut ann, mut ben, mut queue) = accepted();
    let first = ann.seal(1, "one").unwrap();
    ann.seal(2, "two, which the server keeps back").unwrap();
    let third = ann.seal(3, "three").unwrap();
    queue.text(&first);
    ann.read(&queue);
    ben.read(&queue);
    queue.text(&ben.seal(11, "I have one").unwrap());
    queue.text(&third);
    let ben_reads = ben.read(&queue);
    assert_eq!(of_other(&ben_reads[1]), (None, 0));
    ann.read(&queue);
    // Read back or not, his own text is not what he has read of her.
    queue.text(&ben.seal(12, "What have you sold?").unwrap());
    ben.read(&queue);
    let mut ben = ben.again();
    queue.text(&ben.seal(13, "Tell me").unwrap());
    let said = ann.read(&queue);
    for item in &said {
        assert_eq!(of_other(item), (Some((third.message, Some(third.mark))), 1));
    }
    let answer = ann.seal(4, "The house").unwrap();
    queue.text(&answer);
    ann.read(&queue);
    ben.read(&queue);

    // A new period forgets none of it.
    let after = queue.0.len() as u64;
    let prepared = begin_again(&mut ann, &mut ben, 2, after).unwrap();
    ben.core.chat_skip(&CHAT.0, after, true, now()).unwrap();
    join_again(&mut ben, &prepared, 2, after + 1).unwrap();
    queue.0.push(None);
    queue.text(&ben.seal(14, "All right").unwrap());
    let mut next = queue.at(after + 2);
    next.period = 2;
    let (item, _) = ann.core.chat_open(next, now()).unwrap();
    let all = (Some((answer.message, Some(answer.mark))), 1);
    assert_eq!(of_other(&item), all);

    // Nor does another chat of the two that takes the place of this one.
    let role = |account| RoleOf {
        account,
        role: Role::Member,
        since: None,
    };
    let other = Uid(id_of([0xc4; 16]));
    let start = |chat, package| StartInput {
        chat,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(ANN), role(BEN)],
        packages: vec![package],
        previous_place: None,
        is_accepted: true,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let package = ann.package();
    let (prepared, _) = ben.core.chat_start(start(other, package)).unwrap();
    ben.core
        .chat_started(&other.0, prepared.attempt, now())
        .unwrap();
    let mut input = join_input(&prepared, Uid(ann.core.name().device));
    input.expected.chat = other;
    ann.core.chat_join(input).unwrap();
    ann.core
        .chat_accept(
            &other.0,
            ann.core
                .chat_status(&other.0, None, now())
                .unwrap()
                .brief
                .request,
            now(),
        )
        .unwrap();
    let follow = |phone: &mut Phone, chat: Uid, previous: Uid| {
        let of = json!({ "chat": chat, "previous": previous, "now": now() });
        phone.core.call("chats.follows", of).map(|_| ())
    };
    follow(&mut ben, other, CHAT).unwrap();
    follow(&mut ben, other, CHAT).unwrap();
    let seal = |phone: &mut Phone, message: u8| {
        let sealed = phone.core.chat_seal(SealInput {
            chat: other,
            message: Uid(id_of([message; 16])),
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "text", "body": "on", "files": [] }).to_string(),
            files: Vec::new(),
        });
        sealed.unwrap()
    };
    let open = |phone: &mut Phone, place: u64, sealed: &SealedText| {
        let envelope = Envelope {
            chat: other,
            period: 1,
            place,
            kind: EnvelopeKind::Text,
            message: Some(sealed.message),
            bytes: sealed.envelope.clone(),
        };
        phone.core.chat_open(envelope, now()).unwrap().0
    };
    let new = seal(&mut ben, 15);
    let item = open(&mut ann, 2, &new);
    assert_eq!(of_other(&item), all);
    let Item::Text { author_read, .. } = item else {
        panic!()
    };
    let read = author_read.unwrap();
    let last = (0, answer.message, Some(answer.mark));
    assert_eq!((read.place, read.message, read.mark), last);
    // Once something was read there, it goes by that.
    follow(&mut ann, other, CHAT).unwrap();
    let back = open(&mut ben, 2, &new);
    assert_eq!(of_other(&back), all);
    follow(&mut ben, other, CHAT).unwrap();
    let item = open(&mut ann, 3, &seal(&mut ben, 16));
    let Item::Text { author_read, .. } = &item else {
        panic!()
    };
    assert_eq!(author_read.as_ref().map(|read| read.place), Some(2));
    assert_eq!(of_other(&item), all);

    // Only another chat of the same two.
    let wrong = Some(Error::BindingMismatch);
    assert_eq!(follow(&mut ben, other, other).err(), wrong);
    let closed = Some(Error::ChatNotOpen);
    assert_eq!(follow(&mut ben, other, CAT).err(), closed);
    assert_eq!(follow(&mut ben, CAT, CHAT).err(), closed);
}

#[test]
fn only_the_digits_on_the_screen_are_confirmed_and_not_those_of_a_later_identity() {
    let (mut ann, mut ben, _) = accepted();
    ben.learn(&ann);
    let of = |now| json!({ "account": BEN, "now": now });
    let shown = ann.core.call("numbers.make", of(now())).unwrap()["value"].clone();
    let code = shown["code"].as_str().unwrap().to_owned();
    // While the two read them to each other, the server names another identity for Ben.
    ann.learn(&Phone::new(BEN));
    let mut confirm = |input: Value| ann.core.call("numbers.confirm", input);
    let with = |code: &str| json!({ "account": BEN, "code": code, "now": now() });
    let answer = confirm(with(&code)).unwrap();
    assert_eq!(answer["matches"], json!(false));
    assert_eq!(answer["contact"]["compared"], Value::Null);
    assert!(answer["writes"].as_array().unwrap().is_empty());
    // Without the digits that were shown nothing is confirmed at all.
    assert_eq!(confirm(of(now())).err(), Some(Error::Malformed));
    let now_shown = confirm(with("")).unwrap();
    assert_eq!(now_shown["matches"], json!(false));
    let code = ann.core.number(&BEN.0, now()).unwrap().code;
    let answer = ann.core.call("numbers.confirm", with(&code)).unwrap();
    assert_eq!(answer["matches"], json!(true));
    assert_eq!(answer["contact"]["compared"]["stillTrue"], json!(true));
}

#[test]
fn a_server_that_shows_two_orders_parts_the_two_and_nobody_reads_the_wrong_thing() {
    let (mut ann, mut ben, anns) = accepted();
    let mut bens = Queue(anns.0.clone());
    let mut anns = anns;
    let (first, second) = (ann.renew(), ben.renew());
    anns.change(&first);
    bens.change(&second);
    ann.read(&anns);
    ben.read(&bens);
    let epoch = |phone: &Phone| phone.core.brief(&CHAT.0, now()).unwrap().epoch;
    assert_eq!(epoch(&ann), epoch(&ben));
    bens.text(&ann.seal(1, "anybody there?").unwrap());
    let read = bodies(&ben.read(&bens));
    assert!(read[0].starts_with("unreadable"), "{read:?}");
}

#[test]
fn a_server_cannot_leave_out_repeat_reorder_or_swap_without_a_trace() {
    let (mut ann, mut ben, mut queue) = accepted();
    let texts = [1, 2, 3].map(|n| ann.seal(n, &format!("text {n}")).unwrap());
    // Left out: the next one tells that something is missing.
    let mut one = Queue(queue.0.clone());
    one.text(&texts[1]);
    let read = ben.again().read(&one);
    assert_eq!(
        (bodies(&read), missing(&read[0])),
        (vec!["text 2".into()], 0)
    );
    let mut two = Queue(queue.0.clone());
    two.text(&texts[0]);
    two.text(&texts[2]);
    assert_eq!(missing(&ben.again().read(&two)[1]), 1);
    // In another order: the late one is not shown as if it were new.
    let mut three = Queue(queue.0.clone());
    three.text(&texts[1]);
    three.text(&texts[0]);
    assert_eq!(
        bodies(&ben.again().read(&three)),
        ["text 2", "unreadable: repeated"]
    );
    // Under the id of another text.
    let mut swapped = Queue(queue.0.clone());
    swapped.0.push(Some((
        EnvelopeKind::Text,
        Some(texts[1].message),
        texts[0].envelope.0.clone(),
    )));
    assert_eq!(
        bodies(&ben.again().read(&swapped)),
        ["unreadable: text_mismatch"]
    );
    // A place that is not the next one is not opened at all, and nothing has moved.
    for text in &texts {
        queue.text(text);
    }
    assert_eq!(
        ben.core.chat_open(queue.at(3), now()).err(),
        Some(Error::TextMismatch)
    );
    assert_eq!(bodies(&ben.read(&queue)), ["text 1", "text 2", "text 3"]);
    assert_eq!(
        ben.core.chat_open(queue.at(3), now()).err(),
        Some(Error::Repeated)
    );
}

#[test]
fn rubbish_as_a_change_ends_the_period_and_nothing_else() {
    let (mut ann, mut ben, mut queue) = accepted();
    let text = ann.seal(1, "a text").unwrap();
    let rubbish = [
        Vec::new(),
        vec![0; 200],
        text.envelope.0.clone(),
        ben.package().package.0,
    ];
    for bytes in rubbish {
        let mut own = Queue(queue.0.clone());
        own.0.push(Some((EnvelopeKind::Change, None, bytes)));
        let mut phone = ben.again();
        assert!(bodies(&phone.read(&own))[0].starts_with("unreadable"));
        assert_eq!(phone.state(), ChatState::Broken);
        // The chat goes on in a new period.
        let prepared = begin_again(&mut phone, &mut ann.again(), 2, 2).unwrap();
        assert_eq!(prepared.period, 2);
    }
    // A change that is handed out as a text changes nothing.
    let change = ann.renew();
    queue.0.push(Some((
        EnvelopeKind::Text,
        Some(Uid(id_of([4; 16]))),
        change.change.0.clone(),
    )));
    assert!(bodies(&ben.read(&queue))[0].starts_with("unreadable"));
    assert_eq!(ben.state(), ChatState::Active);
}

#[test]
fn a_phone_whose_clock_is_wrong_by_up_to_two_days_can_be_written_to() {
    // The clock of whoever makes the package, against that of whoever uses it.
    let made_at = |time: u64| {
        let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
        ann.learn(&ben);
        ben.learn(&ann);
        let (package, _, _) = ben.core.packages(1, false, time).unwrap().remove(0);
        ben.keep();
        let device = Uid(ben.core.name().device);
        let package = DevicePackage {
            account: BEN,
            device,
            package: Raw(package),
        };
        let prepared = start(&mut ann, vec![package])?;
        ann.core
            .chat_started(&CHAT.0, prepared.attempt, now())
            .unwrap();
        ben.core.chat_join(join_input(&prepared, device)).unwrap();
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
        let mut queue = Queue(vec![None]);
        queue.text(&ann.seal(1, "to a wrong clock").unwrap());
        Ok::<_, Error>(bodies(&ben.read(&queue)))
    };
    let some_hours = 5 * 3_600 + 36 * 60;
    let clocks = [
        now(),
        now() + some_hours,
        now() + DAY,
        now() + 2 * DAY - 60,
        now() - some_hours,
        now() - DAY,
    ];
    for time in clocks {
        assert_eq!(made_at(time).unwrap(), ["to a wrong clock"], "{time}");
    }
    // The end does not move. A clock that is further off is told apart from a package that is not good.
    for time in [now() + 2 * DAY + 60, now() + 400 * DAY, now() - 84 * DAY] {
        assert_eq!(made_at(time), Err(Error::ClockWrong), "{time}");
    }
}

#[test]
fn an_old_package_does_not_get_in() {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    let (old, _, _) = ben
        .core
        .packages(1, false, now() - 100 * DAY)
        .unwrap()
        .remove(0);
    let device = Uid(ben.core.name().device);
    let package = |bytes| DevicePackage {
        account: BEN,
        device,
        package: Raw(bytes),
    };
    // Whether a package is good is looked at before its time.
    let mut spoiled = old.clone();
    *spoiled.last_mut().unwrap() ^= 1;
    let refused = start(&mut ann, vec![package(spoiled)]);
    assert_eq!(refused.err(), Some(Error::SignatureInvalid));
    let refused = start(&mut ann, vec![package(old)]);
    assert_eq!(refused.err(), Some(Error::ClockWrong));
    let mut fresh = ben.package().package.0;
    let good = fresh.clone();
    // Bytes 6 and 7 name the suite. The others are real ones, with and without a post-quantum part.
    for other in [0x0001_u16, 0x0003, 0x0021, 0x0022] {
        fresh[6..8].copy_from_slice(&other.to_be_bytes());
        assert!(start(&mut ann, vec![package(fresh.clone())]).is_err());
    }
    start(&mut ann, vec![package(good)]).unwrap();
}

/// RFC 9420, chapter 2.1.2.
struct Reader<'a>(&'a [u8]);
impl<'a> Reader<'a> {
    fn take(&mut self, len: usize) -> &'a [u8] {
        let (head, tail) = self.0.split_at(len);
        self.0 = tail;
        head
    }
    fn number(&mut self) -> u16 {
        u16::from_be_bytes(self.take(2).try_into().unwrap())
    }
    fn vector(&mut self) -> &'a [u8] {
        let len = match self.0[0] >> 6 {
            0 => usize::from(self.take(1)[0]),
            1 => usize::from(self.number() & 0x3fff),
            _ => u32::from_be_bytes(self.take(4).try_into().unwrap()) as usize & 0x3fff_ffff,
        };
        self.take(len)
    }
}

#[test]
fn a_package_names_the_suite_and_has_the_sizes_of_the_standards() {
    /// X25519 (RFC 7748) behind ML-KEM-768 (FIPS 203, table 3).
    const X_WING_KEY: usize = 32 + 1_184;
    /// FIPS 204, table 2.
    const ML_DSA_44: (usize, usize) = (1_312, 2_420);
    let mut ben = Phone::new(BEN);
    let bytes = ben.package().package.0;
    let mut r = Reader(&bytes);
    assert_eq!((r.number(), r.number()), (1, 5), "mls10, a key package");
    assert_eq!((r.number(), r.number()), (1, 0x0020), "the suite");
    assert_eq!(r.vector().len(), X_WING_KEY, "init key");
    assert_eq!(r.vector().len(), X_WING_KEY, "encryption key");
    assert_eq!(r.vector().len(), ML_DSA_44.0, "signature key");
    assert_eq!(r.number(), 1, "basic credential");
    let name = r.vector();
    assert!(name.windows(16).any(|part| part == BEN.0));
    let _versions = r.vector();
    assert_eq!(r.vector(), 0x0020_u16.to_be_bytes(), "the only suite");
    let (_extensions, _proposals, _credentials) = (r.vector(), r.vector(), r.vector());
    assert_eq!(r.take(1), [1], "made for a package");
    r.take(16);
    let _extensions = r.vector();
    assert_eq!(r.vector().len(), ML_DSA_44.1, "signature of the leaf");
    let _extensions = r.vector();
    assert_eq!(r.vector().len(), ML_DSA_44.1, "signature of the package");
    assert!(r.0.is_empty());
}

#[test]
fn a_device_opens_only_what_its_own_key_sealed() {
    let ben = Phone::new(BEN);
    let records = |ben: &Phone| -> Vec<protected_core::core::Record> {
        let of = ben.store.iter();
        of.map(|(key, value)| protected_core::core::Record {
            key: key.clone(),
            value: Raw(value.clone()),
        })
        .collect()
    };
    let mut other = key();
    other[0] ^= 1;
    assert!(Core::open(BEN.0, Class::Ios, other, records(&ben), None).is_err());
    assert!(Core::open(ANN.0, Class::Ios, key(), records(&ben), None).is_err());
    assert!(Core::open(BEN.0, Class::Ios, key(), records(&ben), None).is_ok());
}

/// Another second entry than the one Ann knows, truly signed with Ben's key: by a thief, or by a server
/// with a copy of his phone.
#[test]
fn two_true_entries_under_one_number_end_the_trust_in_a_list() {
    for was_compared in [false, true] {
        let (mut ann, mut ben, _) = accepted();
        let mut thief = ben.again();
        if was_compared {
            ben.learn(&ann);
            let code = ben.core.number(&ANN.0, now()).unwrap().code;
            let (matches, _) = ann.core.compare(&BEN.0, &code, now()).unwrap();
            assert!(matches);
        }
        for (phone, output) in [(&mut ben, 1), (&mut thief, 2)] {
            let passkey = PasskeySecret::Prf {
                credential: "Y3JlZGVudGlhbA".into(),
                output: Raw(vec![output; 32]),
            };
            let made = {
                let held = phone.core.recovery_hold(&passkey, now()).unwrap().0;
                phone.core.recovery_create(&held, None, now())
            }
            .unwrap();
            phone
                .core
                .list_accepted(&made.made.signed.entry, now())
                .unwrap();
            phone.entries.push(made.made.signed.entry);
        }
        ann.learn(&ben);
        let trusted = ann.core.contact(&BEN.0, now());
        assert_eq!(trusted.state, ContactState::FirstSeen);
        assert_eq!(
            trusted.compared.map(|c| c.still_true),
            was_compared.then_some(true)
        );

        ann.learn(&thief);
        for phone in [&ann, &ann.again()] {
            let seen = phone.core.contact(&BEN.0, now());
            assert_eq!(seen.state, ContactState::Fraud);
            assert_eq!(
                seen.compared.map(|c| c.still_true),
                was_compared.then_some(false)
            );
        }
        // Neither list counts from now on, and the true one does not repair it.
        assert!(ann.seal(50, "to whom?").is_err());
        ann.learn(&ben);
        assert_eq!(ann.core.contact(&BEN.0, now()).state, ContactState::Fraud);
        assert!(ann.seal(51, "to whom?").is_err());
    }
}

/// What Ann's device answers to a list with these entries, whoever put them together.
fn told(ann: &mut Phone, entries: &[&Vec<u8>], at: u64) -> Result<ContactView, Error> {
    let input = LearnInput {
        account: BEN,
        entries: entries.iter().map(|bytes| Raw(bytes.to_vec())).collect(),
        proof: None,
        handle: None,
        now: at,
    };
    let learned = ann.core.learn(input);
    match &learned {
        Ok(_) => ann.keep(),
        Err(_) => ann.core.drop_writes(),
    }
    learned.map(|learned| learned.contact)
}

/// A new device knows nobody. What the copy says of a person counts there before the server shows them.
#[test]
fn a_restored_device_holds_what_it_is_shown_against_what_the_copy_says() {
    let (mut ann, mut ben, _) = accepted();
    longer_list(&mut ben, 1);
    ann.learn(&ben);
    let code = ann.core.number(&BEN.0, now()).unwrap().code;
    assert!(ann.core.compare(&BEN.0, &code, now()).unwrap().0);
    let known = ann.core.contact(&BEN.0, now());
    let list = known.list.clone().unwrap();
    let note = |number: u32, hash| RecallNote {
        account: BEN,
        identity: list.identity,
        list_number: number,
        list_hash: hash,
        first_seen: 1_000,
        compared_at: Some(2_000),
    };
    let whole = || note(2, list.hash);
    let fresh = |notes: Vec<RecallNote>, is_former| {
        let mut new = Phone::new(ANN);
        new.core.recall(notes, is_former).unwrap();
        new.keep();
        new.again()
    };
    let all: Vec<_> = ben.entries.iter().collect();

    let mut new = fresh(vec![whole()], false);
    assert_eq!(new.core.contact(&BEN.0, now()).state, ContactState::None);
    let false_one = Phone::new(BEN).entries[0].clone();
    let mut fooled = new.again();
    // The list it had, and longer ones of it. A shorter one says nothing.
    assert_eq!(told(&mut new, &all[..1], now()), Err(Error::ListOlder));
    let seen = told(&mut new, &all, now()).unwrap();
    assert_eq!(
        (seen.first_seen, seen.identity_changed_at),
        (Some(1_000), None)
    );
    let compared = seen.compared.clone().unwrap();
    assert!(compared.still_true && compared.at == 2_000);
    assert_eq!(new.again().core.contact(&BEN.0, now()), seen);
    assert!(new.store.keys().all(|key| !key.starts_with("recalled/")));
    // Somebody it has met stays as it knows them.
    let other = RecallNote {
        first_seen: 1,
        ..whole()
    };
    new.core.recall(vec![other], false).unwrap();
    assert_eq!(new.core.contact(&BEN.0, now()), seen);

    // Somebody else in Ben's place is a change with its line, and not a first meeting.
    let seen = told(&mut fooled, &[&false_one], now()).unwrap();
    assert_eq!(seen.identity_changed_at, Some(now()));
    assert!(!seen.compared.unwrap().still_true);
    let back = told(&mut fooled, &all, now()).unwrap();
    assert_eq!(back.list.unwrap(), list);
    assert_eq!(back.identity_changed_at, Some(now()));

    // Another list under the same number.
    let mut new = fresh(vec![note(2, Hex([7; 48]))], false);
    assert_eq!(told(&mut new, &all, now()), Err(Error::ListFraud));
    // Of two words about one identity the longer list counts, in either order.
    for notes in [
        [whole(), note(1, Hex([7; 48]))],
        [note(1, Hex([7; 48])), whole()],
    ] {
        let mut new = fresh(notes.into(), false);
        assert!(told(&mut new, &all, now()).is_ok());
    }
    // What was compared with an identity of before is over with it.
    let mut new = fresh(vec![whole()], true);
    let seen = told(&mut new, &all, now()).unwrap();
    assert_eq!(seen.first_seen, Some(1_000));
    assert!(!seen.compared.unwrap().still_true);
    // Of no use, and refused as a whole.
    let zero = vec![whole(), note(0, list.hash)];
    let mut new = Phone::new(ANN);
    assert_eq!(new.core.recall(zero, false), Err(Error::Malformed));
    let seen = told(&mut new, &all, now()).unwrap();
    assert!(seen.first_seen.unwrap() > 1_000);
    // A word that cannot be read is as good as a change.
    let mut new = fresh(vec![whole()], false);
    let key = new.store.keys().find(|key| key.starts_with("recalled/"));
    let key = key.unwrap().clone();
    new.store.get_mut(&key).unwrap()[40] ^= 1;
    let mut new = new.again();
    new.core.begin(now()).unwrap();
    new.keep();
    assert!(!new.store.contains_key(&key));
    let seen = told(&mut new.again(), &all, now()).unwrap();
    assert!(seen.identity_changed_at.is_some());
}

/// Ben takes his stolen laptop off. The thief and the server want it back on the list Ann goes by.
#[test]
fn nothing_that_comes_in_makes_a_device_forget_what_it_knows_of_a_list() {
    let (mut ann, mut ben, _) = accepted();
    let mut thief = ben.again();
    let passkey = longer_list(&mut ben, 1);
    longer_list(&mut thief, 2);
    let shorter = ben.entries.clone();
    let gone = without_passkey(&mut ben, passkey).unwrap().signed.entry;
    ben.core.list_accepted(&gone, now()).unwrap();
    ben.entries.push(gone);
    ann.learn(&ben);
    let code = ann.core.number(&BEN.0, now()).unwrap().code;
    assert!(ann.core.compare(&BEN.0, &code, now()).unwrap().0);
    ann.keep();
    let known = ann.core.contact(&BEN.0, now());
    assert_eq!(known.list.as_ref().unwrap().number, 3);
    let false_one = &Phone::new(BEN).entries[0];
    let other = &Phone::new(BEN).entries[0];
    let (one, theirs) = (&ben.entries[0], &thief.entries[1]);

    // A first entry of the server's own in front of the true list, as it was before or in part.
    for part in [&shorter[..], &shorter[..1], &ben.entries[..]] {
        let all: Vec<_> = [false_one].into_iter().chain(part).collect();
        assert_eq!(told(&mut ann, &all, now()), Err(Error::ListOlder));
        let all: Vec<_> = [false_one, other].into_iter().chain(part).collect();
        assert_eq!(told(&mut ann, &all, now()), Err(Error::ListOlder));
        for phone in [&ann, &ann.again()] {
            assert_eq!(phone.core.contact(&BEN.0, now()), known);
        }
    }
    // What is known already is nothing new, in whatever parts it comes.
    for part in [&ben.entries[..], &shorter[..], &shorter[..1], &[]] {
        let all: Vec<_> = part.iter().collect();
        assert_eq!(told(&mut ann, &all, now()), Ok(known.clone()));
    }

    // With another true entry it is found, however it is packed. No later answer takes that away.
    for front in [
        &[][..],
        &[false_one],
        &[false_one, other],
        &[one, false_one],
    ] {
        let mut ann = ann.again();
        let all: Vec<_> = front.iter().copied().chain([one, theirs]).collect();
        assert_eq!(
            told(&mut ann, &all, now()).unwrap().state,
            ContactState::Fraud
        );
        let again: Vec<_> = [false_one].into_iter().chain(&ben.entries).collect();
        assert_eq!(told(&mut ann, &again, now()), Err(Error::ListOlder));
        for phone in [&ann, &ann.again()] {
            let seen = phone.core.contact(&BEN.0, now());
            assert_eq!(seen.state, ContactState::Fraud);
            assert_eq!(seen.identity_changed_at, None);
            assert!(!seen.compared.unwrap().still_true);
        }
        assert!(ann.seal(60, "to whom?").is_err());
    }
}

/// Without a log a new identity is the server's word, with a line that says so. When the server tells the
/// truth again, the person of before comes back in the same way: with all that was known, and with a line.
#[test]
fn a_former_identity_comes_back_as_a_change_and_with_all_that_was_known() {
    let (mut ann, mut ben, _) = accepted();
    let mut thief = ben.again();
    let passkey = longer_list(&mut ben, 1);
    longer_list(&mut thief, 2);
    let gone = without_passkey(&mut ben, passkey).unwrap().signed.entry;
    ben.core.list_accepted(&gone, now()).unwrap();
    ben.entries.push(gone);
    ann.learn(&ben);
    let code = ann.core.number(&BEN.0, now()).unwrap().code;
    assert!(ann.core.compare(&BEN.0, &code, now()).unwrap().0);
    ann.keep();
    let before = ann.core.contact(&BEN.0, now()).list.unwrap();
    let all: Vec<_> = ben.entries.iter().collect();
    // One other identity in between, or more of them than the device keeps the lists of.
    for turn in 1..9 {
        let mut ann = ann.again();
        for at in 0..turn {
            let false_one = Phone::new(BEN).entries[0].clone();
            let time = now() + at;
            let seen = told(&mut ann, &[&false_one], time).unwrap();
            assert_eq!(seen.identity_changed_at, Some(time));
        }
        let false_one = ann.core.contact(&BEN.0, now());
        // Two true lists of one identity: that one does not come back, and nothing else changes.
        let forked = told(&mut ann, &[&ben.entries[0], &thief.entries[1]], now());
        assert!(forked.is_err());
        let forked = [&ben.entries[0], &thief.entries[1], &thief.entries[1]];
        assert!(told(&mut ann, &forked, now()).is_err());
        assert_eq!(ann.core.contact(&BEN.0, now()), false_one);
        // Less than was known gives back all of it, or nothing.
        match told(&mut ann.again(), &all[..1], now()) {
            Ok(seen) => assert_eq!(seen.list.unwrap(), before),
            Err(error) => assert_eq!(error, Error::ListOlder),
        }
        let seen = told(&mut ann, &all, now() + 20).unwrap();
        assert_eq!(seen.list.as_ref(), Some(&before), "after {turn}");
        assert_eq!(seen.identity_changed_at, Some(now() + 20));
        assert_ne!(seen.state, ContactState::Fraud);
        // Compared before it went away: that says nothing of now.
        assert!(!seen.compared.as_ref().unwrap().still_true);
        let mut ann = ann.again();
        assert_eq!(ann.core.contact(&BEN.0, now() + 20), seen);
        assert!(ann.core.compare(&BEN.0, &code, now()).unwrap().0);
        assert!(ann.core.contact(&BEN.0, now()).compared.unwrap().still_true);
        // And the false one is one of before now, that can be shown again like any other.
        let front = [&Phone::new(BEN).entries[0], &ben.entries[0]].map(|e| e.clone());
        let front: Vec<_> = front.iter().collect();
        assert_eq!(told(&mut ann, &front, now()), Err(Error::ListOlder));
        // Two entries under one number: no way back from there.
        let fraud = told(&mut ann, &[&ben.entries[0], &thief.entries[1]], now()).unwrap();
        assert_eq!(fraud.state, ContactState::Fraud);
        for _ in 0..7 {
            told(&mut ann, &[&Phone::new(BEN).entries[0]], now()).unwrap();
            assert_eq!(told(&mut ann, &all, now()), Err(Error::ListOlder));
        }
    }
}

/// An answer names one person as they are now. One with many first entries would use up what a device
/// remembers, and shut the true one out.
#[test]
fn an_answer_brings_one_new_identity_and_nobody_is_shut_out_by_many() {
    let (mut ann, ben, _) = accepted();
    let crypto = Crypto::default();
    let false_one = || {
        let (id, keys) = (crypto.id().unwrap(), crypto.new_keys().unwrap());
        let entry = Entry {
            account: BEN.0,
            identity: None,
            number: 1,
            previous: None,
            action: Action::First,
            device: id,
            class: Class::Ios,
            key: keys.public().to_vec(),
            by: id,
            time: now(),
            request: None,
            contract: 1,
            gone: None,
            expects: None,
            copy: None,
            signer_copy: None,
            touch: None,
        };
        entry.sign(&crypto, &keys, None).unwrap()
    };
    let two = [false_one(), false_one()];
    let known = ann.core.contact(&BEN.0, now());
    let refused = told(&mut ann, &two.iter().collect::<Vec<_>>(), now());
    assert_eq!(refused, Err(Error::ListInvalid));
    assert_eq!(ann.core.contact(&BEN.0, now()), known);
    let mut own = ben.again();
    let refused = told(&mut own, &two.iter().collect::<Vec<_>>(), now());
    assert_eq!(refused, Err(Error::ListInvalid));
    assert_eq!(own.core.state(), DeviceState::Active);

    for phone in [&mut ann, &mut own] {
        for _ in 0..1_010 {
            told(phone, &[&false_one()], now()).unwrap();
        }
        // However many there were: the next one is taken, and with it the true one.
        let true_one = Phone::new(BEN).entries[0].clone();
        for phone in [&mut phone.again(), phone] {
            let seen = told(phone, &[&true_one], now()).unwrap();
            assert_eq!(seen.list.unwrap().number, 1);
            let again = told(phone, &[&true_one], now()).unwrap();
            assert_ne!(again.state, ContactState::Fraud);
        }
    }
}

/// The server gives this device another list of its own account for a while. It is out for that time,
/// and what it was before when the server tells the truth again.
#[test]
fn a_device_comes_back_to_its_own_list() {
    let mut ben = Phone::new(BEN);
    longer_list(&mut ben, 1);
    let own = ben.core.own_list(now()).unwrap();
    let all = ben.entries.clone();
    let all: Vec<_> = all.iter().collect();
    for _ in 0..7 {
        let false_one = Phone::new(BEN).entries[0].clone();
        told(&mut ben, &[&false_one], now()).unwrap();
        ben = ben.again();
        assert_eq!(ben.core.state(), DeviceState::Replaced);
        // The same once more changes nothing.
        told(&mut ben, &[&false_one], now()).unwrap();
        assert_eq!(ben.core.state(), DeviceState::Replaced);
        assert!(told(&mut ben, &all[..1], now()).is_err());
        told(&mut ben, &all, now()).unwrap();
        ben = ben.again();
        assert_eq!(ben.core.state(), DeviceState::Active);
        assert_eq!(ben.core.own_list(now()).unwrap(), own);
        // It was seen, and that stays to be read.
        let seen = ben.core.contact(&BEN.0, now()).identity_changed_at;
        assert!(seen.is_some_and(|at| at.abs_diff(now()) < 60));
    }
    // Taken off its own list in the meantime, it is removed and not replaced.
    let mut lost = ben.again();
    let gone = ben.again().core.list_replace(now()).unwrap().signed.entry;
    let mut longer = all.clone();
    longer.push(&gone);
    told(&mut lost, &[&Phone::new(BEN).entries[0].clone()], now()).unwrap();
    assert_eq!(lost.core.state(), DeviceState::Replaced);
    told(&mut lost, &longer, now()).unwrap();
    assert_eq!(lost.core.state(), DeviceState::Removed);

    // What this device ended itself does not come back.
    let reset = ben.core.list_reset(now()).unwrap().entry;
    ben.core.list_accepted(&reset, now()).unwrap();
    ben.keep();
    assert_eq!(told(&mut ben, &all, now()), Err(Error::ListOlder));
    told(&mut ben, &[&Phone::new(BEN).entries[0].clone()], now()).unwrap();
    assert_eq!(told(&mut ben, &all, now()), Err(Error::ListOlder));
    told(&mut ben, &[&reset], now()).unwrap();
    assert_eq!(ben.core.state(), DeviceState::Active);
}

/// A first entry under a key of the server, for this device's own id or another one.
fn false_first(account: Uid, device: Id) -> (Raw, SignatureKeyPair) {
    let crypto = Crypto::default();
    let keys = crypto.new_keys().unwrap();
    let entry = Entry {
        account: account.0,
        identity: None,
        number: 1,
        previous: None,
        action: Action::First,
        device,
        class: Class::Ios,
        key: keys.public().to_vec(),
        by: device,
        time: now(),
        request: None,
        contract: 1,
        gone: None,
        expects: None,
        copy: None,
        signer_copy: None,
        touch: None,
    };
    (Raw(entry.sign(&crypto, &keys, None).unwrap()), keys)
}

/// The server knows the id of each device and can put it into a list of its own. That ends nothing.
#[test]
fn a_false_list_with_the_own_id_in_it_is_a_foreign_one_as_well() {
    let (mut ann, mut ben, mut queue) = accepted();
    longer_list(&mut ben, 1);
    let own = ben.core.own_list(now()).unwrap();
    let all = ben.entries.clone();
    let all: Vec<_> = all.iter().collect();
    let id = ben.core.name().device;
    for turn in 0..7 {
        // The own id on one side, and an own id after a foreign one.
        let device = if turn % 3 == 2 { id_of([9; 16]) } else { id };
        let (false_one, _) = false_first(BEN, device);
        for _ in 0..2 {
            told(&mut ben, &[&false_one.0], now()).unwrap();
            ben = ben.again();
            assert_eq!(ben.core.state(), DeviceState::Replaced, "turn {turn}");
        }
        assert_eq!(ben.seal(9, "nothing").err(), Some(Error::DeviceNotActive));
        // Nothing is signed there, whatever is asked for.
        let secret = PasskeySecret::Prf {
            credential: "YQ".into(),
            output: Raw(vec![1; 32]),
        };
        let signed = [
            ben.core.list_remove(device, None, now()).err(),
            ben.core.list_replace(now()).err(),
            {
                let held = ben.core.recovery_hold(&secret, now()).unwrap().0;
                ben.core.recovery_create(&held, None, now())
            }
            .err(),
            ben.core.recovery_remove(&device, None, now()).err(),
        ];
        assert_eq!(signed, [Some(Error::DeviceNotActive); 4]);
        assert_eq!(told(&mut ben, &all[..1], now()), Err(Error::ListOlder));
        told(&mut ben, &all, now()).unwrap();
        ben = ben.again();
        assert_eq!(ben.core.state(), DeviceState::Active, "turn {turn}");
        assert_eq!(ben.core.own_list(now()).unwrap(), own);
    }
    queue.text(&ben.seal(1, "still here").unwrap());
    assert_eq!(bodies(&ann.read(&queue)), ["still here"]);

    // Taken off its own list in the meantime, with its id in the false one: it is removed.
    let gone = ben.again().core.list_replace(now()).unwrap().signed.entry;
    let longer: Vec<_> = all.iter().copied().chain([&gone]).collect();
    told(&mut ben, &[&false_first(BEN, id).0 .0], now()).unwrap();
    assert_eq!(ben.core.state(), DeviceState::Replaced);
    told(&mut ben, &longer, now()).unwrap();
    assert_eq!(ben.core.state(), DeviceState::Removed);
    // And stays so, on every list there is.
    told(&mut ben, &[&false_first(BEN, id).0 .0], now()).unwrap();
    told(&mut ben, &longer, now()).unwrap();
    assert_eq!(ben.again().core.state(), DeviceState::Removed);
}

/// However many false ones there were, the list this device came onto is not forgotten, nor its length.
#[test]
fn many_false_lists_do_not_make_the_own_one_shorter() {
    let mut ben = Phone::new(BEN);
    longer_list(&mut ben, 2);
    let own = ben.core.own_list(now()).unwrap();
    for _ in 0..1_010 {
        let (false_one, _) = false_first(BEN, id_of([9; 16]));
        told(&mut ben, &[&false_one.0], now()).unwrap();
    }
    ben = ben.again();
    let all = ben.entries.clone();
    let all: Vec<_> = all.iter().collect();
    assert_eq!(told(&mut ben, &all[..1], now()), Err(Error::ListOlder));
    assert_eq!(ben.core.state(), DeviceState::Replaced);
    told(&mut ben, &all, now()).unwrap();
    assert_eq!(ben.core.state(), DeviceState::Active);
    assert_eq!(ben.core.own_list(now()).unwrap(), own);
}

/// A new beginning while the server shows a false list ends both: the false one and the one before it.
#[test]
fn a_reset_on_a_false_list_ends_the_true_one_as_well() {
    let mut ben = Phone::new(BEN);
    let before = ben.entries[0].clone();
    let id = ben.core.name().device;
    told(&mut ben, &[&false_first(BEN, id).0 .0], now()).unwrap();
    let reset = ben.core.list_reset(now()).unwrap().entry;
    ben.core.list_accepted(&reset, now()).unwrap();
    ben.keep();
    ben = ben.again();
    assert_eq!(ben.core.state(), DeviceState::Active);
    assert_eq!(told(&mut ben, &[&before], now()), Err(Error::ListOlder));
    told(&mut ben, &[&false_first(BEN, id).0 .0], now()).unwrap();
    assert_eq!(told(&mut ben, &[&before], now()), Err(Error::ListOlder));
    assert_eq!(ben.core.state(), DeviceState::Replaced);
    told(&mut ben, &[&reset], now()).unwrap();
    assert_eq!(ben.core.state(), DeviceState::Active);
}

fn all_of(phone: &Phone) -> Vec<Raw> {
    phone.entries.iter().cloned().map(Raw).collect()
}

/// The own list as well: the server gives a device the list of before, or two of them.
#[test]
fn a_device_does_not_forget_its_own_list_either() {
    let mut ben = Phone::new(BEN);
    let mut thief = ben.again();
    longer_list(&mut ben, 1);
    longer_list(&mut thief, 2);
    let own = ben.core.own_list(now()).unwrap();
    let false_one = &Phone::new(BEN).entries[0].clone();
    let one = ben.entries[0].clone();
    let refused = told(&mut ben, &[false_one, &one], now());
    assert_eq!(refused, Err(Error::ListOlder));
    // The entry it began with, said to be taken once more.
    ben.core.list_accepted(&one, now()).unwrap();
    ben.keep();
    assert_eq!(ben.core.own_list(now()).unwrap(), own);
    assert!(ben.core.list_accepted(false_one, now()).is_err());
    assert_eq!(ben.core.own_list(now()).unwrap(), own);
    assert_eq!(ben.core.list_own_from(0), all_of(&ben));
    // Somebody with its keys signs another entry: this is found and stays.
    let seen = told(&mut ben, &[&one, &thief.entries[1]], now()).unwrap();
    assert_eq!(seen.state, ContactState::Fraud);
    let all = ben.entries.clone();
    told(&mut ben, &all.iter().collect::<Vec<_>>(), now()).unwrap();
    for phone in [&ben, &ben.again()] {
        assert_eq!(phone.core.contact(&BEN.0, now()).state, ContactState::Fraud);
        assert_eq!(phone.core.own_list(now()).unwrap(), own);
    }
    // Nor is anything of it given back to a server that has lost entries.
    assert!(ben.core.list_own_from(0).is_empty());
    // Nothing more is built on a list there are two of. Writing goes on.
    let passkey = PasskeySecret::Prf {
        credential: "Y3JlZGVudGlhbA".into(),
        output: Raw(vec![7; 32]),
    };
    let made = {
        let held = ben.core.recovery_hold(&passkey, now()).unwrap().0;
        ben.core.recovery_create(&held, None, now())
    }
    .map(|_| ());
    assert_eq!(made, Err(Error::OwnListFraud));
    let mut other = Core::open(BEN.0, Class::Web, key(), Vec::new(), None).unwrap();
    other.begin(now()).unwrap();
    let code = other.link_show(&all_of(&ben), now()).unwrap();
    let read = ben.core.link_read(&code.text, &code.offer.0, now());
    assert_eq!(read.map(|_| ()), Err(Error::OwnListFraud));
    assert_eq!(ben.core.state(), DeviceState::Active);
    // A new identity begins without it, and the old one never comes back.
    let reset = ben.core.list_reset(now()).unwrap().entry;
    ben.core.list_accepted(&reset, now()).unwrap();
    ben.keep();
    let mut ben = ben.again();
    assert_eq!(ben.core.contact(&BEN.0, now()).state, ContactState::Known);
    assert!(told(&mut ben, &[&one], now()).is_err());
    assert_eq!(ben.core.state(), DeviceState::Active);
}

/// A thief signs an entry with a time far ahead, or the clock of this device is far behind. The one is not
/// taken, the other waits; nobody is accused, and with a right clock the same entry is good.
#[test]
fn an_entry_from_days_ahead_waits_and_accuses_nobody() {
    let (mut ann, mut ben, _) = accepted();
    let late = now() + 10 * DAY;
    let passkey = PasskeySecret::Prf {
        credential: "Y3JlZGVudGlhbA".into(),
        output: Raw(vec![1; 32]),
    };
    let made = {
        let held = ben.core.recovery_hold(&passkey, late).unwrap().0;
        ben.core.recovery_create(&held, None, late)
    }
    .unwrap();
    let (made, sealed) = (made.made.signed.entry, made.passkey.sealed);
    ben.core.list_accepted(&made, late).unwrap();
    let one = ben.entries[0].clone();
    let all = [&one, &made];
    let known = ann.core.contact(&BEN.0, now());
    assert_eq!(
        told(&mut ann, &all, now()).map(|_| ()).unwrap_err().code(),
        "list_ahead"
    );
    assert_eq!(
        told(&mut ann, &all, late - 2 * DAY - 1).unwrap_err().code(),
        "list_ahead"
    );
    assert_eq!(ann.core.contact(&BEN.0, now()), known);
    // The server lets a day pass: a device takes what stands there, also with a clock a day behind.
    let seen = told(&mut ann, &all, late - 2 * DAY).unwrap();
    assert_eq!(seen.list.unwrap().number, 2);
    // What was taken once is not looked at by the clock again.
    let seen = told(&mut ann, &all, now()).unwrap();
    assert_ne!(seen.state, ContactState::Fraud);
    // Somebody who is met for the first time.
    let mut cat = Phone::new(CAT);
    assert_eq!(
        told(&mut cat, &[&one], now() - 3 * DAY).unwrap_err().code(),
        "list_ahead"
    );
    assert_eq!(cat.core.contact(&BEN.0, now()).state, ContactState::None);
    // The own list goes on when the own clock is behind again.
    without_passkey(&mut ben, (1, sealed)).unwrap();
}

fn a_change() -> ChangeInput {
    ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: vec![],
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    }
}
/// Ben has not said yes: he is asked, and nothing leaves his device, also when it starts anew.
fn is_asked(ben: &mut Phone) {
    *ben = ben.again();
    assert_eq!(ben.state(), ChatState::Request);
    assert_eq!(ben.seal(90, "from nobody").err(), Some(Error::Held));
    let change = ben.core.chat_change(a_change());
    assert_eq!(change.err(), Some(Error::Held));
}
fn loses_a_change(ben: &mut Phone, to: u64) {
    let brief = ben.core.chat_skip(&CHAT.0, to, true, now()).unwrap();
    ben.keep();
    assert_eq!(brief.state, ChatState::Broken);
    *ben = ben.again();
    assert_eq!(ben.seal(90, "from nobody").err(), Some(Error::Held));
}

/// A server that loses a change on purpose, or a stranger who begins anew, must not say yes for Ben.
#[test]
fn a_request_stays_one_through_every_period_the_other_side_begins() {
    let (mut ann, mut ben, _) = pair();
    is_asked(&mut ben);
    loses_a_change(&mut ben, 2);
    let prepared = begin_again(&mut ann, &mut ben, 2, 2).unwrap();
    let brief = join_again(&mut ben, &prepared, 2, 3).unwrap();
    assert_eq!(brief.state, ChatState::Request);
    is_asked(&mut ben);
    // Without a loss as well, and after a second one.
    let prepared = begin_again(&mut ann, &mut ben, 3, 3).unwrap();
    join_again(&mut ben, &prepared, 3, 4).unwrap();
    is_asked(&mut ben);
    loses_a_change(&mut ben, 5);
    let prepared = begin_again(&mut ann, &mut ben, 4, 5).unwrap();
    join_again(&mut ben, &prepared, 4, 6).unwrap();
    is_asked(&mut ben);
    // The words he is asked with can be read, and his yes opens the chat.
    let text = ann.seal(1, "do you know me").unwrap();
    let words = Envelope {
        chat: CHAT,
        period: 4,
        place: 7,
        kind: EnvelopeKind::Text,
        message: Some(text.message),
        bytes: text.envelope,
    };
    assert_eq!(open(&mut ben, words), "do you know me");
    is_asked(&mut ben);
    let brief = ben
        .core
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
    assert_eq!(brief.state, ChatState::Active);
    ben.keep();
    ben = ben.again();
    ben.seal(2, "now I do").unwrap();
}

#[test]
fn a_request_stays_one_when_the_device_was_taken_out_and_in_again() {
    let (mut ann, mut ben, mut queue) = pair();
    let device = ben.core.name().into();
    let change = ann.core.chat_change(ChangeInput {
        add: vec![ben.package()],
        remove: vec![device],
        ..a_change()
    });
    let change = change.unwrap();
    ann.keep();
    queue.change(&change);
    assert_eq!(bodies(&ben.read(&queue)), ["out"]);
    ben = ben.again();
    assert_eq!(ben.state(), ChatState::Out);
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
    join_again(&mut ben, &prepared, 1, 2).unwrap();
    is_asked(&mut ben);
}

/// The other devices of Ben would take a start of his own for his yes.
#[test]
fn a_chat_that_waits_for_a_yes_begins_nothing() {
    let (mut ann, mut ben, _) = pair();
    // Neither where it stands, nor after a loss, nor once the device is out.
    let refused = begin_again(&mut ben, &mut ann, 2, 1);
    assert_eq!(refused.err(), Some(Error::Held));
    is_asked(&mut ben);
    loses_a_change(&mut ben, 2);
    let refused = begin_again(&mut ben, &mut ann, 2, 2);
    assert_eq!(refused.err(), Some(Error::Held));
    ben = ben.again();
    assert_eq!(ben.state(), ChatState::Broken);
    // With the yes it goes, and Ann, who began it all, goes on.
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
    let prepared = begin_again(&mut ben, &mut ann, 2, 2).unwrap();
    ben = ben.again();
    ben.seal(1, "hello").unwrap();
    let brief = join_again(&mut ann, &prepared, 2, 3).unwrap();
    assert_eq!(brief.state, ChatState::Active);
}

/// Ann comes back with another phone and other keys: she is no more accepted than before.
#[test]
fn a_request_stays_one_when_the_other_person_has_a_new_identity() {
    let (_, mut ben, _) = pair();
    let mut again = Phone::new(ANN);
    again.learn(&ben);
    ben.learn(&again);
    is_asked(&mut ben);
    loses_a_change(&mut ben, 2);
    let prepared = begin_again(&mut again, &mut ben, 2, 2).unwrap();
    join_again(&mut ben, &prepared, 2, 3).unwrap();
    is_asked(&mut ben);
}

#[test]
fn a_yes_counts_in_a_chat_that_has_to_begin_anew_first() {
    let (mut ann, mut ben, _) = pair();
    loses_a_change(&mut ben, 2);
    let brief = ben
        .core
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
    assert_eq!(brief.state, ChatState::Broken);
    ben.keep();
    ben = ben.again();
    let prepared = begin_again(&mut ann, &mut ben, 2, 2).unwrap();
    let brief = join_again(&mut ben, &prepared, 2, 3).unwrap();
    assert_eq!(brief.state, ChatState::Active);
    ben.seal(1, "hello").unwrap();
}

/// Texts of Ann with a change of hers in the middle, as the server gives them.
fn a_page(ann: &mut Phone, queue: &mut Queue) -> Vec<Envelope> {
    let from = queue.0.len() as u64;
    for number in 1..=4 {
        queue.text(&ann.seal(number, "before the change").unwrap());
        ann.read(queue);
    }
    queue.change(&ann.renew());
    ann.read(queue);
    for number in 5..=7 {
        queue.text(&ann.seal(number, "after the change").unwrap());
    }
    (from + 1..=queue.0.len() as u64)
        .map(|place| queue.at(place))
        .collect()
}

#[test]
fn a_page_is_read_like_its_envelopes_one_by_one_wherever_the_application_ends() {
    let (mut ann, ben, mut queue) = accepted();
    let page = a_page(&mut ann, &mut queue);
    assert_eq!(ben.reads_like_singles(&page), 8);
}

/// The server spoils one place: the first, one in the middle, that of the change, or the last.
#[test]
fn a_refused_envelope_costs_no_other_one_of_its_page() {
    let (mut ann, ben, mut queue) = accepted();
    let good = a_page(&mut ann, &mut queue);
    let spoil: [&dyn Fn(&mut Envelope); 5] = [
        &|one| one.bytes.0[200] ^= 1,
        &|one| one.bytes.0.truncate(9),
        &|one| one.period = 2,
        &|one| one.message = one.message.map(|_| CHAT),
        // The text of another place, which comes once more in its own.
        &|one| (one.bytes, one.message) = (good[6].bytes.clone(), good[6].message),
    ];
    for at in 0..good.len() {
        for spoil in spoil {
            let (mut ann, mut queue) = (ann.again(), Queue(queue.0.clone()));
            let mut page: Vec<Envelope> = (2..=9).map(|place| queue.at(place)).collect();
            spoil(&mut page[at]);
            let was = &good[at];
            if (&page[at].bytes, page[at].message, page[at].period) == (&was.bytes, was.message, 1)
            {
                continue;
            }
            assert_eq!(ben.reads_like_singles(&page), 8, "spoiled at {at}");
            // The others came through, and the chat goes on with the next one.
            let mut ben = ben.again();
            let read = ben.core.chat_open_page(&page, now()).unwrap();
            ben.keep();
            ann.read(&queue);
            let is_text = |item: &&Item| matches!(item, Item::Text { .. });
            let texts = read.items.iter().filter(is_text).count();
            if at == 4 {
                assert_eq!((texts, read.status.state), (4, ChatState::Broken));
                continue;
            }
            assert_eq!(texts, 6);
            let mut ben = ben.again();
            queue.text(&ann.seal(9, "and on").unwrap());
            assert_eq!(bodies(&ben.read(&queue)), ["and on"]);
        }
    }
}

/// A list that is missing stops the page there: what came before counts, and it goes on once it is known.
#[test]
fn a_page_stops_where_a_list_is_missing() {
    let (mut ann, mut ben, mut queue) = accepted();
    queue.text(&ann.seal(1, "from the first phone").unwrap());
    ann.read(&queue);
    longer_list(&mut ann, 1);
    let change = ann.renew();
    queue.change(&change);
    ann.read(&queue);
    queue.text(&ann.seal(2, "with a longer list").unwrap());
    let page: Vec<Envelope> = (2..=4).map(|place| queue.at(place)).collect();
    assert_eq!(ben.reads_like_singles(&page), 1);
    let read = ben.core.chat_open_page(&page, now()).unwrap();
    ben.keep();
    assert_eq!(read.stopped, Some(Error::ListOlder));
    assert_eq!(bodies(&read.items), ["from the first phone"]);
    ben.learn(&ann);
    let rest = ben.core.chat_open_page(&page[1..], now()).unwrap();
    assert_eq!((rest.items.len(), rest.stopped), (2, None));
}

#[test]
fn a_page_holds_one_chat_and_at_least_one_envelope() {
    let (mut ann, mut ben, mut queue) = accepted();
    let mut page = a_page(&mut ann, &mut queue);
    page[3].chat = CAT;
    let refused = |read: Result<OpenedPage, Error>| read.map(|_| ()).unwrap_err();
    assert_eq!(
        refused(ben.core.chat_open_page(&page, now())),
        Error::Malformed
    );
    assert_eq!(
        refused(ben.core.chat_open_page(&[], now())),
        Error::Malformed
    );
    assert_eq!(bodies(&ben.read(&queue)).len(), 8);
}
