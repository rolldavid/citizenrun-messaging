//! Coming back with a passkey, and the sealed copy of the chats. The server keeps sealed keys and pieces, and
//! may change them, keep them back and give old ones.

mod world;

use std::collections::BTreeMap;

use protected_core::copy::{check, CopyKey};
use protected_core::core::{Core, LearnInput, Record};
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::limits::{max, COPY_PUBLIC, PASSKEY_HELD};
use protected_core::lists::{claims, Action, Class, Head, List};
use protected_core::recovery::*;
use protected_core::state::DeviceState;
use protected_core::wire::id_of;
use world::*;

#[test]
fn a_passkey_opens_the_key_of_a_store_without_the_records_in_it() {
    let mut world = World::new();
    let secret = key();
    assert_eq!(
        world.devices[0]
            .recovery_seal_here("one", &secret)
            .unwrap()
            .len(),
        0
    );
    let two = [world.add_passkey(0, 9), world.add_passkey(0, 8)];
    let sealed = world.devices[0].recovery_seal_here("one", &secret).unwrap();
    assert_eq!(sealed.iter().map(|one| one.device).collect::<Vec<_>>(), two);
    let mine = &sealed[0].sealed.0;
    println!("a sealed key of a store is {} bytes", mine.len());
    assert!(mine.len() < max::STORE_KEY);

    // A page that has nothing but the account.
    let account = world.devices[0].account();
    let mut fresh = device(Uid(account));
    let (held, other) = (hold(&mut fresh, 9), hold(&mut fresh, 8));
    for _ in 0..2 {
        let opened = fresh.recovery_open_here(&held, "one", mine, NOW).unwrap();
        assert_eq!(opened, secret);
    }
    let damaged = Err(Error::ArchiveDamaged);
    assert_eq!(fresh.recovery_open_here(&other, "one", mine, NOW), damaged);
    assert_eq!(fresh.recovery_open_here(&held, "two", mine, NOW), damaged);
    for byte in [6, 22, 38, 60, 1_100, mine.len() - 1] {
        let mut changed = mine.clone();
        changed[byte] ^= 1;
        assert!(fresh
            .recovery_open_here(&held, "one", &changed, NOW)
            .is_err());
    }
    let late = NOW + PASSKEY_HELD + 1;
    let over = fresh.recovery_open_here(&held, "one", mine, late);
    assert_eq!(over, Err(Error::PasskeyCancelled));
    // Another account with the same passkey.
    let mut ben = device(Uid([7; 16]));
    let held = hold(&mut ben, 9);
    assert_eq!(ben.recovery_open_here(&held, "one", mine, NOW), damaged);
}

#[test]
fn is_ready_only_after_the_passkey_opened_it_and_a_front_is_there() {
    let mut world = World::new();
    let ann = &mut world.devices[0];
    assert_eq!(state(ann, NOW), RecoveryState::OnlyThisDevice);
    let held = hold(ann, 9);
    let setup = ann.recovery_create(&held, None, NOW).unwrap();
    let SealedPasskey { device, sealed, .. } = setup.passkey;
    let sealed = sealed.0;
    println!("a sealed recovery key is {} bytes", sealed.len());
    assert!(sealed.len() < max::RECOVERY_KEY);
    world.take(&setup.made.signed.entry, setup.made.copy);
    let copy = world.keys[&device].clone();
    println!("a sealed key of the copy is {} bytes", copy.len());
    let entry = &world.entries[1].0;
    println!("an entry with two keys is {} bytes", entry.len());
    let ann = &mut world.devices[0];
    assert_eq!(state(ann, NOW), RecoveryState::Unfinished);
    let view = ann.recovery_state(NOW).unwrap();
    assert!(!view.passkeys[0].is_checked && view.passkeys[0].device == device);

    let other = hold(ann, 8);
    let wrong = ann.recovery_check(&other, &sealed, &copy, NOW);
    assert_eq!(wrong, Ok(false));
    // Two are kept, for one may allow another, and a third ends the oldest.
    hold(ann, 7);
    let ended = ann.recovery_check(&held, &sealed, &copy, NOW);
    assert_eq!(ended, Err(Error::PasskeyCancelled));
    let held = hold(ann, 9);
    let changed = |bytes: &[u8], byte: usize| {
        let mut changed = bytes.to_vec();
        changed[byte] ^= 1;
        changed
    };
    for byte in [6, 22, 40, 1_200, sealed.len() - 1] {
        let changed = changed(&sealed, byte);
        assert_eq!(ann.recovery_check(&held, &changed, &copy, NOW), Ok(false));
    }
    for byte in [6, 22, 40, 90, 110, 160, 180, 200, 1_400, copy.len() - 1] {
        let changed = changed(&copy, byte);
        assert_eq!(ann.recovery_check(&held, &sealed, &changed, NOW), Ok(false));
    }
    assert_eq!(state(ann, NOW), RecoveryState::Unfinished);
    assert_eq!(ann.recovery_check(&held, &sealed, &copy, NOW), Ok(true));
    // It opens, and there is nothing in it yet: whoever came back now would find no chats.
    assert_eq!(state(ann, NOW), RecoveryState::Stale);
    assert!(ann.recovery_seen(None).unwrap().is_none());
    let front = ann.recovery_front("first", NOW).unwrap();
    world.again(0);
    let ann = &mut world.devices[0];
    assert_eq!(state(ann, NOW), RecoveryState::Stale);
    ann.recovery_taken(front.revision).unwrap();
    assert_eq!(state(ann, NOW), RecoveryState::Ready);
    assert_eq!(state(ann, NOW + 15 * DAY), RecoveryState::Stale);

    // With the last passkey the copy ends.
    let needed = ann.recovery_remove(&device.0, None, NOW).err();
    assert_eq!(needed, Some(Error::PasskeyNeeded));
    let held = hold(ann, 9);
    let touch = Touch {
        held: Uid(held),
        passkey: Raw(sealed.clone()),
    };
    let gone = ann.recovery_remove(&device.0, Some(&touch), NOW).unwrap();
    assert!(gone.copy.is_none());
    assert_eq!(state(ann, NOW), RecoveryState::Ready);
    ann.list_accepted(&gone.signed.entry, NOW).unwrap();
    assert_eq!(state(ann, NOW), RecoveryState::OnlyThisDevice);
    assert!(ann.recovery_state(NOW).unwrap().copy.is_none());
    let late = ann.recovery_piece(1, 1, "[]", NOW).err();
    assert_eq!(late, Some(Error::CopyKeyUnavailable));
}

#[test]
fn what_a_passkey_gave_is_kept_for_a_short_time_alone() {
    let mut world = World::new();
    let ann = &mut world.devices[0];
    let (held, credential) = ann.recovery_hold(&passkey(9), NOW).unwrap();
    assert_eq!(credential, "credential9");
    let late = NOW + PASSKEY_HELD + 1;
    let cancelled = Some(Error::PasskeyCancelled);
    assert_eq!(ann.recovery_create(&held, None, late).err(), cancelled);
    // It is gone, and not only refused.
    assert_eq!(ann.recovery_create(&held, None, NOW).err(), cancelled);
    let held = hold(ann, 9);
    assert_eq!(ann.recovery_create(&held, None, NOW - 1).err(), cancelled);
    let held = hold(ann, 9);
    ann.recovery_let_go(&held);
    assert_eq!(ann.recovery_create(&held, None, NOW).err(), cancelled);
    let held = hold(ann, 9);
    ann.recovery_let_go(&id_of([7; 16]));
    ann.recovery_create(&held, None, NOW + PASSKEY_HELD)
        .unwrap();
    // Nothing of it is in what is stored: opened again, the device does not have it.
    let records = kept(ann);
    let mut ann = Core::open(ANN.0, Class::Ios, key(), records, None).unwrap();
    assert_eq!(ann.recovery_create(&held, None, NOW).err(), cancelled);
}
fn kept(core: &mut Core) -> Vec<Record> {
    let writes = core.take_writes().into_iter();
    writes
        .filter_map(|w| w.value.map(|value| Record { key: w.key, value }))
        .collect()
}

#[test]
fn a_passkey_that_gives_no_secret_is_refused() {
    let mut ann = device(ANN);
    let ask = ann.recovery_hold(&PasskeySecret::Asked {}, NOW).err();
    assert_eq!(ask, Some(Error::PasskeyUnsupported));
    let short = PasskeySecret::Prf {
        credential: String::new(),
        output: Raw(vec![1; 31]),
    };
    let short = ann.recovery_hold(&short, NOW).err();
    assert_eq!(short, Some(Error::PasskeyUnsupported));
}

/// The application stopped, or its screen went, between the answer of the passkey and that of the server.
#[test]
fn a_passkey_that_was_asked_before_makes_a_recovery_key_all_the_same() {
    let mut world = World::new();
    let ann = &mut world.devices[0];
    let held = hold(ann, 9);
    let lost = ann.recovery_create(&held, None, NOW).unwrap();
    // It never left the device. Without that word no other one is signed.
    let again = ann.recovery_create(&held, None, NOW + 1);
    assert_eq!(again.err(), Some(Error::EntryPending));
    ann.list_release(&lost.made.signed.entry).unwrap();
    let setup = ann.recovery_create(&held, None, NOW + 1).unwrap();
    assert_ne!(lost.passkey.device, setup.passkey.device);
    let device = setup.passkey.device;
    world.take(&setup.made.signed.entry, setup.made.copy);
    let copy = &world.keys[&device];
    let ann = &mut world.devices[0];
    let held = hold(ann, 9);
    let mut check = |sealed: &Raw| ann.recovery_check(&held, &sealed.0, copy, NOW + 1);
    assert_eq!(check(&lost.passkey.sealed), Ok(false));
    assert_eq!(check(&setup.passkey.sealed), Ok(true));
    assert_eq!(state(ann, NOW + 1), RecoveryState::Stale);
}

