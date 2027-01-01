//! A thief's device stands on the list, and its program signs whatever it likes. The server is honest: it
//! takes what holds and nothing else.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use super::*;
use crate::copy::{check, Index, Outside, Sealing};
use crate::core::Record;
use crate::limits::{
    ARCHIVE_STALE, COPY_PUBLIC, COPY_VERSIONS, DAY, DEVICES_PER_ACCOUNT, RECOVERY_KEYS,
};
use crate::lists::Head;

#[path = "../tests/world/mod.rs"]
mod world;
use world::*;

fn c() -> Crypto {
    Crypto::default()
}
fn keys_of(core: &Core) -> SignatureKeyPair {
    core.device.keys.pair().unwrap()
}
fn key_of(world: &World, at: usize) -> CopyKey {
    let copy = world.devices[at].recovery.copy.as_ref();
    copy.unwrap().key.clone()
}

/// A copy with one piece and a front, a passkey, and the thief's device, which came a moment ago.
fn robbed() -> (World, Uid, usize) {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("all of it"));
    world.front(0, "true");
    let (thief, _) = world.comes(by, 9);
    (world, by, thief)
}

/// The same key with another seed for one version.
fn with_seed(key: &CopyKey, version: u32, of: &CopyKey) -> CopyKey {
    let [mut key, of] = [key, of].map(|key| serde_json::to_value(key).unwrap());
    let seed = of["seeds"].as_array().unwrap().last().unwrap()[1].clone();
    for one in key["seeds"].as_array_mut().unwrap() {
        if one[0] == version {
            one[1] = seed.clone();
        }
    }
    serde_json::from_value(key).unwrap()
}
fn seed_of(key: &CopyKey, version: u32) -> String {
    let key = serde_json::to_value(key).unwrap();
    let mut seeds = key["seeds"].as_array().unwrap().iter();
    seeds.find(|one| one[0] == version).unwrap()[1].to_string()
}

/// Keys that the thief signs for everybody, all under the hash of `key`. The passkey `odd` is for gets another
/// one than the devices. The server takes them.
fn hands_in(world: &mut World, thief: usize, key: &CopyKey, odd: Option<(Uid, &CopyKey)>) {
    let (c, list) = (c(), world.list());
    let core = &world.devices[thief];
    let (by, keys) = (core.name().device, keys_of(core));
    let hash = {
        let own = key.seal(
            &c,
            &list,
            (&by, &core.device.copy_public(&c).unwrap()),
            (&by, &keys),
        );
        let own = own.unwrap();
        SealedKey::read(&c, &list, &by, &own).unwrap().key_hash()
    };
    let sealed = list.devices.iter().map(|d| {
        let to = Uid(d.device);
        let inside = odd
            .filter(|(odd, _)| *odd == to)
            .map_or(key, |(_, key)| key);
        let public = list.copy_key(&d.device).unwrap();
        let sealed = inside.seal_named(&c, &list, (&d.device, public), (&by, &keys), hash);
        let sealed = Raw(sealed.unwrap());
        KeyFor { to, sealed }
    });
    let keys = CopyKeys {
        version: key.version(),
        from: world.version,
        keys: sealed.collect(),
    };
    assert!(are_taken(world, &keys));
    world.take_keys(Some(keys));
}
/// What the server sees of new keys: each holds, all are of one version, and they name one hash.
fn are_taken(world: &World, keys: &CopyKeys) -> bool {
    let head = Head::read(&c(), &world.list().bytes(&c()).unwrap()).unwrap();
    let mut hashes = BTreeSet::new();
    for key in &keys.keys {
        let Ok(Outside { version, what, .. }) = check(&c(), &head, &key.sealed.0) else {
            return false;
        };
        let Sealing::Key { to, key_hash, .. } = what else {
            return false;
        };
        assert!(version == keys.version && to == key.to.0);
        hashes.insert(key_hash);
    }
    hashes.len() == 1
}
/// The devices ask for their keys, and turn what does not open.
fn all_open(world: &mut World, of: &[usize]) {
    for at in of {
        if world.open(*at).is_err() {
            world.turn(*at);
        }
    }
    for at in of {
        world.open(*at).unwrap();
    }
}

/// Every device does what a client does: it opens its key, and turns one that does not open or is due.
fn settle(world: &mut World) {
    let all: Vec<usize> = (0..world.devices.len()).collect();
    settle_among(world, &all);
}
/// How often the key was turned.
fn settle_among(world: &mut World, of: &[usize]) -> u32 {
    let begun = world.version;
    let mut quiet = 0;
    for at in of.iter().copied().cycle() {
        if quiet == of.len() {
            return world.version - begun;
        }
        if world.devices[at].state() == DeviceState::Removed {
            quiet += 1;
            continue;
        }
        let version = world.version;
        if world.open(at).is_err() || is_due(&world.devices[at]) {
            world.turn(at);
        }
        quiet = if version == world.version {
            quiet + 1
        } else {
            0
        };
        assert!(world.version < begun + 10, "they turn without an end");
    }
    unreachable!()
}
fn is_due(core: &Core) -> bool {
    core.recovery_state(NOW).unwrap().copy.unwrap().is_key_old
}

struct Comes {
    at: usize,
    front: FrontView,
    has_turned: bool,
}
/// Somebody without a device, who is given all these keys and fronts, the newest first.
fn comes_with(world: &mut World, by: Uid, keys: &[(u32, Vec<u8>)], fronts: &[Vec<u8>]) -> Comes {
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        copies: keys
            .iter()
            .map(|(version, key)| (*version, &key[..]))
            .collect(),
        fronts: fronts.iter().map(Vec::as_slice).collect(),
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, given, None, NOW).unwrap();
    world.devices.push(new);
    let has_turned = back
        .copy
        .as_ref()
        .is_some_and(|keys| keys.version > keys.from);
    if let Some(keys) = &back.copy {
        let mut after = world.entries.clone();
        after.push(Raw(back.entry.clone()));
        std::mem::swap(&mut world.entries, &mut after);
        assert!(are_taken(world, keys));
        std::mem::swap(&mut world.entries, &mut after);
    }
    world.take(&back.entry, back.copy);
    Comes {
        at: world.devices.len() - 1,
        front: back.front.unwrap(),
        has_turned,
    }
}
fn newest(world: &World, by: Uid) -> (u32, Vec<u8>) {
    (world.version, world.keys[&by].clone())
}
fn front(world: &World) -> Vec<u8> {
    world.pieces[&FRONT].bytes.0.clone()
}

/// Well made and signed, and something else is inside. The good one is offered beside it.
#[test]
fn a_false_key_that_opens_hides_nothing() {
    let (mut world, by, thief) = robbed();
    let one = newest(&world, by);
    let mut other = CopyKey::new(&c(), 1).unwrap();
    other.copy = key_of(&world, 0).copy;
    let other = other.turned(&c(), 1, 3, None).unwrap();
    hands_in(&mut world, thief, &other, None);
    assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
    let given = [newest(&world, by), one];
    let fronts = [front(&world)];
    let Comes {
        at,
        front,
        has_turned,
    } = comes_with(&mut world, by, &given, &fronts);
    assert!(!front.is_damaged && has_turned);
    assert_eq!((&front.data[..], front.pieces.len()), ("true", 1));
    assert_eq!(world.version, 3);
    assert_eq!(world.read(at, 1).unwrap(), text("all of it"));
    world.piece(at, 2, &text("goes on"));
    world.open(0).unwrap();
    assert_eq!(world.read(0, 2).unwrap(), text("goes on"));
}

/// The phone gets one second key and the passkey another. The phone takes the thief off and goes on.
#[test]
fn a_second_key_for_the_passkey_alone_does_not_hide_the_third() {
    let (mut world, by, thief) = robbed();
    let (one, old_front) = (newest(&world, by), front(&world));
    let good = key_of(&world, thief);
    let [phones, other] = [(); 2].map(|()| good.turned(&c(), 1, 3, None).unwrap());
    hands_in(&mut world, thief, &phones, Some((by, &other)));
    let two = newest(&world, by);
    world.open(0).unwrap();
    // It does not open for the passkey either, and the person is told so.
    let held = hold(&mut world.devices[0], 9);
    let opens = world.devices[0].recovery_check(&held, &world.passkeys[&by], &two.1, NOW);
    assert_eq!(opens, Ok(false));
    world.open(thief).unwrap();
    world.piece(thief, 3, &text("written with the second"));
    world.read(0, 3).unwrap();
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.devices.truncate(1);
    world.take(&made.signed.entry, made.copy);
    world.piece(0, 2, &text("written after the thief went"));
    world.front(0, "new");
    let given = [newest(&world, by), two, one];
    let fronts = [front(&world), old_front];
    let Comes {
        at,
        front,
        has_turned,
    } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!((&front.data[..], front.pieces.len()), ("new", 3));
    assert!(!front.is_damaged && !has_turned);
    for number in 1..=3 {
        world.read(at, number).unwrap();
    }
    world.piece(at, 4, "[]");
}

/// Nine times the thief names another seed of the second version, before and after the phone names the right
/// one. The hash that the second key named says which it is, also when that key opened nothing.
#[test]
fn no_number_of_false_seeds_pushes_the_right_one_out() {
    for is_after in [false, true] {
        for has_oldest in [true, false] {
            let (mut world, by, thief) = robbed();
            // It came after the thief, so it writes with the thief's keys.
            let (later, _) = world.comes(by, 9);
            let mut given = vec![newest(&world, by)];
            let robs = |world: &mut World, given: &mut Vec<(u32, Vec<u8>)>| {
                for _ in 0..9 {
                    let next = key_of(world, thief);
                    let next = next.turned(&c(), world.version, 3, None).unwrap();
                    let odd = with_seed(&next, 2, &CopyKey::new(&c(), 1).unwrap());
                    hands_in(world, thief, &next, Some((by, &odd)));
                    given.insert(0, newest(world, by));
                    all_open(world, &[later, thief]);
                    if world.version == 2 {
                        world.piece(later, 2, &text("written with the second"));
                    }
                }
            };
            robs(&mut world, &mut given);
            let right = seed_of(&key_of(&world, later), 2);
            world.open(0).unwrap();
            world.turn(0);
            given.insert(0, newest(&world, by));
            world.open(thief).unwrap();
            if is_after {
                robs(&mut world, &mut given);
            }
            if !has_oldest {
                // After thirty days. Nothing names the hash of the second one now, and the phone came first.
                given.truncate(given.len() - 2);
            }
            world.open(later).unwrap();
            world.seen(later).unwrap();
            world.front(later, "new");
            let fronts = [front(&world)];
            let Comes {
                at,
                front,
                has_turned,
            } = comes_with(&mut world, by, &given, &fronts);
            assert_eq!((&front.data[..], front.pieces.len()), ("new", 2));
            assert_eq!(seed_of(&key_of(&world, at), 2), right);
            assert_eq!(has_turned, is_after);
            assert_eq!(world.read(at, 2).unwrap(), text("written with the second"));
            assert_eq!(world.read(at, 1).unwrap(), text("all of it"));
            world.open(0).unwrap();
            world.piece(at, 5, "[]");
        }
    }
}

