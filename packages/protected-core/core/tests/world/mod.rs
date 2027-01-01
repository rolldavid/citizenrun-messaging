//! The devices of one person with their passkeys and the sealed copy, and an honest server.
#![allow(dead_code)]

use std::collections::BTreeMap;
use std::result::Result;

use protected_core::core::{Core, Record};
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::limits::max;
use protected_core::lists::{Class, List};
use protected_core::recovery::*;
use protected_core::state::DeviceState;
use protected_core::wire::{id_of, Id};
use zeroize::Zeroizing;

pub const ANN: Uid = Uid(id_of([1; 16]));
pub const BEN: Uid = Uid(id_of([2; 16]));
pub const DAY: u64 = 86_400;
pub const NOW: u64 = 1_800_000_000;

pub fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}
pub fn passkey(byte: u8) -> PasskeySecret {
    PasskeySecret::Prf {
        credential: format!("credential{byte}"),
        output: Raw(vec![byte; 32]),
    }
}
pub fn device(account: Uid) -> Core {
    let mut core = Core::open(account.0, Class::Ios, key(), Vec::new(), None).unwrap();
    core.begin(NOW).unwrap();
    core
}
pub fn hold(core: &mut Core, byte: u8) -> Id {
    core.recovery_hold(&passkey(byte), NOW).unwrap().0
}
pub fn state(core: &Core, now: u64) -> RecoveryState {
    core.recovery_state(now).unwrap().state
}
pub fn text(body: &str) -> String {
    format!(r#"[{{"a":"text","line":"{body}"}}]"#)
}

/// An honest server with the devices of one person, who hear of every entry at once.
pub struct World {
    pub devices: Vec<Core>,
    pub entries: Vec<Raw>,
    /// By the id of the recovery key: the sealed signing key.
    pub passkeys: BTreeMap<Uid, Vec<u8>>,
    pub version: u32,
    /// By whom it was sealed for.
    pub keys: BTreeMap<Uid, Vec<u8>>,
    pub pieces: BTreeMap<u32, WrittenPiece>,
    /// What each device has stored, by its first name.
    pub stores: BTreeMap<Uid, BTreeMap<String, Raw>>,
}
impl World {
    pub fn new() -> Self {
        let mut core = device(ANN);
        let entry = core.list_first(NOW).unwrap().entry;
        core.list_accepted(&entry, NOW).unwrap();
        Self {
            devices: vec![core],
            entries: vec![Raw(entry)],
            passkeys: BTreeMap::new(),
            version: 0,
            keys: BTreeMap::new(),
            pieces: BTreeMap::new(),
            stores: BTreeMap::new(),
        }
    }
    /// Every device stops after each step, and goes on from what it stored.
    pub fn again(&mut self, at: usize) {
        let core = &mut self.devices[at];
        let mut before = core.recovery_state(NOW).unwrap();
        let store = self.stores.entry(Uid(core.name().device)).or_default();
        for write in core.take_writes() {
            match write.value {
                Some(value) => store.insert(write.key, value),
                None => store.remove(&write.key),
            };
        }
        let records = store.iter().map(|(key, value)| Record {
            key: key.clone(),
            value: value.clone(),
        });
        *core = Core::open(ANN.0, Class::Ios, key(), records.collect(), None).unwrap();
        core.begin(NOW).unwrap();
        let after = core.recovery_state(NOW).unwrap();
        // Of a piece that was on its way it does not know any more whether the server has it.
        if let (Some(before), Some(after)) = (&mut before.copy, &after.copy) {
            let known = std::mem::replace(&mut before.in_doubt, after.in_doubt.clone());
            assert!(known.iter().all(|number| after.in_doubt.contains(number)));
        }
        assert_eq!(format!("{before:?}"), format!("{after:?}"));
    }
    pub fn list(&self) -> List {
        List::read(&Crypto::default(), ANN.0, &self.entries).unwrap()
    }
    /// The entry stands, with the keys that came with it.
    pub fn take(&mut self, entry: &[u8], copy: Option<CopyKeys>) {
        self.entries.push(Raw(entry.to_vec()));
        let on_list = self.list();
        self.keys.retain(|to, _| on_list.device(&to.0).is_some());
        self.take_keys(copy);
        for core in &mut self.devices {
            if core.state() != DeviceState::Removed {
                core.list_accepted(entry, NOW).unwrap();
            }
        }
        for at in 0..self.devices.len() {
            self.again(at);
        }
    }
    pub fn take_keys(&mut self, copy: Option<CopyKeys>) {
        let Some(copy) = copy else { return };
        assert_eq!(copy.from, self.version);
        let on_list: Vec<Uid> = self.list().devices.iter().map(|d| Uid(d.device)).collect();
        if copy.version == copy.from {
            assert_eq!(copy.keys.len(), 1);
        } else {
            assert_eq!(copy.version, copy.from + 1);
            let to: Vec<Uid> = copy.keys.iter().map(|one| one.to).collect();
            assert_eq!(to, on_list, "a key for everybody who is there");
            self.keys.clear();
        }
        self.version = copy.version;
        for KeyFor { to, sealed } in copy.keys {
            assert!(on_list.contains(&to) && sealed.0.len() < max::COPY_KEY);
            self.keys.insert(to, sealed.0);
        }
    }
    pub fn add_passkey(&mut self, at: usize, byte: u8) -> Uid {
        let held = hold(&mut self.devices[at], byte);
        let setup = self.devices[at].recovery_create(&held, None, NOW).unwrap();
        let SealedPasskey { device, sealed, .. } = setup.passkey;
        self.take(&setup.made.signed.entry, setup.made.copy);
        self.passkeys.insert(device, sealed.0.clone());
        let copy = self.keys[&device].clone();
        // It stopped in between, so the passkey is asked once more.
        let held = hold(&mut self.devices[at], byte);
        let opens = self.devices[at].recovery_check(&held, &sealed.0, &copy, NOW);
        assert_eq!(opens, Ok(true));
        self.devices[at].recovery_let_go(&held);
        device
    }
    pub fn given(&self, by: Uid) -> Given<'_> {
        let keys = self.keys.get(&by).into_iter();
        let front = self.pieces.get(&0).into_iter();
        Given {
            proof: None,
            entries: self.entries.clone(),
            passkey: &self.passkeys[&by],
            copies: keys.map(|key| (self.version, &key[..])).collect(),
            fronts: front.map(|front| &front.bytes.0[..]).collect(),
        }
    }
    /// Another device, by a passkey.
    pub fn comes(&mut self, by: Uid, byte: u8) -> (usize, Option<FrontView>) {
        self.comes_for(by, byte, None)
    }
    pub fn comes_for(&mut self, by: Uid, byte: u8, gone: Option<Id>) -> (usize, Option<FrontView>) {
        let mut core = device(ANN);
        let held = hold(&mut core, byte);
        let back = core.recovery_restore(&held, self.given(by), gone, NOW);
        let Restored { entry, copy, front } = back.unwrap();
        self.devices.push(core);
        self.take(&entry, copy);
        (self.devices.len() - 1, front)
    }
    /// The passkey is touched for an entry of a device.
    pub fn touch(&mut self, at: usize, by: Uid, byte: u8) -> Touch {
        Touch {
            held: Uid(hold(&mut self.devices[at], byte)),
            passkey: Raw(self.passkeys[&by].clone()),
        }
    }
    /// The next key without an entry, with the newest front the server has.
    pub fn turn(&mut self, at: usize) -> Option<FrontView> {
        let front = self.pieces.get(&0).map(|front| &front.bytes.0[..]);
        let turned = self.devices[at].recovery_turn(self.version, front);
        let (keys, front) = turned.unwrap();
        self.take_keys(Some(keys));
        self.open(at).unwrap();
        front
    }
    pub fn id(&self, at: usize) -> Uid {
        Uid(self.devices[at].name().device)
    }
    pub fn open(&mut self, at: usize) -> Result<(), Error> {
        let sealed = self.keys[&self.id(at)].clone();
        let opened = self.devices[at].recovery_open(&sealed, NOW);
        self.again(at);
        opened
    }
    pub fn piece(&mut self, at: usize, number: u32, lines: &str) {
        let revision = self.pieces.get(&number).map_or(0, |p| p.revision) + 1;
        let core = &mut self.devices[at];
        let piece = core.recovery_piece(number, revision, lines, NOW).unwrap();
        // The server took it and said so.
        let bytes = piece.bytes.0.clone();
        core.recovery_found(number, Some(&bytes)).unwrap();
        self.pieces.insert(number, piece);
        self.again(at);
    }
    pub fn front(&mut self, at: usize, data: &str) {
        let front = self.devices[at].recovery_front(data, NOW).unwrap();
        self.again(at);
        self.devices[at].recovery_taken(front.revision).unwrap();
        self.pieces.insert(0, front);
        self.again(at);
    }
    pub fn seen(&mut self, at: usize) -> Result<Option<FrontView>, Error> {
        let front = self.pieces.get(&0).map(|front| &front.bytes.0[..]);
        let seen = self.devices[at].recovery_seen(front);
        self.again(at);
        seen
    }
    pub fn read(&mut self, at: usize, number: u32) -> Result<String, Error> {
        let read = self.devices[at].recovery_read(number, &self.pieces[&number].bytes.0);
        self.again(at);
        read.map(|(_, lines)| lines)
    }
    /// A device asks what the server has under the number of a piece it is in doubt of.
    pub fn found(&mut self, at: usize, number: u32) {
        let there = self.pieces.get(&number).map(|piece| &piece.bytes.0[..]);
        self.devices[at].recovery_found(number, there).unwrap();
        self.again(at);
    }
    pub fn removes(&mut self, at: usize, gone: usize) {
        let gone = self.id(gone).0;
        let made = self.devices[at].list_remove(gone, None, NOW).unwrap();
        self.take(&made.signed.entry, made.copy);
    }
}
