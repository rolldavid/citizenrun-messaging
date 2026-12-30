//! Conversations between made-up people. Every test runs in the one suite the core allows.

use openmls::prelude::Lifetime;
use private_chat_core::{Change, Device, Error, OpenMlsRustCrypto, Provider, Received, Roster};

type Phone = Device<OpenMlsRustCrypto>;
type OtherCrypto = Device<openmls_libcrux_crypto::Provider>;

const ROOM: &[u8] = b"room-1";

fn yes(_: &Roster) -> bool {
    true
}

fn text(from: &str, body: &str) -> Received {
    Received::Text { from: from.into(), body: body.into() }
}

/// Starts a group and brings one device in.
fn pair<A: Provider, B: Provider>(a: &str, b: &str) -> (Device<A>, Device<B>) {
    let mut first = Device::<A>::new(a.as_bytes()).unwrap();
    let mut second = Device::<B>::new(b.as_bytes()).unwrap();
    first.start(ROOM).unwrap();
    let made = first.change(ROOM, &[second.key_package().unwrap()], &[]).unwrap();
    first.accepted(ROOM).unwrap();
    second.join(&made.welcome.unwrap(), &first.tree(ROOM).unwrap()).unwrap();
    (first, second)
}

fn add<A: Provider, B: Provider>(by: &mut Device<A>, who: &mut Device<B>) -> Change {
    let made = by.change(ROOM, &[who.key_package().unwrap()], &[]).unwrap();
    by.accepted(ROOM).unwrap();
    who.join(made.welcome.as_ref().unwrap(), &by.tree(ROOM).unwrap()).unwrap();
    made
}

fn same_state(devices: &[&Phone]) {
    for d in devices {
        assert_eq!(d.epoch(ROOM), devices[0].epoch(ROOM));
        assert_eq!(d.agreement(ROOM), devices[0].agreement(ROOM));
    }
}

#[test]
fn two_people_write_to_each_other() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let one = ada.send(ROOM, b"hello").unwrap();
    assert_eq!(ben.receive(ROOM, &one, yes), Ok(text("ada/1", "hello")));
    let two = ben.send(ROOM, b"hello yourself").unwrap();
    assert_eq!(ada.receive(ROOM, &two, yes), Ok(text("ben/1", "hello yourself")));
    same_state(&[&ada, &ben]);
}

#[test]
fn a_message_is_read_while_its_sender_is_gone() {
    let mut ben = Phone::new(b"ben/1").unwrap();
    let left_at_the_server = ben.key_package().unwrap();
    let (welcome, tree, message) = {
        let mut ada = Phone::new(b"ada/1").unwrap();
        ada.start(ROOM).unwrap();
        let made = ada.change(ROOM, &[left_at_the_server], &[]).unwrap();
        ada.accepted(ROOM).unwrap();
        let message = ada.send(ROOM, b"read this later").unwrap();
        (made.welcome.unwrap(), ada.tree(ROOM).unwrap(), message)
    };
    ben.join(&welcome, &tree).unwrap();
    assert_eq!(ben.receive(ROOM, &message, yes), Ok(text("ada/1", "read this later")));
}

#[test]
fn a_third_person_reads_from_now_on_and_nothing_before() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let before = ada.send(ROOM, b"only us two").unwrap();
    let mut cem = Phone::new(b"cem/1").unwrap();
    let made = add(&mut ada, &mut cem);
    let mut seen = Roster::default();
    ben.receive(ROOM, &before, yes).unwrap();
    ben.receive(ROOM, &made.commit, |r| {
        seen = r.clone();
        true
    })
    .unwrap();
    assert_eq!(seen.added, vec![b"cem/1".to_vec()]);
    assert_eq!(seen.by, Some(b"ada/1".to_vec()));
    assert!(cem.receive(ROOM, &before, yes).is_err());
    let after = ben.send(ROOM, b"welcome").unwrap();
    assert_eq!(cem.receive(ROOM, &after, yes), Ok(text("ben/1", "welcome")));
    assert_eq!(ada.receive(ROOM, &after, yes), Ok(text("ben/1", "welcome")));
    same_state(&[&ada, &ben, &cem]);
}

