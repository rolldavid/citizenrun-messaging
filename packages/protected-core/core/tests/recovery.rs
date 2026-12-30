//! Coming back with a passkey: the server keeps a sealed key and sealed pieces, and may change them.

use protected_core::core::{Core, LearnInput, Record};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::recovery::{PasskeySecret, RecoverySetup, RecoveryState};
use protected_core::state::DeviceState;
use protected_core::wire::id_of;
use zeroize::Zeroizing;

const ANN: Uid = Uid(id_of([1; 16]));
const BEN: Uid = Uid(id_of([2; 16]));
const DAY: u64 = 86_400;
const NOW: u64 = 1_800_000_000;

fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}
fn passkey(byte: u8) -> PasskeySecret {
    PasskeySecret::Prf {
        credential: "Y3JlZGVudGlhbA".into(),
        output: Raw(vec![byte; 32]),
    }
}
fn device(account: Uid) -> Core {
    let mut core = Core::open(account.0, Class::Ios, key(), Vec::new(), None).unwrap();
    core.begin(NOW).unwrap();
    core
}
fn first(account: Uid) -> (Core, Vec<Raw>) {
    let mut core = device(account);
    let entry = core.list_first(NOW).unwrap().entry;
    core.list_accepted(&entry, NOW).unwrap();
    (core, vec![Raw(entry)])
}
fn with_recovery() -> (Core, Vec<Raw>, RecoverySetup) {
    let (mut ann, mut entries) = first(ANN);
    let setup = ann.recovery_create(&passkey(9), NOW).unwrap();
    ann.list_accepted(&setup.entry, NOW).unwrap();
    entries.push(Raw(setup.entry.clone()));
    (ann, entries, setup)
}
fn restore(core: &mut Core, entries: &[Raw], sealed: &[u8], secret: u8) -> Result<Vec<u8>, Error> {
    core.recovery_restore(&passkey(secret), entries.to_vec(), sealed, None, None, NOW)
}

#[test]
fn is_ready_only_after_the_passkey_opened_it() {
    let (mut ann, _) = first(ANN);
    let state = |core: &Core, now| core.recovery_state(now).unwrap();
    assert_eq!(state(&ann, NOW), RecoveryState::OnlyThisDevice);
    let setup = ann.recovery_create(&passkey(9), NOW).unwrap();
    println!("a sealed recovery key is {} bytes", setup.sealed.len());
    ann.list_accepted(&setup.entry, NOW).unwrap();
    assert_eq!(state(&ann, NOW), RecoveryState::Unfinished);

    assert_eq!(ann.recovery_check(&passkey(8), &setup.sealed), Ok(false));
    for byte in [6, 22, 40, 1_200, setup.sealed.len() - 1] {
        let mut changed = setup.sealed.clone();
        changed[byte] ^= 1;
        assert_eq!(ann.recovery_check(&passkey(9), &changed), Ok(false));
    }
    assert_eq!(state(&ann, NOW), RecoveryState::Unfinished);
    assert_eq!(ann.recovery_check(&passkey(9), &setup.sealed), Ok(true));
    assert_eq!(state(&ann, NOW), RecoveryState::Ready);
    assert_eq!(state(&ann, NOW + 15 * DAY), RecoveryState::Stale);

    let gone = ann.recovery_remove(NOW).unwrap().entry;
    assert_eq!(state(&ann, NOW), RecoveryState::Ready);
    ann.list_accepted(&gone, NOW).unwrap();
    assert_eq!(state(&ann, NOW), RecoveryState::OnlyThisDevice);
    assert_eq!(
        ann.recovery_add("[]", 1, NOW).err(),
        Some(Error::ArchiveDamaged)
    );
}

