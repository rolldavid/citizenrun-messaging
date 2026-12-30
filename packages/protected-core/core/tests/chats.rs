//! Chats of two people from the first key on, with a server that keeps bytes and an order. Everything
//! goes through the calls an app makes.

use std::collections::BTreeMap;

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput, Record};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::state::DeviceState;
use serde_json::{json, Value};
use zeroize::Zeroizing;

const ANN: Uid = Uid([0xa1; 16]);
const BEN: Uid = Uid([0xb2; 16]);
const CHAT: Uid = Uid([0xc3; 16]);

/// The library compares the lifetime of a package with the clock of the computer.
fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}

struct Phone {
    core: Core,
    store: BTreeMap<String, Vec<u8>>,
    /// The entries of the own list, as the server has them.
    entries: Vec<Vec<u8>>,
}

type Stored = (EnvelopeKind, Option<Uid>, Vec<u8>);
/// What stands at each place. A start has no bytes.
#[derive(Default)]
struct Queue(Vec<Option<Stored>>);

impl Queue {
    fn at(&self, place: u64) -> Envelope {
        let (kind, message, bytes) = self.0[place as usize - 1].clone().unwrap();
        Envelope {
            chat: CHAT,
            period: 1,
            place,
            kind,
            message,
            bytes: Raw(bytes),
        }
    }
    fn text(&mut self, sealed: &SealedText) {
        self.0.push(Some((
            EnvelopeKind::Text,
            Some(sealed.message),
            sealed.envelope.0.clone(),
        )));
    }
    fn change(&mut self, change: &PreparedChange) {
        self.0
            .push(Some((EnvelopeKind::Change, None, change.change.0.clone())));
    }
}

fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}

impl Phone {
    fn new(account: Uid) -> Self {
        let core = Core::open(account.0, Class::Ios, key(), Vec::new(), None).unwrap();
        let mut phone = Self {
            core,
            store: BTreeMap::new(),
            entries: Vec::new(),
        };
        phone.core.begin(now()).unwrap();
        let first = phone.core.list_first(now()).unwrap().entry;
        phone.core.list_accepted(&first, now()).unwrap();
        phone.entries.push(first);
        phone.keep();
        assert_eq!(phone.core.state(), DeviceState::Active);
        phone
    }

    fn keep(&mut self) {
        for write in self.core.take_writes() {
            match write.value {
                Some(value) => self.store.insert(write.key, value.0),
                None => self.store.remove(&write.key),
            };
        }
    }

    /// What a copy of the stored records and their key can do.
    fn again(&self) -> Self {
        let records = |chats: bool| -> Vec<Record> {
            let of = self
                .store
                .iter()
                .filter(|(key, _)| key.starts_with("chat/") == chats);
            of.map(|(key, value)| Record {
                key: key.clone(),
                value: Raw(value.clone()),
            })
            .collect()
        };
        let account = self.core.account();
        let mut core = Core::open(account, Class::Ios, key(), records(false), None).unwrap();
        let chat = records(true);
        if !chat.is_empty() {
            core.chat_load(CHAT.0, chat, now()).unwrap();
        }
        Self {
            core,
            store: self.store.clone(),
            entries: self.entries.clone(),
        }
    }

    fn learn(&mut self, other: &Phone) {
        let input = LearnInput {
            account: Uid(other.core.account()),
            entries: other.entries.iter().cloned().map(Raw).collect(),
            proof: None,
            handle: None,
            now: now(),
        };
        self.core.learn(input).unwrap();
        self.keep();
    }

    fn package(&mut self) -> DevicePackage {
        let (package, _, _) = self.core.packages(1, false, now()).unwrap().remove(0);
        self.keep();
        let name = self.core.name();
        DevicePackage {
            account: Uid(name.account),
            device: Uid(name.device),
            package: Raw(package),
        }
    }

    fn seal(&mut self, message: u8, body: &str) -> Result<SealedText, Error> {
        let sealed = self.core.chat_seal(SealInput {
            chat: CHAT,
            message: Uid([message; 16]),
            time: now(),
            reply_to: None,
            content: json!({ "t": "text", "body": body, "files": [] }).to_string(),
            files: Vec::new(),
        });
        self.keep();
        sealed
    }

    /// Reads everything it has not read, and stores after each.
    fn read(&mut self, queue: &Queue) -> Vec<Item> {
        let from = self.core.brief(&CHAT.0, now()).unwrap().place;
        (from + 1..=queue.0.len() as u64)
            .map(|place| {
                let (item, _) = self.core.chat_open(queue.at(place), now()).unwrap();
                self.keep();
                item
            })
            .collect()
    }

    fn renew(&mut self) -> PreparedChange {
        let input = ChangeInput {
            chat: CHAT,
            add: vec![],
            remove: vec![],
            roster: vec![],
            now: now(),
        };
        let change = self.core.chat_change(input).unwrap();
        self.keep();
        change
    }

    fn state(&self) -> ChatState {
        self.core.brief(&CHAT.0, now()).unwrap().state
    }
}

fn start(ann: &mut Phone, packages: Vec<DevicePackage>) -> Result<PreparedStart, Error> {
    let role = |account| RoleOf {
        account,
        role: Role::Member,
    };
    let started = ann.core.chat_start(StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(ANN), role(BEN)],
        packages,
        previous_place: None,
        now: now(),
    });
    ann.keep();
    started.map(|(prepared, _)| prepared)
}

