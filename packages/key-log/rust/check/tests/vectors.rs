use std::collections::HashMap;

use akd_core::proto::specs::types;
use key_log_check::{history, lookup, same_log, Error, Keys, Name, State, Value};
use protobuf::Message;

struct Vectors(HashMap<&'static str, &'static str>);

impl Vectors {
    fn read() -> Self {
        let lines = include_str!("vectors.txt").lines();
        Self(lines.filter_map(|line| line.split_once(' ')).collect())
    }
    fn bytes(&self, name: &str) -> Vec<u8> {
        let text = self.0[name];
        (0..text.len())
            .step_by(2)
            .map(|at| u8::from_str_radix(&text[at..at + 2], 16).unwrap())
            .collect()
    }
    fn state(&self, name: &str, epoch: u64) -> State {
        State {
            epoch,
            root: self.bytes(name).try_into().unwrap(),
        }
    }
    fn keys(&self) -> Keys {
        Keys {
            vrf: self.bytes("vrf").try_into().unwrap(),
            first: self.state("root1", 1),
        }
    }
    fn account(&self) -> Name {
        Name::Account(self.bytes("account").try_into().unwrap())
    }
}

#[test]
fn names_and_values_have_these_bytes() {
    let v = Vectors::read();
    assert_eq!(v.account().bytes().unwrap(), v.bytes("account_name"));
    assert_eq!(
        Name::handle("Ada.L").bytes().unwrap(),
        v.bytes("handle_name")
    );
    let value = Value::read(&v.account(), &v.bytes("value3")).unwrap();
    assert!(matches!(value, Value::Account { number: 3, .. }));
    assert_eq!(value.bytes(), v.bytes("value3"));
    assert_eq!(
        Value::read(&v.account(), &v.bytes("handle_value")),
        Err(Error::Malformed)
    );
    for bad in ["", "ada lovelace", "ada\u{e4}", &"a".repeat(65)] {
        assert_eq!(Name::handle(bad).bytes(), Err(Error::Malformed));
    }
}

#[test]
fn the_newest_value_is_proved() {
    let v = Vectors::read();
    let (keys, state) = (v.keys(), v.state("root3", 3));
    let found = lookup(&keys, &state, &v.account(), &v.bytes("lookup3")).unwrap();
    assert_eq!(
        (found.value.bytes(), found.version, found.epoch),
        (v.bytes("value3"), 3, 3)
    );
    let handle = lookup(
        &keys,
        &state,
        &Name::handle("ada.l"),
        &v.bytes("handle_lookup3"),
    )
    .unwrap();
    assert_eq!(handle.value.bytes(), v.bytes("handle_value"));
}

#[test]
fn nothing_else_is() {
    let v = Vectors::read();
    let (keys, state) = (v.keys(), v.state("root3", 3));
    let account = v.account();
    let check = |keys: &Keys, state: &State, name: &Name, proof: &str| {
        lookup(keys, state, name, &v.bytes(proof)).map(|_| ())
    };
    // An older value under the newest state, another name, another log, another key.
    assert_eq!(
        check(&keys, &state, &account, "lookup1"),
        Err(Error::Invalid)
    );
    assert_eq!(
        check(&keys, &state, &Name::Account([9; 16]), "lookup3"),
        Err(Error::Invalid)
    );
    assert_eq!(
        check(&keys, &state, &account, "other_lookup3"),
        Err(Error::Invalid)
    );
    let other = Keys {
        vrf: [3; 32],
        ..keys
    };
    assert_eq!(
        check(&other, &state, &account, "lookup3"),
        Err(Error::Invalid)
    );
    // A state from before the first one of the app, and another one for its epoch.
    let later = Keys {
        first: state,
        ..keys
    };
    assert_eq!(
        check(&later, &v.state("root1", 1), &account, "lookup1"),
        Err(Error::Older)
    );
    let split = v.state("other_root3", 3);
    assert_eq!(
        check(&later, &split, &account, "other_lookup3"),
        Err(Error::Split)
    );
    assert_eq!(same_log(&state, &split), Err(Error::Split));
    assert_eq!(same_log(&state, &v.state("root1", 1)), Ok(()));
    // Alone, the other log is in order. Only the comparison finds it.
    assert_eq!(check(&keys, &split, &account, "other_lookup3"), Ok(()));
}