#[test]
fn a_new_device_comes_back_and_reads_the_newest_first() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let lines = [
        r#"[{"a":"text","line":{"b":"{\"$b\":\"AA\"} 🌍"}}]"#,
        "[]",
        r#"[{"a":"text"}]"#,
    ];
    for (number, lines) in (1..).zip(lines) {
        world.piece(0, number, lines);
    }
    world.front(0, "the chats \u{1f30d}");
    let sealed = &world.pieces[&3].bytes.0;
    assert!(!sealed.windows(6).any(|w| w == b"\"text\""));
    println!(
        "a piece is {} bytes more than its lines",
        sealed.len() - lines[2].len()
    );
    println!(
        "a front of 3 pieces is {} bytes",
        world.pieces[&0].bytes.0.len()
    );

    let mut new = device(ANN);
    let wrong = hold(&mut new, 8);
    let wrong = new.recovery_restore(&wrong, world.given(by), None, NOW);
    assert_eq!(wrong.err(), Some(Error::ArchiveDamaged));
    assert_eq!(new.state(), DeviceState::New);
    let held = hold(&mut new, 9);
    let back = new.recovery_restore(&held, world.given(by), None, NOW);
    let Restored { entry, front, .. } = back.unwrap();
    // The first screen needs nothing more.
    let front = front.unwrap();
    assert_eq!(
        (&front.data[..], front.revision),
        ("the chats \u{1f30d}", 1)
    );
    let named: Vec<u32> = front.pieces.iter().map(|piece| piece.number).collect();
    assert_eq!(named, [3, 2, 1]);
    assert_eq!(new.state(), DeviceState::Waiting);

    // The answer was lost, before the server took the entry: the same entry and the same key once more.
    let again = new.recovery_restore(&held, world.given(by), None, NOW);
    let again = again.unwrap();
    assert!(entry == again.entry);
    // And after a restart, with the entry that was stored.
    let records = kept(&mut new);
    let new = Core::open(ANN.0, Class::Ios, key(), records, None).unwrap();
    assert_eq!(new.state(), DeviceState::Waiting);
    world.devices.push(new);
    world.take(&entry, again.copy);
    assert_eq!(world.devices[1].state(), DeviceState::Active);
    assert_eq!(state(&world.devices[1], NOW), RecoveryState::Ready);

    // Active already, and it reads what it wants when it wants, more than once.
    for number in [3, 1, 2, 3] {
        assert_eq!(world.read(1, number).unwrap(), lines[number as usize - 1]);
    }
    // It writes like the others: it read the front when it came back.
    world.piece(1, 4, &text("new"));
    world.front(1, "more");
    let seen = world.seen(0).unwrap().unwrap();
    assert_eq!(
        (&seen.data[..], seen.revision, seen.pieces.len()),
        ("more", 2, 4)
    );
    assert_eq!(world.read(0, 4).unwrap(), text("new"));
    // Its key came with the entry.
    world.open(1).unwrap();
    let twice = world.devices[1].recovery_state(NOW).unwrap().copy.unwrap();
    assert_eq!(
        (twice.version, twice.is_key_old, twice.front),
        (1, false, Some(2))
    );
}

#[test]
fn a_restore_may_be_asked_again_when_its_answer_or_its_place_was_lost() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.front(0, "");
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let restore = |world: &World, new: &mut Core| {
        let back = new.recovery_restore(&held, world.given(by), None, NOW);
        back.map(|back| (back.entry, back.copy))
    };
    restore(&world, &mut new).unwrap();
    // Another entry was faster. Without a new touch the next one follows it.
    let second = world.add_passkey(0, 3);
    let (entry, copy) = restore(&world, &mut new).unwrap();
    assert_eq!(claims(&entry).unwrap().0.number, 4);
    // The server took it, and its answer was lost.
    world.take(&entry, copy);
    let (same, copy) = restore(&world, &mut new).unwrap();
    assert!(same == entry && copy.is_none());
    new.list_accepted(&entry, NOW).unwrap();
    assert_eq!(new.state(), DeviceState::Active);
    // Now it is over: what the passkey gave is forgotten.
    let late = new.recovery_create(&held, None, NOW).err();
    assert_eq!(late, Some(Error::PasskeyCancelled));
    let touch = Touch {
        held: Uid(hold(&mut new, 3)),
        passkey: Raw(world.passkeys[&second].clone()),
    };
    assert!(new.recovery_remove(&second.0, Some(&touch), NOW).is_ok());
}

#[test]
fn the_server_cannot_put_in_a_list_or_a_key_of_its_own() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.front(0, "");
    let mut others = World::new();
    let other = others.add_passkey(0, 9);
    others.front(0, "");
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let refused = |new: &mut Core, given: Given<'_>, why: Error| {
        let back = new.recovery_restore(&held, given, None, NOW);
        assert_eq!(back.err(), Some(why));
        assert_eq!(new.state(), DeviceState::New);
    };
    let damaged = Error::ArchiveDamaged;
    // The same passkey on two lists, and each part of one with the rest of the other.
    let mixed = [
        Given {
            proof: None,
            entries: others.entries.clone(),
            ..world.given(by)
        },
        Given {
            proof: None,
            passkey: &others.passkeys[&other],
            ..world.given(by)
        },
        Given {
            proof: None,
            copies: vec![(1, &others.keys[&other])],
            ..world.given(by)
        },
        Given {
            proof: None,
            fronts: vec![&others.pieces[&0].bytes.0],
            ..world.given(by)
        },
        // The key of another own device.
        Given {
            proof: None,
            copies: vec![(1, &world.keys[&world.id(0)])],
            ..world.given(by)
        },
    ];
    for given in mixed {
        refused(&mut new, given, damaged);
    }
    // Kept back, although the key says that there is more. A front without a key is no question.
    refused(
        &mut new,
        Given {
            proof: None,
            copies: Vec::new(),
            ..world.given(by)
        },
        Error::Malformed,
    );
    refused(
        &mut new,
        Given {
            proof: None,
            entries: world.entries[..1].to_vec(),
            ..world.given(by)
        },
        damaged,
    );
    // An entry nobody signed, and one whose signature was changed.
    let mut forged = world.entries.clone();
    let last = forged[0].0.len() - 40;
    forged[0].0[last] ^= 1;
    let given = Given {
        proof: None,
        entries: forged,
        ..world.given(by)
    };
    refused(&mut new, given, Error::SignatureInvalid);

    // Somebody else's.
    let mut ben = device(BEN);
    let bens = hold(&mut ben, 9);
    assert!(ben
        .recovery_restore(&bens, world.given(by), None, NOW)
        .is_err());
    // A device that is in use is never restored over.
    let mut busy = World::new().devices.remove(0);
    let of_busy = hold(&mut busy, 9);
    let over = busy.recovery_restore(&of_busy, world.given(by), None, NOW);
    assert_eq!(over.err(), Some(Error::DeviceNotActive));
    new.recovery_restore(&held, world.given(by), None, NOW)
        .unwrap();
}

#[test]
fn a_piece_counts_only_as_a_device_of_the_list_wrote_it() {
    let mut world = World::new();
    world.add_passkey(0, 9);
    world.piece(0, 1, "[]");
    world.piece(0, 2, &text("two"));
    // The same words by somebody who is not on it.
    let mut other = World::new();
    other.add_passkey(0, 9);
    other.piece(0, 1, "[]");
    let core = &mut world.devices[0];
    let theirs = core.recovery_read(1, &other.pieces[&1].bytes.0);
    assert_eq!(theirs, Err(Error::ArchiveDamaged));
    let piece = &world.pieces[&1].bytes.0;
    for byte in 0..240 {
        let mut changed = piece.clone();
        changed[byte] ^= 1;
        assert!(core.recovery_read(1, &changed).is_err(), "byte {byte}");
    }
    // One in the place of another, and the front in the place of a piece.
    let two = &world.pieces[&2].bytes.0;
    assert_eq!(core.recovery_read(1, two), Err(Error::ArchiveDamaged));
    let front = core.recovery_front("[]", NOW).unwrap();
    let as_piece = core.recovery_read(1, &front.bytes.0);
    assert_eq!(as_piece, Err(Error::ArchiveDamaged));
    let as_front = core.recovery_seen(Some(piece)).err();
    assert_eq!(as_front, Some(Error::ArchiveDamaged));
    assert_eq!(core.recovery_read(1, piece).unwrap(), (1, "[]".into()));

    let mut malformed = |number, lines: &str| core.recovery_piece(number, 9, lines, NOW).err();
    assert_eq!(malformed(1, "{}"), Some(Error::Malformed));
    assert_eq!(malformed(1, "[1]"), Some(Error::Malformed));
    assert_eq!(malformed(0, "[]"), Some(Error::Malformed));
    let long = text(&"a".repeat(max::ARCHIVE_LINES));
    assert_eq!(malformed(1, &long), Some(Error::Malformed));
    let fits = text(&"a".repeat(max::ARCHIVE_LINES - 40));
    core.recovery_piece(1, 9, &fits, NOW).unwrap();
}

