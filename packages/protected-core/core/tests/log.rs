//! The log of keys: what makes a list count, what a device finds under its own name, and two logs.

use std::collections::HashMap;

use openmls_basic_credential::SignatureKeyPair;
use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, HandleProof, LearnInput, OwnLog};
use protected_core::crypto::Crypto;
use protected_core::error::{Error, Result};
use protected_core::json::{Hex, Raw, Uid};
use protected_core::limits::{DAY, LOG_STATE_FRESH};
use protected_core::lists::{hash_of, Class};
use protected_core::log::*;
use protected_core::recovery::PasskeySecret;
use protected_core::text::LogState;
use protected_core::wire::id_of;
use protected_core::wire::Hash;
use serde::{Deserialize, Serialize};
use serde_json::json;
use zeroize::Zeroizing;

const ANN: Uid = Uid(id_of([0xa1; 16]));
const BEN: Uid = Uid(id_of([0xb2; 16]));
const CHAT: Uid = Uid(id_of([0xc3; 16]));

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}

/// A log whose proofs are plain words, with real signatures of its states. The proofs of `akd` have
/// tests of their own, and the last tests here use them.
struct Server {
    crypto: Crypto,
    keys: SignatureKeyPair,
    /// Its own key, which hides the names and by which it is known.
    vrf: [u8; 32],
    state: LogState,
    time: u64,
}
#[derive(Serialize, Deserialize)]
struct Words {
    name: LogName,
    state: LogState,
    /// The newest first.
    values: Vec<(Option<LogValue>, u64)>,
    newest: u64,
}
struct Reads;
impl Reads {
    fn read(state: &LogState, name: &LogName, proof: &[u8]) -> Result<Words> {
        let words: Words = serde_json::from_slice(proof).map_err(|_| Error::LogProofInvalid)?;
        if words.name != *name || words.state != *state {
            return Err(Error::LogProofInvalid);
        }
        Ok(words)
    }
}
impl KeyLog for Reads {
    fn lookup(&self, state: &LogState, name: &LogName, proof: &[u8]) -> Result<LogEntry> {
        let (value, epoch) = Self::read(state, name, proof)?.values[0];
        Ok(LogEntry { value, epoch })
    }
    fn history(
        &self,
        state: &LogState,
        name: &LogName,
        proof: &[u8],
        known: Option<u64>,
    ) -> Result<History> {
        let words = Self::read(state, name, proof)?;
        if known.is_some_and(|known| words.newest < known) {
            return Err(Error::LogProofInvalid);
        }
        let entry = |(value, epoch)| LogEntry { value, epoch };
        Ok(History {
            entries: words.values.into_iter().map(entry).collect(),
            newest: words.newest,
        })
    }
}

const VRF: [u8; 32] = [4; 32];
fn state(epoch: u64, root: u8) -> LogState {
    LogState {
        epoch,
        root: Hex([root; 32]),
    }
}
fn account(of: Uid) -> LogName {
    LogName::Account { account: of }
}
fn handle(text: &str) -> LogName {
    LogName::Handle {
        handle: text.to_owned(),
    }
}
fn holds(of: Uid) -> Option<LogValue> {
    Some(LogValue::Handle { account: of })
}