/// The application stopped, or its screen went, between the answer of the passkey and that of the server.
#[test]
fn a_passkey_that_was_asked_before_makes_a_recovery_key_all_the_same() {
    let (mut ann, _) = first(ANN);
    let lost = ann.recovery_create(&passkey(9), NOW).unwrap();
    // It never left the device. Without that word no other one is signed.
    let again = ann.recovery_create(&passkey(9), NOW + 1);
    assert_eq!(again.err(), Some(Error::EntryPending));
    ann.list_release(&lost.entry).unwrap();
    let setup = ann.recovery_create(&passkey(9), NOW + 1).unwrap();
    assert_ne!(lost.device, setup.device);
    ann.list_accepted(&setup.entry, NOW + 1).unwrap();
    assert_eq!(ann.recovery_check(&passkey(9), &lost.sealed), Ok(false));
    assert_eq!(ann.recovery_check(&passkey(9), &setup.sealed), Ok(true));
    assert_eq!(ann.recovery_state(NOW + 1), Ok(RecoveryState::Ready));

    // The server had taken the entry and the rest never came about: that key goes, and the same passkey
    // makes the next one. A refused question changes nothing.
    assert_eq!(
        ann.recovery_create(&passkey(9), NOW + 2).err(),
        Some(Error::ListInvalid)
    );
    assert_eq!(ann.recovery_check(&passkey(9), &setup.sealed), Ok(true));
    let gone = ann.recovery_remove(NOW + 2).unwrap().entry;
    ann.list_accepted(&gone, NOW + 2).unwrap();
    let other = ann.recovery_create(&passkey(9), NOW + 3).unwrap();
    ann.list_accepted(&other.entry, NOW + 3).unwrap();
    assert_eq!(ann.recovery_check(&passkey(9), &other.sealed), Ok(true));
}

#[test]
fn a_passkey_that_gives_no_secret_is_refused() {
    let (mut ann, _) = first(ANN);
    let ask = PasskeySecret::Ask {};
    assert_eq!(
        ann.recovery_create(&ask, NOW).err(),
        Some(Error::PasskeyUnsupported)
    );
    let short = PasskeySecret::Prf {
        credential: String::new(),
        output: Raw(vec![1; 31]),
    };
    assert_eq!(
        ann.recovery_create(&short, NOW).err(),
        Some(Error::PasskeyUnsupported)
    );
}

#[test]
fn a_new_device_comes_back_and_reads_every_piece() {
    let (mut ann, mut entries, setup) = with_recovery();
    let lines = [
        r#"[{"a":"text","line":{"b":"{\"$b\":\"AA\"} 🌍"}}]"#,
        "[]",
        r#"[{"a":"removed"}]"#,
    ];
    let pieces: Vec<Vec<u8>> = (1..)
        .zip(lines)
        .map(|(number, lines)| ann.recovery_add(lines, number, NOW).unwrap())
        .collect();
    assert!(!pieces[0].windows(7).any(|w| w == b"removed"));

    let mut new = device(ANN);
    let wrong = restore(&mut new, &entries, &setup.sealed, 8);
    assert_eq!(wrong.err(), Some(Error::ArchiveDamaged));
    assert_eq!(new.state(), DeviceState::New);
    let entry = restore(&mut new, &entries, &setup.sealed, 9).unwrap();
    assert_eq!(new.state(), DeviceState::Waiting);

    // The answer was lost, once before the server took the entry and once after.
    let again = restore(&mut new, &entries, &setup.sealed, 9).unwrap();
    entries.push(Raw(again.clone()));
    assert_eq!(
        restore(&mut new, &entries, &setup.sealed, 9).unwrap(),
        again
    );
    assert!(entry == again);
    new.list_accepted(&again, NOW).unwrap();
    assert_eq!(new.state(), DeviceState::Waiting);
    // The old device, if there is one after all, sees the new one on the list.
    ann.list_accepted(&again, NOW).unwrap();

    // A changed piece is passed, and reading goes on after a restart.
    let mut changed = pieces[1].clone();
    let last = changed.len() - 1;
    changed[last] ^= 1;
    assert_eq!(new.recovery_read(&pieces[0]).unwrap(), lines[0]);
    assert_eq!(new.recovery_read(&changed), Err(Error::ArchiveDamaged));
    assert_eq!(new.recovery_read(&pieces[0]), Err(Error::ArchiveDamaged));
    let kept: Vec<Record> = {
        let writes = new.take_writes().into_iter();
        let kept = writes.filter_map(|w| w.value.map(|value| Record { key: w.key, value }));
        kept.collect()
    };
    let mut new = Core::open(ANN.0, Class::Ios, key(), kept, None).unwrap();
    assert_eq!(new.recovery_read(&pieces[2]).unwrap(), lines[2]);
    new.recovery_done().unwrap();
    assert_eq!(new.state(), DeviceState::Active);
    assert_eq!(new.recovery_state(NOW).unwrap(), RecoveryState::Ready);
    // What opens the archive is gone, and the device writes to it like the others.
    assert_eq!(new.recovery_read(&pieces[2]), Err(Error::ArchiveDamaged));
    new.recovery_add("[]", 4, NOW).unwrap();
    assert_eq!(new.recovery_done(), Err(Error::DeviceNotActive));
}