#[test]
fn a_removed_device_cannot_read_the_next_message() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let mut lost = Phone::new(b"ben/2").unwrap();
    let made = add(&mut ben, &mut lost);
    ada.receive(ROOM, &made.commit, yes).unwrap();
    let common = ada.send(ROOM, b"all three read this").unwrap();
    assert!(lost.receive(ROOM, &common, yes).is_ok());

    // A thief copies everything the lost device knows before it hears of its removal.
    let mut thief = Phone::restore(&lost.save().unwrap()).unwrap();

    let out = ben.change(ROOM, &[], &[b"ben/2"]).unwrap();
    ben.accepted(ROOM).unwrap();
    ada.receive(ROOM, &out.commit, yes).unwrap();
    let secret = ada.send(ROOM, b"without the lost phone").unwrap();
    assert_eq!(ben.receive(ROOM, &secret, yes), Ok(text("ada/1", "without the lost phone")));

    // The copy does not process the removal: the epoch is one it never gets keys for.
    assert_eq!(thief.receive(ROOM, &secret, yes), Err(Error::WrongEpoch));
    // It processes the removal and learns only that it is out.
    assert_eq!(thief.receive(ROOM, &out.commit, yes), Ok(Received::Removed));
    assert_eq!(thief.receive(ROOM, &secret, yes), Err(Error::NotAMember));
    assert!(thief.send(ROOM, b"still here").is_err());
    // The honest device ends the same way.
    assert_eq!(lost.receive(ROOM, &out.commit, yes), Ok(Received::Removed));
    assert_ne!(thief.agreement(ROOM), ada.agreement(ROOM));
    same_state(&[&ada, &ben]);
}

