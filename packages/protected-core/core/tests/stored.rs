//! What a device stored, sent and put onto its list with the core before this one: `stored.json` was
//! written by that core. There a text had no mark, and a newcomer did not say which list it expects.

mod pair;

use std::collections::BTreeMap;

use pair::{Phone, ANN, BEN, CHAT};
use protected_core::chats::*;
use protected_core::core::{ContactState, Core, Record};
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::wire::id_of;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Text {
    message: Uid,
    bytes: Raw,
}
#[derive(Deserialize)]
struct Device {
    entries: Vec<Raw>,
    records: Vec<Record>,
}
#[derive(Deserialize)]
struct Stored {
    now: u64,
    /// From place 2 on: Ann, Ben, Ann. She has read two of them and he the first.
    texts: Vec<Text>,
    ann: Device,
    ben: Device,
}
fn stored() -> Stored {
    serde_json::from_str(include_str!("stored.json")).unwrap()
}

/// Opens a device out of its records, with every chat that is among them.
fn open(account: Uid, device: Device, now: u64) -> Phone {
    let mut chats: BTreeMap<Uid, Vec<Record>> = BTreeMap::new();
    let mut others = Vec::new();
    for record in device.records {
        let chat = [CHAT, Uid(id_of([8; 16]))].into_iter().find(|chat| {
            let id = json!(chat);
            let prefix = format!("chat/{}/", id.as_str().unwrap());
            record.key.starts_with(&prefix)
        });
        match chat {
            Some(chat) => chats.entry(chat).or_default().push(record),
            None => others.push(record),
        }
    }
    let mut core = Core::open(account.0, Class::Ios, pair::key(), others, None).unwrap();
    for (chat, records) in chats {
        core.chat_load(chat.0, records, now).unwrap();
    }
    let entries = device.entries.into_iter().map(|entry| entry.0).collect();
    Phone {
        core,
        store: BTreeMap::new(),
        entries,
    }
}

#[test]
fn what_the_core_before_has_stored_is_read_on() {
    let Stored {
        now,
        texts,
        ann,
        ben,
    } = stored();
    let mut ann = open(ANN, ann, now);
    let mut ben = open(BEN, ben, now);
    let envelope = |at: usize| Envelope {
        chat: CHAT,
        period: 1,
        place: at as u64 + 2,
        kind: EnvelopeKind::Text,
        message: Some(texts[at].message),
        bytes: texts[at].bytes.clone(),
    };
    // His own, which only his records can say, and hers behind it. None of them has a mark.
    for (at, body) in [(1, "two"), (2, "three")] {
        let (item, brief) = ben.core.chat_open(envelope(at), now).unwrap();
        assert_eq!(brief.state, ChatState::Active);
        let Item::Text {
            content,
            mark,
            read_of_other,
            missed_of_other,
            author_read,
            missing_before,
            ..
        } = item
        else {
            panic!("{item:?}")
        };
        let content: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(content["body"], body);
        assert!(mark.is_none() && read_of_other.is_none());
        assert_eq!((missed_of_other, missing_before), (0, 0));
        let read = author_read.unwrap();
        assert_eq!((read.message, read.mark), (texts[at - 1].message, None));
    }
    // What he writes now says so of a text that has no mark.
    let sealed = ben.seal(4, "four").unwrap();
    ann.core.chat_open(envelope(2), now).unwrap();
    let next = Envelope {
        chat: CHAT,
        period: 1,
        place: 5,
        kind: EnvelopeKind::Text,
        message: Some(sealed.message),
        bytes: sealed.envelope,
    };
    let (item, _) = ann.core.chat_open(next, now).unwrap();
    let Item::Text {
        mark,
        read_of_other,
        ..
    } = item
    else {
        panic!("{item:?}")
    };
    assert_eq!(mark.map(|mark| *mark), Some(sealed.mark));
    let read = read_of_other.unwrap();
    assert_eq!((read.message, read.mark), (texts[2].message, None));
}

#[test]
fn a_list_of_the_core_before_is_read_on() {
    let Stored { now, ann, .. } = stored();
    let ann = open(ANN, ann, now);
    let own = ann.core.own_list(now).unwrap();
    // The first phone, and one that was taken in by its code. The third entry is a recovery key.
    assert_eq!((own.number, own.devices.len()), (3, 2));
    let mut cat = Phone::new(Uid(id_of([0xd4; 16])));
    cat.learn(&ann);
    let seen = cat.core.contact(&ANN.0, now);
    assert_eq!(seen.state, ContactState::FirstSeen);
    assert_eq!(seen.list.unwrap().identity, own.identity);
}