impl Server {
    fn new() -> Self {
        let crypto = Crypto::default();
        Self {
            keys: crypto.new_keys().unwrap(),
            crypto,
            vrf: VRF,
            state: state(10, 10),
            time: now(),
        }
    }
    fn keys(&self) -> LogKeys {
        let reserve = self.crypto.new_keys().unwrap();
        LogKeys {
            vrf: Raw(self.vrf.to_vec()),
            first: state(3, 3),
            signers: vec![
                Raw(reserve.public().to_vec()),
                Raw(self.keys.public().to_vec()),
            ],
        }
    }
    fn open(&self, of: Uid) -> Core {
        let log = Log::with(&self.keys(), Box::new(Reads)).unwrap();
        let key = Zeroizing::new([5; 32]);
        let mut core = Core::open(of.0, Class::Ios, key, Vec::new(), Some(log)).unwrap();
        core.begin(now()).unwrap();
        core
    }
    fn signed(&self) -> SignedState {
        let content = state_content(&self.vrf, &self.state, self.time);
        let signature = self.crypto.sign(&self.keys, "log state", &content);
        SignedState {
            state: self.state,
            time: self.time,
            signer: Hex(self.crypto.hash(self.keys.public()).unwrap()),
            signature: Raw(signature.unwrap()),
        }
    }
    fn history(&self, name: &LogName, newest: u64, values: &[Option<LogValue>]) -> LogProof {
        let words = Words {
            name: name.clone(),
            state: self.state,
            values: values.iter().map(|value| (*value, 5)).collect(),
            newest,
        };
        LogProof {
            kind: ProofType::History,
            signed: self.signed(),
            bytes: Raw(serde_json::to_vec(&words).unwrap()),
        }
    }
    fn lookup(&self, name: &LogName, value: Option<LogValue>) -> LogProof {
        LogProof {
            kind: ProofType::Lookup,
            ..self.history(name, 1, &[value])
        }
    }
    /// The next epoch, with a time of its own.
    fn next(&mut self) {
        let epoch = self.state.epoch + 1;
        self.state = state(epoch, epoch as u8);
    }
}

/// A device with a list, and its entries.
struct Phone {
    core: Core,
    of: Uid,
    entries: Vec<Raw>,
}
impl Phone {
    fn new(server: &Server, of: Uid) -> Self {
        Self::at(server, of, now())
    }
    fn at(server: &Server, of: Uid, time: u64) -> Self {
        let mut core = server.open(of);
        let entry = core.list_first(time).unwrap().entry;
        core.list_accepted(&entry, time).unwrap();
        Self {
            core,
            of,
            entries: vec![Raw(entry)],
        }
    }
    fn hash(&self, number: usize) -> Hash {
        hash_of(&Crypto::default(), &self.entries[number - 1].0).unwrap()
    }
    /// What an honest log says of this list at that number.
    fn value(&self, number: usize) -> Option<LogValue> {
        Some(LogValue::Account {
            identity: Hex(self.hash(1)),
            number: number as u32,
            list_hash: Hex(self.hash(number)),
        })
    }
    fn learn(&mut self, from: &Phone, proof: Option<LogProof>) -> Result<()> {
        self.learn_of(from.of, from.entries.clone(), proof, None)
    }
    fn learn_of(
        &mut self,
        of: Uid,
        entries: Vec<Raw>,
        proof: Option<LogProof>,
        handle: Option<HandleProof>,
    ) -> Result<()> {
        let input = LearnInput {
            account: of,
            entries,
            proof,
            handle,
            now: now(),
        };
        self.core.learn(input).map(|_| ())
    }
    fn own(&mut self, proof: &LogProof) -> Result<OwnLog> {
        let name = account(self.of);
        let (result, _) = self.core.log_own(&name, proof, now())?;
        Ok(result)
    }
    /// Another entry of the own list: a recovery key needs no second device.
    fn grow(&mut self) {
        let passkey = PasskeySecret::Prf {
            credential: "Y3JlZGVudGlhbA".into(),
            output: Raw(vec![9; 32]),
        };
        let made = {
            let held = self.core.recovery_hold(&passkey, now()).unwrap().0;
            self.core.recovery_create(&held, None, now())
        }
        .unwrap();
        self.core
            .list_accepted(&made.made.signed.entry, now())
            .unwrap();
        self.entries.push(Raw(made.made.signed.entry));
    }
}

#[test]
fn the_first_keys_of_a_person_count_when_the_log_names_them() {
    let server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    let ben_is = account(BEN);
    let named = server.lookup(&ben_is, ben.value(1));

    assert_eq!(ann.learn(&ben, None), Err(Error::LogProofInvalid));
    let other = Phone::new(&server, BEN);
    let false_one = server.lookup(&ben_is, other.value(1));
    assert_eq!(
        ann.learn(&ben, Some(false_one)),
        Err(Error::LogProofInvalid)
    );
    let gone = server.lookup(&ben_is, None);
    assert_eq!(ann.learn(&ben, Some(gone)), Err(Error::LogProofInvalid));
    let of_ann = server.lookup(&account(ANN), ben.value(1));
    assert_eq!(ann.learn(&ben, Some(of_ann)), Err(Error::LogProofInvalid));

    // The handle has to lead to the same account.
    let by = |value| {
        Some(HandleProof {
            handle: "ben".to_owned(),
            proof: server.lookup(&handle("ben"), value),
        })
    };
    let entries = ben.entries.clone();
    for value in [None, holds(ANN)] {
        let learned = ann.learn_of(BEN, entries.clone(), Some(named.clone()), by(value));
        assert_eq!(learned, Err(Error::LogProofInvalid));
    }
    assert!(ann.core.log_newest().is_none());
    ann.learn_of(BEN, entries, Some(named), by(holds(BEN)))
        .unwrap();
    assert_eq!(ann.core.log_newest(), Some(server.state));
}