/// The keys of that version are gone, and the thief came before whoever knows better. The first piece that is
/// read says it, and the device turns the key once more.
#[test]
fn a_piece_says_which_seed_was_right_when_no_key_does() {
    let (mut world, by, thief) = robbed();
    let (honest, _) = world.comes(by, 9);
    world.seen(honest).unwrap();
    world.turn(honest);
    all_open(&mut world, &[0, thief]);
    world.piece(honest, 2, &text("written with the second"));
    let right = seed_of(&key_of(&world, honest), 2);
    let next = key_of(&world, thief).turned(&c(), 2, 4, None).unwrap();
    let odd = with_seed(&next, 2, &CopyKey::new(&c(), 1).unwrap());
    hands_in(&mut world, thief, &next, Some((by, &odd)));
    let three = newest(&world, by);
    all_open(&mut world, &[0, honest]);
    world.turn(honest);
    world.front(honest, "new");
    let (given, fronts) = ([newest(&world, by), three], [front(&world)]);
    let Comes { at, has_turned, .. } = comes_with(&mut world, by, &given, &fronts);
    assert!(has_turned);
    assert_ne!(seed_of(&key_of(&world, at), 2), right);
    // The device that knows the right one refuses what contradicts it.
    assert_eq!(world.open(honest), Err(Error::CopyKeyUnavailable));
    assert_eq!(world.read(at, 2).unwrap(), text("written with the second"));
    assert_eq!(seed_of(&key_of(&world, at), 2), right);
    let early = world.devices[at].recovery_piece(9, 1, "[]", NOW).err();
    assert_eq!(early, Some(Error::CopyKeyUnavailable));
    world.turn(at);
    settle(&mut world);
    for at in [0, honest, thief, at] {
        assert_eq!(seed_of(&key_of(&world, at), 2), right);
        assert_eq!(state(&world.devices[at], NOW), RecoveryState::Ready);
    }
    // From now on nobody needs the older ones.
    let (given, fronts) = ([newest(&world, by)], [front(&world)]);
    let Comes { at, .. } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!(world.read(at, 2).unwrap(), text("written with the second"));
}

/// A phone wrote a piece again, with the front that names it, and is lost. The laptop takes it off. The new key
/// names the last front the laptop knows, so it looks right before: else the server puts the front of before
/// back, whose piece it has no more, and the one there is of a device that has gone.
#[test]
fn what_a_lost_phone_wrote_again_stays_when_the_laptop_looked_before_it_took_it_off() {
    let (mut world, by, phone) = robbed();
    world.seen(0).unwrap();
    settle_among(&mut world, &[0, phone]);
    let before = front(&world);
    let old = world.read(phone, 1).unwrap();
    let new = old.replace("all of it", "all of it, and more");
    world.piece(phone, 1, &new);
    world.front(phone, "of the phone");
    let last = Named {
        revision: world.pieces[&FRONT].revision,
        hash: Hex(c().hash(&front(&world)).unwrap()),
    };
    world.seen(0).unwrap();
    world.removes(0, phone);
    world.open(0).unwrap();
    assert_eq!(key_of(&world, 0).front, Some(last));
    assert_ne!(front(&world), before);
    world.seen(0).unwrap();
    assert_eq!(world.read(0, 1).unwrap(), new);
    world.front(0, "goes on");
    let (back, seen) = world.comes(by, 9);
    assert!(seen.is_some_and(|seen| !seen.is_behind && !seen.is_damaged));
    assert_eq!(world.read(back, 1).unwrap(), new);
}

/// The right seeds, and the name of a front that nobody can reach.
#[test]
fn a_key_that_names_a_front_far_ahead_keeps_nobody_out() {
    for revision in [COPY_COUNT_MAX, u32::MAX] {
        let (mut world, by, thief) = robbed();
        let one = newest(&world, by);
        let far = Named {
            revision,
            hash: Hex([7; 48]),
        };
        let key = key_of(&world, thief);
        let key = key.turned(&c(), 1, 3, Some(far)).unwrap();
        let (list, core) = (world.list(), &world.devices[thief]);
        let (id, keys) = (core.name().device, keys_of(core));
        let public = |to: &Id| list.copy_key(to).unwrap().to_vec();
        let seal = |to: Id| {
            key.seal(&c(), &list, (&to, &public(&to)), (&id, &keys))
                .unwrap()
        };
        let sealed = [by, world.id(0), world.id(thief)].map(|to| (to, seal(to.0)));
        let is_named = revision == COPY_COUNT_MAX;
        let head = Head::read(&c(), &list.bytes(&c()).unwrap()).unwrap();
        assert_eq!(check(&c(), &head, &sealed[0].1).is_ok(), is_named);
        (world.keys, world.version) = (sealed.into(), 2);
        let good = front(&world);
        if is_named {
            // An honest server compares the name with the front it has. This one does not.
            world.open(0).unwrap();
        } else {
            assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
        }
        for given in [
            vec![newest(&world, by), one.clone()],
            vec![newest(&world, by)],
        ] {
            let mut new = device(ANN);
            let held = hold(&mut new, 9);
            let given = Given {
                proof: None,
                copies: given.iter().map(|(of, key)| (*of, &key[..])).collect(),
                fronts: vec![&good],
                ..world.given(by)
            };
            let is_one = given.copies.len() == 1;
            let back = new.recovery_restore(&held, given, None, NOW);
            if !is_named && is_one {
                assert_eq!(back.err(), Some(Error::ArchiveDamaged));
                continue;
            }
            let seen = back.unwrap().front.unwrap();
            assert_eq!((&seen.data[..], seen.pieces.len()), ("true", 1));
            assert!(
                !seen.is_damaged && seen.is_behind,
                "a later one may be kept back"
            );
        }
        let seen = world.turn(0).unwrap();
        assert_eq!((&seen.data[..], seen.is_behind), ("true", is_named));
        let seen = world.seen(0).unwrap().unwrap();
        assert!(!seen.is_damaged && !seen.is_behind);
        world.front(0, "goes on");
        let (_, seen) = world.comes(by, 9);
        assert_eq!(seen.unwrap().data, "goes on");
    }
}

/// The server alone says what the newest version is.
#[test]
fn a_version_close_to_the_end_keeps_nobody_on_the_list() {
    let (mut world, by, thief) = robbed();
    let good = front(&world);
    for from in [COPY_VERSIONS, COPY_COUNT_MAX, u32::MAX] {
        let over = world.devices[0].recovery_turn(from, Some(&good)).err();
        assert_eq!(over, Some(Error::ArchiveFull));
    }
    // The phone never had most of the ones before. It is the number that counts, for the server as well.
    world.version = COPY_VERSIONS - 1;
    world.turn(0);
    let gone = world.id(thief).0;
    for _ in 0..2 {
        let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
        assert!(made.copy.is_none());
        world.devices[0].list_release(&made.signed.entry).unwrap();
        world.again(0);
    }
    let touch = world.touch(0, by, 9);
    let core = &mut world.devices[0];
    let made = core.recovery_remove(&by.0, Some(&touch), NOW).unwrap();
    core.list_release(&made.signed.entry).unwrap();
    let made = core.list_replace(NOW).unwrap();
    assert!(made.copy.is_none());
    core.list_release(&made.signed.entry).unwrap();
    let full = core.recovery_turn(COPY_VERSIONS, Some(&good)).err();
    assert_eq!(full, Some(Error::ArchiveFull));
    let gone = Some(world.id(thief).0);
    let (back, seen) = world.comes_for(by, 9, gone);
    assert_eq!(seen.unwrap().data, "true");
    assert_eq!(world.read(back, 1).unwrap(), text("all of it"));
    // The way on is a new copy.
    let copy = world.devices[back].recovery_begin(NOW).unwrap();
    assert_eq!((copy.version, copy.from), (1, 0));

    // A program of the thief's own names one that is none any more.
    let (world, by, thief) = robbed();
    let mut key = serde_json::to_value(key_of(&world, thief)).unwrap();
    key["seeds"][0][0] = (COPY_VERSIONS + 1).into();
    let key: CopyKey = serde_json::from_value(key).unwrap();
    let (list, core) = (world.list(), &world.devices[thief]);
    let public = list.copy_key(&by.0).unwrap();
    let (own, keys) = (core.name().device, keys_of(core));
    let sealed = key.seal(&c(), &list, (&by.0, public), (&own, &keys));
    let sealed = sealed.unwrap();
    let refused = SealedKey::read(&c(), &list, &by.0, &sealed).err();
    assert_eq!(refused, Some(Error::ArchiveDamaged));
    let head = Head::read(&c(), &list.bytes(&c()).unwrap()).unwrap();
    let refused = check(&c(), &head, &sealed).err();
    assert_eq!(refused, Some(Error::Malformed));
}

struct Signs<'a> {
    list: &'a List,
    by: &'a Core,
}
impl Signs<'_> {
    /// An entry with this key for the copy, for a device or a passkey of the thief's.
    fn entry(&self, action: Action, class: Class, copy: &[u8], time: u64) -> Vec<u8> {
        let (c, list) = (c(), self.list);
        let own = self.by.name().device;
        let keys = c.new_keys().unwrap();
        let signer = list.device(&own).unwrap();
        let named = list.wants_copy_of(signer, action);
        let entry = Entry {
            account: list.account,
            identity: Some(list.identity),
            number: list.number() + 1,
            previous: Some(list.hash()),
            action,
            device: c.id().unwrap(),
            class,
            key: keys.public().to_vec(),
            by: own,
            time,
            request: None,
            contract: CONTRACT_VERSION,
            gone: None,
            expects: Some(list.identity),
            copy: Some(copy.to_vec()),
            signer_copy: named.then(|| self.by.device.copy_public(&c).unwrap()),
            touch: None,
        };
        entry.sign(&c, &keys_of(self.by), Some(&keys)).unwrap()
    }
}

/// Two devices with such a key, and nobody could be taken off any more.
#[test]
fn a_key_that_nothing_can_be_sealed_for_comes_onto_no_list() {
    let (mut world, by, thief) = robbed();
    let list = world.list();
    let signs = Signs {
        list: &list,
        by: &world.devices[thief],
    };
    let good = c().new_hpke_keys().unwrap().public;
    let mut half = good.clone();
    half[..1_184].fill(0xff);
    let bad = [vec![0xff; COPY_PUBLIC], half];
    let kinds = [(Action::Add, Class::Web), (Action::Replace, Class::Ios)];
    let entries: Vec<_> = kinds
        .iter()
        .flat_map(|(action, class)| bad.each_ref().map(|key| (*action, *class, key)))
        .map(|(action, class, key)| signs.entry(action, class, key, NOW))
        .collect();
    let mut head = Head::read(&c(), &list.bytes(&c()).unwrap()).unwrap();
    for entry in &entries {
        assert_eq!(head.next(&c(), entry).err(), Some(Error::ListInvalid));
        let learned = world.devices[0].list_accepted(entry, NOW).err();
        assert_eq!(learned, Some(Error::ListInvalid));
    }
    let entry = Signs {
        list: &list,
        by: &world.devices[thief],
    };
    let entry = entry.entry(Action::Add, Class::Web, &good, NOW);
    assert!(head.next(&c(), &entry).is_ok());
    // The one the first device names for itself, which nobody but the reader looks at.
    let mut alone = World::new();
    let first = &alone.devices[0];
    let list = alone.list();
    let (own, id) = (keys_of(first), c().id().unwrap());
    let keys = c().new_keys().unwrap();
    let entry = Entry {
        account: list.account,
        identity: Some(list.identity),
        number: 2,
        previous: Some(list.hash()),
        action: Action::RecoveryAdd,
        device: id,
        class: Class::Recovery,
        key: keys.public().to_vec(),
        by: first.name().device,
        time: NOW,
        request: None,
        contract: CONTRACT_VERSION,
        gone: None,
        expects: Some(list.identity),
        copy: Some(good),
        signer_copy: Some(vec![0xff; COPY_PUBLIC]),
        touch: None,
    };
    let entry = entry.sign(&c(), &own, Some(&keys)).unwrap();
    let refused = alone.devices[0].list_accepted(&entry, NOW).err();
    assert_eq!(refused, Some(Error::ListInvalid));
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    assert!(made.copy.is_some() && made.signed.view.device.0 == gone);
    let _ = by;
}

