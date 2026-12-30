//! Sizes in bytes and times in milliseconds for a group of so many people with so many devices.
//!
//! `measure 50 3 [folder]` forms the group twice. "fresh": one device adds everybody in one
//! commit. "settled": each device comes in by itself and commits once, as after weeks of use.
//! With `PAST=0` in the environment the devices forget an epoch as soon as the next one begins.
//! With a folder it leaves the state of one member there; `measure load <file>` then shows what
//! a cold start costs in a process of its own.

use private_chat_core::{Device, OpenMlsRustCrypto, Received};
use std::time::Instant;

type Phone = Device<OpenMlsRustCrypto>;
const ROOM: &[u8] = b"room-1";

fn timed<T>(f: impl FnOnce() -> T) -> (T, f64) {
    let start = Instant::now();
    let value = f();
    (value, (start.elapsed().as_secs_f64() * 100_000.0).round() / 100.0)
}

fn show(state: &str, what: &str, bytes: usize, ms: f64) {
    println!("{state}\t{what}\t{bytes}\t{ms}");
}

fn phone(name: &[u8]) -> Phone {
    let mut device = Phone::new(name).unwrap();
    if let Ok(past) = std::env::var("PAST") {
        device.keep_past_epochs(past.parse().unwrap());
    }
    device
}

fn name(i: usize, devices: usize) -> Vec<u8> {
    format!("person-{:04}/{}", i / devices, i % devices).into_bytes()
}

