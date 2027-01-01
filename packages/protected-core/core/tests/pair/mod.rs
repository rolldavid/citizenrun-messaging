//! Two people with a phone each, and a server that keeps bytes and an order.
#![allow(dead_code)]

pub mod page;

use std::collections::BTreeMap;

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput, Record};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::state::DeviceState;
use protected_core::wire::id_of;
use serde_json::{json, Value};
use zeroize::Zeroizing;

pub const ANN: Uid = Uid(id_of([0xa1; 16]));
pub const BEN: Uid = Uid(id_of([0xb2; 16]));
pub const CHAT: Uid = Uid(id_of([0xc3; 16]));

/// The library compares the lifetime of a package with the clock of the computer.
pub fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}

pub struct Phone {
    pub core: Core,
    pub store: BTreeMap<String, Vec<u8>>,
    /// The entries of the own list, as the server has them.
    pub entries: Vec<Vec<u8>>,
}

pub type Stored = (EnvelopeKind, Option<Uid>, Vec<u8>);
/// What stands at each place. A start has no bytes.
#[derive(Default)]
pub struct Queue(pub Vec<Option<Stored>>);

impl Queue {
    pub fn at(&self, place: u64) -> Envelope {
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
    pub fn text(&mut self, sealed: &SealedText) {
        self.0.push(Some((
            EnvelopeKind::Text,
            Some(sealed.message),
            sealed.envelope.0.clone(),
        )));
    }
    pub fn change(&mut self, change: &PreparedChange) {
        self.0
            .push(Some((EnvelopeKind::Change, None, change.change.0.clone())));
    }
}

pub fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}

impl Phone {
    pub fn new(account: Uid) -> Self {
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

    pub fn keep(&mut self) {
        for write in self.core.take_writes() {
            match write.value {
                Some(value) => self.store.insert(write.key, value.0),
                None => self.store.remove(&write.key),
            };
        }
    }

    /// Reads these envelopes as a page and one by one, and the application ends at every point.
    pub fn reads_like_singles(&self, envelopes: &[Envelope]) -> usize {
        let records = self.store.iter();
        let records: page::Records = records.map(|(k, v)| (k.clone(), Raw(v.clone()))).collect();
        let open = |records: &page::Records| {
            let store = records.iter().map(|(k, v)| (k.clone(), v.0.clone()));
            let phone = Self {
                core: Core::open(self.core.account(), Class::Ios, key(), vec![], None).unwrap(),
                store: store.collect(),
                entries: Vec::new(),
            };
            phone.again().core
        };
        page::reads_like_singles(&open, &records, envelopes, now()).unwrap()
    }

    /// What a copy of the stored records and their key can do.
    pub fn again(&self) -> Self {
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

    pub fn learn(&mut self, other: &Phone) {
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

    pub fn package(&mut self) -> DevicePackage {
        let (package, _, _) = self.core.packages(1, false, now()).unwrap().remove(0);
        self.keep();
        let name = self.core.name();
        DevicePackage {
            account: Uid(name.account),
            device: Uid(name.device),
            package: Raw(package),
        }
    }

    pub fn seal(&mut self, message: u8, body: &str) -> Result<SealedText, Error> {
        let sealed = self.core.chat_seal(SealInput {
            chat: CHAT,
            message: Uid(id_of([message; 16])),
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "text", "body": body, "files": [] }).to_string(),
            files: Vec::new(),
        });
        self.keep();
        sealed
    }

    /// Reads everything it has not read, and stores after each.
    pub fn read(&mut self, queue: &Queue) -> Vec<Item> {
        let from = self.core.brief(&CHAT.0, now()).unwrap().place;
        (from + 1..=queue.0.len() as u64)
            .map(|place| {
                let (item, _) = self.core.chat_open(queue.at(place), now()).unwrap();
                self.keep();
                item
            })
            .collect()
    }

    pub fn renew(&mut self) -> PreparedChange {
        let input = ChangeInput {
            chat: CHAT,
            add: vec![],
            remove: vec![],
            roster: vec![],
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        };
        let change = self.core.chat_change(input).unwrap();
        self.keep();
        change
    }

    pub fn state(&self) -> ChatState {
        self.core.brief(&CHAT.0, now()).unwrap().state
    }
}

pub fn start(ann: &mut Phone, packages: Vec<DevicePackage>) -> Result<PreparedStart, Error> {
    let role = |account| RoleOf {
        account,
        role: Role::Member,
        since: None,
    };
    let started = ann.core.chat_start(StartInput {
        chat: CHAT,
        kind: Kind::Dm,
        period: 1,
        roster: vec![role(ANN), role(BEN)],
        packages,
        previous_place: None,
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    });
    ann.keep();
    started.map(|(prepared, _)| prepared)
}

pub fn join_input(prepared: &PreparedStart, device: Uid) -> JoinInput {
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
pub fn pair() -> (Phone, Phone, Queue) {
    let (mut ann, mut ben) = (Phone::new(ANN), Phone::new(BEN));
    ann.learn(&ben);
    ben.learn(&ann);
    let package = ben.package();
    let prepared = start(&mut ann, vec![package.clone()]).unwrap();
    ann.core
        .chat_started(&CHAT.0, prepared.attempt, now())
        .unwrap();
    ann.keep();
    ben.core
        .chat_join(join_input(&prepared, package.device))
        .unwrap();
    ben.keep();
    (ann, ben, Queue(vec![None]))
}

pub fn accepted() -> (Phone, Phone, Queue) {
    let (ann, mut ben, queue) = pair();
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
    ben.keep();
    (ann, ben, queue)
}

pub fn bodies(items: &[Item]) -> Vec<String> {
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

pub fn missing(item: &Item) -> u32 {
    match item {
        Item::Text { missing_before, .. } => *missing_before,
        _ => panic!("no text"),
    }
}