fn join_input(prepared: &PreparedStart, device: Uid) -> JoinInput {
    let invitation = prepared.invitation.as_ref().unwrap();
    let ours = invitation
        .devices
        .iter()
        .find(|one| one.device == device)
        .unwrap();
    JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: ours.secrets.clone(),
        tree: invitation
            .tree
            .iter()
            .map(|piece| piece.bytes.clone())
            .collect(),
        roster: invitation.roster.clone(),
        place: 1,
        expected: Expected {
            chat: CHAT,
            kind: Kind::Dm,
            period: 1,
            people: Some(vec![ANN, BEN]),
        },
        now: now(),
    }
}

/// Two people in one chat; the start stands at place 1.
fn pair() -> (Phone, Phone, Queue) {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    ben.learn(&ann);
    let package = ben.package();
    let prepared = start(&mut ann, vec![package.clone()]).unwrap();
    ann.core.chat_started(&CHAT.0, now()).unwrap();
    ann.keep();
    ben.core
        .chat_join(join_input(&prepared, package.device))
        .unwrap();
    ben.keep();
    (ann, ben, Queue(vec![None]))
}

fn accepted() -> (Phone, Phone, Queue) {
    let (ann, mut ben, queue) = pair();
    ben.core.chat_accept(&CHAT.0, now()).unwrap();
    ben.keep();
    (ann, ben, queue)
}

fn bodies(items: &[Item]) -> Vec<String> {
    let body = |content: &String| {
        let content: Value = serde_json::from_str(content).unwrap();
        content["body"].as_str().unwrap().to_owned()
    };
    items
        .iter()
        .map(|item| match item {
            Item::Text { content, .. } => body(content),
            Item::Change { is_own, .. } => format!("change, own {is_own}"),
            Item::Out { .. } => "out".to_owned(),
            Item::Unreadable { error, .. } => format!("unreadable: {error}"),
        })
        .collect()
}

fn missing(item: &Item) -> u32 {
    match item {
        Item::Text { missing_before, .. } => *missing_before,
        _ => panic!("no text"),
    }
}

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
    ben.core.chat_accept(&CHAT.0, now()).unwrap();
    queue.text(&ben.seal(2, "hello back").unwrap());
    // Ann reads her own text at its place, too.
    assert_eq!(bodies(&ann.read(&queue)), ["hello", "hello back"]);
    assert_eq!(bodies(&ben.read(&queue)), ["hello back"]);
    println!("a short text is {} bytes", hello.envelope.0.len());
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
    package.device = Uid([9; 16]);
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
    ann.core.chat_unsent(&CHAT.0, Uid([3; 16])).unwrap();
    ann.core.chat_unsent(&CHAT.0, Uid([3; 16])).unwrap();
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
    ben.core.chat_dropped(&CHAT.0).unwrap();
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
    let entry = ben.core.list_replace(now()).unwrap().entry;
    ben.core.list_accepted(&entry, now()).unwrap();
    ben.entries.push(entry);
    ann.learn(&ben);
    assert_eq!(ann.state(), ChatState::ChangeNeeded);
    assert_eq!(ann.seal(1, "held").err(), Some(Error::Held));
    let needed = ann
        .core
        .chat_status(&CHAT.0, now())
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
            chat: CHAT,
            period: 1,
            epoch: 0,
            place: 2,
            invitation: change.invitation,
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
    let entry = ben.core.list_replace(now()).unwrap().entry;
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
    envelope.message = Some(Uid([8; 16]));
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
    refuses(&|i| i.expected.chat = Uid([7; 16]));
    refuses(&|i| i.expected.kind = Kind::Group);
    refuses(&|i| i.expected.period = 2);
    refuses(&|i| i.expected.people = Some(vec![BEN, Uid([7; 16])]));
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
        let message = Some(Uid([1; 16]));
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
            chat: Uid([4; 16]),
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
    let status = ann.core.chat_status(&CHAT.0, now()).unwrap();
    let needed = status.needed.unwrap();
    assert_eq!(needed.remove[0].device.0, ben.core.name().device);
    assert_eq!(needed.add[0].device.0, again.core.name().device);
    assert_eq!(ann.seal(2, "are you back").err(), Some(Error::Held));
    let change = ann.core.chat_change(ChangeInput {
        chat: CHAT,
        add: vec![again.package()],
        remove: needed.remove,
        roster: vec![],
        now: now(),
    });
    let change = change.unwrap();
    ann.keep();
    queue.change(&change);
    ann.read(&queue);

    again.learn(&ann);
    let prepared = PreparedStart {
        chat: CHAT,
        period: 1,
        place: 0,
        epoch: 0,
        invitation: change.invitation,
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

#[test]
fn a_file_goes_with_a_text_and_opens_on_the_other_side() {
    let (mut ann, mut ben, mut queue) = accepted();
    let (stream, _) = ann.core.file_seal(9).unwrap();
    let sealed = ann.core.file_piece(stream, b"a picture").unwrap();
    let handle = ann.core.file_sealed(stream).unwrap();
    let input = |message: u8, files: Vec<Raw>| SealInput {
        chat: CHAT,
        message: Uid([message; 16]),
        time: now(),
        reply_to: None,
        content: json!({ "t": "text", "body": null, "files": [{
            "kind": "photo", "file": 0, "thumb": null, "name": null, "contentType": "image/webp",
            "bytes": 9, "width": 1, "height": 1, "durationMs": null
        }] })
        .to_string(),
        files,
    };
    queue.text(
        &ann.core
            .chat_seal(input(1, vec![Raw(handle.clone())]))
            .unwrap(),
    );
    ann.keep();
    let Item::Text { files, .. } = ben.read(&queue).remove(0) else {
        panic!("no text")
    };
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
}
