//! Every call of the interface with rubbish in every field. Each call of a true story is made first with
//! many changed inputs: none may end the program, a refused one changes nothing, and the true one works
//! afterwards. Whoever sends a list, a text, an invitation or a proof reaches the core only this way.

use std::collections::{BTreeMap, BTreeSet};

use protected_core::binding::{Binding, Kind, Person, Role, Roster};
use protected_core::core::{Core, Record};
use protected_core::error::Error;
use protected_core::json::{Hex, Raw, Uid};
use protected_core::limits::{COUNT_MAX, TURN_MAX};
use protected_core::lists::Class;
use protected_core::text::{read_content, LogWord, Marked, Seen, Text, TextAt};
use protected_core::tree::{cut_tree, cut_welcome, whole_tree};
use protected_core::wire::id_of;
use serde_json::{json, Value};
use zeroize::Zeroizing;

const ANN: &str = "0a000000-0000-4000-8000-00000000000a";
const BEN: &str = "0b000000-0000-4000-8000-00000000000b";
const OWN: &str = "0c000000-0000-4000-8000-00000000000c";
const CHAT: &str = "0d000000-0000-4000-8000-00000000000d";
const VARIANTS: u32 = 150;

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}

/// The same numbers in each run, so that a failure is found again.
struct Noise(u64);
impl Noise {
    fn next(&mut self) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        self.0 >> 33
    }
    fn below(&mut self, end: usize) -> usize {
        self.next() as usize % end.max(1)
    }
    fn bytes(&mut self, len: usize) -> Vec<u8> {
        (0..len).map(|_| self.next() as u8).collect()
    }
}

fn places<'a>(value: &'a mut Value, found: &mut Vec<&'a mut Value>, at: usize) {
    // One place for each run, as two of them cannot be held at once.
    fn count(value: &Value) -> usize {
        1 + match value {
            Value::Object(o) if !o.contains_key("$b") => o.values().map(count).sum(),
            Value::Array(a) => a.iter().map(count).sum(),
            _ => 0,
        }
    }
    if at == 0 {
        found.push(value);
        return;
    }
    let mut left = at - 1;
    let inner: Vec<&mut Value> = match value {
        Value::Object(o) if !o.contains_key("$b") => o.values_mut().collect(),
        Value::Array(a) => a.iter_mut().collect(),
        _ => return,
    };
    for one in inner {
        let size = count(one);
        if left < size {
            return places(one, found, left);
        }
        left -= size;
    }
}
fn size(value: &Value) -> usize {
    1 + match value {
        Value::Object(o) if !o.contains_key("$b") => o.values().map(size).sum(),
        Value::Array(a) => a.iter().map(size).sum(),
        _ => 0,
    }
}

fn bytes_of(value: &Value) -> Option<Vec<u8>> {
    let raw: Raw = serde_json::from_value(value.clone()).ok()?;
    Some(raw.0)
}
fn raw(bytes: Vec<u8>) -> Value {
    json!(Raw(bytes))
}

/// One place of the input is something else.
fn spoil(input: &Value, noise: &mut Noise) -> Value {
    let mut spoiled = input.clone();
    let at = noise.below(size(input));
    let mut found = Vec::new();
    places(&mut spoiled, &mut found, at);
    let place = found.remove(0);
    if let Some(mut bytes) = bytes_of(place) {
        let len = bytes.len();
        match noise.below(7) {
            0 if len > 0 => bytes[noise.below(len)] ^= 1 << noise.below(8),
            1 => bytes.truncate(noise.below(len)),
            2 => bytes.extend(noise.bytes(noise.0 as usize % 40)),
            3 => bytes = noise.bytes(noise.0 as usize % 400),
            // A part of it is noise, a length for instance.
            4 if len > 8 => {
                let from = noise.below(len - 8);
                bytes[from..from + 8].copy_from_slice(&noise.bytes(8));
            }
            5 if len > 4 => {
                let from = noise.below(len - 4);
                bytes[from..from + 4].fill(0xff);
            }
            _ => bytes.clear(),
        }
        *place = raw(bytes);
        return spoiled;
    }
    let wrong = [
        Value::Null,
        json!(0),
        json!(1),
        json!(-1),
        json!(1.5),
        json!(u32::MAX),
        json!(u64::MAX),
        json!(9_007_199_254_740_991_u64),
        json!(""),
        json!("\u{0}\u{1f600}"),
        json!([]),
        json!({}),
        json!(true),
        json!(BEN),
        json!("f".repeat(64)),
        raw(noise.bytes(33)),
    ];
    match (noise.below(3), &mut *place) {
        (0, Value::Array(all)) if !all.is_empty() => {
            let one = all[noise.below(all.len())].clone();
            all.push(one);
        }
        (0, Value::String(text)) if !text.is_empty() => {
            let kept = noise.below(text.chars().count());
            *text = text.chars().take(kept).collect();
        }
        (0, Value::Object(all)) if !all.is_empty() => {
            let key = all.keys().nth(noise.below(all.len())).unwrap().clone();
            all.remove(&key);
        }
        _ => *place = wrong[noise.below(wrong.len())].clone(),
    }
    spoiled
}