#[test]
fn until_it_is_removed_a_stolen_copy_reads_along_and_a_plain_update_does_not_stop_it() {
    // The control for the test above: it is the removal that shuts the copy out, nothing else.
    let (mut ada, ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let mut thief = Phone::restore(&ben.save().unwrap()).unwrap();
    let made = ada.change(ROOM, &[], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    assert!(thief.receive(ROOM, &made.commit, yes).is_ok());
    let message = ada.send(ROOM, b"the copy hears this").unwrap();
    assert_eq!(thief.receive(ROOM, &message, yes), Ok(text("ada/1", "the copy hears this")));
}

#[test]
fn an_update_of_the_robbed_device_itself_shuts_the_copy_out() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let mut thief = Phone::restore(&ben.save().unwrap()).unwrap();
    let made = ben.change(ROOM, &[], &[]).unwrap();
    ben.accepted(ROOM).unwrap();
    ada.receive(ROOM, &made.commit, yes).unwrap();
    assert!(thief.receive(ROOM, &made.commit, yes).is_err());
    let message = ada.send(ROOM, b"healed").unwrap();
    assert!(thief.receive(ROOM, &message, yes).is_err());
    assert_eq!(ben.receive(ROOM, &message, yes), Ok(text("ada/1", "healed")));
}

#[test]
fn a_device_goes_on_after_a_restart() {
    let (mut ada, ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let waiting = ada.send(ROOM, b"before the restart").unwrap();
    let stored = ben.save().unwrap();
    drop(ben);
    let mut ben = Phone::restore(&stored).unwrap();
    assert_eq!(ben.receive(ROOM, &waiting, yes), Ok(text("ada/1", "before the restart")));
    let answer = ben.send(ROOM, b"back again").unwrap();
    assert_eq!(ada.receive(ROOM, &answer, yes), Ok(text("ben/1", "back again")));
    // A change that was prepared but not answered survives as well.
    ben.change(ROOM, &[], &[]).unwrap();
    let mut ben = Phone::restore(&ben.save().unwrap()).unwrap();
    ben.accepted(ROOM).unwrap();
    assert_eq!(ben.epoch(ROOM), Ok(2));
}

#[test]
fn an_old_copy_of_the_state_reads_a_message_a_second_time() {
    // The danger of a backup of live state: what was forgotten comes back with it.
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let old = ben.save().unwrap();
    let message = ada.send(ROOM, b"once").unwrap();
    assert!(ben.receive(ROOM, &message, yes).is_ok());
    assert!(ben.receive(ROOM, &message, yes).is_err());
    let mut copy = Phone::restore(&old).unwrap();
    assert_eq!(copy.receive(ROOM, &message, yes), Ok(text("ada/1", "once")));
}

#[test]
fn a_member_who_was_away_catches_up_if_every_commit_was_kept() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let mut kept = Vec::new();
    for n in 0..20 {
        let made = ada.change(ROOM, &[], &[]).unwrap();
        ada.accepted(ROOM).unwrap();
        kept.push(made.commit);
        kept.push(ada.send(ROOM, format!("day {n}").as_bytes()).unwrap());
    }
    assert_eq!(ben.receive(ROOM, &kept[2], yes), Err(Error::WrongEpoch));
    for (n, pair) in kept.chunks(2).enumerate() {
        ben.receive(ROOM, &pair[0], yes).unwrap();
        assert_eq!(ben.receive(ROOM, &pair[1], yes), Ok(text("ada/1", &format!("day {n}"))));
    }
    same_state(&[&ada, &ben]);
}

#[test]
fn a_member_who_missed_a_commit_comes_back_only_with_a_new_entry() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    ada.change(ROOM, &[], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    let missed = ada.send(ROOM, b"in the gap").unwrap();
    let next = ada.change(ROOM, &[], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    assert_eq!(ben.receive(ROOM, &next.commit, yes), Err(Error::WrongEpoch));

    // Another device takes the old entry out and puts a fresh one in, in one commit.
    let again = ada.change(ROOM, &[ben.key_package().unwrap()], &[b"ben/1"]).unwrap();
    ada.accepted(ROOM).unwrap();
    ben.join(&again.welcome.unwrap(), &ada.tree(ROOM).unwrap()).unwrap();
    assert_eq!(ada.members(ROOM).unwrap().len(), 2);
    let now = ada.send(ROOM, b"good to have you back").unwrap();
    assert!(ben.receive(ROOM, &now, yes).is_ok());
    // What was said in the gap stays closed.
    assert!(ben.receive(ROOM, &missed, yes).is_err());
}

#[test]
fn who_comes_in_by_itself_is_seen_and_can_be_refused() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let info = ada.group_info(ROOM).unwrap();
    let tree = ada.tree(ROOM).unwrap();
    let mut stranger = Phone::new(b"nobody/1").unwrap();
    let commit = stranger.join_by_itself(&info, &tree).unwrap();
    let mut seen = Roster::default();
    let answer = ada.receive(ROOM, &commit, |r| {
        seen = r.clone();
        false
    });
    assert_eq!(answer, Err(Error::ChangeRefused));
    assert!(seen.by_itself);
    assert_eq!(seen.added, vec![b"nobody/1".to_vec()]);
    assert_eq!(ada.epoch(ROOM), Ok(1));
    let message = ada.send(ROOM, b"still private").unwrap();
    assert!(ben.receive(ROOM, &message, yes).is_ok());
    assert!(stranger.receive(ROOM, &message, yes).is_err());
}

#[test]
fn of_two_commits_in_one_epoch_one_counts_and_the_other_is_made_again() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let mut cem = Phone::new(b"cem/1").unwrap();
    let made = add(&mut ada, &mut cem);
    ben.receive(ROOM, &made.commit, yes).unwrap();
    let mut dee = Phone::new(b"dee/1").unwrap();
    let mut eva = Phone::new(b"eva/1").unwrap();

    let first = ada.change(ROOM, &[dee.key_package().unwrap()], &[]).unwrap();
    let second = ben.change(ROOM, &[eva.key_package().unwrap()], &[]).unwrap();
    // The server puts Ada first.
    ada.accepted(ROOM).unwrap();
    dee.join(&first.welcome.unwrap(), &ada.tree(ROOM).unwrap()).unwrap();
    ben.overtaken(ROOM).unwrap();
    ben.receive(ROOM, &first.commit, yes).unwrap();
    cem.receive(ROOM, &first.commit, yes).unwrap();
    // Late, the loser's commit does nothing to anybody.
    assert!(cem.receive(ROOM, &second.commit, yes).is_err());
    assert!(ada.receive(ROOM, &second.commit, yes).is_err());

    let again = ben.change(ROOM, &[eva.key_package().unwrap()], &[]).unwrap();
    ben.accepted(ROOM).unwrap();
    eva.join(&again.welcome.unwrap(), &ben.tree(ROOM).unwrap()).unwrap();
    for device in [&mut ada, &mut cem, &mut dee] {
        device.receive(ROOM, &again.commit, yes).unwrap();
    }
    same_state(&[&ada, &ben, &cem, &dee, &eva]);
}