/// A text that was deleted is not in the copy any more, and the piece it was in does not come back.
#[test]
fn an_older_state_of_a_piece_or_of_the_front_is_refused() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("deleted later"));
    world.piece(0, 2, "[]");
    world.front(0, "with it");
    let old: BTreeMap<u32, Vec<u8>> = world
        .pieces
        .iter()
        .map(|(number, piece)| (*number, piece.bytes.0.clone()))
        .collect();
    let (second, _) = world.comes(by, 9);
    world.piece(0, 1, "[]");
    world.front(0, "without it");

    // Whoever comes back is told by the front which state is the newest.
    let (third, _) = world.comes(by, 9);
    let older = Err(Error::ArchiveOlder);
    let core = &mut world.devices[third];
    assert_eq!(core.recovery_read(1, &old[&1]), older);
    assert_eq!(core.recovery_seen(Some(&old[&0])).err(), older.err());
    // And so is a device that was there: only once it has seen the new front.
    let core = &mut world.devices[second];
    assert!(core.recovery_read(1, &old[&1]).is_ok());
    world.seen(second).unwrap();
    let core = &mut world.devices[second];
    let older = Err(Error::ArchiveOlder);
    assert_eq!(core.recovery_read(1, &old[&1]), older);
    assert_eq!(
        core.recovery_seen(Some(&old[&0])).err(),
        older.clone().err()
    );
    assert_eq!(core.recovery_seen(None).err(), older.err());
    assert_eq!(world.read(second, 1).unwrap(), "[]");
    // The device that wrote it knows it as soon as the server has taken it.
    let core = &mut world.devices[0];
    let older = core.recovery_seen(Some(&old[&0])).err();
    assert_eq!(older, Some(Error::ArchiveOlder));
    // A lower number is never written.
    let lower = core.recovery_piece(1, 2, "[]", NOW).err();
    assert_eq!(lower, Some(Error::ArchiveOlder));
}

/// The limit there is: somebody without any device cannot know that the server gives back an old state as a
/// whole. Nothing in it is false, and it is as old as all of it.
#[test]
fn an_old_state_as_a_whole_is_not_seen_by_somebody_without_a_device() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.front(0, "old");
    let front = world.pieces[&0].bytes.0.clone();
    world.front(0, "new");
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        fronts: vec![&front],
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, given, None, NOW).unwrap();
    assert_eq!(back.front.unwrap().data, "old");
}

#[test]
fn two_devices_that_write_at_once_lose_nothing() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (other, _) = world.comes(by, 9);
    // Before it has read what is there, no device writes a front.
    let mut linked = world;
    world = {
        linked.front(0, "one");
        linked
    };
    let early = world.devices[other].recovery_front("two", NOW).unwrap();
    assert_eq!(early.revision, 1);
    // The server has the first one, and refuses that.
    let theirs = world.seen(other).unwrap().unwrap();
    assert_eq!(theirs.data, "one");
    let lost = world.devices[other].recovery_taken(1);
    assert_eq!(
        lost,
        Ok(()),
        "the front of that number is known, and it is the other one"
    );
    // Both write piece 1. The other's is refused: it reads the one that is there and writes the next.
    world.piece(0, 1, &text("of the first"));
    let refused = world.devices[other].recovery_piece(1, 1, &text("of the second"), NOW);
    assert_eq!(refused.unwrap().revision, 1);
    assert_eq!(world.read(other, 1).unwrap(), text("of the first"));
    world.piece(other, 1, &text("of both"));
    world.front(other, "both");
    let seen = world.seen(0).unwrap().unwrap();
    assert_eq!(seen.pieces[0].revision, 2);
    assert_eq!(world.read(0, 1).unwrap(), text("of both"));
}

/// The application stopped after a piece and before the front that names it.
#[test]
fn a_piece_newer_than_the_front_is_read_while_its_writer_is_on_the_list() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (other, _) = world.comes(by, 9);
    world.seen(other).unwrap();
    world.piece(0, 1, &text("one"));
    world.front(0, "names the first");
    world.piece(other, 1, &text("one and more"));
    world.piece(other, 2, &text("two"));
    let (third, front) = world.comes(by, 9);
    assert_eq!(front.unwrap().pieces.len(), 1);
    assert_eq!(world.read(third, 1).unwrap(), text("one and more"));
    assert_eq!(world.read(third, 2).unwrap(), text("two"));
    // The next front names them, so that nobody has to look for them.
    world.front(third, "");
    let seen = world.seen(0).unwrap().unwrap();
    let named: Vec<_> = seen.pieces.iter().map(|p| (p.number, p.revision)).collect();
    assert_eq!(named, [(2, 1), (1, 2)]);

    // Of one that has gone they count when a front names them, and else not.
    world.piece(other, 3, &text("late"));
    world.piece(other, 2, &text("late"));
    world.removes(0, other);
    world.open(third).unwrap();
    for number in [2, 3] {
        assert_eq!(world.read(third, number), Err(Error::ArchiveDamaged));
    }
    assert_eq!(world.read(third, 1).unwrap(), text("one and more"));
}

#[test]
fn each_passkey_opens_all_of_it_and_goes_without_the_others() {
    let mut world = World::new();
    let one = world.add_passkey(0, 1);
    let two = world.add_passkey(0, 2);
    assert_eq!(world.version, 1);
    world.piece(0, 1, &text("both"));
    world.front(0, "both");
    let (by_one, _) = world.comes(one, 1);
    let (by_two, _) = world.comes(two, 2);
    assert_eq!(world.read(by_one, 1), world.read(by_two, 1));
    // The passkey of the one says nothing about the key of the other.
    let mut new = device(ANN);
    let held = hold(&mut new, 1);
    let of_two = new.recovery_restore(&held, world.given(two), None, NOW);
    assert_eq!(of_two.err(), Some(Error::ArchiveDamaged));

    // One goes, by a device that never saw the other passkey, and nobody touches that one.
    let old_key = world.keys[&one].clone();
    let touch = world.touch(by_one, one, 1);
    let gone = world.devices[by_one].recovery_remove(&one.0, Some(&touch), NOW);
    let gone = gone.unwrap();
    world.take(&gone.signed.entry, gone.copy);
    assert_eq!(world.version, 2);
    assert!(!world.keys.contains_key(&one));
    let left = world.devices[0].recovery_state(NOW).unwrap().passkeys;
    assert_eq!(left.iter().map(|p| p.device).collect::<Vec<_>>(), [two]);
    world.piece(by_one, 2, &text("after"));
    world.front(by_one, "after");
    let (back, front) = world.comes(two, 2);
    assert_eq!(front.unwrap().data, "after");
    // Old pieces stay as they are, and the key of now opens them too.
    assert_eq!(world.pieces[&1].key, 1);
    assert_eq!(world.pieces[&2].key, 2);
    assert_eq!(world.read(back, 1).unwrap(), text("both"));
    assert_eq!(world.read(back, 2).unwrap(), text("after"));

    // What the first passkey still opens, with everything the server could give it, is the old key alone.
    let list = world.list();
    let crypto = Crypto::default();
    let seed = crypto.derive(&[1; 32], &[], "recovery archive key", &ANN.0);
    let pair = crypto.hpke_keys(seed.unwrap().as_slice()).unwrap();
    let mut then = List::read(&crypto, ANN.0, &world.entries[..5]).unwrap();
    let old = CopyKey::open(&crypto, &then, &one.0, &pair.private, &old_key).unwrap();
    then = list;
    assert_eq!(old.version(), 1);
    let new = old.open_piece(&crypto, &then, 2, &world.pieces[&2].bytes.0);
    assert_eq!(new.unwrap().plain.err(), Some(Error::CopyKeyUnavailable));
    let theirs = CopyKey::open(&crypto, &then, &two.0, &pair.private, &world.keys[&two]);
    assert_eq!(theirs.err(), Some(Error::ArchiveDamaged));
}

#[test]
fn five_passkeys_and_no_more() {
    let mut world = World::new();
    for byte in 1..=5 {
        world.add_passkey(0, byte);
    }
    let held = hold(&mut world.devices[0], 6);
    let sixth = world.devices[0].recovery_create(&held, None, NOW).err();
    assert_eq!(sixth, Some(Error::TooManyDevices));
    assert_eq!(world.version, 1);
}