struct Phone {
    account: &'static str,
    core: Core,
    store: BTreeMap<String, Vec<u8>>,
    noise: Noise,
    /// What lives in the memory alone and is made again for each copy: open files, and a code just read.
    passing: Vec<(String, Value)>,
    /// How many changed inputs were refused, and how many went through all the same.
    refused: u32,
    taken: u32,
    /// What a passkey gave. Each copy holds it under a name of its own.
    secret: Option<Value>,
}
impl Phone {
    fn new(account: &'static str) -> Self {
        let core = open(account, &BTreeMap::new());
        Self {
            account,
            core,
            store: BTreeMap::new(),
            noise: Noise(u64::from(account.as_bytes()[1])),
            refused: 0,
            taken: 0,
            passing: Vec::new(),
            secret: None,
        }
    }
    fn copy(&self) -> Core {
        let mut copy = open(self.account, &self.store);
        for (name, input) in &self.passing {
            copy.call(name, input.clone()).unwrap();
        }
        copy
    }
    fn hold(&mut self, secret: &Value) -> Value {
        self.secret = Some(secret.clone());
        self.ask("recovery.hold", secret.clone())["value"]["held"].clone()
    }
    /// A copy, and the same input for it.
    fn copy_for(&self, input: &Value) -> (Core, Value) {
        let (mut copy, mut input) = (self.copy(), input.clone());
        if input.get("held").is_some() {
            let secret = self.secret.clone().unwrap();
            let held = copy.call("recovery.hold", secret).unwrap();
            input["held"] = held["value"]["held"].clone();
        }
        if input["touch"].is_object() {
            let secret = self.secret.clone().unwrap();
            let held = copy.call("recovery.hold", secret).unwrap();
            input["touch"]["held"] = held["value"]["held"].clone();
        }
        (copy, input)
    }
    fn ask(&mut self, name: &str, input: Value) -> Value {
        let (mut copy, mut of_copy) = self.copy_for(&input);
        for n in 0..VARIANTS {
            let spoiled = spoil(&of_copy, &mut self.noise);
            let is_other_time = spoiled.get("now") != input.get("now");
            let answer = copy.call(name, spoiled);
            match &answer {
                Ok(_) => self.taken += 1,
                Err(_) => self.refused += 1,
            }
            // What a passkey gave is gone as soon as its time is said to be over.
            let is_over = is_other_time && answer == Err(Error::PasskeyCancelled);
            if answer.is_ok() || is_over {
                (copy, of_copy) = self.copy_for(&input);
            }
            // A wrong piece ends its file. Else: once nothing but refusals came before it, the true call does what it did.
            if n % 50 == 49 && name != "files.piece" {
                let answer = copy.call(name, of_copy.clone());
                assert!(answer.is_ok(), "{name}: {answer:?}");
                (copy, of_copy) = self.copy_for(&input);
            }
        }
        if name.starts_with("files.") || name == "link.read" {
            self.passing.push((name.to_owned(), input.clone()));
        }
        let answer = self.core.call(name, input);
        let answer = answer.unwrap_or_else(|error| panic!("{name}: {error:?}"));
        for write in answer["writes"].as_array().unwrap() {
            let key = write["key"].as_str().unwrap().to_owned();
            match bytes_of(&write["value"]) {
                Some(value) => self.store.insert(key, value),
                None => self.store.remove(&key),
            };
        }
        answer
    }
    fn seal(&mut self, chat: &str, message: u8, content: Value) -> Value {
        self.ask(
            "chats.seal",
            json!({ "chat": chat, "message": Uid(id_of([message; 16])), "time": now(), "replyTo": null,
                "content": content.to_string(), "files": [] }),
        )
    }
    fn open(&mut self, chat: &str, place: u64, kind: &str, message: Option<u8>, bytes: &Value) {
        let message = message.map(|m| Uid(id_of([m; 16])));
        let envelope = json!({ "chat": chat, "period": 1, "place": place, "kind": kind,
            "message": message, "bytes": bytes });
        // By turns alone and as a page.
        let item = if place.is_multiple_of(2) {
            let input = json!({ "envelopes": [envelope], "now": now() });
            self.ask("chats.openPage", input)["items"][0].clone()
        } else {
            let input = json!({ "envelope": envelope, "now": now() });
            self.ask("chats.open", input)["item"].clone()
        };
        assert!(item["type"] != "unreadable" && item.is_object(), "{item}");
    }
}
fn open(account: &str, store: &BTreeMap<String, Vec<u8>>) -> Core {
    let of = |chat: &str| -> Vec<Record> {
        let records = store.iter();
        records
            .filter(|(key, _)| match key.strip_prefix("chat/") {
                Some(rest) => rest.starts_with(chat),
                None => chat.is_empty(),
            })
            .map(|(key, value)| Record {
                key: key.clone(),
                value: Raw(value.clone()),
            })
            .collect()
    };
    let id: Uid = serde_json::from_value(json!(account)).unwrap();
    let key = Zeroizing::new([5; 32]);
    let main: Vec<Record> = of("")
        .into_iter()
        .filter(|record| !record.key.starts_with("chat/"))
        .collect();
    let mut core = Core::open(id.0, Class::Ios, key, main, None).unwrap();
    for chat in [OWN, CHAT] {
        let records = of(chat);
        if !records.is_empty() {
            core.call(
                "chats.load",
                json!({ "chat": chat, "records": records, "now": now() }),
            )
            .unwrap();
        }
    }
    core
}
fn join(prepared: &Value, chat: &str, kind: &str, place: u64, people: Value) -> Value {
    let invitation = &prepared["invitation"];
    let tree: Vec<&Value> = invitation["tree"]
        .as_array()
        .unwrap()
        .iter()
        .map(|piece| &piece["bytes"])
        .collect();
    json!({ "welcome": invitation["welcome"], "secrets": invitation["devices"][0]["secrets"],
        "tree": tree, "roster": invitation["roster"], "place": place, "now": now(),
        "expected": { "chat": chat, "kind": kind, "period": 1, "people": people } })
}
fn text(body: &str) -> Value {
    json!({ "t": "text", "body": body, "files": [] })
}