fn everyday(state: &str, by: &mut Phone, other: &mut Phone, person: &[Vec<u8>]) {
    let (m, ms) = timed(|| by.send(ROOM, b"Shall we meet at seven?").unwrap());
    show(state, "message of 23 letters, send", m.len(), ms);
    let (got, ms) = timed(|| other.receive(ROOM, &m, |_| true).unwrap());
    assert!(matches!(got, Received::Text { .. }));
    show(state, "message, read", m.len(), ms);
    let long = vec![b'a'; 4000];
    let (m, ms) = timed(|| by.send(ROOM, &long).unwrap());
    show(state, "message of 4000 letters, send", m.len(), ms);
    other.receive(ROOM, &m, |_| true).unwrap();

    let (c, ms) = timed(|| by.change(ROOM, &[], &[]).unwrap());
    show(state, "new keys, make commit", c.commit.len(), ms);
    let ((), ms) = timed(|| by.accepted(ROOM).unwrap());
    show(state, "new keys, own commit accepted", 0, ms);
    let (_, ms) = timed(|| other.receive(ROOM, &c.commit, |_| true).unwrap());
    show(state, "new keys, read commit", c.commit.len(), ms);

    let new = phone(b"new/1");
    let package = new.key_package().unwrap();
    let (c, ms) = timed(|| by.change(ROOM, &[package], &[]).unwrap());
    show(state, "add one device, make commit", c.commit.len(), ms);
    show(state, "add one device, welcome", c.welcome.as_ref().unwrap().len(), 0.0);
    by.accepted(ROOM).unwrap();
    let (_, ms) = timed(|| other.receive(ROOM, &c.commit, |_| true).unwrap());
    show(state, "add one device, read commit", c.commit.len(), ms);
    let mut new = new;
    let (tree, ms) = timed(|| by.tree(ROOM).unwrap());
    show(state, "public tree, write", tree.len(), ms);
    let (_, ms) = timed(|| new.join(c.welcome.as_ref().unwrap(), &tree).unwrap());
    show(state, "join with welcome and tree", c.welcome.unwrap().len() + tree.len(), ms);

    if !person.is_empty() {
        let out: Vec<&[u8]> = person.iter().map(Vec::as_slice).collect();
        let (c, ms) = timed(|| by.change(ROOM, &[], &out).unwrap());
        show(state, "remove one person, make commit", c.commit.len(), ms);
        by.accepted(ROOM).unwrap();
        let (_, ms) = timed(|| other.receive(ROOM, &c.commit, |_| true).unwrap());
        show(state, "remove one person, read commit", c.commit.len(), ms);
        let (c, ms) = timed(|| other.change(ROOM, &[], &[]).unwrap());
        show(state, "first commit of another after it", c.commit.len(), ms);
        other.accepted(ROOM).unwrap();
        by.receive(ROOM, &c.commit, |_| true).unwrap();
    }
    let (saved, ms) = timed(|| other.save().unwrap());
    show(state, "stored state of one device", saved.len(), ms);
    show(state, "of it written again per message", other.rewritten_per_message(), 0.0);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args[0] == "load" {
        let bytes = std::fs::read(&args[1]).unwrap();
        let (mut device, ms) = timed(|| Phone::restore(&bytes).unwrap());
        show("start", "restore from stored state", bytes.len(), ms);
        let (m, ms) = timed(|| device.send(ROOM, b"first after the start").unwrap());
        show("start", "first message", m.len(), ms);
        return;
    }
    let (people, devices): (usize, usize) = (args[0].parse().unwrap(), args[1].parse().unwrap());
    let all = people * devices;
    println!("# {people} people, {devices} devices each, {all} in the tree");

    let (mut first, ms) = timed(|| phone(&name(0, devices)));
    show("fresh", "make a device identity", first.public_key().len(), ms);
    let mut others: Vec<Phone> = (1..all).map(|i| phone(&name(i, devices))).collect();
    let (package, ms) = timed(|| others[0].key_package().unwrap());
    show("fresh", "key package", package.len(), ms);
    let packages: Vec<_> = others.iter().map(|d| d.key_package().unwrap()).collect();
    first.start(ROOM).unwrap();
    let (made, ms) = timed(|| first.change(ROOM, &packages, &[]).unwrap());
    show("fresh", "add everybody, make commit", made.commit.len(), ms);
    let ((), ms) = timed(|| first.accepted(ROOM).unwrap());
    show("fresh", "add everybody, accepted", 0, ms);
    let welcome = made.welcome.unwrap();
    show("fresh", "add everybody, welcome", welcome.len(), 0.0);
    let tree = first.tree(ROOM).unwrap();
    show("fresh", "public tree", tree.len(), 0.0);
    let (_, ms) = timed(|| others[0].join(&welcome, &tree).unwrap());
    show("fresh", "join", welcome.len() + tree.len(), ms);
    // The last person of the group is the one who goes, where there are more than two.
    let last: Vec<Vec<u8>> =
        if people > 2 { ((people - 1) * devices..all).map(|i| name(i, devices)).collect() } else { vec![] };
    let mut second = others.remove(0);
    everyday("fresh", &mut first, &mut second, &last);
    drop((second, others));

    let mut first = phone(&name(0, devices));
    first.start(ROOM).unwrap();
    let mut second = None;
    for i in 1..all {
        let mut next = phone(&name(i, devices));
        let made = first.change(ROOM, &[next.key_package().unwrap()], &[]).unwrap();
        first.accepted(ROOM).unwrap();
        next.join(&made.welcome.unwrap(), &first.tree(ROOM).unwrap()).unwrap();
        let own = next.change(ROOM, &[], &[]).unwrap();
        next.accepted(ROOM).unwrap();
        first.receive(ROOM, &own.commit, |_| true).unwrap();
        second = Some(next);
    }
    // The last one in is a member of the last person; take the first person's peer out instead.
    let mut second = second.unwrap();
    let one: Vec<Vec<u8>> =
        if people > 2 { (devices..2 * devices).map(|i| name(i, devices)).collect() } else { vec![] };
    everyday("settled", &mut first, &mut second, &one);
    if let Some(folder) = args.get(2) {
        std::fs::write(format!("{folder}/state-{all}.bin"), second.save().unwrap()).unwrap();
    }
}