/// The first device leaves on the day the thief came. The thief is not the first one by that.
#[test]
fn nobody_becomes_the_first_device_because_the_first_one_went() {
    let (mut world, by, thief) = robbed();
    world.removes(0, 0);
    world.turn(thief);
    let held = hold(&mut world.devices[thief], 6);
    let core = &mut world.devices[thief];
    let needed = Some(Error::PasskeyNeeded);
    assert_eq!(core.recovery_create(&held, None, NOW).err(), needed);
    let touch = Touch {
        held: Uid(hold(core, 9)),
        passkey: Raw(world.passkeys[&by].clone()),
    };
    let held = hold(core, 6);
    let made = core.recovery_create(&held, Some(&touch), NOW);
    let made = made.unwrap().made.signed;
    assert_eq!(made.view.touched_by, Some(by));

    // The first one keeps its place with new keys.
    let mut world = World::new();
    let made = world.devices[0].list_replace(NOW).unwrap();
    world.take(&made.signed.entry, made.copy);
    assert!(world.list().devices[0].came == 1);
}

/// Behind the thief's device on the list it would be taken off again and again. So that one goes with the same
/// entry, also where there is room.
#[test]
fn whoever_comes_back_takes_the_thief_off_in_the_same_entry() {
    let (mut world, by, thief) = robbed();
    let (new, _) = world.comes(by, 9);
    world.removes(thief, new);
    let gone = world.id(thief);
    let (back, seen) = world.comes_for(by, 9, Some(gone.0));
    assert_eq!(seen.unwrap().data, "true");
    assert_eq!(world.devices[thief].state(), DeviceState::Removed);
    let list = world.list();
    assert!(list.device(&gone.0).is_none() && list.chatting().count() == 2);
    // The thief knows no key of what comes now.
    assert_eq!(world.version, 3);
    world.piece(back, 2, "[]");
    world.open(0).unwrap();
    assert_eq!(world.read(0, 2).unwrap(), "[]");
}

/// Well made, and it names nothing.
#[test]
fn an_empty_front_hides_no_piece() {
    let (mut world, by, thief) = robbed();
    let good = front(&world);
    let core = &world.devices[thief];
    let (own, keys) = (core.name().device, keys_of(core));
    let plain = front_plain(&Index::new(), "{}");
    let empty = key_of(&world, thief)
        .seal_piece(&c(), &world.list(), (FRONT, 2), &plain, (&own, &keys), NOW)
        .unwrap();
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        fronts: vec![&empty, &good],
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, given, None, NOW).unwrap();
    let seen = back.front.unwrap();
    assert_eq!((&seen.data[..], seen.revision), ("{}", 2));
    assert_eq!((seen.pieces[0].number, seen.pieces[0].revision), (1, 1));
    let core = &mut world.devices[0];
    let seen = core.recovery_seen(Some(&empty)).unwrap().unwrap();
    assert_eq!((seen.revision, seen.pieces.len()), (2, 1));
    // The next front names it again.
    world.front(0, "goes on");
    let (back, seen) = world.comes(by, 9);
    assert_eq!(seen.unwrap().pieces.len(), 1);
    assert_eq!(world.read(back, 1).unwrap(), text("all of it"));
}

/// The last revision there is, and one that is none any more.
#[test]
fn a_front_with_the_last_revision_ends_the_copy_and_nothing_else() {
    let (mut world, by, thief) = robbed();
    let core = &world.devices[thief];
    let (own, keys) = (core.name().device, keys_of(core));
    let plain = front_plain(&Index::new(), "{}");
    let head = Head::read(&c(), &world.list().bytes(&c()).unwrap()).unwrap();
    let [over, last] = [u32::MAX, COPY_COUNT_MAX].map(|revision| {
        let (of, by) = ((FRONT, revision), (&own, &keys));
        let key = key_of(&world, thief);
        key.seal_piece(&c(), &world.list(), of, &plain, by, NOW)
            .unwrap()
    });
    assert_eq!(check(&c(), &head, &over).err(), Some(Error::Malformed));
    let core = &mut world.devices[0];
    let refused = core.recovery_seen(Some(&over)).err();
    assert_eq!(refused, Some(Error::ArchiveDamaged));
    core.recovery_seen(Some(&last)).unwrap();
    let full = core.recovery_front("x", NOW).err();
    assert_eq!(full, Some(Error::ArchiveFull));
    let far = core.recovery_piece(1, u32::MAX, "[]", NOW).err();
    assert_eq!(far, Some(Error::Malformed));
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.take(&made.signed.entry, made.copy);
    let given = [newest(&world, by)];
    let back = comes_with(&mut world, by, &given, &[last]);
    assert_eq!(world.read(back.at, 1).unwrap(), text("all of it"));
}

/// Its entry is a day ahead, as far as a server lets it be, and the clock of the owner is behind.
#[test]
fn an_entry_a_day_ahead_keeps_nobody_away() {
    let (mut world, by, thief) = robbed();
    let list = world.list();
    let signs = Signs {
        list: &list,
        by: &world.devices[thief],
    };
    let good = c().new_hpke_keys().unwrap().public;
    let entry = signs.entry(Action::Add, Class::Web, &good, NOW + DAY);
    world.take(&entry, None);
    let mut new = device(ANN);
    let (held, _) = new.recovery_hold(&passkey(9), NOW - 60).unwrap();
    let back = new.recovery_restore(&held, world.given(by), None, NOW - 60);
    assert!(back.is_ok());
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW - 60);
    assert!(made.unwrap().copy.is_some());
}

/// Five passkeys of the thief's own would leave no place for one of the owner's. It adds none on its first day,
/// and none of its own opens the way.
#[test]
fn a_new_device_adds_no_passkey_with_one_of_its_own() {
    let (mut world, by, thief) = robbed();
    let held = hold(&mut world.devices[thief], 6);
    let core = &mut world.devices[thief];
    let mine = core.recovery_create(&held, None, NOW).err();
    assert_eq!(mine, Some(Error::PasskeyNeeded));
    let strange = Touch {
        held: Uid(held),
        passkey: Raw(world.passkeys[&by].clone()),
    };
    let refused = core.recovery_remove(&by.0, Some(&strange), NOW).err();
    assert_eq!(refused, Some(Error::ArchiveDamaged));
    assert_eq!(world.list().recovery().count(), 1);
    const { assert!(RECOVERY_KEYS > 1) };
}

/// Under the hash of a key that the thief keeps, everybody it says gets another one.
fn keeps_it(world: &mut World, thief: usize, is_for: &dyn Fn(&Id) -> bool) -> CopyKey {
    let good = key_of(world, thief);
    let [kept, other] = [(); 2].map(|()| good.turned(&c(), world.version, 3, None).unwrap());
    let devices = world.list().devices.clone();
    hands_in(world, thief, &kept, None);
    let right = std::mem::take(&mut world.keys);
    world.version -= 1;
    hands_in_as(world, thief, &other, &kept);
    for d in devices {
        if !is_for(&d.device) {
            let to = Uid(d.device);
            world.keys.insert(to, right[&to].clone());
        }
    }
    kept
}
fn hands_in_as(world: &mut World, thief: usize, inside: &CopyKey, named: &CopyKey) {
    let all: Vec<Uid> = world.list().devices.iter().map(|d| Uid(d.device)).collect();
    let mut keys = BTreeMap::new();
    let version = world.version;
    for to in all {
        world.version = version;
        hands_in(world, thief, named, Some((to, inside)));
        keys.insert(to, world.keys[&to].clone());
    }
    world.keys = keys;
}
fn writes(world: &World, by: usize, key: &CopyKey, of: (u32, u32), plain: &[u8]) -> Vec<u8> {
    let core = &world.devices[by];
    let by = (&core.name().device, &keys_of(core));
    key.seal_piece(&c(), &world.list(), of, plain, by, NOW)
        .unwrap()
}

/// The thief alone has the newest key, and writes a front with it that nobody else opens.
#[test]
fn a_seed_that_the_thief_keeps_hides_nothing() {
    let (mut world, by, thief) = robbed();
    let (one, good) = (newest(&world, by), front(&world));
    let kept = keeps_it(&mut world, thief, &|_| true);
    let plain = front_plain(&Index::new(), "{}");
    let false_front = writes(&world, thief, &kept, (FRONT, 2), &plain);
    let two = newest(&world, by);
    let lone = |copies: &[&(u32, Vec<u8>)], fronts: Vec<&[u8]>| {
        let mut new = device(ANN);
        let held = hold(&mut new, 9);
        let given = Given {
            proof: None,
            copies: copies.iter().map(|(of, key)| (*of, &key[..])).collect(),
            fronts,
            ..world.given(by)
        };
        let back = new.recovery_restore(&held, given, None, NOW).unwrap();
        let keys = back.copy.unwrap();
        assert_eq!((keys.version, keys.from), (3, 2));
        back.front.unwrap()
    };
    for fronts in [vec![&false_front[..], &good[..]], vec![&good[..]]] {
        let seen = lone(&[&two, &one], fronts);
        assert_eq!((&seen.data[..], seen.pieces.len()), ("true", 1));
        assert!(!seen.is_damaged && seen.is_behind);
    }

    assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
    let turned = world.devices[0].recovery_turn(2, Some(&false_front));
    let (keys, seen) = turned.unwrap();
    assert!(seen.is_some_and(|seen| seen.is_damaged && seen.pieces.len() == 1));
    world.take_keys(Some(keys));
    world.open(0).unwrap();
    assert_eq!(world.read(0, 1).unwrap(), text("all of it"));
    let core = &mut world.devices[0];
    core.recovery_seen(Some(&false_front)).unwrap();
    world.front(0, "after");
    let (_, seen) = world.comes(by, 9);
    let seen = seen.unwrap();
    assert_eq!(
        (&seen.data[..], seen.revision, seen.pieces.len()),
        ("after", 3, 1)
    );
    assert!(!seen.is_damaged && !seen.is_behind);
}