#[test]
fn rubbish_in_any_field_of_any_call_is_refused_and_changes_nothing() {
    let time = json!({ "now": now() });
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    let mut first = Vec::new();
    for phone in [&mut ann, &mut ben] {
        phone.ask("begin", time.clone());
        let entry = phone.ask("lists.first", time.clone())["entry"].clone();
        phone.ask("lists.accepted", json!({ "entry": entry }));
        first.push(entry);
    }
    for (phone, account, entry) in [(&mut ann, BEN, &first[1]), (&mut ben, ANN, &first[0])] {
        phone.ask(
            "lists.learn",
            json!({ "account": account, "entries": [entry], "proof": null, "handle": null, "now": now() }),
        );
        phone.ask("lists.contact", json!({ "account": account, "now": now() }));
    }
    ann.ask("lists.own", time.clone());
    let note = json!({ "account": CHAT, "identity": "07".repeat(48), "listNumber": 3,
        "listHash": "08".repeat(48), "firstSeen": 5, "comparedAt": 6 });
    ann.ask(
        "lists.recall",
        json!({ "notes": [note], "isFormer": false }),
    );
    ann.ask("lists.ownFrom", json!({ "after": 0 }));
    let number = ann.ask("numbers.make", json!({ "account": BEN, "now": now() }));
    let code = &number["value"]["code"];
    assert!(code.is_string());
    ben.ask(
        "numbers.scan",
        json!({ "account": ANN, "code": code, "now": now() }),
    );

    // A chat of two.
    let made = ben.ask(
        "packages.make",
        json!({ "count": 1, "withLastResort": false, "now": now() }),
    );
    let package = &made["packages"][0]["package"];
    let device = made["self"].clone();
    let started = ann.ask(
        "chats.start",
        json!({ "chat": CHAT, "kind": "dm", "period": 1, "previousPlace": null, "now": now(),
            "roster": [{ "account": ANN, "role": "member" }, { "account": BEN, "role": "member" }],
            "packages": [{ "account": BEN, "device": device, "package": package }] }),
    );
    let of_chat = json!({ "chat": CHAT, "now": now() });
    let attempt = &started["prepared"]["attempt"];
    ann.ask(
        "chats.started",
        json!({ "chat": CHAT, "attempt": attempt, "now": now() }),
    );
    let input = join(&started["prepared"], CHAT, "dm", 1, json!([ANN, BEN]));
    ben.ask("chats.join", input);
    let shown = json!({ "period": 1, "place": 1 });
    ben.ask(
        "chats.acceptRequest",
        json!({ "chat": CHAT, "request": shown, "now": now() }),
    );
    ann.ask("chats.status", of_chat.clone());
    let hello = ann.seal(CHAT, 1, text("hello"))["envelope"].clone();
    ben.open(CHAT, 2, "text", Some(1), &hello);
    ann.open(CHAT, 2, "text", Some(1), &hello);
    let nothing = json!({ "chat": CHAT, "add": [], "remove": [], "roster": [], "now": now() });
    let change = ben.ask("chats.change", nothing)["prepared"]["change"].clone();
    ben.open(CHAT, 3, "change", None, &change);
    ann.open(CHAT, 3, "change", None, &change);
    let absent = json!({ "chat": CHAT, "devices": [{ "account": BEN, "device": device }], "stopped": null, "now": now() });
    ann.ask("chats.absent", absent);
    ann.ask("chats.askAgain", of_chat.clone());

    // Files.
    let piece = b"a picture";
    let file = ann.ask("files.seal", json!({ "plainBytes": piece.len() }));
    let stream = &file["value"]["stream"];
    let sealed = ann.ask(
        "files.piece",
        json!({ "stream": stream, "piece": raw(piece.to_vec()) }),
    );
    let handle = ann.ask("files.sealed", json!({ "stream": stream }))["value"].clone();
    let opened = ann.ask("files.open", json!({ "handle": handle }));
    let stream = &opened["value"]["stream"];
    let plain = ann.ask(
        "files.piece",
        json!({ "stream": stream, "piece": sealed["value"] }),
    );
    assert_eq!(bytes_of(&plain["value"]).unwrap(), piece);
    ann.ask("files.opened", json!({ "stream": stream }));

    // A second device by its code.
    let roster = json!([{ "account": ANN, "role": "owner" }]);
    let begun = ann.ask(
        "chats.start",
        json!({ "chat": OWN, "kind": "own", "period": 1, "previousPlace": null, "now": now(),
            "roster": roster, "packages": [] }),
    );
    let attempt = &begun["prepared"]["attempt"];
    ann.ask(
        "chats.started",
        json!({ "chat": OWN, "attempt": attempt, "now": now() }),
    );
    let mut tablet = Phone::new(ANN);
    tablet.ask("begin", time.clone());
    let entries = ann.ask("lists.ownFrom", json!({ "after": 0 }))["value"].clone();
    let shown = tablet.ask("link.show", json!({ "entries": entries, "now": now() }));
    ann.ask(
        "link.read",
        json!({ "text": shown["text"], "offer": shown["offer"], "now": now() }),
    );
    let approved = ann.ask(
        "link.approve",
        json!({ "request": shown["request"], "now": now() }),
    );
    ann.ask("lists.accepted", json!({ "entry": approved["entry"] }));
    let own = &approved["ownChange"];
    ann.open(OWN, 2, "change", None, &own["change"]);
    tablet.ask(
        "link.finish",
        json!({ "entries": [first[0], approved["entry"]], "answer": approved["answer"],
            "join": join(own, OWN, "own", 2, json!([ANN])) }),
    );
    let summary = json!({ "t": "own_summary", "contacts": 0, "chats": 0 });
    let summary = ann.seal(OWN, 2, summary)["envelope"].clone();
    tablet.open(OWN, 3, "text", Some(2), &summary);

    // The copy and the way back.
    let secret = json!({ "type": "prf", "credential": "AAAA", "output": raw(vec![9; 32]) });
    let hold = json!({ "secret": secret, "now": now() });
    let begun = ann.ask("recovery.begin", time.clone())["copy"].clone();
    let held = ben.hold(&hold);
    let recovery = ben.ask("recovery.create", json!({ "held": held, "now": now() }));
    ben.ask("lists.accepted", json!({ "entry": recovery["entry"] }));
    let passkey = &recovery["passkey"]["sealed"];
    let for_key = |copy: &Value, device: &Value| -> Value {
        let keys = copy["keys"].as_array().unwrap();
        keys.iter().find(|one| one["to"] == *device).unwrap()["sealed"].clone()
    };
    let copy = for_key(&recovery["copy"], &recovery["passkey"]["device"]);
    let check = ben.ask(
        "recovery.check",
        json!({ "held": held, "passkey": passkey, "copy": copy, "now": now() }),
    );
    assert_eq!(check["opens"], true);
    let lines = json!([{ "a": "text", "chat": CHAT, "content": text("hello") }]).to_string();
    let piece = ben.ask(
        "recovery.piece",
        json!({ "lines": lines, "number": 1, "revision": 1, "now": now() }),
    );
    ben.ask(
        "recovery.found",
        json!({ "number": 1, "bytes": piece["bytes"] }),
    );
    let front = ben.ask("recovery.front", json!({ "data": "all", "now": now() }));
    ben.ask("recovery.taken", json!({ "revision": 1 }));
    ben.ask("recovery.seen", json!({ "front": front["bytes"] }));
    let mut back = Phone::new(BEN);
    back.ask("begin", time.clone());
    let entries = json!([first[1], recovery["entry"]]);
    let given = |held: &Value| {
        json!({ "held": held, "entries": entries, "passkey": passkey, "copies": [{ "version": 1, "sealed": copy }],
            "fronts": [front["bytes"]], "gone": null, "now": now() })
    };
    let held = back.hold(&hold);
    let restored = back.ask("recovery.restore", given(&held));
    back.ask("lists.accepted", json!({ "entry": restored["entry"] }));
    ben.ask("lists.accepted", json!({ "entry": restored["entry"] }));
    back.ask(
        "recovery.read",
        json!({ "number": 1, "bytes": piece["bytes"] }),
    );
    ben.ask("recovery.state", time.clone());
    let own = ann.ask("lists.own", time.clone())["value"]["devices"].clone();
    let sealed = for_key(&begun, &own[0]["device"]);
    ann.ask("recovery.open", json!({ "sealed": sealed, "now": now() }));
    // Of an identity that is over.
    let mut fresh = Phone::new(BEN);
    fresh.ask("begin", time.clone());
    let entry = fresh.ask("lists.first", time.clone())["entry"].clone();
    fresh.ask("lists.accepted", json!({ "entry": entry }));
    let held = fresh.hold(&hold);
    fresh.ask("recovery.readFormer", given(&held));
    fresh.ask("recovery.leaveFormer", json!({}));
    let held = fresh.hold(&hold);
    fresh.ask("recovery.letGo", json!({ "held": held }));
    let device = &recovery["passkey"]["device"];
    ben.ask(
        "recovery.turn",
        json!({ "from": 1, "front": front["bytes"] }),
    );
    let held = ben.hold(&hold);
    let touch = json!({ "held": held, "passkey": passkey });
    let removed = ben.ask(
        "recovery.remove",
        json!({ "device": device, "touch": touch, "now": now() }),
    );
    assert!(removed["copy"].is_null());
    ben.ask("lists.accepted", json!({ "entry": removed["entry"] }));

    // The rest.
    let kept = json!({ "records": [{ "key": "app/one", "value": raw(b"kept".to_vec()) }] });
    let kept = ann.ask("sealRecord", kept)["value"].clone();
    ann.ask("openRecord", json!({ "records": kept }));
    ann.ask(
        "proveDevice",
        json!({ "value": raw(vec![7; 32]), "account": ANN, "session": BEN }),
    );
    ann.ask(
        "chats.unsent",
        json!({ "chat": CHAT, "message": Uid(id_of([9; 16])) }),
    );
    ann.ask(
        "chats.skip",
        json!({ "chat": CHAT, "toPlace": 4, "lostChange": true, "now": now() }),
    );
    ann.ask("chats.forget", json!({ "chat": CHAT }));
    ben.ask("lists.replace", time);

    let phones = [ann, ben, tablet, back, fresh];
    let refused: u32 = phones.iter().map(|phone| phone.refused).sum();
    let taken: u32 = phones.iter().map(|phone| phone.taken).sum();
    println!("{refused} changed inputs refused, {taken} taken");
    assert!(refused > 5 * taken);
}