/// Whoever goes gets nothing new, whichever way it goes.
#[test]
fn the_key_changes_with_everybody_who_goes() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let (two, _) = world.comes(by, 9);
    assert_eq!(world.version, 1, "nobody went");
    world.front(0, "");
    world.removes(0, one);
    assert_eq!(world.version, 2);
    assert_eq!(world.devices[one].state(), DeviceState::Removed);
    assert!(world.devices[one]
        .recovery_state(NOW)
        .unwrap()
        .copy
        .is_none());

    // The others learn by the list that their key is old, and write nothing under it.
    let view = world.devices[two].recovery_state(NOW).unwrap();
    assert_eq!(view.state, RecoveryState::UnavailableHere);
    assert!(view.copy.unwrap().is_key_old);
    let core = &mut world.devices[two];
    let unavailable = Some(Error::CopyKeyUnavailable);
    assert_eq!(core.recovery_piece(1, 1, "[]", NOW).err(), unavailable);
    assert_eq!(core.recovery_front("", NOW).err(), unavailable);
    assert_eq!(core.recovery_seen(None).err(), unavailable);
    let held = hold(core, 4);
    assert_eq!(core.recovery_create(&held, None, NOW).err(), unavailable);
    world.open(two).unwrap();
    assert_eq!(state(&world.devices[two], NOW), RecoveryState::Stale);
    world.seen(two).unwrap();
    world.piece(two, 1, "[]");
    world.front(two, "");
    assert_eq!(state(&world.devices[two], NOW), RecoveryState::Ready);

    // New keys of a device: the old ones went.
    let made = world.devices[two].list_replace(NOW).unwrap();
    world.take(&made.signed.entry, made.copy);
    assert_eq!(world.version, 3);
    world.open(0).unwrap();
    let copy = world.devices[two].recovery_state(NOW).unwrap().copy;
    assert_eq!(copy.unwrap().version, 3);
    assert!(world.keys.contains_key(&world.id(two)));
}

/// A lost device has the key of before and its place on the list of before. With the help of the server it
/// writes on, and nobody takes it.
#[test]
fn what_a_removed_device_writes_with_the_help_of_the_server_counts_nothing() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (lost, _) = world.comes(by, 9);
    let (other, _) = world.comes(by, 9);
    world.seen(lost).unwrap();
    // The last front there is was written by the lost one. That one is good.
    world.piece(lost, 1, &text("true"));
    world.front(lost, "true");
    world.seen(0).unwrap();
    // It never hears that it was taken off.
    let mut thief = world.devices.remove(lost);
    let other = other - 1;
    let made = world.devices[0]
        .list_remove(thief.name().device, None, NOW)
        .unwrap();
    world.take(&made.signed.entry, made.copy);
    let front = thief.recovery_front("false", NOW).unwrap().bytes.0;
    let piece = thief
        .recovery_piece(1, 2, &text("false"), NOW)
        .unwrap()
        .bytes
        .0;

    let damaged = Some(Error::ArchiveDamaged);
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        fronts: vec![&front],
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, given, None, NOW);
    assert_eq!(back.err(), damaged);
    world.open(other).unwrap();
    let core = &mut world.devices[other];
    assert_eq!(core.recovery_seen(Some(&front)).err(), damaged);
    // The front of before is named by the new key, for all of them.
    assert_eq!(world.seen(other).unwrap().unwrap().data, "true");
    assert_eq!(world.devices[other].recovery_read(1, &piece).err(), damaged);
    assert_eq!(world.read(other, 1).unwrap(), text("true"));
    let (back, front) = world.comes(by, 9);
    assert_eq!(front.unwrap().data, "true");
    assert_eq!(world.read(back, 1).unwrap(), text("true"));

    // Nor does a key it makes for the others.
    let made = thief.recovery_begin(NOW).unwrap();
    let own = world.id(other);
    let forged = made.keys.iter().find(|one| one.to == own).unwrap();
    let forged = world.devices[other].recovery_open(&forged.sealed.0, NOW);
    assert_eq!(forged, Err(Error::ArchiveOlder));
}

#[test]
fn an_old_key_is_refused_and_so_is_one_for_somebody_else() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let (two, _) = world.comes(by, 9);
    let old = world.keys[&world.id(one)].clone();
    world.removes(0, two);
    let for_other = world.keys[&world.id(0)].clone();
    let core = &mut world.devices[one];
    // It is the one it has: it opens what there is, and nothing is written with it.
    assert_eq!(core.recovery_open(&old, NOW), Ok(()));
    assert!(core.recovery_state(NOW).unwrap().copy.unwrap().is_key_old);
    let unavailable = Err(Error::CopyKeyUnavailable);
    assert_eq!(core.recovery_open(&for_other, NOW), unavailable);
    assert_eq!(core.recovery_open(b"", NOW), unavailable);
    // The list that belongs to the key is not known here yet.
    let touch = world.touch(0, by, 9);
    let made = world.devices[0].recovery_remove(&by.0, Some(&touch), NOW);
    assert!(made.unwrap().copy.is_none(), "it was the last passkey");
    world.open(one).unwrap();
    assert_eq!(
        world.devices[one].recovery_open(&old, NOW),
        Err(Error::ArchiveOlder)
    );
}

/// Taking a device off never waits for the copy.
#[test]
fn a_device_without_the_key_takes_another_off_all_the_same() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let (two, _) = world.comes(by, 9);
    let (three, _) = world.comes(by, 9);
    world.removes(0, one);
    // It has the old key and knows it: `copy` is null, and the entry is good.
    let gone = world.id(three).0;
    let made = world.devices[two].list_remove(gone, None, NOW).unwrap();
    assert!(made.copy.is_none());
    world.take(&made.signed.entry, None);
    // Nobody writes with a key that the one who went still has.
    for at in [0, two] {
        let early = world.devices[at].recovery_piece(1, 1, "[]", NOW).err();
        assert_eq!(early, Some(Error::CopyKeyUnavailable));
    }
    // Once the server has shown the newest, an older one is no beginning of the next: another device was faster.
    world.open(0).unwrap();
    let older = world.devices[0].recovery_turn(1, None).err();
    assert_eq!(older, Some(Error::ArchiveOlder));
    world.open(two).unwrap();
    world.turn(two);
    assert_eq!(world.version, 3);
    world.piece(two, 1, "[]");
    world.open(0).unwrap();
    assert_eq!(world.read(0, 1).unwrap(), "[]");
}

/// It would know the key it makes for the others.
#[test]
fn a_device_that_leaves_by_itself_makes_no_key_and_the_next_one_does() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let (two, _) = world.comes(by, 9);
    world.seen(one).unwrap();
    world.piece(one, 1, &text("the last thing it wrote"));
    world.front(one, "of the one that left");
    let own = world.id(one).0;
    let made = world.devices[one].list_remove(own, None, NOW).unwrap();
    assert!(made.copy.is_none());
    world.take(&made.signed.entry, None);
    assert_eq!(world.version, 1);
    let early = world.devices[0].recovery_front("", NOW).err();
    assert_eq!(early, Some(Error::CopyKeyUnavailable));

    // Nobody but the passkey is left: it comes in, reads all, and makes the next key for everybody.
    let mut alone = device(ANN);
    let held = hold(&mut alone, 9);
    let back = alone.recovery_restore(&held, world.given(by), None, NOW);
    let back = back.unwrap();
    assert_eq!(back.front.unwrap().data, "of the one that left");
    let keys = back.copy.unwrap();
    assert_eq!((keys.version, keys.from, keys.keys.len()), (2, 1, 4));

    // And so does a device that is there.
    let front = world.turn(0).unwrap();
    assert_eq!(front.data, "of the one that left");
    assert_eq!(world.version, 2);
    let written = text("the last thing it wrote");
    assert_eq!(world.read(0, 1).unwrap(), written);
    world.piece(0, 2, "[]");
    world.front(0, "goes on");
    world.open(two).unwrap();
    assert_eq!(world.seen(two).unwrap().unwrap().data, "goes on");
    assert_eq!(world.read(two, 1).unwrap(), written);
    let (_, front) = world.comes(by, 9);
    assert_eq!(front.unwrap().data, "goes on");
}

/// A device of the list gives the others a key that opens nothing. The one before is still there.
#[test]
fn a_key_that_opens_nothing_takes_nobodys_copy_away() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    world.piece(0, 1, &text("kept"));
    world.front(0, "kept");
    let before = world.keys[&by].clone();
    let (thief, _) = world.comes(by, 9);
    let front = world.pieces[&0].bytes.0.clone();
    let (mut keys, _) = world.devices[thief].recovery_turn(1, Some(&front)).unwrap();
    let own = world.id(thief);
    for key in keys.keys.iter_mut().filter(|key| key.to != own) {
        let last = key.sealed.0.len() - 3_000;
        key.sealed.0[last] ^= 1;
    }
    world.take_keys(Some(keys));
    assert_eq!(world.version, 2);
    let refused = world.open(one);
    assert_eq!(refused, Err(Error::CopyKeyUnavailable));

    // The passkey opens the one before, and makes the third.
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let newest = world.keys[&by].clone();
    let given = |copies| Given {
        proof: None,
        copies,
        ..world.given(by)
    };
    let alone = new.recovery_restore(&held, given(vec![(2, &newest)]), None, NOW);
    assert_eq!(alone.err(), Some(Error::ArchiveDamaged));
    let false_order = given(vec![(0, &before)]);
    let false_order = new.recovery_restore(&held, false_order, None, NOW);
    assert_eq!(false_order.err(), Some(Error::Malformed));
    let both = given(vec![(2, &newest), (1, &before)]);
    let back = new.recovery_restore(&held, both, None, NOW).unwrap();
    assert_eq!(back.front.unwrap().data, "kept");
    let keys = back.copy.unwrap();
    assert_eq!((keys.version, keys.from), (3, 2));
    world.devices.push(new);
    world.take(&back.entry, Some(keys));
    let new = world.devices.len() - 1;
    world.piece(new, 2, &text("third"));
    world.front(new, "goes on");
    // Those who hold the first and those who hold the second version go on together. The first device came
    // before the one that made the key, and turns it.
    world.open(0).unwrap();
    assert_eq!(world.seen(0).err(), Some(Error::CopyKeyUnavailable));
    world.turn(0);
    assert_eq!(world.version, 4);
    for at in [0, one, thief] {
        world.open(at).unwrap();
        assert_eq!(world.seen(at).unwrap().unwrap().data, "goes on");
        assert_eq!(world.read(at, 1).unwrap(), text("kept"));
        assert_eq!(world.read(at, 2).unwrap(), text("third"));
    }

    // Without a touch, a device that has the version before does the same.
    let (mut keys, _) = world.devices[thief].recovery_turn(4, None).unwrap();
    for key in &mut keys.keys {
        key.sealed.0[2_000] ^= 1;
    }
    world.take_keys(Some(keys));
    assert_eq!(world.open(0), Err(Error::CopyKeyUnavailable));
    world.turn(0);
    assert_eq!(world.version, 6);
    world.open(one).unwrap();
    world.piece(one, 1, "[]");
}