/// The phone gets the right key and the passkey one that does not fit. Nobody sees it, so the phone goes by who
/// made the key: it turns before it writes.
#[test]
fn a_key_of_a_later_device_is_turned_before_anything_is_written() {
    let (mut world, by, thief) = robbed();
    let (one, old) = (newest(&world, by), front(&world));
    keeps_it(&mut world, thief, &|to| *to == by.0);
    let two = newest(&world, by);
    world.open(0).unwrap();
    let unavailable = Some(Error::CopyKeyUnavailable);
    let core = &mut world.devices[0];
    assert_eq!(core.recovery_piece(2, 1, "[]", NOW).err(), unavailable);
    let view = core.recovery_state(NOW).unwrap().copy.unwrap();
    assert_eq!((view.version, view.is_key_old), (2, true));
    world.turn(0);
    world.piece(0, 2, &text("written after the theft"));
    world.front(0, "new");
    // The thief's device takes the key of the one that came before it.
    world.open(thief).unwrap();
    assert_eq!(state(&world.devices[thief], NOW), RecoveryState::Ready);
    let (given, fronts) = ([newest(&world, by), two, one], [front(&world), old]);
    let Comes { at, front, .. } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!((&front.data[..], front.pieces.len()), ("new", 2));
    assert!(!front.is_damaged && !front.is_behind);
    let read = world.read(at, 2).unwrap();
    assert_eq!(read, text("written after the theft"));
}

/// A key of the last device is turned by whoever came before it, and each time by an earlier one: it ends with
/// the first, however they come and go.
#[test]
fn turning_the_key_of_a_later_device_comes_to_an_end() {
    for count in [2, 5] {
        for is_last_first in [true, false] {
            let (mut world, by, _) = robbed();
            while world.devices.len() < count {
                world.comes(by, 9);
            }
            for at in 0..count {
                world.seen(at).unwrap();
            }
            world.turn(count - 1);
            let begun = world.version;
            let mut order: Vec<usize> = (0..count).collect();
            if is_last_first {
                order.reverse();
            }
            for _ in 0..count {
                for at in &order {
                    world.open(*at).unwrap();
                    if is_due(&world.devices[*at]) {
                        world.turn(*at);
                    }
                }
            }
            let turns = world.version - begun;
            assert_eq!(turns as usize, if is_last_first { count - 1 } else { 1 });
            assert!(!world.devices.iter().any(is_due));
            for at in order {
                world.piece(at, 7, "[]");
            }
        }
    }
}

/// The good key is gone after its thirty days. The person comes back all the same, and the copy goes on.
#[test]
fn a_copy_that_nothing_opens_any_more_goes_on_with_the_next_version() {
    let (mut world, by, thief) = robbed();
    let good = newest(&world, by);
    let old = front(&world);
    let kept = keeps_it(&mut world, thief, &|_| true);
    let plain = front_plain(&Index::new(), "{}");
    let false_front = writes(&world, thief, &kept, (FRONT, 2), &plain);
    let (given, fronts) = ([newest(&world, by)], [false_front.clone()]);
    let id = key_of(&world, 0).copy;
    // Nothing given but the list: then it comes in without the copy, and the front says which one it is.
    let mut bare = device(ANN);
    let held = hold(&mut bare, 9);
    let none = Given {
        proof: None,
        copies: Vec::new(),
        fronts: Vec::new(),
        ..world.given(by)
    };
    let back = bare.recovery_restore(&held, none, None, NOW).unwrap();
    assert!(back.copy.is_none() && back.front.is_none());
    bare.known.own = Some(world.list());
    bare.recovery.is_restoring = false;
    bare.device.state = DeviceState::Active;
    assert_eq!(
        bare.recovery_turn(2, None).err(),
        Some(Error::CopyKeyUnavailable)
    );

    let Comes {
        at,
        front,
        has_turned,
    } = comes_with(&mut world, by, &given, &fronts);
    assert!(front.is_damaged && front.is_behind && has_turned);
    assert_eq!((front.revision, front.pieces.len()), (2, 0));
    assert_eq!((world.version, key_of(&world, at).copy), (3, id));
    world.piece(at, 5, &text("goes on"));
    world.front(at, "goes on");
    // The phone has the older ones, and gives them on.
    world.open(0).unwrap();
    assert_eq!(world.read(0, 5).unwrap(), text("goes on"));
    assert_eq!(world.read(0, 1).unwrap(), text("all of it"));
    world.turn(0);
    world.open(at).unwrap();
    assert_eq!(world.read(at, 1).unwrap(), text("all of it"));
    // A key that turns up later opens what it opened.
    let given = [newest(&world, by), good];
    let fronts = [super::robbed::front(&world), old];
    let Comes { front, .. } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!((&front.data[..], front.pieces.len()), ("goes on", 2));

    // A device of the list that has nothing at all, by its own key or by the front.
    let (mut world, by, thief) = robbed();
    let (new, _) = world.comes(by, 9);
    keeps_it(&mut world, thief, &|_| true);
    for by_front in [true, false] {
        world.devices[new].recovery.copy = None;
        let good = super::robbed::front(&world);
        if by_front {
            let turned = world.devices[new].recovery_turn(world.version, Some(&good));
            let (keys, seen) = turned.unwrap();
            assert!(seen.unwrap().is_damaged && are_taken(&world, &keys));
        } else {
            assert_eq!(world.open(new), Err(Error::CopyKeyUnavailable));
            let turned = world.devices[new].recovery_turn(world.version, None);
            world.take_keys(Some(turned.unwrap().0));
            world.open(new).unwrap();
            world.open(0).unwrap();
        }
    }
}

/// The phone takes the thief off without having seen the thief's fronts. The server goes back to the last one
/// from before them, and another device has seen them. Their revisions are there a second time then.
#[test]
fn the_fronts_of_a_thief_who_went_keep_nobody_from_writing() {
    let (mut world, by, thief) = robbed();
    let (honest, _) = world.comes(by, 9);
    let of_before = world.pieces[&FRONT].clone();
    for at in [thief, honest] {
        world.open(at).unwrap();
        world.seen(at).unwrap();
    }
    world.front(thief, "false");
    world.front(thief, "false");
    let of_thief = world.pieces[&FRONT].clone();
    world.seen(honest).unwrap();
    world.piece(honest, 2, &text("written meanwhile"));

    world.removes(0, thief);
    world.pieces.insert(FRONT, of_before.clone());
    world.open(honest).unwrap();
    let seen = world.seen(honest).unwrap().unwrap();
    assert_eq!((&seen.data[..], seen.revision), ("true", 1));
    world.front(honest, "new");
    assert_eq!(world.pieces[&FRONT].revision, 2);
    // Now that one binds, and nobody goes back behind it.
    let new = world.pieces.insert(FRONT, of_before.clone()).unwrap();
    assert_eq!(world.seen(honest).err(), Some(Error::ArchiveOlder));
    world.pieces.insert(FRONT, of_thief.clone());
    world.open(0).unwrap();
    assert_eq!(world.seen(0).err(), Some(Error::ArchiveDamaged));
    world.pieces.insert(FRONT, new.clone());
    let seen = world.seen(0).unwrap().unwrap();
    assert_eq!((&seen.data[..], seen.pieces.len()), ("new", 2));

    // Whoever comes back gets them all, and the one that counts comes first.
    let given = [newest(&world, by)];
    let fronts = [&new, &of_thief, &of_before].map(|front| front.bytes.0.clone());
    let Comes { at, front, .. } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!((&front.data[..], front.revision), ("new", 2));
    assert!(!front.is_damaged && !front.is_behind);
    world.front(at, "goes on");
    assert_eq!(world.pieces[&FRONT].revision, 3);
}

/// Nobody else ever wrote one.
#[test]
fn without_the_front_of_a_thief_who_went_there_is_none() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (thief, _) = world.comes(by, 9);
    let (honest, _) = world.comes(by, 9);
    world.seen(thief).unwrap();
    world.front(thief, "false");
    world.seen(honest).unwrap();
    assert_eq!(
        world.devices[honest].recovery_seen(None).err(),
        Some(Error::ArchiveOlder)
    );
    world.removes(0, thief);
    world.pieces.clear();
    world.open(honest).unwrap();
    // Also when it turns the key before it asks.
    assert_eq!(world.turn(honest).map(|_| ()), None);
    assert_eq!(key_of(&world, honest).front, None);
    assert!(world.seen(honest).unwrap().is_none());
    world.front(honest, "new");
    assert_eq!(world.pieces[&FRONT].revision, 1);
    world.open(0).unwrap();
    world.turn(0);
    assert_eq!(world.seen(0).unwrap().unwrap().data, "new");
}

/// The keys did not fit any more when the entry came, for the thief had turned the key a moment before, or
/// this device had begun another copy that the server did not want. The server takes the entry alone.
#[test]
fn an_entry_that_was_taken_without_its_keys_stops_nothing() {
    for (has_turned, begins, opens) in [
        (false, false, false),
        (false, false, true),
        (true, false, true),
        (false, true, false),
        (false, true, true),
        (true, true, true),
    ] {
        let (mut world, by, thief) = robbed();
        let (honest, _) = world.comes(by, 9);
        let copy = key_of(&world, 0).copy;
        if has_turned {
            world.turn(thief);
        }
        if begins {
            for _ in 0..2 {
                world.devices[0].recovery_begin(NOW).unwrap();
                world.again(0);
            }
        }
        let gone = world.id(thief).0;
        let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
        assert!(made.copy.is_some());
        world.take(&made.signed.entry, None);
        // Another one in the same way, and it still knows what was there before.
        let touch = world.touch(0, by, 9);
        let made = world.devices[0].recovery_create(&touch.held.0, None, NOW);
        world.take(&made.unwrap().made.signed.entry, None);
        if opens {
            world.open(0).unwrap();
            assert!(is_due(&world.devices[0]));
        }
        world.turn(0);
        assert_eq!(world.version, if has_turned { 3 } else { 2 });
        assert_eq!(key_of(&world, 0).copy, copy);
        settle(&mut world);
        assert_eq!(world.read(0, 1).unwrap(), text("all of it"));
        world.seen(0).unwrap();
        world.piece(0, 2, &text("goes on"));
        world.front(0, "new");
        assert_eq!(world.read(honest, 2).unwrap(), text("goes on"));
        assert_eq!(world.seen(honest).unwrap().unwrap().data, "new");
    }
}

/// Once the server has shown the new one, the one before never comes back.
#[test]
fn a_copy_that_was_left_for_another_one_stays_left() {
    let (mut world, _, _) = robbed();
    let before = world.keys[&world.id(0)].clone();
    let copy = world.devices[0].recovery_begin(NOW).unwrap();
    assert_eq!(world.devices[0].recovery_open(&before, NOW), Ok(()));
    let copy_id = key_of(&world, 0).copy;
    let new = world.devices[0].recovery_begin(NOW).unwrap();
    drop(copy);
    world.version = 0;
    world.take_keys(Some(new));
    world.open(0).unwrap();
    assert_ne!(key_of(&world, 0).copy, copy_id);
    let refused = world.devices[0].recovery_open(&before, NOW);
    assert_eq!(refused, Err(Error::ArchiveOlder));
}

/// The server keeps the keys of a passkey for as long as it is on the list. The oldest ones alone open what
/// was written under them, and a device made the newest that had never had those.
#[test]
fn every_version_there_can_be_is_given_at_once() {
    let (mut world, by, thief) = robbed();
    let mut given = vec![newest(&world, by)];
    world.turn(0);
    given.push(newest(&world, by));
    world.piece(0, 2, &text("under the second"));
    // The thief's program leaves all but its own newest out, each time.
    while world.version < COPY_VERSIONS {
        let next = CopyKey::unknown(key_of(&world, 0).copy.0);
        let next = next.turned(&c(), world.version, 3, None).unwrap();
        hands_in(&mut world, thief, &next, None);
        given.push(newest(&world, by));
    }
    given.reverse();
    assert_eq!(given.len(), COPY_VERSIONS as usize);
    let fronts = [front(&world)];
    let Comes { at, front, .. } = comes_with(&mut world, by, &given, &fronts);
    assert_eq!(front.data, "true");
    assert_eq!(world.read(at, 1).unwrap(), text("all of it"));
    assert_eq!(world.read(at, 2).unwrap(), text("under the second"));
}