#[test]
fn a_list_is_as_new_as_the_log_says() {
    let mut server = Server::new();
    let (mut ann, mut ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    let old = ben.entries.clone();
    ben.grow();
    server.next();

    // The server keeps the new entry back, and the log says that there is one.
    let newest = server.lookup(&account(BEN), ben.value(2));
    let kept_back = ann.learn_of(BEN, old, Some(newest.clone()), None);
    assert_eq!(kept_back, Err(Error::ListOlder));
    // An entry that did not reach the log yet is one all the same.
    let behind = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(behind)).unwrap();
    ann.learn(&ben, Some(newest)).unwrap();
    // The log names another entry under a number that is known: there are two lists.
    let mut other = ben.value(2);
    if let Some(LogValue::Account { list_hash, .. }) = &mut other {
        *list_hash = Hex([1; 48]);
    }
    let two = server.lookup(&account(BEN), other);
    assert_eq!(ann.learn(&ben, Some(two)), Err(Error::ListFraud));
}

#[test]
fn a_state_counts_with_the_signature_of_the_log_alone() {
    let server = Server::new();
    let mut ann = Phone::new(&server, ANN);
    let good = server.history(&account(ANN), 1, &[ann.value(1)]);
    let mut check = |change: &dyn Fn(&mut SignedState)| {
        let mut proof = good.clone();
        change(&mut proof.signed);
        ann.own(&proof)
    };
    let invalid = Err(Error::LogProofInvalid);
    assert_eq!(check(&|s| s.time += 1), invalid);
    assert_eq!(check(&|s| s.signature.0[9] ^= 1), invalid);
    assert_eq!(check(&|s| s.signature.0.clear()), invalid);
    assert_eq!(check(&|s| s.signer.0[0] ^= 1), invalid);
    assert_eq!(check(&|s| s.state.root.0[0] ^= 1), invalid);
    assert_eq!(check(&|s| s.state.epoch += 1), invalid);
    // A server with a key of its own.
    let other = Server::new();
    let own = other.signed();
    assert_eq!(check(&move |s| *s = own.clone()), invalid);
    assert_eq!(check(&|_| ()), Ok(OwnLog::Fine));

    // Without a log every proof is refused, and so is a word on an epoch.
    let mut core =
        Core::open(ANN.0, Class::Ios, Zeroizing::new([5; 32]), Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let looked = core.log_lookup(&account(ANN), &good, now());
    assert_eq!(looked, Err(Error::LogProofInvalid));
    assert_eq!(core.log_settle(&good.signed), Err(Error::LogProofInvalid));
}

#[test]
fn an_old_state_is_asked_for_again_and_another_one_is_two_logs() {
    let mut server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    let before = server.lookup(&account(BEN), ben.value(1));
    server.next();
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    let newest = ann.core.log_newest();
    // Older than what is known, and older than half a day would be.
    assert_eq!(ann.learn(&ben, Some(before)), Err(Error::ListOlder));
    server.time = now() - LOG_STATE_FRESH - 60;
    let old = server.lookup(&account(BEN), ben.value(1));
    assert_eq!(ann.learn(&ben, Some(old)), Err(Error::ListOlder));
    server.time = now() - LOG_STATE_FRESH + 60;
    let late = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(late)).unwrap();
    // From before the first state the application knows, and another one in its place.
    let mut cat = Phone::new(&server, Uid(id_of([7; 16])));
    server.state = state(2, 2);
    let early = server.lookup(&account(BEN), ben.value(1));
    assert_eq!(cat.learn(&ben, Some(early)), Err(Error::ListOlder));
    server.state = state(3, 4);
    let other = server.lookup(&account(BEN), ben.value(1));
    assert_eq!(cat.learn(&ben, Some(other)), Err(Error::LogSplit));
    // The same epoch with another root, signed by the log itself.
    server.state = state(11, 99);
    let split = server.lookup(&account(BEN), ben.value(1));
    assert_eq!(ann.learn(&ben, Some(split)), Err(Error::LogSplit));
    assert_eq!(ann.core.log_newest(), newest);
}