/// Its own sealed key is false, and it has none at all.
#[test]
fn a_touch_gives_the_key_to_a_device_that_is_there() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("one"));
    world.front(0, "");
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let given = Given {
        proof: None,
        copies: Vec::new(),
        fronts: Vec::new(),
        ..world.given(by)
    };
    let back = new.recovery_restore(&held, given, None, NOW).unwrap();
    assert!(back.copy.is_none());
    world.devices.push(new);
    world.take(&back.entry, None);
    assert!(world.devices[1].recovery_state(NOW).unwrap().copy.is_none());
    let held = hold(&mut world.devices[1], 9);
    let (passkey, copy) = (&world.passkeys[&by], &world.keys[&by]);
    let opens = world.devices[1].recovery_check(&held, passkey, copy, NOW);
    assert_eq!(opens, Ok(true));
    assert_eq!(world.read(1, 1).unwrap(), text("one"));
    world.seen(1).unwrap();
    world.piece(1, 1, "[]");
}

/// What another reader refuses is not signed here, and the touch of a passkey makes it good.
#[test]
fn a_new_device_needs_a_touch_for_what_was_there_before_it() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let first = world.id(0).0;
    let needed = Some(Error::PasskeyNeeded);
    let held = hold(&mut world.devices[one], 5);
    let core = &mut world.devices[one];
    assert_eq!(core.list_remove(first, None, NOW).err(), needed);
    assert_eq!(core.recovery_create(&held, None, NOW).err(), needed);
    assert_eq!(core.recovery_remove(&by.0, None, NOW).err(), needed);
    let late = core.list_remove(first, None, NOW + 7 * DAY);
    core.list_release(&late.unwrap().signed.entry).unwrap();
    // A passkey that is not on the list allows nothing, and a sealed key without its passkey neither.
    let mut wrong = world.touch(one, by, 8);
    let damaged = Some(Error::ArchiveDamaged);
    let core = &mut world.devices[one];
    assert_eq!(core.list_remove(first, Some(&wrong), NOW).err(), damaged);
    wrong.held = Uid(id_of([9; 16]));
    let cancelled = core.list_remove(first, Some(&wrong), NOW).err();
    assert_eq!(cancelled, Some(Error::PasskeyCancelled));

    // One passkey allows another, both held at once.
    let touch = world.touch(one, by, 9);
    let core = &mut world.devices[one];
    let held = hold(core, 5);
    let setup = core.recovery_create(&held, Some(&touch), NOW).unwrap();
    world.take(&setup.made.signed.entry, setup.made.copy);
    let touch = world.touch(one, by, 9);
    let made = world.devices[one].list_remove(first, Some(&touch), NOW);
    let made = made.unwrap();
    let view = claims(&made.signed.entry).unwrap().0;
    assert_eq!((view.action, view.touch), (Action::Remove, Some(by.0)));
    println!("an entry with a touch is {} bytes", made.signed.entry.len());
    world.take(&made.signed.entry, made.copy);
    assert_eq!(world.devices[0].state(), DeviceState::Removed);
}

#[test]
fn a_copy_begins_without_a_passkey_and_a_passkey_comes_later() {
    let mut world = World::new();
    let copy = world.devices[0].recovery_begin(NOW).unwrap();
    assert_eq!((copy.version, copy.from, copy.keys.len()), (1, 0, 1));
    // Nothing is written before the server has it.
    let early = world.devices[0].recovery_piece(1, 1, "[]", NOW).err();
    assert_eq!(early, Some(Error::CopyKeyUnavailable));
    world.take_keys(Some(copy));
    world.open(0).unwrap();
    // A device that has not asked for the front writes none.
    let early = world.devices[0].recovery_front("", NOW).err();
    assert_eq!(early, Some(Error::ArchiveOlder));
    world.seen(0).unwrap();
    world.piece(0, 1, &text("before the passkey"));
    world.front(0, "");
    let by = world.add_passkey(0, 9);
    assert_eq!(world.version, 1);
    let (back, _) = world.comes(by, 9);
    assert_eq!(world.read(back, 1).unwrap(), text("before the passkey"));

    // Another device lost its key, and the server set the copy aside: a new one, and the old one is over.
    let old = world.keys[&world.id(back)].clone();
    let copy = world.devices[0].recovery_begin(NOW).unwrap();
    world.version = 0;
    world.pieces.clear();
    world.take_keys(Some(copy));
    world.open(0).unwrap();
    world.open(back).unwrap();
    let core = &mut world.devices[back];
    assert_eq!(core.recovery_open(&old, NOW), Err(Error::ArchiveOlder));
    assert_eq!(core.recovery_state(NOW).unwrap().copy.unwrap().front, None);
    world.seen(back).unwrap();
    world.front(back, "new");
}

#[test]
fn a_front_that_a_closing_page_cannot_send_is_refused() {
    let mut world = World::new();
    world.add_passkey(0, 9);
    for number in 1..=256 {
        world.piece(0, number, "[]");
    }
    let core = &mut world.devices[0];
    let front = core.recovery_front(&"a".repeat(25 * 1024), NOW).unwrap();
    println!(
        "a front of 256 pieces and 25 KB is {} bytes",
        front.bytes.0.len()
    );
    let large = core.recovery_front(&"a".repeat(46 * 1024), NOW).err();
    assert_eq!(large, Some(Error::ArchiveFull));
    // Nothing of the refused one is kept.
    core.recovery_taken(front.revision).unwrap();
    let mut next = core.recovery_front("", NOW).unwrap();
    assert_eq!(next.revision, 2);
    next.bytes.0.resize(max::ARCHIVE_FRONT + 1, 0);
    let long = core.recovery_seen(Some(&next.bytes.0)).err();
    assert_eq!(long, Some(Error::Malformed));
}

/// As long as the client may make one: the server takes it, and another device reads it.
#[test]
fn a_piece_holds_half_a_megabyte_of_lines() {
    let (mut world, by, b) = two_with_a_piece();
    let lines = text(&"a".repeat(512 * 1024 - 40));
    world.seen(0).unwrap();
    world.piece(0, 3, &lines);
    world.front(0, "a large one");
    let c = Crypto::default();
    let head = Head::read(&c, &world.list().bytes(&c).unwrap()).unwrap();
    let bytes = &world.pieces[&3].bytes.0;
    assert!(bytes.len() < 512 * 1024 + 16 * 1024);
    assert!(check(&c, &head, bytes).is_ok());
    world.seen(b).unwrap();
    assert_eq!(world.read(b, 3).unwrap(), lines);
    let (back, _) = world.comes(by, 9);
    assert_eq!(world.read(back, 3).unwrap(), lines);
}

/// A front never forgets a number, so small pieces that are joined give their numbers back only when they are
/// emptied and written again. The large one goes first, and the small ones are emptied by a later request.
#[test]
fn small_pieces_are_joined_and_their_numbers_used_again() {
    let (mut world, by, b) = two_with_a_piece();
    world.seen(b).unwrap();
    world.piece(b, 3, &text("three"));
    world.front(b, "small ones");
    let size = world.pieces[&0].bytes.0.len();
    let old = world.pieces.clone();
    let line = |body: &str| text(body).trim_matches(['[', ']']).to_owned();
    let joined = format!("[{},{},{}]", line("one"), line("two"), line("three"));

    world.piece(b, 1, &joined);
    world.front(b, "small ones");
    // The phone may be lost now: whoever comes back has some lines twice, and none is missing.
    let (back, _) = world.comes(by, 9);
    assert_eq!(world.read(back, 1).unwrap(), joined);
    assert_eq!(world.read(back, 3).unwrap(), text("three"));

    world.piece(b, 2, "[]");
    world.piece(b, 3, "[]");
    world.front(b, "small ones");
    assert_eq!(world.pieces[&0].bytes.0.len(), size);
    world.piece(b, 2, &text("new ones"));
    world.front(b, "small ones");
    assert_eq!(world.pieces[&0].bytes.0.len(), size);
    let (back, _) = world.comes(by, 9);
    let core = &mut world.devices[back];
    // What stood there before does not come back.
    let before = core.recovery_read(2, &old[&2].bytes.0).err();
    assert_eq!(before, Some(Error::ArchiveOlder));
    let parts = [(1, joined), (2, text("new ones")), (3, "[]".into())];
    for (number, lines) in parts {
        assert_eq!(world.read(back, number).unwrap(), lines);
    }
}