#[test]
fn a_server_that_shows_two_orders_splits_the_group_and_the_devices_can_tell() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    ada.change(ROOM, &[], &[]).unwrap();
    ben.change(ROOM, &[], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    ben.accepted(ROOM).unwrap();
    assert_eq!(ada.epoch(ROOM), ben.epoch(ROOM));
    assert_ne!(ada.agreement(ROOM), ben.agreement(ROOM));
    let message = ada.send(ROOM, b"anybody there?").unwrap();
    assert!(ben.receive(ROOM, &message, yes).is_err());
}

#[test]
fn messages_out_of_order_and_late_ones_are_read_within_limits() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let one = ada.send(ROOM, b"one").unwrap();
    let two = ada.send(ROOM, b"two").unwrap();
    assert_eq!(ben.receive(ROOM, &two, yes), Ok(text("ada/1", "two")));
    assert_eq!(ben.receive(ROOM, &one, yes), Ok(text("ada/1", "one")));

    let late = ada.send(ROOM, b"late").unwrap();
    let too_late = ada.send(ROOM, b"too late").unwrap();
    for n in 0..4 {
        let made = ada.change(ROOM, &[], &[]).unwrap();
        ada.accepted(ROOM).unwrap();
        ben.receive(ROOM, &made.commit, yes).unwrap();
        if n == 2 {
            assert_eq!(ben.receive(ROOM, &late, yes), Ok(text("ada/1", "late")));
        }
    }
    assert!(ben.receive(ROOM, &too_late, yes).is_err());
}

#[test]
fn a_changed_or_repeated_message_is_refused() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, OpenMlsRustCrypto>("ada/1", "ben/1");
    let good = ada.send(ROOM, b"exactly this").unwrap();
    for at in [0, good.len() / 2, good.len() - 1] {
        let mut bad = good.clone();
        bad[at] ^= 1;
        assert!(ben.receive(ROOM, &bad, yes).is_err(), "byte {at}");
    }
    assert!(ben.receive(ROOM, &good[..good.len() - 1], yes).is_err());
    assert_eq!(ben.receive(ROOM, &good, yes), Ok(text("ada/1", "exactly this")));
    assert!(ben.receive(ROOM, &good, yes).is_err());
}