#[test]
fn the_own_name_holds_the_own_entries() {
    let mut server = Server::new();
    let mut ann = Phone::new(&server, ANN);
    let name = account(ANN);
    ann.grow();
    assert_eq!(ann.core.log_checked(&name), None);
    let both = [ann.value(2), ann.value(1)];
    assert_eq!(ann.own(&server.history(&name, 2, &both)), Ok(OwnLog::Fine));
    assert_eq!(ann.core.log_checked(&name), Some(2));
    assert_eq!(ann.core.log_checked(&account(BEN)), None);

    // One that this device has not learned yet: first the list, then the log again.
    server.next();
    let mut unknown = ann.value(2);
    if let Some(LogValue::Account {
        number, list_hash, ..
    }) = &mut unknown
    {
        *number = 3;
        *list_hash = Hex([3; 48]);
    }
    let later = server.history(&name, 3, &[unknown]);
    assert_eq!(ann.own(&later), Err(Error::ListOlder));
    assert_eq!(ann.core.log_checked(&name), Some(2));

    // One under a number of the list that is not the one of the list.
    let mut wrong = ann.value(2);
    if let Some(LogValue::Account { list_hash, .. }) = &mut wrong {
        *list_hash = Hex([3; 48]);
    }
    let foreign = Ok(OwnLog::ForeignEntry);
    assert_eq!(ann.own(&server.history(&name, 3, &[wrong])), foreign);
    // It is found as well when a true one was put on top of it, and is told once.
    let hidden = [ann.value(2), wrong, ann.value(2)];
    let mut again = Phone::new(&server, ANN);
    again.grow();
    let hidden_again = [again.value(2), wrong, again.value(2)];
    assert_eq!(again.own(&server.history(&name, 4, &hidden_again)), foreign);
    assert_eq!(
        ann.own(&server.history(&name, 4, &hidden)),
        Ok(OwnLog::Fine)
    );
}

#[test]
fn another_identity_is_foreign_unless_the_own_one_took_its_place() {
    let server = Server::new();
    let (mut ann, thief) = (Phone::new(&server, ANN), Phone::new(&server, ANN));
    let name = account(ANN);
    // The own identity came after another one, whose entries stand below.
    let after = [ann.value(1), thief.value(1)];
    assert_eq!(ann.own(&server.history(&name, 2, &after)), Ok(OwnLog::Fine));
    // Later somebody else writes there, and hides it under a second own entry.
    let foreign = Ok(OwnLog::ForeignEntry);
    let hidden = [ann.value(1), thief.value(1), ann.value(1)];
    assert_eq!(ann.own(&server.history(&name, 4, &hidden)), foreign);
    assert_eq!(
        ann.own(&server.history(&name, 5, &[thief.value(1)])),
        foreign
    );
    assert_eq!(ann.own(&server.history(&name, 6, &[None])), foreign);

    // A device that has just begun anew: the log still holds what was before, as often as it looks.
    let mut fresh = Phone::new(&server, ANN);
    let before = server.history(&name, 2, &after);
    assert_eq!(fresh.own(&before), Ok(OwnLog::Fine));
    assert_eq!(fresh.own(&before), Ok(OwnLog::Fine));
    assert_eq!(fresh.core.log_checked(&name), None);
}