/// Every place in the front is taken. A new number is refused then and stops nothing, once it is given up, and
/// a number that is there takes new texts as before.
#[test]
fn a_full_front_takes_new_texts_under_the_numbers_it_has() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.seen(0).unwrap();
    let core = &mut world.devices[0];
    let full = |core: &mut Core| core.recovery_front(&"a".repeat(6 * 1024), NOW);
    let empty = full(core).unwrap().bytes.0.len();
    // Each number costs 56 bytes, so many fit beside 6 KB of the client's own.
    let last = u32::try_from((max::ARCHIVE_FRONT - empty) / 56).unwrap();
    println!("{last} pieces");
    assert!((650..750).contains(&last));
    for number in 1..=last {
        core.recovery_piece(number, 1, "[]", NOW).unwrap();
    }
    let front = full(core).unwrap();
    core.recovery_taken(front.revision).unwrap();

    core.recovery_piece(last + 1, 1, "[]", NOW).unwrap();
    assert_eq!(full(core).err(), Some(Error::ArchiveFull));
    core.recovery_found(last + 1, None).unwrap();
    let piece = core.recovery_piece(1, 2, &text("goes on"), NOW).unwrap();
    let front = full(core).unwrap();
    world.pieces.extend([(0, front), (1, piece)]);
    let (back, _) = world.comes(by, 9);
    assert_eq!(world.read(back, 1).unwrap(), text("goes on"));
}

#[test]
fn comes_back_into_a_full_list_in_the_place_of_one_the_person_picks() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.front(0, "");
    for _ in 0..4 {
        // There is room: nobody has to go for it, and somebody may.
        let mut early = device(ANN);
        let held = hold(&mut early, 9);
        let gone = world.id(0).0;
        let early = early.recovery_restore(&held, world.given(by), Some(gone), NOW);
        let early = claims(&early.unwrap().entry).unwrap().0;
        assert_eq!(early.action, Action::RecoveryReplace);
        assert_eq!(early.gone, Some(gone));
        world.comes(by, 9);
    }
    let mut new = device(ANN);
    let held = hold(&mut new, 9);
    let full = new.recovery_restore(&held, world.given(by), None, NOW);
    assert_eq!(full.err(), Some(Error::TooManyDevices));
    assert_eq!(new.state(), DeviceState::New);
    let gone = world.id(0);
    let (back, _) = world.comes_for(by, 9, Some(gone.0));

    // Everybody sees who went: the one itself, the other devices, and people outside.
    assert_eq!(world.devices[0].state(), DeviceState::Removed);
    let list = world.devices[1].own_list(NOW).unwrap();
    assert_eq!(list.devices.len(), 5);
    assert!(list.devices.iter().all(|d| d.device != gone));
    let mut ben = device(BEN);
    let entry = ben.list_first(NOW).unwrap().entry;
    ben.list_accepted(&entry, NOW).unwrap();
    let learned = ben.learn(LearnInput {
        account: ANN,
        entries: world.entries.clone(),
        proof: None,
        handle: None,
        now: NOW,
    });
    assert_eq!(learned.unwrap().news.last().unwrap().gone, Some(gone));
    // One went, so there is a new key, and the one that came back made it for all the others.
    assert_eq!(world.version, 2);
    // This one came before it, and turns the key.
    world.open(1).unwrap();
    assert_eq!(world.seen(1).err(), Some(Error::CopyKeyUnavailable));
    world.turn(1);
    world.open(back).unwrap();
    world.front(back, "new");
    assert_eq!(world.seen(1).unwrap().unwrap().data, "new");
    assert_eq!(state(&world.devices[back], NOW), RecoveryState::Ready);
}

/// After a fresh start nobody goes back to the identity of before. What was in its copy can be read.
#[test]
fn the_copy_of_a_former_identity_is_read_and_never_written() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("one"));
    world.piece(0, 1, &text("one again"));
    world.front(0, "of before");

    let mut fresh = World::new();
    let core = &mut fresh.devices[0];
    let held = hold(core, 9);
    let front = core
        .recovery_read_former(&held, world.given(by), NOW)
        .unwrap();
    assert_eq!(
        (&front.data[..], front.pieces[0].revision),
        ("of before", 2)
    );
    let read = core.recovery_read(1, &world.pieces[&1].bytes.0).unwrap();
    assert_eq!(read, (2, text("one again")));
    // The own copy is another matter, and goes on beside it.
    assert!(core.recovery_state(NOW).unwrap().copy.is_none());
    let old = core.recovery_open(&world.keys[&by], NOW);
    assert_eq!(old, Err(Error::CopyKeyUnavailable));
    fresh.add_passkey(0, 9);
    fresh.piece(0, 1, &text("new"));
    assert_eq!(fresh.read(0, 1).unwrap(), text("new"));
    // It is held in the memory alone. After a restart the passkey opens it once more.
    let core = &mut fresh.devices[0];
    let lost = core.recovery_read(1, &world.pieces[&1].bytes.0).err();
    assert_eq!(lost, Some(Error::ArchiveDamaged));
    let held = hold(core, 9);
    core.recovery_read_former(&held, world.given(by), NOW)
        .unwrap();
    assert!(core.recovery_read(1, &world.pieces[&1].bytes.0).is_ok());
    core.recovery_leave_former();
    let over = core.recovery_read(1, &world.pieces[&1].bytes.0).err();
    assert_eq!(over, Some(Error::ArchiveDamaged));

    // A former copy that the server made up: everybody with the list knows what a key is sealed for.
    let mut false_one = World::new();
    let other = false_one.add_passkey(0, 9);
    false_one.front(0, "false");
    let held = hold(core, 9);
    let given = Given {
        proof: None,
        passkey: &world.passkeys[&by],
        ..false_one.given(other)
    };
    let made_up = core.recovery_read_former(&held, given, NOW).err();
    assert_eq!(made_up, Some(Error::ArchiveDamaged));
}

/// The device that began the list named no key then: it does with the first entry it signs for somebody.
#[test]
fn all_public_keys_stand_on_the_list_and_each_of_them_once() {
    let mut world = World::new();
    let own = world.id(0).0;
    assert!(world.list().copy_key(&own).is_none());
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    world.add_passkey(0, 8);
    let named = |at: usize| claims(&world.entries[at].0).unwrap().0;
    assert_eq!(named(1).action, Action::RecoveryAdd);
    let of_signer = [1, 2, 3].map(|at| named(at).signer_copy.is_some());
    assert_eq!(of_signer, [true, false, false]);
    let list = world.list();
    for device in &list.devices {
        assert_eq!(list.copy_key(&device.device).unwrap().len(), COPY_PUBLIC);
        assert!(device.has_copy);
    }
    assert_ne!(list.copy_key(&own), list.copy_key(&world.id(one).0));
}

// ------------------------------------------------------------- pieces the server did not take

/// Two devices that both know piece 2 as its first revision.
fn two_with_a_piece() -> (World, Uid, usize) {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("one"));
    world.piece(0, 2, &text("two"));
    world.front(0, "first");
    let (b, _) = world.comes(by, 9);
    world.read(b, 2).unwrap();
    (world, by, b)
}
/// Made, and never on the server.
fn lost(world: &mut World, at: usize, number: u32, revision: u32) -> WrittenPiece {
    let made = world.devices[at].recovery_piece(number, revision, &text("lost"), NOW);
    made.unwrap()
}
/// Whoever wants a piece that the front names gets it, in that very revision.
fn has_all(world: &mut World, by: Uid) {
    let named = |front: &FrontView| -> Vec<(u32, u32)> {
        let pieces = front.pieces.iter();
        pieces.map(|piece| (piece.number, piece.revision)).collect()
    };
    let there = world.pieces.iter().rev();
    let there = there.map(|(number, piece)| (*number, piece.revision));
    let there: Vec<_> = there.filter(|(number, _)| *number != 0).collect();
    let (back, front) = world.comes(by, 9);
    assert_eq!(named(&front.unwrap()), there);
    for (number, _) in there {
        world.read(back, number).unwrap();
        world.read(0, number).unwrap();
    }
}

#[test]
fn a_front_names_no_piece_that_was_refused() {
    let (mut world, by, b) = two_with_a_piece();
    // Another one was faster, so the server refuses a known piece, a new one and the front, all together.
    lost(&mut world, b, 2, 2);
    lost(&mut world, b, 3, 1);
    world.devices[b].recovery_front("lost", NOW).unwrap();
    world.again(b);
    world.piece(0, 1, &text("one more"));
    world.front(0, "of the other");
    world.seen(b).unwrap();
    // It has no yes for either, so it says so and writes no front, also after a new start.
    let in_doubt = |world: &World| {
        let state = world.devices[b].recovery_state(NOW).unwrap();
        state.copy.unwrap().in_doubt
    };
    let refused = Some(Error::PieceInDoubt);
    assert_eq!(in_doubt(&world), [2, 3]);
    assert_eq!(world.devices[b].recovery_front("", NOW).err(), refused);
    world.found(b, 2);
    assert_eq!(in_doubt(&world), [3]);
    assert_eq!(world.devices[b].recovery_front("", NOW).err(), refused);
    world.piece(b, 1, &text("goes on"));
    assert_eq!(world.devices[b].recovery_front("", NOW).err(), refused);
    world.found(b, 3);
    assert!(in_doubt(&world).is_empty());
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);
    // The number and the revision are free.
    world.piece(b, 2, &text("again"));
    world.piece(b, 3, &text("three"));
    world.front(b, "again");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