// --------------------------------------------------------------------------- one word against another

/// The thief's next key names another seed for version 2. `bait`: a piece under that one, of any number.
fn says_another(world: &mut World, thief: usize) -> impl Fn(&World, u32) -> Vec<u8> {
    let copy = key_of(world, thief).copy.0;
    let other = CopyKey::unknown(copy).turned(&c(), 1, 1, None).unwrap();
    let at = world.list().number();
    let next = key_of(world, thief)
        .turned(&c(), world.version, at, None)
        .unwrap();
    hands_in(world, thief, &with_seed(&next, 2, &other), None);
    move |world, number| writes(world, thief, &other, (number, 1), text("bait").as_bytes())
}
fn reads(world: &mut World, at: usize, (number, bytes): &(u32, Vec<u8>)) {
    let read = world.devices[at].recovery_read(*number, bytes);
    assert_eq!(read.unwrap().1, text("bait"));
    world.again(at);
}

/// Older versions are known to a device that came later by the word of the first one alone. A piece the thief
/// wrote says another seed, and the word of whoever came first counts more: the honest ones agree again, however
/// many such pieces there are, and whether the thief is still there or not.
#[test]
fn a_piece_of_a_thief_turns_no_two_devices_against_each_other() {
    for (count, has_read, goes) in [
        (1, false, false),
        (1, true, false),
        (1, true, true),
        (2, true, false),
        (2, true, true),
    ] {
        let (mut world, by, thief) = robbed();
        for _ in 0..2 {
            world.turn(0);
            world.open(thief).unwrap();
        }
        let mut honest = vec![0];
        for _ in 0..count {
            let (at, _) = world.comes(by, 9);
            honest.push(at);
        }
        settle_among(&mut world, &honest);
        for at in &honest {
            world.seen(*at).unwrap();
        }
        world.open(thief).unwrap();
        let right = seed_of(&key_of(&world, 0), 2);
        let bait = says_another(&mut world, thief);
        let baits = (7..12).map(|number| (number, bait(&world, number)));
        let baits: Vec<(u32, Vec<u8>)> = baits.collect();
        for at in &honest[1..] {
            world.open(*at).unwrap();
            if has_read {
                reads(&mut world, *at, &baits[0]);
            }
        }
        if goes {
            settle_among(&mut world, &[0]);
            world.removes(0, thief);
        }
        let turns = settle_among(&mut world, &honest);
        assert!(turns <= 3, "{turns} turns");
        // Each device believes one such piece at most, and none any more once the first one has spoken.
        for (number, bait) in baits.iter().enumerate().skip(1) {
            for at in &honest[1..] {
                if goes {
                    let read = world.devices[*at].recovery_read(bait.0, &bait.1).err();
                    assert_eq!(read, Some(Error::ArchiveDamaged));
                    world.again(*at);
                } else {
                    reads(&mut world, *at, bait);
                }
            }
            let turns = settle_among(&mut world, &honest);
            let most = if has_read || number > 1 { 0 } else { 3 };
            assert!(turns <= most, "{turns} turns after piece {number}");
        }
        for at in honest {
            assert_eq!(seed_of(&key_of(&world, at), 2), right);
            assert_eq!(world.read(at, 1).unwrap(), text("all of it"));
            world.piece(at, 1, &text("all of it"));
        }
    }
}

/// The first device was away when version 2 was made and has the thief's word about it. Those who saw it made
/// say so once each, and then let it be: they have the right one themselves.
#[test]
fn a_first_device_that_was_told_wrong_is_contradicted_once() {
    for count in [1, 2] {
        let (mut world, by, thief) = robbed();
        let mut honest = vec![0];
        for _ in 0..count {
            honest.push(world.comes(by, 9).0);
        }
        settle_among(&mut world, &honest);
        let of = world.version + 1;
        world.turn(honest[1]);
        world.open(thief).unwrap();
        for at in &honest[1..] {
            world.open(*at).unwrap();
            world.seen(*at).unwrap();
        }
        let right = seed_of(&key_of(&world, honest[1]), of);
        world.piece(honest[1], 2, &text("while the first was away"));
        let at = world.list().number();
        let next = key_of(&world, thief)
            .turned(&c(), world.version, at, None)
            .unwrap();
        let odd = with_seed(&next, of, &CopyKey::new(&c(), 1).unwrap());
        hands_in(&mut world, thief, &odd, None);
        let begun = world.version;
        // The thief came before them, and they write nothing with its key all the same.
        assert_eq!(world.open(honest[1]), Err(Error::CopyKeyUnavailable));
        stays_closed(&mut world, honest[1]);
        assert_eq!(world.open(honest[1]), Err(Error::CopyKeyUnavailable));
        stays_closed(&mut world, honest[1]);
        // Before it can say so the first one has turned the key, with what it was told.
        world.open(0).unwrap();
        world.turn(0);
        settle_among(&mut world, &honest);
        let turns = world.version - begun;
        // One that knows better answers once, and the first one after it.
        assert!(turns as usize <= 2 * count + 1, "{turns} turns");
        assert_eq!(settle_among(&mut world, &honest), 0);
        for at in &honest {
            assert_eq!(state(&world.devices[*at], NOW), RecoveryState::Ready);
            let read = world.read(*at, 2).unwrap();
            assert_eq!(read, text("while the first was away"));
        }
        settle_among(&mut world, &honest);
        for at in honest {
            assert_eq!(seed_of(&key_of(&world, at), of), right);
        }
    }
}

/// The first device is the stolen one, and repeats a false word about a version that another one made. That
/// one says so once, while a third is away. When the thief has gone the third hears it all the same.
#[test]
fn whoever_was_away_hears_the_right_word_once_the_thief_has_gone() {
    for (is_away_first, is_by_away) in [(true, true), (false, true), (true, false), (false, false)]
    {
        let (mut world, by, one) = robbed();
        let (two, _) = world.comes(by, 9);
        let (stays, away) = if is_away_first {
            (two, one)
        } else {
            (one, two)
        };
        settle_among(&mut world, &[stays, away]);
        world.turn(stays);
        world.open(stays).unwrap();
        let (of, key_then) = (world.version, world.keys[&by].clone());
        world.seen(stays).unwrap();
        world.piece(stays, 2, &text("while one was away"));
        let false_one = CopyKey::new(&c(), 1).unwrap();
        let lies = |world: &mut World| {
            let _ = world.open(0);
            let at = world.list().number();
            let next = key_of(world, 0).turned(&c(), world.version, at, None);
            let odd = with_seed(&next.unwrap(), of, &false_one);
            hands_in(world, 0, &odd, None);
        };
        lies(&mut world);
        assert!(world.open(stays).is_err());
        world.turn(stays);
        world.open(stays).unwrap();
        // The same word again. It was said, and this device lets it be.
        lies(&mut world);
        world.open(stays).unwrap();
        settle_among(&mut world, &[away]);

        let at = if is_by_away { away } else { stays };
        let (thief, touch) = (world.id(0).0, world.touch(at, by, 9));
        let made = world.devices[at].list_remove(thief, Some(&touch), NOW);
        let made = made.unwrap();
        world.take(&made.signed.entry, made.copy);
        let turns = settle_among(&mut world, &[stays, away]);
        assert!(turns <= 2, "{turns} turns");
        // Whoever comes back is given every version there was, and reads it as well.
        let mut new = device(ANN);
        let held = hold(&mut new, 9);
        let mut given = world.given(by);
        given.copies.push((of, &key_then[..]));
        new.recovery_restore(&held, given, None, NOW).unwrap();
        let read = new.recovery_read(2, &world.pieces[&2].bytes.0).unwrap();
        assert_eq!(read.1, text("while one was away"));

        for at in [stays, away] {
            let read = world.read(at, 2).unwrap();
            assert_eq!(read, text("while one was away"));
        }
        // What was read shows which seed is right. Whoever learned it says so, and of a later device the
        // earlier one makes that key anew.
        let turns = settle_among(&mut world, &[stays, away]);
        assert!(turns <= 2, "{turns} turns after reading");
        let right = seed_of(&key_of(&world, stays), of);
        assert_eq!(seed_of(&key_of(&world, away), of), right);
        for at in [stays, away] {
            assert_eq!(state(&world.devices[at], NOW), RecoveryState::Ready);
        }
    }
}

/// The key as others get it from this device.
fn passes(world: &World, at: usize, key: &CopyKey) -> CopyKey {
    let (core, list, own) = (
        &world.devices[at],
        world.list(),
        c().new_hpke_keys().unwrap(),
    );
    let to = list.devices[0].device;
    let by = (&core.name().device, &keys_of(core));
    let sealed = key.seal(&c(), &list, (&to, &own.public), by).unwrap();
    CopyKey::open(&c(), &list, &to, &own.private, &sealed).unwrap()
}
fn opened_with(world: &World, key: &CopyKey, number: u32) -> Result<Vec<u8>> {
    let bytes = &world.pieces[&number].bytes.0;
    key.open_piece(&c(), &world.list(), number, bytes)?.plain
}
fn changed(key: &CopyKey, what: &str, now: Value) -> CopyKey {
    let mut value = serde_json::to_value(key).unwrap();
    value[what] = now;
    serde_json::from_value(value).unwrap()
}
/// Says another thing about this version.
fn lies_about(key: &CopyKey, version: u32) -> CopyKey {
    with_seed(key, version, &CopyKey::new(&c(), 1).unwrap())
}
/// Whether the newest seed of `of` is one of those in doubt.
fn has_beside(key: &CopyKey, version: u32, of: &CopyKey) -> bool {
    let value = serde_json::to_value(key).unwrap();
    let of = serde_json::to_value(of).unwrap();
    let seed = &of["seeds"].as_array().unwrap().last().unwrap()[1];
    let mut beside = value["beside"].as_array().into_iter().flatten();
    beside.any(|one| one[0] == version && one[1] == *seed)
}

