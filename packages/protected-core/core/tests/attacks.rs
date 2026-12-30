//! What a thief with a copy, a server that lies and a partner who sends rubbish can do to a chat of two.

mod pair;

use pair::*;
use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{ContactState, Core};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::recovery::PasskeySecret;

const DAY: u64 = 86_400;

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
    };
    let (prepared, _) = by.core.chat_start(StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period,
        roster: vec![role(ANN), role(BEN)],
        packages: vec![other.package()],
        previous_place: Some(after),
        now: now(),
    })?;
    by.core.chat_started(&CHAT.0, now())?;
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

#[test]
fn a_period_can_have_any_number_and_the_last_one_ends_nothing_by_an_overflow() {
    let (mut ann, mut ben, _) = accepted();
    for (period, place) in [(4_000_000_000, 2), (u32::MAX, 3)] {
        let prepared = begin_again(&mut ann, &mut ben, period, place - 1).unwrap();
        let brief = join_again(&mut ben, &prepared, period, place).unwrap();
        assert_eq!(brief.period, period);
        // A start that says another number than the server does not count.
        assert!(join_again(&mut ben, &prepared, period.wrapping_add(1), place).is_err());
    }
    assert!(ann.seal(1, "still here").is_ok());
    assert!(begin_again(&mut ann, &mut ben, u32::MAX, 4).is_err());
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
        Some(Uid([4; 16])),
        change.change.0.clone(),
    )));
    assert!(bodies(&ben.read(&queue))[0].starts_with("unreadable"));
    assert_eq!(ben.state(), ChatState::Active);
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
    assert!(start(&mut ann, vec![package(old)]).is_err());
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
            let (matches, _) = ann.core.compare(&BEN.0, Some(&code), now()).unwrap();
            assert!(matches);
        }
        for (phone, output) in [(&mut ben, 1), (&mut thief, 2)] {
            let passkey = PasskeySecret::Prf {
                credential: "Y3JlZGVudGlhbA".into(),
                output: Raw(vec![output; 32]),
            };
            let made = phone.core.recovery_create(&passkey, now()).unwrap();
            phone.core.list_accepted(&made.entry, now()).unwrap();
            phone.entries.push(made.entry);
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