#[test]
fn a_front_names_no_piece_that_was_refused_when_there_is_no_front_yet() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.seen(0).unwrap();
    lost(&mut world, 0, 5, 1);
    world.seen(0).unwrap();
    let refused = world.devices[0].recovery_front("", NOW).err();
    assert_eq!(refused, Some(Error::PieceInDoubt));
    world.found(0, 5);
    world.piece(0, 1, &text("one"));
    world.front(0, "first");
    has_all(&mut world, by);
}

#[test]
fn a_piece_that_arrived_without_an_answer_is_named_all_the_same() {
    for reads in [true, false] {
        let (mut world, by, b) = two_with_a_piece();
        let made = lost(&mut world, b, 2, 2);
        world.pieces.insert(2, made);
        world.seen(b).unwrap();
        world.seen(b).unwrap();
        let refused = world.devices[b].recovery_front("", NOW).err();
        assert_eq!(refused, Some(Error::PieceInDoubt));
        if reads {
            assert_eq!(world.read(b, 2).unwrap(), text("lost"));
        } else {
            world.found(b, 2);
        }
        world.front(b, "goes on");
        world.seen(0).unwrap();
        has_all(&mut world, by);
    }
}

/// What lies there in its place may be anything, and nobody has to be able to read it.
#[test]
fn something_else_in_its_place_is_no_doubt_any_more() {
    let (mut world, by, b) = two_with_a_piece();
    lost(&mut world, b, 2, 2);
    world.seen(b).unwrap();
    // It is made once more, and the server says that it took it.
    world.piece(b, 2, &text("again"));
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);

    lost(&mut world, b, 2, 3);
    world.seen(b).unwrap();
    assert_eq!(
        world.devices[b].recovery_read(2, b"x"),
        Err(Error::Malformed)
    );
    world.devices[b].recovery_found(2, Some(b"x")).unwrap();
    // One that is in no doubt is a matter of `read`, and nothing comes of it here.
    world.devices[b].recovery_found(9, Some(b"x")).unwrap();
    world.again(b);
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

/// Nothing holds up that a device goes, and what was in doubt stays so.
#[test]
fn a_doubt_keeps_no_device_on_the_list() {
    let (mut world, by, b) = two_with_a_piece();
    world.seen(0).unwrap();
    let made = lost(&mut world, 0, 3, 1);
    world.pieces.insert(3, made);
    world.seen(0).unwrap();
    let version = world.version;
    world.removes(0, b);
    assert!(world.version > version);
    world.open(0).unwrap();
    world.seen(0).unwrap();
    let refused = world.devices[0].recovery_front("", NOW).err();
    assert_eq!(refused, Some(Error::PieceInDoubt));
    world.found(0, 3);
    world.front(0, "goes on");
    has_all(&mut world, by);
}

/// The client made the next piece under the number before it asked what the server has there.
#[test]
fn a_piece_made_since_the_doubt_outlives_its_answer() {
    for (number, arrived) in [(2, false), (2, true), (3, false), (3, true)] {
        for reads in [true, false] {
            let (mut world, by, b) = two_with_a_piece();
            let revision = if number == 2 { 2 } else { 1 };
            let first = lost(&mut world, b, number, revision);
            world.seen(b).unwrap();
            let revision = revision + u32::from(arrived);
            if arrived {
                world.pieces.insert(number, first);
            }
            let core = &mut world.devices[b];
            let made = core.recovery_piece(number, revision, &text("of now"), NOW);
            let there = world.pieces.get(&number).map(|piece| &piece.bytes.0[..]);
            if let Some(bytes) = there.filter(|_| reads && arrived) {
                core.recovery_read(number, bytes).unwrap();
            } else {
                core.recovery_found(number, there).unwrap();
            }
            let front = core.recovery_front("goes on", NOW).unwrap();
            // Both go in one request.
            world
                .pieces
                .extend([(number, made.unwrap()), (0, front.clone())]);
            core.recovery_taken(front.revision).unwrap();
            world.again(b);
            world.seen(0).unwrap();
            has_all(&mut world, by);
        }
    }
}

/// The core cannot know that a piece it made was never sent. The client gives it up before the next front, here
/// without a new start in between, which would put it in doubt by itself.
#[test]
fn a_piece_that_is_not_sent_is_given_up_before_the_next_front() {
    for in_doubt in [true, false] {
        for looks in [true, false] {
            let (mut world, by, b) = two_with_a_piece();
            if in_doubt {
                lost(&mut world, b, 2, 2);
            }
            world.seen(b).unwrap();
            let there = world.pieces[&2].bytes.0.clone();
            let front = world.pieces[&0].bytes.0.clone();
            let core = &mut world.devices[b];
            core.recovery_piece(2, 3, &text("never sent"), NOW).unwrap();
            if in_doubt {
                core.recovery_found(2, Some(&there)).unwrap();
            }
            if looks {
                core.recovery_seen(Some(&front)).unwrap();
            }
            core.recovery_found(2, Some(&there)).unwrap();
            let front = core.recovery_front("goes on", NOW).unwrap();
            core.recovery_taken(front.revision).unwrap();
            world.pieces.insert(0, front);
            world.seen(0).unwrap();
            has_all(&mut world, by);
        }
    }
}