#[test]
fn a_log_that_stands_still_says_nothing_about_the_list() {
    let mut server = Server::new();
    let name = account(ANN);
    let before = Phone::new(&server, ANN);
    let mut ann = Phone::at(&server, ANN, now() - 3 * DAY);
    let old = [before.value(1)];
    // By this device's clock the entry is three days old. The state is of the day of the entry.
    server.time = now() - 3 * DAY + 60;
    let still = server.history(&name, 1, &old);
    assert_eq!(ann.own(&still), Err(Error::ListOlder));
    // The state is of now, and the entry should be in it.
    server.time = now();
    let lacking = server.history(&name, 1, &old);
    assert_eq!(ann.own(&lacking), Ok(OwnLog::NotThereYet));
    server.next();
    let there = server.history(&name, 2, &[ann.value(1), before.value(1)]);
    assert_eq!(ann.own(&there), Ok(OwnLog::Fine));
}

#[test]
fn a_handle_may_have_been_another_persons_before() {
    let mut server = Server::new();
    let mut ann = Phone::new(&server, ANN);
    let mut check = |server: &Server, name: &str, newest: u64, values: &[Option<LogValue>]| {
        let name = handle(name);
        let proof = server.history(&name, newest, values);
        let (result, found) = ann.core.log_own(&name, &proof, now()).unwrap();
        assert_eq!(found.len(), values.len());
        (result, ann.core.log_checked(&name))
    };
    let before = [holds(ANN), None, holds(BEN)];
    assert_eq!(check(&server, "ann", 3, &before), (OwnLog::Fine, Some(3)));
    let again = check(&server, "ANN", 3, &[holds(ANN)]);
    assert_eq!(again, (OwnLog::Fine, Some(3)));
    // Now it leads to somebody else, or to nobody, although it is still the own one.
    server.next();
    let foreign = [holds(BEN)];
    let found = check(&server, "ann", 4, &foreign);
    assert_eq!(found, (OwnLog::ForeignEntry, Some(4)));
    let nobodys = check(&server, "ann", 5, &[None]);
    assert_eq!(nobodys, (OwnLog::NotThereYet, Some(5)));
    // Another handle is counted from its beginning, and the one before is forgotten.
    assert_eq!(
        check(&server, "ann.b", 1, &[holds(ANN)]),
        (OwnLog::Fine, Some(1))
    );
    assert_eq!(ann.core.log_checked(&handle("ann")), None);
    // Whoever has it when this device asks for the first time is somebody else.
    let mut core = server.open(ANN);
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    let proof = server.history(&handle("ann"), 1, &[holds(BEN)]);
    let (result, _) = core.log_own(&handle("ann"), &proof, now()).unwrap();
    assert_eq!(result, OwnLog::ForeignEntry);
}
/// Ann and Ben in one chat, each with the state of their own log.
fn chat(kind: Kind, server: &mut Server) -> (Phone, Phone) {
    let other = state(server.state.epoch, 77);
    chat_with(kind, server, other)
}
/// The same, and Ben knows this state alone.
fn chat_with(kind: Kind, server: &mut Server, of_ben: LogState) -> (Phone, Phone) {
    let (mut ann, mut ben) = (Phone::new(server, ANN), Phone::new(server, BEN));
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    server.state = of_ben;
    ben.learn(&ann, Some(server.lookup(&account(ANN), ann.value(1))))
        .unwrap();
    in_one_chat(kind, ann, ben)
}
fn in_one_chat(kind: Kind, mut ann: Phone, mut ben: Phone) -> (Phone, Phone) {
    let (package, _, _) = ben.core.packages(1, false, now()).unwrap().remove(0);
    let role = |account, role| RoleOf {
        account,
        role,
        since: None,
    };
    let lead = if kind == Kind::Group {
        Role::Owner
    } else {
        Role::Member
    };
    let input = StartInput {
        chat: CHAT,
        kind,
        period: 1,
        roster: vec![role(ANN, lead), role(BEN, Role::Member)],
        packages: vec![DevicePackage {
            account: BEN,
            device: Uid(ben.core.name().device),
            package: Raw(package),
        }],
        previous_place: None,
        is_accepted: false,
        invites: vec![BEN],
        roles_given: Vec::new(),
        now: now(),
    };
    let (prepared, _) = ann.core.chat_start(input).unwrap();
    ann.core
        .chat_started(&CHAT.0, prepared.attempt, now())
        .unwrap();
    let invitation = prepared.invitation.unwrap();
    let join = JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: invitation.devices[0].secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place: 1,
        expected: Expected {
            chat: CHAT,
            kind,
            period: 1,
            people: None,
        },
        now: now(),
    };
    ben.core.chat_join(join).unwrap();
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
    (ann, ben)
}
fn seal(from: &mut Phone, place: u64) -> Raw {
    let sealed = from.core.chat_seal(SealInput {
        chat: CHAT,
        message: Uid(id_of([place as u8; 16])),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: json!({ "t": "text", "body": "hello", "files": [] }).to_string(),
        files: Vec::new(),
    });
    sealed.unwrap().envelope
}
fn open(to: &mut Phone, place: u64, bytes: &Raw) -> Result<(Item, u64)> {
    let envelope = Envelope {
        chat: CHAT,
        period: 1,
        place,
        kind: EnvelopeKind::Text,
        message: Some(Uid(id_of([place as u8; 16]))),
        bytes: bytes.clone(),
    };
    let (item, brief) = to.core.chat_open(envelope, now())?;
    Ok((item, brief.place))
}