#[test]
fn the_server_cannot_put_in_a_list_or_a_key_of_its_own() {
    let (_, entries, setup) = with_recovery();
    let (_, others, other) = with_recovery();
    let mut new = device(ANN);
    // Another list with another recovery key, and each half with the other one.
    for (entries, sealed) in [(&others, &setup.sealed), (&entries, &other.sealed)] {
        assert_eq!(
            restore(&mut new, entries, sealed, 9).err(),
            Some(Error::ArchiveDamaged)
        );
    }
    assert!(restore(&mut new, &entries[..1], &setup.sealed, 9).is_err());
    // An entry nobody signed, and one whose signature was changed.
    let mut forged = entries.clone();
    let last = forged[0].0.len() - 40;
    forged[0].0[last] ^= 1;
    assert!(restore(&mut new, &forged, &setup.sealed, 9).is_err());
    assert_eq!(new.state(), DeviceState::New);
    // Somebody else's archive.
    let mut ben = device(BEN);
    assert!(restore(&mut ben, &entries, &setup.sealed, 9).is_err());
    // A device that is in use is never restored over.
    let (mut busy, _) = first(ANN);
    assert_eq!(
        restore(&mut busy, &entries, &setup.sealed, 9).err(),
        Some(Error::DeviceNotActive)
    );
    restore(&mut new, &entries, &setup.sealed, 9).unwrap();
}

#[test]
fn a_piece_counts_only_from_a_device_of_the_list() {
    let (mut ann, entries, setup) = with_recovery();
    let piece = ann.recovery_add("[]", 1, NOW).unwrap();
    let mut new = device(ANN);
    restore(&mut new, &entries, &setup.sealed, 9).unwrap();
    // The same words by somebody who is not on it: another account that knows the public key.
    let (mut other, _, _) = with_recovery();
    let theirs = other.recovery_add("[]", 1, NOW).unwrap();
    assert_eq!(new.recovery_read(&theirs), Err(Error::ArchiveDamaged));
    for byte in 0..100 {
        let mut changed = piece.clone();
        changed[byte] ^= 1;
        assert!(new.recovery_read(&changed).is_err(), "byte {byte}");
    }
    assert_eq!(new.recovery_read(&piece).unwrap(), "[]");
    let malformed = |core: &mut Core, lines: &str| core.recovery_add(lines, 2, NOW).err();
    assert_eq!(malformed(&mut ann, "{}"), Some(Error::Malformed));
    assert_eq!(malformed(&mut ann, "[1]"), Some(Error::Malformed));
}

#[test]
fn comes_back_into_a_full_list_in_the_place_of_one_the_person_picks() {
    let (mut ann, mut entries, setup) = with_recovery();
    let mut others: Vec<Core> = Vec::new();
    let into = |core: &mut Core, entries: &[Raw], gone: Option<[u8; 16]>| {
        core.recovery_restore(
            &passkey(9),
            entries.to_vec(),
            &setup.sealed,
            None,
            gone,
            NOW,
        )
    };
    for _ in 0..4 {
        let mut other = device(ANN);
        // There is room: nobody has to go for it.
        let gone = Some(ann.name().device);
        assert_eq!(
            into(&mut other, &entries, gone).err(),
            Some(Error::ListInvalid)
        );
        let entry = into(&mut other, &entries, None).unwrap();
        ann.list_accepted(&entry, NOW).unwrap();
        for one in &mut others {
            one.list_accepted(&entry, NOW).unwrap();
        }
        entries.push(Raw(entry));
        others.push(other);
    }
    let mut new = device(ANN);
    assert_eq!(
        into(&mut new, &entries, None).err(),
        Some(Error::TooManyDevices)
    );
    assert_eq!(new.state(), DeviceState::New);
    let gone = ann.name().device;
    let entry = into(&mut new, &entries, Some(gone)).unwrap();
    entries.push(Raw(entry.clone()));

    // Everybody sees who went: the one itself, the other devices, and people outside.
    ann.list_accepted(&entry, NOW).unwrap();
    assert_eq!(ann.state(), DeviceState::Removed);
    let list = others[0].list_accepted(&entry, NOW).unwrap();
    assert_eq!(list.devices.len(), 5);
    assert!(list.devices.iter().all(|d| d.device.0 != gone));
    let (mut ben, _) = first(BEN);
    let learned = ben
        .learn(LearnInput {
            account: ANN,
            entries: entries.clone(),
            proof: None,
            handle: None,
            now: NOW,
        })
        .unwrap();
    assert_eq!(learned.news.last().unwrap().gone, Some(Uid(gone)));
    // The recovery key goes on standing on the list.
    assert_eq!(new.recovery_state(NOW).unwrap(), RecoveryState::Ready);
}