/// Written twice under one revision, for the first answer was lost: the first one is there.
#[test]
fn the_first_of_two_that_were_made_for_one_revision_is_named_when_it_arrived() {
    let (mut world, by, b) = two_with_a_piece();
    let first = lost(&mut world, b, 2, 2);
    lost(&mut world, b, 2, 2);
    world.pieces.insert(2, first);
    world.seen(b).unwrap();
    world.found(b, 2);
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

/// The bytes of a read may have been fetched before the piece was sent.
#[test]
fn an_older_one_that_is_read_says_nothing_of_a_later_one() {
    let (mut world, by, b) = two_with_a_piece();
    let made = lost(&mut world, b, 2, 2);
    world.seen(b).unwrap();
    world.read(b, 2).unwrap();
    let refused = world.devices[b].recovery_front("", NOW).err();
    assert_eq!(refused, Some(Error::PieceInDoubt));
    world.pieces.insert(2, made);
    world.found(b, 2);
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

/// The page closed before the answer came, and nobody looked at the front since.
#[test]
fn after_a_new_start_what_was_made_is_in_doubt() {
    let (mut world, _, b) = two_with_a_piece();
    let core = &mut world.devices[b];
    core.recovery_piece(2, 2, &text("lost"), NOW).unwrap();
    assert!(core.recovery_front("", NOW).is_ok());
    world.again(b);
    let refused = world.devices[b].recovery_front("", NOW).err();
    assert_eq!(refused, Some(Error::PieceInDoubt));
}

/// A look at the front does it as well, on a page that stays open.
#[test]
fn a_look_at_the_front_brings_the_doubt_without_a_new_start() {
    let (world, _, b) = two_with_a_piece();
    let front = world.pieces[&0].bytes.0.clone();
    let mut empty = World::new();
    empty.add_passkey(0, 9);
    for (mut world, at, front) in [(world, b, Some(front)), (empty, 0, None)] {
        world.seen(at).unwrap();
        let core = &mut world.devices[at];
        let made = core.recovery_piece(7, 1, &text("lost"), NOW).unwrap();
        assert!(core.recovery_front("", NOW).is_ok());
        core.recovery_seen(front.as_deref()).unwrap();
        let refused = Some(Error::PieceInDoubt);
        assert_eq!(core.recovery_front("", NOW).err(), refused);
        assert_eq!(core.recovery_found(0, None), Err(Error::Malformed));
        core.recovery_found(7, None).unwrap();
        assert!(core.recovery_front("", NOW).is_ok());
        // Who makes the next key looks as well.
        core.recovery_piece(7, 1, &text("lost"), NOW).unwrap();
        core.recovery_turn(1, front.as_deref()).unwrap();
        let view = core.recovery_state(NOW).unwrap().copy.unwrap();
        assert_eq!(view.in_doubt, [7]);
        core.recovery_found(7, None).unwrap();
        core.recovery_seen(front.as_deref()).unwrap();
        // The server refused one before anybody looked, or said yes to it.
        core.recovery_piece(7, 1, &text("lost"), NOW).unwrap();
        core.recovery_found(7, None).unwrap();
        core.recovery_seen(front.as_deref()).unwrap();
        assert!(core.recovery_front("", NOW).is_ok());
        core.recovery_piece(7, 1, &text("lost"), NOW).unwrap();
        core.recovery_found(7, Some(&made.bytes.0)).unwrap();
        core.recovery_seen(front.as_deref()).unwrap();
        assert!(core.recovery_front("", NOW).is_ok());
    }
}

/// Who makes the next key looks at the front as well.
#[test]
fn a_new_key_puts_what_was_made_in_doubt_and_loses_none_of_it() {
    for has_front in [true, false] {
        let (mut world, by, at) = if has_front {
            two_with_a_piece()
        } else {
            let mut world = World::new();
            let by = world.add_passkey(0, 9);
            world.seen(0).unwrap();
            (world, by, 0)
        };
        let made = lost(&mut world, at, 3, 1);
        world.pieces.insert(3, made);
        world.turn(at);
        let refused = world.devices[at].recovery_front("", NOW).err();
        assert_eq!(refused, Some(Error::PieceInDoubt));
        world.read(at, 3).unwrap();
        world.front(at, "goes on");
        if has_front {
            // The key is one of a later device, so this one makes the next.
            world.open(0).unwrap();
            world.turn(0);
        }
        has_all(&mut world, by);
    }
}

/// Too large for one request: the pieces go first, and the front after them.
#[test]
fn a_front_names_what_was_made_before_it_and_stays_good_until_a_newer_one() {
    let (mut world, by, b) = two_with_a_piece();
    let two = lost(&mut world, b, 2, 2);
    let three = lost(&mut world, b, 3, 1);
    let front = world.devices[b].recovery_front("both", NOW).unwrap();
    // One more while the front is on its way, and a look at the front of before.
    let four = lost(&mut world, b, 4, 1);
    world.again(b);
    world.pieces.extend([(2, two), (3, three)]);
    world.devices[b].recovery_taken(front.revision).unwrap();
    world.pieces.insert(0, front.clone());
    world.again(b);
    world.seen(0).unwrap();
    has_all(&mut world, by);
    world.pieces.insert(4, four);
    world.found(b, 4);
    world.front(b, "with the fourth");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

/// What was read of another device is not hidden by an own later one that was refused.
#[test]
fn a_piece_that_was_read_stays_named_when_an_own_one_was_refused() {
    let (mut world, by, b) = two_with_a_piece();
    world.piece(0, 2, &text("of the other"));
    world.read(b, 2).unwrap();
    lost(&mut world, b, 2, 3);
    world.seen(b).unwrap();
    world.found(b, 2);
    world.front(b, "goes on");
    world.seen(0).unwrap();
    has_all(&mut world, by);
    // The same number and revision by both: the one that is there counts, without a look at the front.
    lost(&mut world, b, 2, 3);
    world.piece(0, 2, &text("faster"));
    world.read(b, 2).unwrap();
    world.front(b, "after that");
    world.seen(0).unwrap();
    has_all(&mut world, by);
}

/// A browser is taken off by a phone that did not know its last front. The new key names the one before that,
/// and the server keeps only the last one of each writer: so it has neither, and goes back to one of the phone,
/// if that ever wrote one.
fn named_and_lost(is_first_there: bool) -> (World, Uid, usize) {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.piece(0, 1, &text("first"));
    if is_first_there {
        world.front(0, "first");
    }
    let first = world.pieces.get(&0).cloned();
    let (other, _) = world.comes(by, 9);
    world.seen(other).unwrap();
    let (web, _) = world.comes(by, 9);
    world.seen(web).unwrap();
    world.piece(web, 2, &text("of the browser"));
    world.front(web, "known to the phone");
    world.seen(0).unwrap();
    world.front(web, "known to nobody");
    world.removes(0, web);
    world.pieces.remove(&0);
    if let Some(first) = first {
        world.pieces.insert(0, first);
    }
    (world, by, other)
}
fn is_key_old(world: &World, at: usize) -> bool {
    let state = world.devices[at].recovery_state(NOW).unwrap();
    state.copy.unwrap().is_key_old
}

/// The phone knew the front that is lost, the other device never saw it. Whichever of them looks first goes on
/// from what there is, and no new key is needed for it.
#[test]
fn a_named_front_that_nobody_has_any_more_stops_nobody() {
    for is_first_there in [true, false] {
        for is_phone in [true, false] {
            let (mut world, by, other) = named_and_lost(is_first_there);
            let (at, next) = if is_phone { (0, other) } else { (other, 0) };
            world.open(at).unwrap();
            let seen = world.seen(at).unwrap();
            assert_eq!(
                seen.as_ref().map(|front| &front.data[..]),
                is_first_there.then_some("first")
            );
            assert!(seen.is_none_or(|front| front.is_behind));
            let state = world.devices[at].recovery_state(NOW).unwrap();
            assert!(!is_key_old(&world, at));
            // Nobody is told that all is well while there is no front.
            assert_eq!(state.state == RecoveryState::Ready, is_first_there);
            world.piece(at, 3, &text("goes on"));
            world.front(at, "new");
            assert_eq!(world.pieces[&0].revision, 1 + u32::from(is_first_there));

            world.open(next).unwrap();
            assert_eq!(world.seen(next).unwrap().unwrap().data, "new");
            assert!(!is_key_old(&world, next));
            world.front(next, "goes on");
            assert_eq!(world.version, 2);
            let (back, front) = world.comes(by, 9);
            let front = front.unwrap();
            assert!(front.data == "goes on" && !front.is_damaged);
            assert_eq!(world.read(back, 1).unwrap(), text("first"));
            assert_eq!(world.read(back, 3).unwrap(), text("goes on"));
            // What the phone knew of the lost front is named again, and so it is there for everybody.
            if is_phone {
                assert_eq!(world.read(back, 2).unwrap(), text("of the browser"));
            }
        }
    }
}

/// The one there is was written by another device that has gone, and neither this device nor the key knows it.
/// It may have been written after that: the next one follows on it, and nothing of what it says is taken in.
#[test]
fn the_front_of_a_device_that_went_is_not_taken_for_one_that_is_lost() {
    for turns_first in [true, false] {
        let mut world = World::new();
        let by = world.add_passkey(0, 9);
        world.piece(0, 1, &text("first"));
        let (gone, _) = world.comes(by, 9);
        let (web, _) = world.comes(by, 9);
        world.seen(gone).unwrap();
        let strange = world.devices[gone].recovery_front("strange", NOW).unwrap();
        world.removes(0, gone);
        for at in [0, web] {
            world.open(at).unwrap();
            world.seen(at).unwrap();
        }
        world.front(web, "two");
        world.front(web, "known to the phone");
        world.seen(0).unwrap();
        world.removes(0, web);
        world.pieces.insert(0, strange);
        world.open(0).unwrap();

        if turns_first {
            // The next key names none of it, so the server goes back behind it. There was nothing before.
            assert!(world.turn(0).is_none());
            world.pieces.remove(&0);
            assert!(world.seen(0).unwrap().is_none());
        } else {
            let seen = world.seen(0).unwrap().unwrap();
            assert!(seen.is_damaged && seen.is_behind && seen.data.is_empty());
            assert_eq!(state(&world.devices[0], NOW), RecoveryState::Stale);
        }
        world.front(0, "new");
        let revision = if turns_first { 1 } else { 2 };
        assert_eq!(world.pieces[&0].revision, revision);
        let (back, front) = world.comes(by, 9);
        assert_eq!(front.unwrap().data, "new");
        assert_eq!(world.read(back, 1).unwrap(), text("first"));
    }
}

/// A server that gives an older front again and again. What this device has seen of a device that is there
/// binds as before, and brings no new key either.
#[test]
fn an_older_front_than_the_one_that_was_seen_brings_no_new_key() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    world.front(0, "one");
    let one = world.pieces[&0].clone();
    world.front(0, "two");
    let two = world.pieces[&0].clone();
    let (other, _) = world.comes(by, 9);
    world.seen(other).unwrap();
    world.front(0, "three");
    // The key names the third one, which the other device has not seen.
    world.turn(0);
    world.open(other).unwrap();
    for at in [0, other] {
        for older in [Some(&one), None] {
            let older = older.map(|piece| &piece.bytes.0[..]);
            let refused = world.devices[at].recovery_seen(older).err();
            assert_eq!(refused, Some(Error::ArchiveOlder));
            assert!(!is_key_old(&world, at));
        }
    }
    // It has seen the second one. Going back to that is told, and it goes no further back after it.
    let third = world.pieces.insert(0, two).unwrap();
    for _ in 0..3 {
        assert!(world.seen(other).unwrap().unwrap().is_behind);
        assert!(!is_key_old(&world, other));
    }
    let refused = world.devices[other].recovery_seen(Some(&one.bytes.0)).err();
    assert_eq!(refused, Some(Error::ArchiveOlder));
    assert!(!is_key_old(&world, other));
    // Once the server is honest again, it goes on with everything.
    world.pieces.insert(0, third);
    assert_eq!(world.seen(other).unwrap().unwrap().data, "three");
}

/// The server took a key whose answer was lost, and the entry after it brings another one for the same version.
#[test]
fn the_key_that_the_server_has_takes_the_place_of_an_own_one_of_the_same_version() {
    let mut world = World::new();
    let by = world.add_passkey(0, 9);
    let (one, _) = world.comes(by, 9);
    let (two, _) = world.comes(by, 9);
    world.piece(0, 1, r#"[{"a":"1"}]"#);
    world.front(0, "");
    let (keys, _) = world.devices[0].recovery_turn(1, None).unwrap();
    world.take_keys(Some(keys));
    world.again(0);

    let gone = world.id(one).0;
    let made = world.devices[0].list_remove(gone, None, NOW).unwrap();
    let another = made.copy.expect("a key of its own");
    assert_eq!((another.version, world.version), (2, 2));
    world.take(&made.signed.entry, None);

    for at in [0, two] {
        world.open(at).unwrap();
    }
    world.turn(0);
    assert_eq!(world.version, 3);
    world.seen(0).unwrap();
    world.piece(0, 2, r#"[{"a":"2"}]"#);
    world.front(0, "");
    world.open(two).unwrap();
    world.seen(two).unwrap();
    assert_eq!(world.read(two, 1).unwrap(), r#"[{"a":"1"}]"#);
    assert_eq!(world.read(two, 2).unwrap(), r#"[{"a":"2"}]"#);
}