/// The thief writes a piece under its own seed as well, and whoever was away reads it. As the thief came first
/// that seed stays the first one there for good. Somebody new reads everything all the same.
#[test]
fn whoever_believes_a_piece_of_the_thief_gives_the_right_seed_on_too() {
    for (reads_it, is_by_away) in [(true, false), (true, true), (false, false), (false, true)] {
        let (mut world, by, away) = robbed();
        let (stays, _) = world.comes(by, 9);
        settle_among(&mut world, &[stays, away]);
        world.turn(stays);
        world.open(stays).unwrap();
        let of = world.version;
        world.seen(stays).unwrap();
        world.piece(stays, 2, &text("while one was away"));
        // Its own key for that version, which nobody else has.
        let next = key_of(&world, stays);
        let false_one = with_seed(&next, of, &CopyKey::new(&c(), 1).unwrap());
        let bytes = writes(&world, 0, &false_one, (3, 1), text("a bait").as_bytes());
        let bait = WrittenPiece {
            bytes: Raw(bytes),
            ..world.pieces[&2].clone()
        };
        world.pieces.insert(3, bait);
        let lies = |world: &mut World| {
            let _ = world.open(0);
            let at = world.list().number();
            let next = key_of(world, 0).turned(&c(), world.version, at, None);
            hands_in(world, 0, &with_seed(&next.unwrap(), of, &false_one), None);
        };
        lies(&mut world);
        assert!(world.open(stays).is_err());
        world.turn(stays);
        world.open(stays).unwrap();
        lies(&mut world);
        world.open(stays).unwrap();
        settle_among(&mut world, &[away]);
        if reads_it {
            assert_eq!(world.read(away, 3).unwrap(), text("a bait"));
            settle_among(&mut world, &[stays, away]);
        }

        let at = if is_by_away { away } else { stays };
        let (thief, touch) = (world.id(0).0, world.touch(at, by, 9));
        let made = world.devices[at].list_remove(thief, Some(&touch), NOW);
        let made = made.unwrap();
        world.take(&made.signed.entry, made.copy);
        settle_among(&mut world, &[stays, away]);
        for _ in 0..2 {
            for at in [stays, away] {
                // Somebody new has it from this one, and the next one from that.
                let new = passes(&world, at, &key_of(&world, at));
                let next = passes(&world, at, &new);
                for key in [new, next] {
                    let read = opened_with(&world, &key, 2).unwrap();
                    assert_eq!(read, text("while one was away").as_bytes());
                }
                let read = world.read(at, 2).unwrap();
                assert_eq!(read, text("while one was away"));
            }
            settle_among(&mut world, &[stays, away]);
        }
    }
}

/// Every key of a thief says something else about each version that is in doubt. The right word finds room.
#[test]
fn no_number_of_false_words_leaves_no_room_for_the_right_one() {
    let world = World::new();
    let first = CopyKey::new(&c(), 1).unwrap();
    let in_doubt = |key: &CopyKey| changed(key, "sure", json!([]));
    let mut known = in_doubt(&lies_about(&first.turned(&c(), 1, 1, None).unwrap(), 1));
    for from in 2..40 {
        let mut lie = known.turned(&c(), from, 1, None).unwrap();
        for of in 1..from {
            lie = lies_about(&lie, of);
        }
        let heard = passes(&world, 0, &lie).joined(&known, 9, false);
        known = in_doubt(&heard.unwrap().0);
        let right = known.turned(&c(), from + 1, 1, None).unwrap();
        let right = changed(&with_seed(&right, 1, &first), "beside", json!([]));
        let heard = passes(&world, 0, &right).joined(&known, 9, false);
        let heard = heard.unwrap().0;
        assert!(has_beside(&heard, 1, &first), "after {from} versions");
    }
}

/// Each device was told something else, and each says its own word after the right one was said. What goes
/// along with a key is heard again by that, so all of them together do not push the right one out.
#[test]
fn devices_told_wrong_do_not_push_the_right_word_out() {
    let world = World::new();
    let first = CopyKey::new(&c(), 1).unwrap();
    let begun = first.turned(&c(), 1, 1, None).unwrap();
    // All that a list has room for beside the one that knows better. Each heard other lies before.
    let told_wrong = |_| {
        let mut key = lies_about(&changed(&begun, "sure", json!([2])), 1);
        for from in 2..8 {
            let lie = lies_about(&key.turned(&c(), from, 1, None).unwrap(), 1);
            let lie = passes(&world, 0, &changed(&lie, "beside", json!([])));
            key = lie.joined(&key, 9, false).unwrap().0;
        }
        key
    };
    let mut all: Vec<CopyKey> = (1..DEVICES_PER_ACCOUNT).map(told_wrong).collect();
    let mut says = with_seed(&changed(&all[0], "beside", json!([])), 1, &first);
    for (version, at) in (8..).zip(0..=all.len()) {
        let next = says.turned(&c(), version, 1, None).unwrap();
        let next = passes(&world, 0, &next);
        for one in &mut all {
            *one = next.joined(one, 9, false).unwrap().0;
            assert!(has_beside(one, 1, &first), "after {at} others");
        }
        if let Some(one) = all.get(at) {
            says = one.clone();
        }
    }
}

// --------------------------------------------------------------- a front under a version that is missing

/// The next key of this device, with everything but one version.
fn leaves_out(world: &World, at: usize, version: u32) -> CopyKey {
    let number = world.list().number();
    let next = key_of(world, at).turned(&c(), world.version, number, None);
    let mut key = serde_json::to_value(next.unwrap()).unwrap();
    let seeds = key["seeds"].as_array_mut().unwrap();
    seeds.retain(|one| one[0] != version);
    serde_json::from_value(key).unwrap()
}
/// As a client goes on: it opens the key, turns it when that is due, and looks at the front.
fn goes_on(world: &mut World, at: usize) -> Option<FrontView> {
    if world.open(at).is_err() || is_due(&world.devices[at]) {
        return world.turn(at);
    }
    world.seen(at).unwrap()
}
fn numbers(front: &FrontView) -> Vec<u32> {
    front.pieces.iter().map(|piece| piece.number).collect()
}

/// The thief makes a version, writes the front under it, and leaves it out of the next key. Nobody else has it.
/// The one honest device says so to the person and writes on.
#[test]
fn a_front_under_a_version_that_was_left_out_stops_nobody() {
    for is_thief_first in [true, false] {
        let (mut world, by, other) = robbed();
        let (thief, honest) = if is_thief_first {
            (0, other)
        } else {
            (other, 0)
        };
        settle_among(&mut world, &[honest, thief]);
        world.seen(honest).unwrap();
        world.piece(honest, 2, &text("before"));
        world.front(honest, "of the honest one");
        world.open(thief).unwrap();
        world.seen(thief).unwrap();
        let mut given = vec![newest(&world, by)];
        world.turn(thief);
        given.push(newest(&world, by));
        let of = world.version;
        world.front(thief, "of the thief");
        let next = leaves_out(&world, thief, of);
        hands_in(&mut world, thief, &next, None);
        given.push(newest(&world, by));

        let seen = goes_on(&mut world, honest).unwrap();
        assert!(seen.is_damaged && numbers(&seen) == [2, 1]);
        // Nobody could open what the server has now.
        assert_eq!(state(&world.devices[honest], NOW), RecoveryState::Stale);
        // After a key it looks once more, for that one might open what it could not read.
        world.open(honest).unwrap();
        let early = world.devices[honest].recovery_front("new", NOW).err();
        assert_eq!(early, Some(Error::ArchiveOlder));
        world.seen(honest).unwrap();
        // So it does when the key came by the check of a passkey.
        let (core, two) = (&mut world.devices[honest], &world.keys[&by]);
        let held = hold(core, 9);
        let opens = core.recovery_check(&held, &world.passkeys[&by], two, NOW);
        assert_eq!(opens, Ok(true));
        let early = core.recovery_front("new", NOW).err();
        assert_eq!(early, Some(Error::ArchiveOlder));
        world.seen(honest).unwrap();
        if newest(&world, by) != given[2] {
            given.push(newest(&world, by));
        }
        world.piece(honest, 3, &text("since then"));
        world.front(honest, "new");
        assert_eq!(state(&world.devices[honest], NOW), RecoveryState::Ready);
        given.reverse();
        let fronts = [front(&world)];
        let Comes { at, front, .. } = comes_with(&mut world, by, &given, &fronts);
        assert!(!front.is_damaged && !front.is_behind);
        assert_eq!((&front.data[..], numbers(&front)), ("new", vec![3, 2, 1]));
        assert_eq!(world.read(at, 3).unwrap(), text("since then"));
    }
}

/// The version left out was made by an honest device, which wrote under it and is away then. Another one goes on
/// without it meanwhile, and in the end nothing of either is missing.
#[test]
fn whoever_has_the_version_that_was_left_out_brings_its_pieces_back() {
    let (mut world, by, a) = robbed();
    let (b, _) = world.comes(by, 9);
    settle_among(&mut world, &[0, a, b]);
    let mut given = vec![newest(&world, by)];
    world.turn(a);
    given.push(newest(&world, by));
    let of = world.version;
    world.piece(a, 3, &text("of a, while b was away"));
    world.front(a, "of a");
    let mut fronts = vec![front(&world)];
    world.open(0).unwrap();
    let next = leaves_out(&world, 0, of);
    hands_in(&mut world, 0, &next, None);
    given.push(newest(&world, by));

    assert!(goes_on(&mut world, b).unwrap().is_damaged);
    if world.version > given[2].0 {
        given.push(newest(&world, by));
    }
    // A piece is not given up: whoever has the version may still bring it.
    assert_eq!(world.read(b, 3), Err(Error::CopyKeyUnavailable));
    world.piece(b, 4, &text("of b"));
    world.front(b, "of b");
    fronts.push(front(&world));
    // Whoever comes back now is given all of it, the newest first.
    given.reverse();
    fronts.reverse();
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let all = Given {
        proof: None,
        copies: given.iter().map(|(of, key)| (*of, &key[..])).collect(),
        fronts: fronts.iter().map(Vec::as_slice).collect(),
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, all, None, NOW).unwrap();
    let back = back.front.unwrap();
    assert_eq!((&back.data[..], numbers(&back)), ("of b", vec![4, 3, 1]));

    settle_among(&mut world, &[a, b]);
    for at in [a, b, a] {
        world.seen(at).unwrap();
        world.front(at, "goes on");
    }
    for at in [a, b] {
        let seen = world.seen(at).unwrap().unwrap();
        assert!(!seen.is_damaged && numbers(&seen) == [4, 3, 1]);
        assert_eq!(world.read(at, 3).unwrap(), text("of a, while b was away"));
        assert_eq!(world.read(at, 4).unwrap(), text("of b"));
        assert_eq!(state(&world.devices[at], NOW), RecoveryState::Ready);
    }
}

/// The same without a thief: the server gives one device rubbish in place of its key, once.
#[test]
fn rubbish_in_place_of_one_key_stops_no_other_device() {
    let (mut world, by, a) = robbed();
    let (b, _) = world.comes(by, 9);
    settle_among(&mut world, &[0, a, b]);
    world.turn(a);
    world.seen(a).unwrap();
    world.piece(a, 3, &text("of a, while b was away"));
    world.front(a, "of a");
    *world
        .keys
        .get_mut(&world.id(0))
        .unwrap()
        .last_mut()
        .unwrap() ^= 1;
    assert!(world.open(0).is_err());
    assert!(world.turn(0).unwrap().is_damaged);
    let seen = goes_on(&mut world, b).unwrap();
    assert!(seen.is_damaged && numbers(&seen) == [1]);
    world.piece(b, 4, &text("of b"));
    world.front(b, "of b");
    settle_among(&mut world, &[0, a, b]);
    for at in [a, b, 0, a] {
        world.seen(at).unwrap();
        world.front(at, "goes on");
    }
    for at in [0, a, b] {
        let seen = world.seen(at).unwrap().unwrap();
        assert!(!seen.is_damaged && numbers(&seen) == [4, 3, 1]);
        assert_eq!(world.read(at, 3).unwrap(), text("of a, while b was away"));
    }
}