#[test]
fn two_people_who_were_shown_two_logs_find_out_when_they_write() {
    let (mut ann, mut ben) = chat(Kind::Dm, &mut Server::new());
    let bytes = seal(&mut ann, 2);
    for _ in 0..2 {
        let opened = open(&mut ben, 2, &bytes);
        assert_eq!(opened.map(|_| ()), Err(Error::LogSplit));
    }
    assert_eq!(ben.core.brief(&CHAT.0, now()).unwrap().place, 1);
}

/// A log that is begun anew has keys of its own, and an application names one log. Until everybody has the new one,
/// two people can go by two logs. Neither has lied, and no text is lost.
#[test]
fn people_whose_applications_name_different_logs_write_to_each_other() {
    for kind in [Kind::Dm, Kind::Group] {
        // The same epoch with another root, and one the other never saw.
        for epoch in [10, 11] {
            let server = Server::new();
            let other = Server {
                vrf: [77; 32],
                state: state(epoch, 77),
                ..Server::new()
            };
            let mut ann = Phone::new(&server, ANN);
            let mut ben = Phone::new(&other, BEN);
            ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
                .unwrap();
            ben.learn(&ann, Some(other.lookup(&account(ANN), ann.value(1))))
                .unwrap();
            let (mut ann, mut ben) = in_one_chat(kind, ann, ben);
            let first = seal(&mut ann, 2);
            for one in [&mut ann, &mut ben] {
                let (item, _) = open(one, 2, &first).unwrap();
                assert!(matches!(item, Item::Text { .. }), "{item:?}");
            }
            let answer = seal(&mut ben, 3);
            let (item, _) = open(&mut ann, 3, &answer).unwrap();
            assert!(matches!(item, Item::Text { .. }), "{item:?}");
            for one in [&ann, &ben] {
                assert!(one.core.log_unsettled().is_empty());
            }
        }
    }
}

#[test]
fn in_a_group_one_false_word_does_not_stop_the_others() {
    let (mut ann, mut ben) = chat(Kind::Group, &mut Server::new());
    let bytes = seal(&mut ann, 2);
    let (item, place) = open(&mut ben, 2, &bytes).unwrap();
    let Item::Unreadable { error, from, .. } = item else {
        panic!("{item:?}")
    };
    assert_eq!((error, place), ("log_split", 2));
    // The client counts how many say so.
    assert_eq!(from.map(|from| from.account), Some(ANN));
    let own = seal(&mut ben, 3);
    let (own, _) = open(&mut ben, 3, &own).unwrap();
    assert!(matches!(own, Item::Text { .. }));
}

#[test]
fn whoever_named_another_root_is_told_when_the_log_answers() {
    for is_other in [false, true] {
        let mut server = Server::new();
        let (mut ann, mut ben) = chat_with(Kind::Group, &mut server, state(11, 77));
        for place in 2..4 {
            let bytes = seal(&mut ann, place);
            let (item, _) = open(&mut ben, place, &bytes).unwrap();
            assert!(matches!(item, Item::Text { .. }));
        }
        let named = ben.core.log_unsettled().to_vec();
        // One word for each person in a chat, however many texts there are.
        assert_eq!(named.len(), 1);
        assert_eq!((named[0].chat, named[0].account), (CHAT, ANN));

        assert_eq!(named[0].state.epoch, 10);
        server.state = state(10, if is_other { 55 } else { 10 });
        let split = ben.core.log_settle(&server.signed()).unwrap();
        assert_eq!(split, if is_other { named } else { vec![] });
        assert!(ben.core.log_unsettled().is_empty());
        // Told once.
        assert_eq!(ben.core.log_settle(&server.signed()).unwrap(), []);
    }
}