#[test]
fn the_library_does_not_know_whose_key_it_is() {
    // Not a fault of the library: this is the gap a key directory has to close.
    let mut ada = Phone::new(b"ada/1").unwrap();
    let mut server = Phone::new(b"ben/1").unwrap();
    ada.start(ROOM).unwrap();
    let made = ada.change(ROOM, &[server.key_package().unwrap()], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    server.join(&made.welcome.unwrap(), &ada.tree(ROOM).unwrap()).unwrap();
    let message = ada.send(ROOM, b"for Ben only").unwrap();
    assert_eq!(server.receive(ROOM, &message, yes), Ok(text("ada/1", "for Ben only")));
}

#[test]
fn an_expired_entry_does_not_get_in() {
    let mut ada = Phone::new(b"ada/1").unwrap();
    let ben = Phone::new(b"ben/1").unwrap();
    ada.start(ROOM).unwrap();
    let old = ben.key_package_for(Lifetime::init(1_000, 2_000)).unwrap();
    assert!(ada.change(ROOM, &[old], &[]).is_err());
}

#[test]
fn two_sources_of_the_mathematics_understand_each_other() {
    let (mut ada, mut ben) = pair::<OpenMlsRustCrypto, openmls_libcrux_crypto::Provider>("ada/1", "ben/1");
    let mut cem = OtherCrypto::new(b"cem/1").unwrap();
    let mut dee = Phone::new(b"dee/1").unwrap();
    let made = add(&mut ada, &mut cem);
    ben.receive(ROOM, &made.commit, yes).unwrap();
    let made = add(&mut ben, &mut dee);
    ada.receive(ROOM, &made.commit, yes).unwrap();
    cem.receive(ROOM, &made.commit, yes).unwrap();
    let one = ada.send(ROOM, b"from one").unwrap();
    assert_eq!(ben.receive(ROOM, &one, yes), Ok(text("ada/1", "from one")));
    assert_eq!(dee.receive(ROOM, &one, yes), Ok(text("ada/1", "from one")));
    let two = cem.send(ROOM, b"from the other").unwrap();
    assert_eq!(ada.receive(ROOM, &two, yes), Ok(text("cem/1", "from the other")));
    assert_eq!(ada.agreement(ROOM), ben.agreement(ROOM));
    assert_eq!(dee.agreement(ROOM), cem.agreement(ROOM));
}

#[test]
fn how_late_a_message_may_come_depends_on_the_epochs_kept() {
    for keep in [0usize, 1, 2, 3, 5] {
        let mut ada = Phone::new(b"ada/1").unwrap();
        let mut ben = Phone::new(b"ben/1").unwrap();
        ada.keep_past_epochs(keep);
        ben.keep_past_epochs(keep);
        ada.start(ROOM).unwrap();
        let made = ada.change(ROOM, &[ben.key_package().unwrap()], &[]).unwrap();
        ada.accepted(ROOM).unwrap();
        ben.join(&made.welcome.unwrap(), &ada.tree(ROOM).unwrap()).unwrap();
        // One message in every epoch, held back by the network until all seven commits are read.
        let mut held = Vec::new();
        for _ in 0..7 {
            held.push(ada.send(ROOM, b"held back").unwrap());
            let made = ada.change(ROOM, &[], &[]).unwrap();
            ada.accepted(ROOM).unwrap();
            ben.receive(ROOM, &made.commit, yes).unwrap();
        }
        let read = held.iter().filter(|m| ben.receive(ROOM, m, yes).is_ok()).count();
        assert_eq!(read, keep, "kept {keep}");
        let newest = held.len() - read;
        assert!(held[..newest].iter().all(|m| ben.receive(ROOM, m, yes).is_err()));
    }
}

#[test]
fn in_the_order_of_the_server_nothing_is_lost_without_any_past_epoch() {
    let mut ada = Phone::new(b"ada/1").unwrap();
    let mut ben = Phone::new(b"ben/1").unwrap();
    ada.keep_past_epochs(0);
    ben.keep_past_epochs(0);
    ada.start(ROOM).unwrap();
    let made = ada.change(ROOM, &[ben.key_package().unwrap()], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    ben.join(&made.welcome.unwrap(), &ada.tree(ROOM).unwrap()).unwrap();
    // Ben's phone is off for thirty epochs. The server kept messages and commits in one queue.
    let mut queue = Vec::new();
    for _ in 0..30 {
        queue.push(ada.send(ROOM, b"hello").unwrap());
        queue.push(ada.change(ROOM, &[], &[]).unwrap().commit);
        ada.accepted(ROOM).unwrap();
    }
    let texts = queue
        .iter()
        .filter(|m| matches!(ben.receive(ROOM, m, yes), Ok(Received::Text { .. })))
        .count();
    assert_eq!(texts, 30);
    // What Ben wrote before he caught up belongs to an epoch that is over. The server has to
    // refuse it, and his device sends the text again in the new one.
    let mut ben_before = Phone::restore(&ben.save().unwrap()).unwrap();
    ada.change(ROOM, &[], &[]).unwrap();
    ada.accepted(ROOM).unwrap();
    let stale = ben_before.send(ROOM, b"am I late?").unwrap();
    assert!(ada.receive(ROOM, &stale, yes).is_err());
}