/// "Ready" means that what the server has now would open. A front that it never took is none of that.
#[test]
fn a_front_the_server_did_not_take_makes_nothing_ready() {
    let (mut world, by, thief) = robbed();
    let day = |of: u64| NOW + of * DAY;
    world.seen(0).unwrap();
    for of in 1..=20 {
        let front = world.devices[0].recovery_front("refused", day(of)).unwrap();
        world.again(0);
        let is_old = day(of) - NOW > ARCHIVE_STALE;
        let says = state(&world.devices[0], day(of));
        assert_eq!(says == RecoveryState::Stale, is_old, "day {of}");
        if of == 20 {
            // The time counts at which it was written, also when the server says so days later.
            world.devices[0].recovery_taken(front.revision).unwrap();
            world.pieces.insert(0, front);
            world.again(0);
        }
    }
    let says = |world: &World, of| state(&world.devices[0], day(of));
    assert_eq!(says(&world, 34), RecoveryState::Ready);
    assert_eq!(says(&world, 35), RecoveryState::Stale);

    // A clock that was wrong, or a thief, puts the time of a front years ahead.
    world.open(thief).unwrap();
    world.seen(thief).unwrap();
    let ahead = world.devices[thief].recovery_front("ahead", day(4_000));
    world.pieces.insert(0, ahead.unwrap());
    assert!(!world.seen(0).unwrap().unwrap().is_damaged);
    assert_eq!(says(&world, 21), RecoveryState::Stale);
    world.front(0, "good");
    assert_eq!(says(&world, 0), RecoveryState::Ready);
    // Whoever comes back goes by the front there is, and one that nobody can read makes nothing ready.
    let (back, _) = world.comes(by, 9);
    assert_eq!(state(&world.devices[back], NOW), RecoveryState::Ready);
    assert_eq!(state(&world.devices[back], day(15)), RecoveryState::Stale);
    world.open(0).unwrap();
    let revision = world.pieces[&0].revision + 1;
    let key = key_of(&world, 0);
    let bytes = writes(&world, thief, &key, (FRONT, revision), b"\xff");
    let bad = WrittenPiece {
        revision,
        bytes: Raw(bytes),
        ..world.pieces[&0].clone()
    };
    world.pieces.insert(0, bad);
    assert!(world.seen(0).unwrap().unwrap().is_damaged);
    assert_eq!(says(&world, 0), RecoveryState::Stale);
    let (back, front) = world.comes(by, 9);
    assert!(front.unwrap().is_damaged);
    assert_eq!(state(&world.devices[back], NOW), RecoveryState::Stale);
}

// ------------------------------------------------------------------------------ a key that does not open

/// The server took the entry without its keys, and its own key of that number contradicts what the phone knows.
/// What the phone goes back to is written down with it.
#[test]
fn what_was_undone_stays_undone_after_a_new_start() {
    let (mut world, _, thief) = robbed();
    world.turn(0);
    world.open(thief).unwrap();
    let next = key_of(&world, thief).turned(&c(), 2, 3, None).unwrap();
    let odd = with_seed(&next, 1, &CopyKey::new(&c(), 1).unwrap());
    hands_in(&mut world, thief, &odd, None);
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.take(&made.signed.entry, None);
    // `open` starts the device anew from what it stored, and compares.
    assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
    stays_closed(&mut world, 0);
    world.turn(0);
    assert_eq!(world.version, 4);
    assert_eq!(state(&world.devices[0], NOW), RecoveryState::Ready);
    assert_eq!(world.read(0, 1).unwrap(), text("all of it"));
}
fn stays_closed(world: &mut World, at: usize) {
    for _ in 0..2 {
        assert_eq!(
            state(&world.devices[at], NOW),
            RecoveryState::UnavailableHere
        );
        let core = &mut world.devices[at];
        assert!(core.recovery_state(NOW).unwrap().copy.unwrap().is_key_old);
        let unavailable = Some(Error::CopyKeyUnavailable);
        assert_eq!(core.recovery_piece(5, 1, "[]", NOW).err(), unavailable);
        assert_eq!(core.recovery_front("x", NOW).err(), unavailable);
        world.again(at);
    }
}

/// The thief gives everybody a key, and the phone one that opens nothing. From then on the phone's own is an old
/// one, though nothing opened: a piece under it would be for nobody.
#[test]
fn a_key_that_does_not_open_closes_the_one_before() {
    let (mut world, by, thief) = robbed();
    let (first, phone) = (world.keys[&world.id(0)].clone(), world.id(0));
    keeps_it(&mut world, thief, &|to| *to == phone.0);
    assert_eq!(state(&world.devices[0], NOW), RecoveryState::Ready);
    assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
    stays_closed(&mut world, 0);
    // The one before does not open the way again.
    let again = world.devices[0].recovery_open(&first, NOW).err();
    assert_eq!(again, Some(Error::ArchiveOlder));
    stays_closed(&mut world, 0);
    world.turn(0);
    assert_eq!(world.version, 3);
    world.piece(0, 2, &text("goes on"));
    world.front(0, "new");
    let (new, seen) = world.comes(by, 9);
    assert_eq!(seen.unwrap().data, "new");
    assert_eq!(world.read(new, 2).unwrap(), text("goes on"));
}

/// Through the interface, where of a refused call nothing is stored.
#[test]
fn that_a_key_does_not_open_is_an_answer_and_is_stored() {
    let (mut world, _, thief) = robbed();
    let phone = world.id(0);
    let good = Raw(world.keys[&phone].clone());
    keeps_it(&mut world, thief, &|to| *to == phone.0);
    let odd = Raw(world.keys[&phone].clone());
    let store = &world.stores[&phone];
    let records = store.iter().map(|(key, value)| Record {
        key: key.clone(),
        value: value.clone(),
    });
    let mut records: Vec<Record> = records.collect();
    let mut opens = |sealed: &Raw| {
        let stored = std::mem::take(&mut records);
        let mut core = Core::open(ANN.0, Class::Ios, key(), stored.clone(), None).unwrap();
        core.begin(NOW).unwrap();
        core.take_writes();
        let input = serde_json::json!({ "sealed": sealed, "now": NOW });
        let answer = core.call("recovery.open", input).unwrap();
        let writes = answer["writes"].as_array().unwrap().iter();
        let writes: Vec<Record> = writes
            .map(|one| serde_json::from_value(one.clone()).unwrap())
            .collect();
        records = stored;
        records.retain(|one| !writes.iter().any(|new| new.key == one.key));
        records.extend(writes);
        let mut again = Core::open(ANN.0, Class::Ios, key(), records.clone(), None).unwrap();
        again.begin(NOW).unwrap();
        (answer["opens"].clone(), state(&again, NOW))
    };
    assert_eq!(opens(&good), (true.into(), RecoveryState::Ready));
    assert_eq!(opens(&odd), (false.into(), RecoveryState::UnavailableHere));
}

/// A refused call leaves the memory as it is stored.
#[test]
fn a_refused_call_goes_back_to_no_key_of_before() {
    let (mut world, _, thief) = robbed();
    let old = world.keys[&world.id(0)].clone();
    world.turn(0);
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.take(&made.signed.entry, made.copy);
    // The server has not shown the third one, and shows the first one. `again` compares with what is stored.
    let refused = world.devices[0].recovery_open(&old, NOW).err();
    assert_eq!(refused, Some(Error::ArchiveOlder));
    world.again(0);
    let refused = world.devices[0].recovery_turn(1, Some(b"nothing")).err();
    assert_eq!(refused, Some(Error::Malformed));
    world.again(0);
    world.open(0).unwrap();
    assert_eq!(state(&world.devices[0], NOW), RecoveryState::Ready);
}

/// When a device goes the person is asked about the passkeys that were added on it. New keys give a device
/// another id, and it is the same one.
#[test]
fn a_passkey_names_the_device_that_added_it() {
    let (mut world, by, thief) = robbed();
    let added_by = |world: &World, passkey: Uid| {
        let view = world.devices[0].recovery_state(NOW).unwrap();
        let mut all = view.passkeys.into_iter();
        all.find(|one| one.device == passkey).unwrap().added_by
    };
    let touch = world.touch(thief, by, 9);
    let held = hold(&mut world.devices[thief], 6);
    let made = world.devices[thief].recovery_create(&held, Some(&touch), NOW);
    let made = made.unwrap();
    world.take(&made.made.signed.entry, made.made.copy);
    let its = made.passkey.device;
    assert_eq!(added_by(&world, by), world.id(0));
    assert_eq!(added_by(&world, its), world.id(thief));
    let renews = |world: &mut World, at: usize| {
        let was = world.id(at);
        let store = world.stores[&was].clone();
        let made = world.devices[at].list_replace(NOW).unwrap();
        let (new, _) = claims(&made.signed.entry).unwrap();
        world.stores.insert(Uid(new.device), store);
        world.take(&made.signed.entry, made.copy);
        assert_ne!(world.id(at), was);
    };
    renews(&mut world, thief);
    let last = world.id(thief);
    assert_eq!(added_by(&world, its), last);
    // It stays when that device goes: only the person takes it off.
    let made = world.devices[0].list_remove(last.0, None, NOW).unwrap();
    world.take(&made.signed.entry, None);
    assert_eq!(added_by(&world, its), last);
    renews(&mut world, 0);
    assert_eq!(added_by(&world, by), world.id(0));
    assert_eq!(added_by(&world, its), last);
}

/// What the server shows is no key at all.
#[test]
fn a_key_that_cannot_be_read_closes_the_one_before() {
    let (mut world, _, _) = robbed();
    let mut broken = world.keys[&world.id(0)].clone();
    *broken.last_mut().unwrap() ^= 1;
    let opened = world.devices[0].recovery_open(&broken, NOW);
    assert_eq!(opened, Err(Error::CopyKeyUnavailable));
    world.again(0);
    stays_closed(&mut world, 0);
    world.turn(0);
    assert_eq!(state(&world.devices[0], NOW), RecoveryState::Ready);
}

// ------------------------------------------------------------------------------- a front of who has gone

/// A server that is not honest shows whoever comes back a front that the thief wrote after it went.
#[test]
fn a_front_of_a_device_that_has_gone_says_that_it_may_be_behind() {
    let (mut world, by, thief) = robbed();
    world.seen(thief).unwrap();
    let (before, key, one) = (world.list(), key_of(&world, thief), newest(&world, by));
    let (id, own) = (world.id(thief), keys_of(&world.devices[thief]));
    world.removes(0, thief);
    world.piece(0, 1, &text("all of it, and more"));
    world.front(0, "new");
    let (two, new_front) = (newest(&world, by), front(&world));
    let seals = |of, plain: &[u8]| {
        key.seal_piece(&c(), &before, of, plain, (&id.0, &own), NOW)
            .unwrap()
    };
    let piece = seals((1, 90), text("words nobody said").as_bytes());
    let hash = Hex(c().hash(&piece).unwrap());
    let index = Index::from([(1, Named { revision: 90, hash })]);
    let false_front = seals((FRONT, 90), &front_plain(&index, "false"));
    let lone = |copies: &[&(u32, Vec<u8>)], fronts: Vec<&[u8]>| {
        let mut new = device(ANN);
        let held = hold(&mut new, 9);
        let given = Given {
            proof: None,
            copies: copies.iter().map(|(of, key)| (*of, &key[..])).collect(),
            fronts,
            ..world.given(by)
        };
        let back = new.recovery_restore(&held, given, None, NOW);
        (back.map(|back| back.front.unwrap()), new)
    };
    // The keys since are kept back.
    let seen = lone(&[&one], vec![&false_front]).0.unwrap();
    assert_eq!((&seen.data[..], seen.is_behind), ("false", true));
    let refused = lone(&[&two, &one], vec![&false_front]).0.err();
    assert_eq!(refused, Some(Error::ArchiveDamaged));
    let (seen, mut new) = lone(&[&two, &one], vec![&false_front, &new_front]);
    let seen = seen.unwrap();
    assert_eq!((&seen.data[..], seen.is_behind), ("new", false));
    let read = new.recovery_read(1, &piece).err();
    assert_eq!(read, Some(Error::ArchiveDamaged));
    // The phone that stayed takes it neither while its key is of now, nor without a word while it is not.
    let stayed = world.devices[0].recovery_seen(Some(&false_front)).err();
    assert_eq!(stayed, Some(Error::ArchiveDamaged));
}