#[test]
fn what_one_person_names_never_stands_against_the_word_of_the_log() {
    let mut server = Server::new();
    let (mut ann, mut ben) = chat_with(Kind::Group, &mut server, state(11, 77));
    let bytes = seal(&mut ben, 2);
    assert!(matches!(
        open(&mut ann, 2, &bytes).unwrap().0,
        Item::Text { .. }
    ));
    server.state = state(11, 33);
    let known = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(known)).unwrap();
    // The word of Ben is not forgotten by that, and the next one is known to be another.
    assert_eq!(ann.core.log_settle(&server.signed()).unwrap().len(), 1);
    let bytes = seal(&mut ben, 3);
    let (item, _) = open(&mut ann, 3, &bytes).unwrap();
    assert!(matches!(
        item,
        Item::Unreadable {
            error: "log_split",
            ..
        }
    ));
}

#[test]
fn a_state_named_in_a_text_is_settled_by_the_log() {
    let mut server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    // Of long ago, and from before the first one this application knows.
    server.state = state(2, 2);
    server.time = now() - 400 * DAY;
    let good = server.signed();
    ann.core.log_settle(&good).unwrap();
    assert_eq!(ann.core.log_newest().unwrap().epoch, 10);
    server.state = state(2, 9);
    assert_eq!(ann.core.log_settle(&server.signed()), Err(Error::LogSplit));
    let mut unsigned = good;
    unsigned.state = state(8, 8);
    assert_eq!(ann.core.log_settle(&unsigned), Err(Error::LogProofInvalid));
}

// ------------------------------------------------------------------------------ the proofs of akd

struct Vectors(HashMap<&'static str, &'static str>);
impl Vectors {
    fn read() -> Self {
        let lines = include_str!("../../../key-log/rust/check/tests/vectors.txt").lines();
        Self(lines.filter_map(|line| line.split_once(' ')).collect())
    }
    fn bytes(&self, name: &str) -> Vec<u8> {
        let text = self.0[name].as_bytes();
        let pairs = text
            .chunks(2)
            .map(|pair| std::str::from_utf8(pair).unwrap());
        pairs
            .map(|pair| u8::from_str_radix(pair, 16).unwrap())
            .collect()
    }
    fn state(&self, name: &str, epoch: u64) -> LogState {
        LogState {
            epoch,
            root: Hex(self.bytes(name).try_into().unwrap()),
        }
    }
    fn time(&self) -> u64 {
        self.0["time"].parse().unwrap()
    }
    fn open(&self) -> Core {
        let log = Log::new(&LogKeys {
            vrf: Raw(self.bytes("vrf")),
            first: self.state("root1", 1),
            signers: vec![Raw(self.bytes("signer"))],
        });
        let of: [u8; 16] = self.bytes("account").try_into().unwrap();
        let key = Zeroizing::new([5; 32]);
        let mut core = Core::open(of, Class::Ios, key, Vec::new(), Some(log.unwrap())).unwrap();
        let entry = core.list_first(self.time()).unwrap().entry;
        core.list_accepted(&entry, self.time()).unwrap();
        core
    }
    fn proof(&self, kind: ProofType, bytes: &str) -> LogProof {
        let signer = Crypto::default().hash(&self.bytes("signer")).unwrap();
        LogProof {
            kind,
            signed: SignedState {
                state: self.state("root3", 3),
                time: self.time(),
                signer: Hex(signer),
                signature: Raw(self.bytes("signature")),
            },
            bytes: Raw(self.bytes(bytes)),
        }
    }
}