#[test]
fn a_history_has_no_hole() {
    let v = Vectors::read();
    let (keys, state) = (v.keys(), v.state("root3", 3));
    let all = history(&keys, &state, &v.account(), &v.bytes("history3"), None).unwrap();
    assert!(all.complete && all.newest == 3);
    let values: Vec<_> = all.entries.iter().map(|one| one.value.bytes()).collect();
    assert_eq!(
        values,
        [v.bytes("value3"), v.bytes("value2"), v.bytes("value1")]
    );

    let newest = v.bytes("history3_newest");
    let since = |known| history(&keys, &state, &v.account(), &newest, known);
    assert_eq!(since(Some(2)).unwrap().entries.len(), 1);
    assert!(!since(None).unwrap().complete);
    assert_eq!(since(Some(1)), Err(Error::Gap));
    assert_eq!(since(Some(4)), Err(Error::Older));
}

#[test]
fn a_handle_that_was_given_up_shows_nobody_before() {
    let v = Vectors::read();
    let (keys, state) = (v.keys(), v.state("root3", 3));
    let name = Name::handle("ada.l");
    let proof = v.bytes("handle_history3");
    let found = history(&keys, &state, &name, &proof, None).unwrap();
    assert_eq!(found.entries.len(), 2);
    assert!(found.entries[1].value.is_released());

    // Emptied values pass after the name was given up, and nowhere else.
    let emptied = |at: usize| {
        let mut read = types::HistoryProof::parse_from_bytes(&proof).unwrap();
        read.update_proofs[at].set_value(Vec::new());
        history(&keys, &state, &name, &read.write_to_bytes().unwrap(), None)
    };
    assert_eq!(emptied(2), Ok(found));
    assert_eq!(emptied(1), Err(Error::Invalid));
    assert_eq!(emptied(0), Err(Error::Invalid));
}

#[test]
fn no_byte_can_be_changed_and_none_stops_the_program() {
    let v = Vectors::read();
    let (keys, state, name) = (v.keys(), v.state("root3", 3), v.account());
    let honest = lookup(&keys, &state, &name, &v.bytes("lookup3")).unwrap();
    let past = history(&keys, &state, &name, &v.bytes("history3"), None).unwrap();
    let mut seed = 1u32;
    let mut random = || {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize
    };
    for round in 0..3_000 {
        let which = if round % 3 == 0 {
            "history3"
        } else {
            "lookup3"
        };
        let mut bytes = v.bytes(which);
        for _ in 0..=random() % 3 {
            let at = random() % bytes.len();
            match random() % 4 {
                0 => bytes[at] = random() as u8,
                1 => bytes[at] ^= 1 << (random() % 8),
                2 => bytes.truncate(at.max(1)),
                _ => bytes.insert(at, random() as u8),
            }
        }
        // A change may touch what is never read; then the same comes out, and never something else.
        if which == "lookup3" {
            if let Ok(found) = lookup(&keys, &state, &name, &bytes) {
                assert_eq!(found, honest);
            }
        } else if let Ok(found) = history(&keys, &state, &name, &bytes, None) {
            assert_eq!(found, past);
        }
    }
    assert_eq!(
        lookup(&keys, &state, &name, &[]).unwrap_err(),
        Error::Malformed
    );
    assert_eq!(
        lookup(&keys, &state, &name, &vec![0; 300_000]).unwrap_err(),
        Error::Malformed
    );
    // The library itself stops the program at these.
    let mut zero = types::LookupProof::parse_from_bytes(&v.bytes("lookup3")).unwrap();
    zero.set_version(0);
    let zero = zero.write_to_bytes().unwrap();
    assert_eq!(lookup(&keys, &state, &name, &zero), Err(Error::Invalid));
}