/// The writer of the newest front goes, by itself or not, and the server shows the one before.
#[test]
fn whoever_knew_a_newer_front_says_that_this_one_is_behind() {
    for by_itself in [false, true] {
        let mut world = World::new();
        let by = world.add_passkey(0, 9);
        world.piece(0, 1, &text("one"));
        world.front(0, "of the phone");
        let (old, one) = (front(&world), newest(&world, by));
        let (gone, _) = world.comes(by, 9);
        world.seen(gone).unwrap();
        for number in 2..5 {
            world.piece(gone, number, &text("later"));
            world.front(gone, "newest");
        }
        world.seen(0).unwrap();
        world.removes(if by_itself { gone } else { 0 }, gone);
        // That it is not there yet is no word about a front: the same one again, as the key names it.
        let same = front(&world);
        if !by_itself {
            world.open(0).unwrap();
            let seen = world.devices[0].recovery_seen(Some(&same)).unwrap();
            assert!(!seen.unwrap().is_behind);
        }
        let lone = |world: &World, copies: &[&(u32, Vec<u8>)], shown: &[u8]| {
            let mut new = device(ANN);
            let held = hold(&mut new, 9);
            let given = Given {
                proof: None,
                copies: copies.iter().map(|(of, key)| (*of, &key[..])).collect(),
                fronts: vec![shown],
                ..world.given(by)
            };
            let back = new.recovery_restore(&held, given, None, NOW);
            back.unwrap().front.unwrap()
        };
        // Whoever comes back is told when nobody who is there still stands for the front.
        let last = newest(&world, by);
        let seen = lone(&world, &[&last, &one], &same);
        let doubts = (seen.is_behind, seen.is_unconfirmed);
        assert_eq!((&seen.data[..], doubts), ("newest", (false, by_itself)));
        if !by_itself {
            let seen = lone(&world, &[&last, &one], &old);
            assert_eq!((&seen.data[..], seen.is_behind), ("of the phone", true));
        }
        // The phone knew the newer one.
        let turned = world.devices[0].recovery_turn(world.version, Some(&old));
        let (keys, seen) = turned.unwrap();
        let seen = seen.unwrap();
        assert_eq!((&seen.data[..], seen.pieces.len()), ("of the phone", 4));
        assert!(seen.is_behind && !seen.is_unconfirmed);
        world.take_keys(Some(keys));
        world.open(0).unwrap();
        let seen = world.devices[0].recovery_seen(Some(&old)).unwrap();
        assert!(
            !seen.unwrap().is_behind,
            "it was said, and the key names it"
        );
    }
}

/// A front whose writer has gone, and that this device never saw, when it turns the key.
#[test]
fn turning_with_a_front_of_who_has_gone_says_it_once() {
    let (mut world, _, thief) = robbed();
    world.seen(thief).unwrap();
    world.front(thief, "nobody saw it");
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.take(&made.signed.entry, None);
    world.open(0).unwrap();
    let seen = world.turn(0).unwrap();
    assert_eq!((&seen.data[..], seen.is_behind), ("nobody saw it", true));
    let seen = world.seen(0).unwrap().unwrap();
    assert!(!seen.is_behind);
}

/// What the one who comes back alone is told of a front.
fn told(
    world: &World,
    by: Uid,
    copies: &[&(u32, Vec<u8>)],
    shown: &[u8],
) -> Result<(String, bool, bool)> {
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        copies: copies.iter().map(|(of, key)| (*of, &key[..])).collect(),
        fronts: vec![shown],
        ..world.given(by)
    };
    let front = new.recovery_restore(&held, given, None, NOW)?.front;
    let front = front.unwrap();
    Ok((front.data, front.is_behind, front.is_unconfirmed))
}

/// A device writes, leaves by itself, and nobody has turned the key yet. Nothing is missing, and nobody is
/// told that something is. The next key stands for the front.
#[test]
fn a_front_whose_writer_left_by_itself_is_unconfirmed_until_the_next_key() {
    until_the_next_key(false);
    until_the_next_key(true);
}
/// `is_later`: somebody else was taken off before, and the key that came with that is here.
fn until_the_next_key(is_later: bool) {
    let (mut world, by, other) = robbed();
    if is_later {
        let (back, _) = world.comes(by, 9);
        world.removes(0, back);
        world.open(other).unwrap();
    }
    world.seen(other).unwrap();
    world.front(other, "its last");
    let one = newest(&world, by);
    world.removes(other, other);
    let last = front(&world);
    let says = |told: Result<(String, bool, bool)>| told.unwrap();
    let harmless = ("its last".into(), false, true);
    assert_eq!(says(told(&world, by, &[&one], &last)), harmless);
    let seen = world.turn(0).unwrap();
    let doubts = (seen.is_behind, seen.is_unconfirmed);
    assert_eq!((seen.data, doubts.0, doubts.1), harmless);
    let two = newest(&world, by);
    let sure = ("its last".into(), false, false);
    assert_eq!(says(told(&world, by, &[&two, &one], &last)), sure);
}

/// The server gives what it likes, and the list is signed. It passes a front off as the last one of a device
/// that left by itself.
#[test]
fn a_server_does_not_pass_a_missing_front_off_as_one_whose_writer_left() {
    // It says so, and the list says that somebody else took the device off: a key came with that.
    let (mut world, by, other) = robbed();
    world.seen(other).unwrap();
    world.front(other, "older");
    let (one, older) = (newest(&world, by), front(&world));
    world.removes(0, other);
    assert_eq!(
        told(&world, by, &[&one], &older),
        Ok(("older".into(), true, false))
    );

    // It did leave by itself, and then somebody was taken off, or the key was turned.
    for is_turned in [false, true] {
        let (mut world, by, other) = robbed();
        world.seen(other).unwrap();
        world.front(other, "older");
        let (one, older) = (newest(&world, by), front(&world));
        world.front(other, "its last");
        world.removes(other, other);
        world.turn(0).unwrap();
        world.front(0, "newer");
        let two = newest(&world, by);
        if is_turned {
            // With the key there is a name for the front to go by, and with its number alone one is missing.
            let seen = told(&world, by, &[&two, &one], &older);
            assert_eq!(seen.err(), Some(Error::ArchiveDamaged));
            let nothing = (two.0, vec![0; 9]);
            let seen = told(&world, by, &[&nothing, &one], &older).unwrap();
            assert_eq!(seen, ("older".into(), true, false));
            // What stays: it hides the key itself, and everything since the device left.
            let seen = told(&world, by, &[&one], &older).unwrap();
            assert_eq!(seen, ("older".into(), false, true));
        } else {
            let (back, _) = world.comes(by, 9);
            world.removes(0, back);
            let seen = told(&world, by, &[&one], &older).unwrap();
            assert_eq!(seen, ("older".into(), true, false));
        }
    }

    // A key that this device has not seen may name another front.
    for (more, is_behind) in [(1, true), (0, false)] {
        let (mut world, _, other) = robbed();
        world.seen(other).unwrap();
        world.front(other, "older");
        world.removes(other, other);
        let shown = front(&world);
        let turned = world.devices[0].recovery_turn(world.version + more, Some(&shown));
        let seen = turned.unwrap().1.unwrap();
        let doubts = (seen.is_behind, seen.is_unconfirmed);
        assert_eq!(doubts, (is_behind, !is_behind));
    }

    // After it left somebody came back, whose entry brings a key as well.
    let (mut world, by, other) = robbed();
    world.seen(other).unwrap();
    world.front(other, "older");
    let (one, older) = (newest(&world, by), front(&world));
    world.front(other, "its last");
    world.removes(other, other);
    world.comes(by, 9);
    let seen = told(&world, by, &[&one], &older).unwrap();
    assert_eq!(seen, ("older".into(), true, false));

    // A device that knew the newer one is not taken in by it.
    let (mut world, _, other) = robbed();
    world.seen(other).unwrap();
    let older = front(&world);
    world.front(other, "its last");
    world.seen(0).unwrap();
    world.removes(other, other);
    let (_, seen) = world.devices[0]
        .recovery_turn(world.version, Some(&older))
        .unwrap();
    let seen = seen.unwrap();
    assert!(seen.is_behind && !seen.is_unconfirmed);
}

// -------------------------------------------------------------------------------- one stolen device

/// The core alone: one stolen device lets a second one in by itself and takes off whoever comes back, for it
/// came later. What ends this is the server, which takes for an hour after a return only what comes from the
/// device that came back, or with a touch, or takes nobody off but its own signer.
#[test]
fn one_stolen_device_can_take_off_whoever_comes_back() {
    let (mut world, by, thief) = robbed();
    let (back, _) = world.comes(by, 9);
    let comer = world.id(back).0;
    let made = world.devices[thief].list_remove(comer, None, NOW).unwrap();
    world.take(&made.signed.entry, made.copy);
    assert_eq!(world.devices[back].state(), DeviceState::Removed);
    // Not the first one, and nobody who comes in its own place.
    let first = world.id(0).0;
    let refused = world.devices[thief].list_remove(first, None, NOW).err();
    assert_eq!(refused, Some(Error::PasskeyNeeded));
    let gone = world.id(thief).0;
    let (back, _) = world.comes_for(by, 9, Some(gone));
    assert_eq!(world.devices[thief].state(), DeviceState::Removed);
    assert_eq!(state(&world.devices[back], NOW), RecoveryState::Ready);
}

/// The server takes the entry, and shows the old key each time as if it had never taken a new one.
#[test]
fn a_server_that_shows_the_old_key_gets_nothing_written_under_it() {
    let (mut world, _, thief) = robbed();
    let (own, last) = (world.id(0), front(&world));
    let old = world.keys[&own].clone();
    let gone = world.id(thief).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    world.take(&made.signed.entry, None);
    let turn = |world: &mut World| {
        let turned = world.devices[0].recovery_turn(1, Some(&last)).unwrap();
        let mut keys = turned.0.keys.into_iter();
        keys.find(|key| key.to == own).unwrap().sealed.0
    };
    for _ in 0..4 {
        world.devices[0].recovery_open(&old, NOW).unwrap();
        world.again(0);
        stays_closed(&mut world, 0);
        turn(&mut world);
        world.again(0);
    }
    let new = turn(&mut world);
    world.devices[0].recovery_open(&new, NOW).unwrap();
    let refused = world.devices[0].recovery_open(&old, NOW);
    assert_eq!(refused, Err(Error::ArchiveOlder));
    assert_eq!(state(&world.devices[0], NOW), RecoveryState::Ready);
}