#[test]
fn a_proof_of_the_real_log_is_read_with_its_signature() {
    let v = Vectors::read();
    let (mut core, time) = (v.open(), v.time());
    let ada = Uid(core.account());
    let proof = v.proof(ProofType::Lookup, "lookup3");
    let value = core.log_lookup(&account(ada), &proof, time).unwrap();
    assert!(matches!(value, Some(LogValue::Account { number: 3, .. })));
    let other = v.proof(ProofType::Lookup, "other_lookup3");
    let refused = core.log_lookup(&account(ada), &other, time);
    assert_eq!(refused, Err(Error::LogProofInvalid));

    // Her handle, which was somebody else's and then nobody's: that one is not shown.
    let proof = v.proof(ProofType::History, "handle_history3");
    let (result, found) = core.log_own(&handle("Ada.L"), &proof, time).unwrap();
    let values: Vec<_> = found.iter().map(|entry| entry.value).collect();
    assert_eq!((result, values), (OwnLog::Fine, vec![holds(ada), None]));
    assert_eq!(core.log_checked(&handle("ada.l")), Some(3));
    // Entries of an identity from before this device.
    let proof = v.proof(ProofType::History, "history3");
    let (result, found) = core.log_own(&account(ada), &proof, time).unwrap();
    assert_eq!((result, found.len()), (OwnLog::Fine, 3));
    // Another proof, name or signature.
    let mut unsigned = v.proof(ProofType::Lookup, "lookup3");
    unsigned.signed.time += 1;
    let refused = core.log_lookup(&account(ada), &unsigned, time);
    assert_eq!(refused, Err(Error::LogProofInvalid));
    let bens = core.log_lookup(&account(BEN), &v.proof(ProofType::Lookup, "lookup3"), time);
    assert_eq!(bens, Err(Error::LogProofInvalid));
}

#[test]
fn a_proof_with_a_changed_byte_or_of_noise_proves_nothing() {
    let v = Vectors::read();
    let (mut core, time) = (v.open(), v.time());
    let ada = account(Uid(core.account()));
    let good = v.proof(ProofType::Lookup, "lookup3").bytes.0;
    let history = v.proof(ProofType::History, "history3").bytes.0;
    let crypto = Crypto::default();
    // What comes out, or nothing. A changed byte the library never reads makes no difference.
    let mut proves = |kind: ProofType, bytes: Vec<u8>| {
        let mut proof = v.proof(kind, "lookup3");
        proof.bytes = Raw(bytes);
        let found = match kind {
            ProofType::Lookup => core
                .log_lookup(&ada, &proof, time)
                .map(|v| format!("{v:?}")),
            ProofType::History => core.log_own(&ada, &proof, time).map(|v| format!("{v:?}")),
        };
        found
            .map_err(|error| assert_eq!(error, Error::LogProofInvalid))
            .ok()
    };
    for (kind, bytes) in [(ProofType::Lookup, &good), (ProofType::History, &history)] {
        let honest = proves(kind, bytes.clone());
        assert!(honest.is_some());
        for len in (0..bytes.len()).step_by(41) {
            assert_eq!(proves(kind, bytes[..len].to_vec()), None, "{len} bytes");
        }
        let mut same = 0;
        for at in (0..bytes.len()).step_by(7) {
            let mut bad = bytes.clone();
            bad[at] ^= 1 << (at % 8);
            let found = proves(kind, bad);
            assert!(found.is_none() || found == honest, "byte {at}");
            same += u32::from(found.is_some());
        }
        println!("{same} changed bytes of {} are never read", bytes.len());
        for len in 0..500_usize {
            let noise: Vec<u8> = (0..len.div_ceil(32))
                .flat_map(|_| crypto.random::<32>().unwrap())
                .collect();
            assert_eq!(proves(kind, noise), None);
        }
        // Larger than any proof may be: refused before it is read.
        assert_eq!(proves(kind, vec![0; 300 * 1024]), None);
    }
}

#[test]
fn keys_that_are_none_open_no_core() {
    let v = Vectors::read();
    let keys = |vrf: usize, signers: usize| LogKeys {
        vrf: Raw(vec![1; vrf]),
        first: v.state("root1", 1),
        signers: vec![Raw(v.bytes("signer")); signers],
    };
    assert!(Log::new(&keys(32, 2)).is_ok());
    for bad in [keys(31, 1), keys(32, 0), keys(32, 5)] {
        assert_eq!(Log::new(&bad).err(), Some(Error::Malformed));
    }
}
