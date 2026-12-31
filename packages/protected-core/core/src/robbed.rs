//! A thief's device stands on the list, and its program signs whatever it likes. The server is honest: it
//! takes what holds and nothing else.

use std::collections::{BTreeMap, BTreeSet};

use super::*;
use crate::copy::{check, Index, Outside, Sealing};
use crate::limits::{COPY_PUBLIC, COPY_VERSIONS, DAY, RECOVERY_KEYS};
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
    let begun = world.version;
    let mut quiet = 0;
    for at in (0..world.devices.len()).cycle() {
        if quiet == world.devices.len() {
            return;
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