/// Everything that is read has one way to be written: no two forms of the same thing.
fn is_exact(bytes: &[u8]) {
    if let Ok(text) = Text::read(bytes) {
        assert_eq!(text.bytes(), bytes);
    }
    if let Ok(roster) = Roster::read(bytes) {
        assert_eq!(roster.bytes(), bytes);
        let _ = (roster.next_since(), roster.heir(&BTreeSet::new()));
    }
    if let Ok(binding) = Binding::read(bytes) {
        assert_eq!(binding.bytes(), bytes);
    }
}

#[test]
fn every_format_of_ours_is_read_whole_exact_or_not_at_all() {
    let mut noise = Noise(11);
    let person = |role, since, list| Person { role, since, list };
    let roster = Roster(BTreeMap::from([
        (id_of([1; 16]), person(Role::Owner, 0, Some(([7; 48], 3)))),
        (
            id_of([2; 16]),
            person(Role::Member, u32::MAX.into(), Some(([8; 48], 1))),
        ),
        (id_of([3; 16]), person(Role::Invited, 9, None)),
    ]));
    let mut after = roster.clone();
    after
        .0
        .insert(id_of([4; 16]), person(Role::Member, 4, None));
    after.0.remove(&id_of([3; 16]));
    let change = roster.change_to(&after);
    assert_eq!(roster.changed(&change), Ok(after));
    let binding = Binding {
        contract: 1,
        kind: Kind::Group,
        chat: id_of([5; 16]),
        period: TURN_MAX as u32,
        suite: protected_core::wire::SUITE_NUMBER,
        people: 3,
        roster: [6; 48],
        previous_place: Some(COUNT_MAX),
    };
    let mut text = Text {
        time: COUNT_MAX,
        reply_to: Some(id_of([1; 16])),
        running: u32::MAX,
        before: u32::MAX - 1,
        own_list: (u32::MAX, [2; 48]),
        seen: Seen::Text(Some(TextAt {
            place: COUNT_MAX,
            message: Uid(id_of([4; 16])),
            mark: Some(Hex([6; 48])),
        })),
        log: Some(LogWord {
            epoch: TURN_MAX,
            log: [5; 4],
            root: Hex([3; 28]),
        }),
        files: Vec::new(),
        body: text("words").to_string().into_bytes(),
        mark_key: Some([7; 32]),
        reply_mark: Some([8; 48]),
        read_of_other: Some(Marked {
            message: Uid(id_of([4; 16])),
            mark: Some(Hex([6; 48])),
        }),
        missed_of_other: u32::MAX,
    };
    // A number of 64 bits makes another version of a roster and of a change, and that version holds one.
    let mut wide = roster.clone();
    wide.0.get_mut(&id_of([2; 16])).unwrap().since = COUNT_MAX;
    let wider = roster.change_to(&wide);
    assert_eq!(roster.changed(&wider), Ok(wide.clone()));
    assert_eq!(Roster::read(&wide.bytes()), Ok(wide.clone()));
    for (bytes, version) in [
        (roster.bytes(), 1),
        (change.clone(), 1),
        (wide.bytes(), 2),
        (wider.clone(), 2),
    ] {
        assert_eq!(bytes[2..4], [0, version]);
    }
    let long = |bytes: &[u8], since: u64| {
        let at = |one: &[u8; 8]| *one == COUNT_MAX.to_be_bytes();
        let at = bytes.windows(8).position(|one| at(one.try_into().unwrap()));
        let at = at.unwrap();
        [&bytes[..at], &since.to_be_bytes(), &bytes[at + 8..]].concat()
    };
    for since in [u32::MAX.into(), 0, COUNT_MAX + 1, u64::MAX] {
        let read = Roster::read(&long(&wide.bytes(), since));
        assert_eq!(read, Err(Error::Malformed));
        let read = roster.changed(&long(&wider, since));
        assert_eq!(read, Err(Error::Malformed));
    }
    let good = [
        text.bytes(),
        roster.bytes(),
        binding.bytes(),
        change,
        wide.bytes(),
        wider,
    ];
    // Texts of the versions before, which stay as they are.
    text.mark_key = None;
    let second = text.bytes();
    text.seen = Seen::Place(COUNT_MAX);
    let good = [good.as_slice(), &[second, text.bytes()]].concat();
    assert!(Text::read(&good[6]).is_ok() && Text::read(&good[7]).is_ok());
    assert!(Text::read(&good[0]).is_ok() && Roster::read(&good[1]).is_ok());
    assert!(Binding::read(&good[2]).is_ok());
    // What no chat, clock or log can have.
    for change in [
        |t: &mut Text| t.time += 1,
        |t: &mut Text| t.seen = Seen::Place(COUNT_MAX + 1),
        |t: &mut Text| {
            t.seen = Seen::Text(Some(TextAt {
                place: COUNT_MAX + 1,
                message: Uid(id_of([4; 16])),
                mark: None,
            }))
        },
        |t: &mut Text| t.log.as_mut().unwrap().epoch += 1,
        |t: &mut Text| t.log.as_mut().unwrap().epoch = u64::MAX,
    ] {
        let mut beyond = Text::read(&good[0]).unwrap();
        change(&mut beyond);
        assert_eq!(Text::read(&beyond.bytes()).err(), Some(Error::Malformed));
    }
    for change in [
        |b: &mut Binding| b.period += 1,
        |b: &mut Binding| b.period = u32::MAX,
        |b: &mut Binding| b.previous_place = Some(u64::MAX),
    ] {
        let mut beyond = binding.clone();
        change(&mut beyond);
        assert_eq!(Binding::read(&beyond.bytes()), Err(Error::Malformed));
    }
    for bytes in &good {
        for len in 0..bytes.len() {
            assert!(Text::read(&bytes[..len]).is_err());
            assert!(Roster::read(&bytes[..len]).is_err());
            assert!(Binding::read(&bytes[..len]).is_err());
            let _ = roster.changed(&bytes[..len]);
        }
        for _ in 0..20_000 {
            let spoiled = spoil(&raw(bytes.clone()), &mut noise);
            let spoiled = bytes_of(&spoiled).unwrap_or_default();
            is_exact(&spoiled);
            let _ = roster.changed(&spoiled);
            let _ = cut_tree(&spoiled);
            let _ = cut_welcome(&spoiled);
            let _ = whole_tree(&[&spoiled, bytes]);
            let _ = protected_core::lists::claims(&spoiled);
        }
    }
    // What stands in a text is JSON that somebody else wrote.
    let words = [
        text_with_files(),
        json!({ "t": "own_packages", "device": ANN, "count": 1 }),
        json!({ "t": "own_blocked", "people": [ANN, BEN] }),
        json!({ "t": "own_cleared", "chat": CHAT, "place": COUNT_MAX }),
        json!({ "t": "shared", "kind": "post", "id": ANN }),
        json!({ "t": "remove", "message": ANN }),
    ];
    for content in words {
        for _ in 0..5_000 {
            let spoiled = spoil(&content, &mut noise).to_string();
            for (own, group) in [(false, false), (false, true), (true, false)] {
                let _ = read_content(spoiled.as_bytes(), 1, own, group);
            }
        }
    }
    let deep = "[".repeat(16_000);
    assert!(read_content(deep.as_bytes(), 0, false, false).is_err());
    let deep = format!("{{\"t\":\"text\",\"body\":{}", "{\"a\":".repeat(3_000));
    assert!(read_content(deep.as_bytes(), 0, false, false).is_err());
}
fn text_with_files() -> Value {
    json!({ "t": "text", "body": null, "files": [{ "kind": "photo", "file": 0, "thumb": null,
        "name": null, "contentType": "image/webp", "bytes": 9, "width": 1, "height": 1,
        "durationMs": null }], "stored": [BEN] })
}
