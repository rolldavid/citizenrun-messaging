//! The log of keys: what makes a list count, what a device finds under its own name, and two logs.

use std::collections::HashMap;

use openmls_basic_credential::SignatureKeyPair;
use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{
    Core, HandleProof, InLogView, LearnInput, Learned, LogSays, Named, OwnLog,
};
use protected_core::crypto::Crypto;
use protected_core::error::{Error, Result};
use protected_core::json::{Hex, Raw, Uid};
use protected_core::limits::{DAY, LOG_MISSES, LOG_MISS_APART, LOG_STATE_FRESH};
use protected_core::lists::{hash_of, Class};
use protected_core::log::*;
use protected_core::recovery::{Given, PasskeySecret, RecoverySetup, Restored};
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
    oldest: u64,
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
            oldest: words.oldest,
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
        self.history_from(name, 1, newest, values)
    }
    /// One that says of itself that it goes back to `oldest` and no further.
    fn history_from(
        &self,
        name: &LogName,
        oldest: u64,
        newest: u64,
        values: &[Option<LogValue>],
    ) -> LogProof {
        let words = Words {
            name: name.clone(),
            state: self.state,
            values: values.iter().map(|value| (*value, 5)).collect(),
            newest,
            oldest,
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
    fn learn(&mut self, from: &Phone, proof: Option<LogProof>) -> Result<Learned> {
        self.learn_of(from.of, from.entries.clone(), proof, None, now())
    }
    fn learn_of(
        &mut self,
        of: Uid,
        entries: Vec<Raw>,
        proof: Option<LogProof>,
        handle: Option<HandleProof>,
        now: u64,
    ) -> Result<Learned> {
        self.core.learn(LearnInput {
            account: of,
            entries,
            proof,
            handle,
            now,
        })
    }
    /// What the log says of Ben, as this device shows it.
    fn says(&self) -> LogSays {
        self.in_log().says
    }
    fn in_log(&self) -> InLogView {
        self.core.contact(&BEN.0, now()).log.unwrap()
    }
    fn own(&mut self, proof: &LogProof) -> Result<OwnLog> {
        let name = account(self.of);
        let (result, _) = self.core.log_own(&name, proof, now())?;
        Ok(result)
    }
    /// Another entry of the own list: a recovery key needs no second device.
    fn grow(&mut self) -> RecoverySetup {
        let made = {
            let held = self.core.recovery_hold(&passkey(), now()).unwrap().0;
            self.core.recovery_create(&held, None, now())
        }
        .unwrap();
        self.takes(&made.made.signed.entry);
        made
    }
    fn package(&mut self) -> DevicePackage {
        let (package, _, _) = self.core.packages(1, false, now()).unwrap().remove(0);
        DevicePackage {
            account: self.of,
            device: Uid(self.core.name().device),
            package: Raw(package),
        }
    }
    fn takes(&mut self, entry: &[u8]) {
        self.core.list_accepted(entry, now()).unwrap();
        self.entries.push(Raw(entry.to_vec()));
    }
}
fn passkey() -> PasskeySecret {
    PasskeySecret::Prf {
        credential: "credential".into(),
        output: Raw(vec![9; 32]),
    }
}
/// A new device comes by the passkey. `shown`: the list the server gives it.
fn comes_back(
    core: &mut Core,
    made: &RecoverySetup,
    shown: &[Raw],
    proof: Option<LogProof>,
) -> Result<Restored> {
    let (held, _) = core.recovery_hold(&passkey(), now()).unwrap();
    let copy = made.made.copy.as_ref().unwrap();
    let key = copy.keys.iter().find(|one| one.to == made.passkey.device);
    let given = Given {
        entries: shown.to_vec(),
        proof,
        passkey: &made.passkey.sealed.0,
        copies: vec![(copy.version, &key.unwrap().sealed.0[..])],
        fronts: Vec::new(),
    };
    core.recovery_restore(&held, given, None, now())
}

/// A server with a clock that the scene moves.
fn at(server: &mut Server, time: u64) -> u64 {
    server.time = time;
    server.next();
    time
}
fn handle_of(server: &Server, name: &str, value: Option<LogValue>) -> Option<HandleProof> {
    Some(HandleProof {
        handle: name.to_owned(),
        proof: Some(server.lookup(&handle(name), value)),
    })
}

#[test]
fn what_the_log_did_not_sign_stops_nobody() {
    let server = Server::new();
    let ben = Phone::new(&server, BEN);
    let good = server.lookup(&account(BEN), ben.value(1));
    let mut unsigned = good.clone();
    unsigned.signed.signature.0[9] ^= 1;
    let mut unknown = good.clone();
    unknown.signed.signer.0[0] ^= 1;
    let mut broken = good.clone();
    broken.bytes.0.truncate(5);
    let of_another = server.lookup(&account(ANN), ben.value(1));
    let proofs = [unsigned, unknown, broken, of_another];
    for proof in proofs.into_iter().map(Some).chain([None]) {
        let mut ann = Phone::new(&server, ANN);
        let learned = ann.learn(&ben, proof).unwrap();
        assert!(!learned.is_proved);
        assert_eq!(ann.says(), LogSays::Silent);
        assert!(ann.core.log_newest().is_none());
        // Also an entry more, and another identity.
        let fresh = Phone::new(&server, BEN);
        ann.learn(&fresh, None).unwrap();
        assert_eq!(ann.says(), LogSays::Silent);
    }
    let mut ann = Phone::new(&server, ANN);
    assert!(ann.learn(&ben, Some(good)).unwrap().is_proved);
    assert_eq!(ann.says(), LogSays::Agrees);
    assert_eq!(ann.core.log_newest(), Some(server.state));
}

#[test]
fn a_list_that_lacks_what_the_log_names_differs_until_it_is_there() {
    let mut server = Server::new();
    let (mut ann, mut ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    let old = ben.entries.clone();
    ben.grow();
    server.next();

    // The server keeps the new entry back, and the log says that there is one.
    let newest = server.lookup(&account(BEN), ben.value(2));
    ann.learn_of(BEN, old, Some(newest.clone()), None, now())
        .unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    // A server that falls silent now has not taken it back.
    ann.learn_of(BEN, Vec::new(), None, None, now()).unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    ann.learn(&ben, Some(newest.clone())).unwrap();
    assert_eq!(ann.says(), LogSays::Agrees);

    // The log names another entry under a number that is known.
    let mut other = ben.value(2);
    if let Some(LogValue::Account { list_hash, .. }) = &mut other {
        *list_hash = Hex([1; 48]);
    }
    let two = server.lookup(&account(BEN), other);
    ann.learn(&ben, Some(two)).unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    ann.learn(&ben, Some(newest)).unwrap();
    assert_eq!(ann.says(), LogSays::Agrees);
}

#[test]
fn an_entry_that_the_log_does_not_have_yet_is_not_confirmed_and_stops_nobody_for_a_day() {
    let mut server = Server::new();
    let (mut ann, mut ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ben.grow();
    let begun = now();
    let behind = |server: &Server, ben: &Phone| server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(behind(&server, &ben))).unwrap();
    assert_eq!(ann.says(), LogSays::Silent);
    // A minute later it is there.
    let whole = server.lookup(&account(BEN), ben.value(2));
    ann.learn(&ben, Some(whole)).unwrap();
    assert_eq!(ann.says(), LogSays::Agrees);
    // And if it never comes, although the log goes on.
    for hours in [0, 8, 16] {
        let time = at(&mut server, begun + hours * 3_600);
        let proof = behind(&server, &ben);
        ann.learn_of(BEN, Vec::new(), Some(proof), None, time)
            .unwrap();
        assert_eq!(ann.says(), LogSays::Silent);
    }
    let time = at(&mut server, begun + DAY + 60);
    let proof = behind(&server, &ben);
    ann.learn_of(BEN, Vec::new(), Some(proof), None, time)
        .unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
}

#[test]
fn a_new_identity_may_be_a_day_ahead_of_the_log() {
    let mut server = Server::new();
    let before = Phone::new(&server, BEN);
    let begun = now();
    // Named is the one before, or nobody: a name that was given up.
    for named in [before.value(1), None] {
        let mut ann = Phone::new(&server, ANN);
        ann.learn(&before, Some(server.lookup(&account(BEN), before.value(1))))
            .unwrap();
        let ben = Phone::new(&server, BEN);
        let look = |server: &Server| Some(server.lookup(&account(BEN), named));
        for hours in [0, 1, 12, 23] {
            let time = at(&mut server, begun + hours * 3_600);
            let learned = ann
                .learn_of(BEN, ben.entries.clone(), look(&server), None, time)
                .unwrap();
            assert!(learned.is_proved);
            assert_eq!(ann.says(), LogSays::Silent);
        }
        let mut late = ann.core.contact(&BEN.0, now()).log.unwrap();
        assert_eq!(late.says, LogSays::Silent);
        let time = at(&mut server, begun + 25 * 3_600 + 60);
        ann.learn_of(BEN, Vec::new(), look(&server), None, time)
            .unwrap();
        late = ann.in_log();
        assert_eq!(late.says, LogSays::Differs);
        // Another identity again does not begin the day anew.
        let third = Phone::new(&server, BEN);
        ann.learn_of(BEN, third.entries.clone(), look(&server), None, time + 60)
            .unwrap();
        assert_eq!(ann.says(), LogSays::Differs);
        let time = at(&mut server, time + 120);
        let found = server.lookup(&account(BEN), third.value(1));
        ann.learn_of(BEN, Vec::new(), Some(found), None, time)
            .unwrap();
        assert_eq!(ann.says(), LogSays::Agrees);
        server.time = now();
    }
}

#[test]
fn a_handle_has_its_day_as_well_and_is_asked_for_once() {
    let mut server = Server::new();
    let begun = now();
    // Somebody else had it a minute ago, or nobody.
    for value in [holds(ANN), None] {
        let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
        let named = |server: &Server| Some(server.lookup(&account(BEN), ben.value(1)));
        let by = handle_of(&server, "ben", value);
        ann.learn_of(BEN, ben.entries.clone(), named(&server), by, begun)
            .unwrap();
        assert!(ann.in_log().is_handle_open);
        assert_eq!(ann.says(), LogSays::Silent);
        // What the list says does not answer for the handle.
        for hours in [9, 18, 27] {
            let time = at(&mut server, begun + hours * 3_600);
            let by = handle_of(&server, "ben", value);
            ann.learn_of(BEN, Vec::new(), named(&server), by, time)
                .unwrap();
            let over = hours > 24;
            let says = [LogSays::Silent, LogSays::Differs][usize::from(over)];
            assert_eq!(ann.says(), says);
        }
        let time = at(&mut server, begun + 28 * 3_600);
        let by = handle_of(&server, "ben", holds(BEN));
        ann.learn_of(BEN, Vec::new(), named(&server), by, time)
            .unwrap();
        assert_eq!(ann.says(), LogSays::Agrees);
        assert!(!ann.in_log().is_handle_open);
        server.time = now();
    }
    // Asked for while the log is silent: it stays open. Never asked for, as in a group: it is not missed.
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    let named = Some(server.lookup(&account(BEN), ben.value(1)));
    let wanted = HandleProof {
        handle: "ben".to_owned(),
        proof: None,
    };
    ann.learn_of(BEN, ben.entries.clone(), named.clone(), Some(wanted), begun)
        .unwrap();
    assert_eq!(
        (ann.says(), ann.in_log().is_handle_open),
        (LogSays::Silent, true)
    );
    let mut cat = Phone::new(&server, Uid(id_of([7; 16])));
    cat.learn(&ben, named).unwrap();
    assert_eq!(
        (cat.says(), cat.in_log().is_handle_open),
        (LogSays::Agrees, false)
    );
}

/// What a chat shows of a person is the server's word. Only the handle it shows now is held against the log, and
/// what the log said of another one is no answer.
#[test]
fn another_handle_has_to_be_confirmed_anew() {
    let mut server = Server::new();
    let begun = now();
    let ben = Phone::new(&server, BEN);
    // `None`: the server gives no proof for it.
    let asks = |ann: &mut Phone, server: &mut Server, hour: u64, name: &str, of: Option<Uid>| {
        let time = at(server, begun + hour * 3_600);
        let named = Some(server.lookup(&account(BEN), ben.value(1)));
        let proof = of.map(|of| server.lookup(&handle(name), holds(of)));
        let by = HandleProof {
            handle: name.to_owned(),
            proof,
        };
        let entries = ben.entries.clone();
        ann.learn_of(BEN, entries, named, Some(by), time).unwrap();
        ann.core.log_missed(&BEN.0, Named::Handle, time).unwrap();
        (ann.says(), ann.in_log().is_handle_open)
    };
    let agreed = (LogSays::Agrees, false);
    let open = (LogSays::Silent, true);
    let differs = (LogSays::Differs, true);
    for of in [None, Some(ANN)] {
        let mut ann = Phone::new(&server, ANN);
        assert_eq!(asks(&mut ann, &mut server, 0, "ben", Some(BEN)), agreed);
        // Silence about one that the log has confirmed says nothing, and neither does the way it is written.
        assert_eq!(asks(&mut ann, &mut server, 1, "Ben", None), agreed);
        assert_eq!(asks(&mut ann, &mut server, 2, "cat", of), open);
        assert_eq!(asks(&mut ann, &mut server, 14, "cat", of), open);
        // By turns with the true one, and with a third: it stays the same day.
        assert_eq!(asks(&mut ann, &mut server, 20, "ben", Some(BEN)), agreed);
        assert_eq!(asks(&mut ann, &mut server, 21, "dog", of), open);
        assert_eq!(asks(&mut ann, &mut server, 27, "cat", of), differs);
        // It ends with what the log confirms.
        assert_eq!(asks(&mut ann, &mut server, 28, "ben", Some(BEN)), agreed);
        // Whoever has another one each week has a day each time.
        let mut ann = Phone::new(&server, ANN);
        assert_eq!(asks(&mut ann, &mut server, 30, "ben", Some(BEN)), agreed);
        for (week, name) in [(1, "benny"), (2, "benji"), (3, "benno")] {
            let hour = week * 168;
            assert_eq!(asks(&mut ann, &mut server, hour, name, None), open);
            let later = asks(&mut ann, &mut server, hour + 5, name, Some(BEN));
            assert_eq!(later, agreed, "{name}");
        }
        server.time = now();
    }
    // The one on the screen went to somebody else.
    let mut ann = Phone::new(&server, ANN);
    assert_eq!(asks(&mut ann, &mut server, 0, "ben", Some(BEN)), agreed);
    assert_eq!(asks(&mut ann, &mut server, 24, "ben", Some(ANN)), open);
    assert_eq!(asks(&mut ann, &mut server, 36, "ben", Some(ANN)), open);
    assert_eq!(asks(&mut ann, &mut server, 49, "ben", Some(ANN)), differs);
}

#[test]
fn silence_about_one_name_counts_after_a_day_and_three_misses() {
    let mut server = Server::new();
    let ben = Phone::new(&server, BEN);
    let begun = now();
    let good = |server: &Server| Some(server.lookup(&account(BEN), ben.value(1)));
    let misses = |ann: &mut Phone, server: &mut Server, hours: &[u64], of: Named| {
        for hour in hours {
            let time = at(server, begun + hour * 3_600);
            // The log is there for somebody else.
            let proof = server.lookup(&account(ANN), ann.value(1));
            ann.core.log_lookup(&account(ANN), &proof, time).unwrap();
            ann.core.log_missed(&BEN.0, of, time).unwrap();
        }
        ann.says()
    };
    let met = |server: &mut Server| {
        server.time = begun;
        let mut ann = Phone::new(server, ANN);
        ann.learn(&ben, None).unwrap();
        ann
    };
    let list = Named::List;
    // Less than a day, or too few, or all at one moment.
    for hours in [
        &[0, 6, 12, 23][..],
        &[0, 30],
        &[0, 0, 0, 24],
        &[0, 1, 2, 25],
    ] {
        let mut ann = met(&mut server);
        let says = misses(&mut ann, &mut server, hours, list);
        assert_eq!(says, LogSays::Silent, "{hours:?}");
    }
    let mut ann = met(&mut server);
    let says = misses(&mut ann, &mut server, &[0, 12, 25], list);
    assert_eq!(says, LogSays::Differs);
    // It is over with the next proof that holds.
    let time = at(&mut server, begun + 26 * 3_600);
    ann.learn_of(BEN, Vec::new(), good(&server), None, time)
        .unwrap();
    assert_eq!(ann.says(), LogSays::Agrees);
    // And the day begins anew.
    let says = misses(&mut ann, &mut server, &[27, 31, 35, 50], list);
    assert_eq!(says, LogSays::Silent);
    let says = misses(&mut ann, &mut server, &[52], list);
    assert_eq!(says, LogSays::Differs);

    // The same for the handle, and only where one was asked for.
    let mut ann = met(&mut server);
    let handle = Named::Handle;
    let says = misses(&mut ann, &mut server, &[0, 12, 25], handle);
    assert_eq!(says, LogSays::Silent);
    let wanted = HandleProof {
        handle: "ben".to_owned(),
        proof: None,
    };
    ann.learn_of(BEN, Vec::new(), good(&server), Some(wanted), server.time)
        .unwrap();
    let says = misses(&mut ann, &mut server, &[26, 40, 51], handle);
    assert_eq!(says, LogSays::Differs);
    assert_eq!((LOG_MISSES, LOG_MISS_APART), (3, 3 * 3_600));
}

#[test]
fn a_log_that_is_silent_for_everybody_is_missed_by_nobody() {
    let server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ann.learn(&ben, None).unwrap();
    let begun = now();
    // No state at all, and then one that was the last for days.
    for (first, hours) in [(None, 0), (Some(()), 7)] {
        if first.is_some() {
            let proof = server.lookup(&account(ANN), ann.value(1));
            ann.core.log_lookup(&account(ANN), &proof, begun).unwrap();
        }
        for times in 0..5 {
            let time = begun + (hours + times * 24) * 3_600;
            ann.core.log_missed(&BEN.0, Named::List, time).unwrap();
        }
        assert_eq!(ann.says(), LogSays::Silent);
    }
    // And a device without the keys of a log says nothing about it.
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open(ANN.0, Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let entries = ben.entries.clone();
    let input = |proof| LearnInput {
        account: BEN,
        entries: entries.clone(),
        proof,
        handle: None,
        now: now(),
    };
    let proof = server.lookup(&account(BEN), ben.value(1));
    let refused = core.learn(input(Some(proof))).map(|_| ());
    assert_eq!(refused, Err(Error::LogProofInvalid));
    core.learn(input(None)).unwrap();
    assert!(core.contact(&BEN.0, now()).log.is_none());
}

#[test]
fn a_clock_that_was_wrong_makes_nobody_wait_for_ever() {
    let mut server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    ann.learn(&ben, None).unwrap();
    let begun = now();
    // A year ahead, and then right again: the day counts from then on.
    for (hours, says) in [
        (365 * 24, LogSays::Silent),
        (0, LogSays::Silent),
        (12, LogSays::Silent),
        (25, LogSays::Differs),
    ] {
        let time = at(&mut server, begun + hours * 3_600);
        let proof = server.lookup(&account(ANN), ann.value(1));
        ann.core.log_lookup(&account(ANN), &proof, time).unwrap();
        ann.core.log_missed(&BEN.0, Named::List, time).unwrap();
        assert_eq!(ann.says(), says, "{hours}");
    }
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
fn an_old_state_says_nothing_and_another_one_is_two_logs() {
    let mut server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    let before = server.lookup(&account(BEN), ben.value(1));
    server.next();
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    let newest = ann.core.log_newest();
    // Older than what is known, and older than half a day would be.
    assert!(!ann.learn(&ben, Some(before)).unwrap().is_proved);
    server.time = now() - LOG_STATE_FRESH - 60;
    let old = server.lookup(&account(BEN), ben.value(1));
    assert!(!ann.learn(&ben, Some(old)).unwrap().is_proved);
    server.time = now() - LOG_STATE_FRESH + 60;
    let late = server.lookup(&account(BEN), ben.value(1));
    assert!(ann.learn(&ben, Some(late)).unwrap().is_proved);
    assert_eq!(ann.says(), LogSays::Agrees);
    // From before the first state the application knows, and another one in its place.
    let mut cat = Phone::new(&server, Uid(id_of([7; 16])));
    server.state = state(2, 2);
    let early = server.lookup(&account(BEN), ben.value(1));
    assert!(!cat.learn(&ben, Some(early)).unwrap().is_proved);
    assert_eq!(cat.says(), LogSays::Silent);
    server.state = state(3, 4);
    let other = server.lookup(&account(BEN), ben.value(1));
    cat.learn(&ben, Some(other)).unwrap();
    assert_eq!(cat.says(), LogSays::Differs);
    // The same epoch with another root, signed by the log itself. That stays, whatever comes after it.
    server.state = state(11, 99);
    let split = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(split)).unwrap();
    assert_eq!(ann.core.log_newest(), newest);
    server.state = state(12, 12);
    let good = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(good)).unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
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

/// A proof of the newest entry alone holds, whatever is below it. Somebody else's entry would stay hidden for good, for
/// the next look begins where this one ended.
#[test]
fn a_first_look_takes_no_history_that_was_cut_short() {
    let server = Server::new();
    let (mut ann, thief) = (Phone::new(&server, ANN), Phone::new(&server, ANN));
    let name = account(ANN);
    let hidden = [ann.value(1), thief.value(1), ann.value(1)];
    for seen in 1..hidden.len() {
        let oldest = (hidden.len() - seen + 1) as u64;
        let short = server.history_from(&name, oldest, 3, &hidden[..seen]);
        assert_eq!(ann.own(&short), Err(Error::LogProofInvalid));
        assert_eq!(ann.core.log_checked(&name), None);
    }
    // The name was given up in between: the log gives nothing from before that, and the proof covers it all the same.
    let given_up = [ann.value(1), None];
    let short = server.history_from(&name, 2, 3, &given_up);
    assert_eq!(ann.own(&short), Err(Error::LogProofInvalid));
    let foreign = Ok(OwnLog::ForeignEntry);
    assert_eq!(ann.own(&server.history(&name, 3, &hidden)), foreign);

    // Later it goes back to the one that was checked last, and no further.
    let later = server.history_from(&name, 4, 4, &[ann.value(1)]);
    assert_eq!(ann.own(&later), Ok(OwnLog::Fine));

    // Nobody gets more than so many at once, and a name can have more.
    let mut again = Phone::new(&server, ANN);
    let many = vec![again.value(1); 60];
    let short = server.history_from(&name, 41, 99, &many[..59]);
    assert_eq!(again.own(&short), Err(Error::LogProofInvalid));
    let full = server.history_from(&name, 40, 99, &many);
    assert_eq!(again.own(&full), Ok(OwnLog::Fine));
}

#[test]
fn a_handle_that_had_many_holders_is_looked_at_like_any_other() {
    let server = Server::new();
    let mut ann = Phone::new(&server, ANN);
    let name = handle("ann");
    let values = [holds(ANN), None];
    let short = server.history_from(&name, 41, 99, &values);
    let refused = ann.core.log_own(&name, &short, now()).err();
    assert_eq!(refused, Some(Error::LogProofInvalid));
    let full = server.history_from(&name, 40, 99, &values);
    let (result, _) = ann.core.log_own(&name, &full, now()).unwrap();
    assert_eq!(result, OwnLog::Fine);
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
fn member(account: Uid, role: Role) -> RoleOf {
    RoleOf {
        account,
        role,
        since: None,
    }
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
    let lead = if kind == Kind::Group {
        Role::Owner
    } else {
        Role::Member
    };
    let input = StartInput {
        chat: CHAT,
        kind,
        period: 1,
        roster: vec![member(ANN, lead), member(BEN, Role::Member)],
        packages: vec![ben.package()],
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
    try_seal(from, place).unwrap().envelope
}
fn try_seal(from: &mut Phone, place: u64) -> Result<SealedText> {
    from.core.chat_seal(SealInput {
        chat: CHAT,
        message: Uid(id_of([place as u8; 16])),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: json!({ "t": "text", "body": "hello", "files": [] }).to_string(),
        files: Vec::new(),
    })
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

/// How a chat of these two stands for Ann.
fn stands(ann: &Phone) -> (ChatState, Option<HeldReason>, Option<Uid>) {
    let brief = ann.core.brief(&CHAT.0, now()).unwrap();
    let waits = brief.waits_for.first();
    let of = waits.and_then(|waits| waits.account);
    (brief.state, waits.map(|waits| waits.reason), of)
}

#[test]
fn a_chat_of_two_stops_while_the_log_names_another_list_and_goes_on_by_itself() {
    let mut server = Server::new();
    let (mut ann, mut ben) = chat_with(Kind::Dm, &mut server, state(11, 77));
    let old = ben.entries.clone();
    ben.grow();
    server.next();
    let newest = server.lookup(&account(BEN), ben.value(2));
    ann.learn_of(BEN, old, Some(newest.clone()), None, now())
        .unwrap();
    assert_eq!(
        stands(&ann),
        (ChatState::Held, Some(HeldReason::LogDiffers), Some(BEN))
    );
    let sealed = try_seal(&mut ann, 2);
    assert_eq!(sealed.err(), Some(Error::Held));
    // And no way around by a chat begun anew.
    let begun = ann.core.chat_start(StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 2,
        roster: [ANN, BEN].map(|who| member(who, Role::Member)).to_vec(),
        packages: vec![ben.package()],
        previous_place: Some(1),
        is_accepted: true,
        invites: vec![BEN],
        roles_given: Vec::new(),
        now: now(),
    });
    assert_eq!(begun.err(), Some(Error::Held));
    // What Ben writes is read meanwhile.
    let bytes = seal(&mut ben, 2);
    let (item, _) = open(&mut ann, 2, &bytes).unwrap();
    assert!(matches!(item, Item::Text { .. }));

    ann.learn(&ben, Some(newest)).unwrap();
    assert_eq!(stands(&ann), (ChatState::Active, None, None));
    seal(&mut ann, 3);
}

#[test]
fn two_signed_roots_stop_a_chat_of_two_for_good() {
    let mut server = Server::new();
    let (mut ann, ben) = chat_with(Kind::Dm, &mut server, state(11, 77));
    server.state = state(10, 66);
    let other = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(other)).unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    server.state = state(12, 12);
    let good = server.lookup(&account(BEN), ben.value(1));
    ann.learn(&ben, Some(good)).unwrap();
    assert_eq!(stands(&ann).1, Some(HeldReason::LogDiffers));
}

/// Both in one answer: one for the handle and one for the list.
#[test]
fn two_roots_in_one_answer_are_two_logs() {
    let mut server = Server::new();
    let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
    let by_handle = handle_of(&server, "ben", holds(BEN));
    server.state = state(server.state.epoch, 66);
    let proof = server.lookup(&account(BEN), ben.value(1));
    ann.learn_of(BEN, ben.entries.clone(), Some(proof), by_handle, now())
        .unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
}

#[test]
fn a_group_goes_on_and_takes_in_no_new_device_of_whoever_differs() {
    let mut server = Server::new();
    let (mut ann, mut ben) = chat_with(Kind::Group, &mut server, state(11, 77));
    let made = ben.grow();
    let mut tablet = server.open(BEN);
    let back = comes_back(&mut tablet, &made, &ben.entries, None).unwrap();
    ben.takes(&back.entry);
    tablet.list_accepted(&back.entry, now()).unwrap();
    server.next();
    let needed = |ann: &Phone| {
        let status = ann.core.chat_status(&CHAT.0, None, now()).unwrap();
        status
            .needed
            .map(|needed| (needed.add.len(), needed.remove.len()))
    };

    // The log names one entry more than the server shows, and the server shows the tablet.
    let mut more = ben.value(3);
    if let Some(LogValue::Account { number, .. }) = &mut more {
        *number = 4;
    }
    let more = server.lookup(&account(BEN), more);
    ann.learn(&ben, Some(more)).unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    assert_eq!(stands(&ann), (ChatState::Active, None, None));
    assert_eq!(needed(&ann), None);
    seal(&mut ann, 2);
    let (package, _, _) = tablet.packages(1, false, now()).unwrap().remove(0);
    let package = DevicePackage {
        account: BEN,
        device: Uid(tablet.name().device),
        package: Raw(package),
    };
    let add = || ChangeInput {
        chat: CHAT,
        add: vec![package.clone()],
        remove: Vec::new(),
        roster: Vec::new(),
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    assert!(ann.core.chat_change(add()).is_err());

    let whole = server.lookup(&account(BEN), ben.value(3));
    ann.learn(&ben, Some(whole)).unwrap();
    assert_eq!(needed(&ann), Some((1, 0)));
    let change = ann.core.chat_change(add()).unwrap();
    assert!(change.invitation.is_some());
}

#[test]
fn at_the_way_back_nothing_is_signed_against_the_word_of_the_log() {
    let mut server = Server::new();
    let mut ben = Phone::new(&server, BEN);
    let made = ben.grow();
    let old = ben.entries.clone();
    let named = server.lookup(&account(BEN), ben.value(2));
    let mut tablet = server.open(BEN);
    let back = comes_back(&mut tablet, &made, &old, None).unwrap();
    ben.takes(&back.entry);

    // The server shows the list and the copy of before the tablet.
    let longer = server.lookup(&account(BEN), ben.value(3));
    let mut another = ben.value(2);
    if let Some(LogValue::Account { list_hash, .. }) = &mut another {
        *list_hash = Hex([3; 48]);
    }
    let another = server.lookup(&account(BEN), another);
    let stranger = Phone::new(&server, BEN);
    let identity = server.lookup(&account(BEN), stranger.value(1));
    let first = server.keys().first;
    let refused = [
        (longer, Error::ListOlder),
        (another, Error::ListOlder),
        (identity, Error::LogBehind),
    ];
    let mut core = server.open(BEN);
    core.take_writes();
    for (proof, error) in refused {
        let came = comes_back(&mut core, &made, &old, Some(proof));
        assert_eq!(came.err(), Some(error));
        assert!(core.take_writes().is_empty(), "nothing is left of it");
    }
    let state_now = server.state;
    server.state = state(first.epoch, 99);
    let two = server.lookup(&account(BEN), ben.value(2));
    let came = comes_back(&mut core, &made, &old, Some(two));
    assert_eq!(came.err(), Some(Error::LogSplit));
    server.state = state_now;
    // With the true list it comes in, and knows the state from then on.
    let came = comes_back(&mut core, &made, &old, Some(named));
    assert!(came.is_ok());
    assert_eq!(core.log_newest(), Some(server.state));
}

/// The log is silent, behind, or has no entry of an account this new: nobody waits for it at the way back.
#[test]
fn a_log_that_says_nothing_keeps_nobody_from_coming_back() {
    let mut server = Server::new();
    let mut ben = Phone::new(&server, BEN);
    let made = ben.grow();
    let name = account(BEN);
    let behind = server.lookup(&name, ben.value(1));
    let none = server.lookup(&name, None);
    let mut unsigned = server.lookup(&name, ben.value(1));
    unsigned.signed.signature.0[3] ^= 1;
    server.time = now() - 2 * DAY;
    let old = server.lookup(&name, ben.value(1));
    for proof in [None, Some(behind), Some(none), Some(unsigned), Some(old)] {
        let mut core = server.open(BEN);
        comes_back(&mut core, &made, &ben.entries, proof).unwrap();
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

/// The server shows a false identity for 22 hours, the true one for a moment, then another false one.
#[test]
fn false_identities_by_turns_have_one_day_together() {
    let mut server = Server::new();
    let ben = Phone::new(&server, BEN);
    let mut ann = Phone::new(&server, ANN);
    let begun = now();
    let named = |server: &Server| Some(server.lookup(&account(BEN), ben.value(1)));
    ann.learn(&ben, named(&server)).unwrap();
    for day in 0..4 {
        let other = Phone::new(&server, BEN);
        for hours in [0, 4, 8, 12, 16, 20, 22] {
            let time = at(&mut server, begun + day * DAY + hours * 3_600 + 60);
            ann.learn_of(BEN, other.entries.clone(), named(&server), None, time)
                .unwrap();
            let is_over = day > 0;
            let says = if is_over {
                LogSays::Differs
            } else {
                LogSays::Silent
            };
            assert_eq!(ann.says(), says, "day {day}, hour {hours}");
        }
        let time = at(&mut server, begun + day * DAY + 23 * 3_600);
        ann.learn_of(BEN, ben.entries.clone(), named(&server), None, time)
            .unwrap();
        assert_eq!(ann.says(), LogSays::Agrees);
    }
}

/// Who really begins anew, several days running, has the whole day each time: the log named each of them.
#[test]
fn whoever_begins_anew_each_day_is_confirmed_each_day() {
    let mut server = Server::new();
    let ben = Phone::new(&server, BEN);
    let mut ann = Phone::new(&server, ANN);
    let begun = now();
    ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
        .unwrap();
    let mut named = ben.value(1);
    for day in 0..6 {
        let new = Phone::new(&server, BEN);
        for (seconds, says) in [(60, LogSays::Silent), (120, LogSays::Agrees)] {
            let time = at(&mut server, begun + day * DAY + seconds);
            let proof = Some(server.lookup(&account(BEN), named));
            ann.learn_of(BEN, new.entries.clone(), proof, None, time)
                .unwrap();
            assert_eq!(ann.says(), says);
            named = new.value(1);
        }
    }
}

/// Twice within minutes, so that the log never names the first one. It is no reason against whoever does it again in
/// another season.
#[test]
fn a_doubt_that_was_laid_aside_is_forgotten_after_a_month() {
    let mut server = Server::new();
    let begun = now();
    for (days, says) in [
        (29, LogSays::Differs),
        (32, LogSays::Silent),
        (300, LogSays::Silent),
    ] {
        server.time = begun;
        let (mut ann, ben) = (Phone::new(&server, ANN), Phone::new(&server, BEN));
        ann.learn(&ben, Some(server.lookup(&account(BEN), ben.value(1))))
            .unwrap();
        let [first, second, third] = [(); 3].map(|()| Phone::new(&server, BEN));
        for (one, named, seconds) in [
            (&first, ben.value(1), 60),
            (&second, second.value(1), 180),
            (&third, second.value(1), days * DAY),
            (&third, second.value(1), days * DAY + 4 * 3_600),
        ] {
            let time = at(&mut server, begun + seconds);
            let proof = Some(server.lookup(&account(BEN), named));
            ann.learn_of(BEN, one.entries.clone(), proof, None, time)
                .unwrap();
        }
        assert_eq!(ann.says(), says, "{days}");
    }
}

/// A chat that the log stopped is not opened by showing yet another identity.
#[test]
fn another_identity_does_not_end_what_the_log_said() {
    let mut server = Server::new();
    let (mut ann, mut ben) = chat_with(Kind::Dm, &mut server, state(11, 77));
    let old = ben.entries.clone();
    ben.grow();
    server.next();
    let newest = |server: &Server, ben: &Phone| server.lookup(&account(BEN), ben.value(2));
    let held = (ChatState::Held, Some(HeldReason::LogDiffers), Some(BEN));
    ann.learn_of(BEN, old, Some(newest(&server, &ben)), None, now())
        .unwrap();
    assert_eq!(stands(&ann), held);
    for other in [Phone::new(&server, BEN), Phone::new(&server, BEN)] {
        ann.learn_of(
            BEN,
            other.entries.clone(),
            Some(newest(&server, &ben)),
            None,
            now(),
        )
        .unwrap();
        assert_eq!(stands(&ann), held);
    }
    // One that the log names ends it: then it is the person who began anew.
    let new = Phone::new(&server, BEN);
    server.next();
    let proof = server.lookup(&account(BEN), new.value(1));
    ann.learn(&new, Some(proof)).unwrap();
    assert_eq!(ann.says(), LogSays::Agrees);
}

/// The log signed a time that lies ahead: it is no word about now, neither today nor when that day comes near.
#[test]
fn a_state_from_far_ahead_says_nothing_about_now() {
    let mut server = Server::new();
    let ben = Phone::new(&server, BEN);
    let mut ann = Phone::new(&server, ANN);
    server.time = now() + 400 * DAY;
    let far = server.lookup(&account(BEN), ben.value(1));
    for days in [0, 300, 399] {
        let time = now() + days * DAY;
        let learned = ann
            .learn_of(BEN, ben.entries.clone(), Some(far.clone()), None, time)
            .unwrap();
        assert!(!learned.is_proved, "after {days} days");
    }
    assert_eq!(ann.says(), LogSays::Silent);
}

/// A new period is made of those who were in the group. Who differs stays, and brings no new device.
#[test]
fn a_new_period_keeps_whoever_differs() {
    let mut server = Server::new();
    let (mut ann, mut ben) = chat_with(Kind::Group, &mut server, state(11, 77));
    let package = ben.package();
    ben.grow();
    let newest = server.lookup(&account(BEN), ben.value(2));
    ann.learn_of(BEN, Vec::new(), Some(newest), None, now())
        .unwrap();
    assert_eq!(ann.says(), LogSays::Differs);
    let start = |packages: Vec<DevicePackage>| StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 2,
        roster: vec![member(ANN, Role::Owner), member(BEN, Role::Member)],
        packages,
        previous_place: Some(1),
        is_accepted: true,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let (made, _) = ann.core.chat_start(start(vec![package])).unwrap();
    assert!(made.invitation.is_some());
}

/// Opens the same store with other keys of the log, as an app of another version does.
fn opened_with(ann: &mut Phone, log: Log) {
    let mut store = std::collections::BTreeMap::new();
    for write in ann.core.take_writes() {
        match write.value {
            Some(value) => drop(store.insert(write.key, value)),
            None => drop(store.remove(&write.key)),
        }
    }
    let records = store
        .into_iter()
        .filter(|(key, _)| !key.starts_with("chat/"))
        .map(|(key, value)| protected_core::core::Record { key, value });
    let records = records.collect();
    let key = Zeroizing::new([5; 32]);
    ann.core = Core::open(ANN.0, Class::Ios, key, records, Some(log)).unwrap();
    ann.core.begin(now()).unwrap();
}

/// What one log signed says nothing about another: its numbers begin again, and its roots are others.
#[test]
fn a_log_begun_anew_is_another_log_and_no_lie() {
    let mut server = Server::new();
    let (mut ann, ben) = chat_with(Kind::Dm, &mut server, state(11, 77));
    assert_eq!(ann.says(), LogSays::Agrees);
    server.vrf = [77; 32];
    let keys = LogKeys {
        first: state(1, 101),
        ..server.keys()
    };
    opened_with(&mut ann, Log::with(&keys, Box::new(Reads)).unwrap());
    assert_eq!(ann.says(), LogSays::Silent);
    assert_eq!(ann.core.log_newest(), None);
    for epoch in [4, 10, 12] {
        server.state = state(epoch, 140 + epoch as u8);
        let found = server.lookup(&account(BEN), ben.value(1));
        assert!(ann.learn(&ben, Some(found)).unwrap().is_proved);
        assert_eq!(ann.says(), LogSays::Agrees, "epoch {epoch}");
    }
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
