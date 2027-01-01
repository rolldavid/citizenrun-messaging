//! Prints rosters that hold and rosters that break one rule each, as JSON, for checks elsewhere. Nothing in
//! them is by chance: every run prints the same.

use protected_core::binding::{Person, Role, Roster};
use protected_core::limits::{COUNT_MAX, GROUP_PEOPLE};
use protected_core::wire::{hex, id_of, id_text, Id};
use serde_json::{json, Value};

fn id(who: usize) -> Id {
    let mut id = [7; 16];
    id[..4].copy_from_slice(&(who as u32).to_be_bytes());
    id_of(id)
}
/// Nobody has a list in here but the first ones: a roster of a thousand would else be three times as large.
fn roster(people: usize) -> Roster {
    let roles = [Role::Owner, Role::Admin, Role::Member];
    let person = |who: usize| Person {
        role: roles.get(who).copied().unwrap_or(Role::Invited),
        since: who as u64,
        list: (who < roles.len()).then(|| ([who as u8 + 1; 48], who as u32 + 1)),
    };
    Roster((0..people).map(|who| (id(who), person(who))).collect())
}
fn people(roster: &Roster) -> Value {
    let one = |(account, person): (&Id, &Person)| json!({ "account": id_text(account), "role": person.role, "since": person.since });
    roster.0.iter().map(one).collect()
}

/// Format, version and suite, then the length of the people in two bytes.
const HEAD: usize = 8;
const WITH_LIST: usize = 16 + 1 + 4 + 1 + 48 + 4;
const INVITED: usize = 16 + 1 + 4 + 1;

fn main() {
    let good = roster(5);
    let bytes = good.bytes();
    let [fourth, fifth] = [0, 1].map(|n| HEAD + 3 * WITH_LIST + n * INVITED);
    assert_eq!(bytes.len(), fifth + INVITED);
    let with = |change: &dyn Fn(&mut Vec<u8>)| {
        let mut other = bytes.clone();
        change(&mut other);
        assert_ne!(other, bytes);
        other
    };
    // A number of more than 32 bits makes version 2, in which every number has 64.
    let mut wide = roster(5);
    wide.0.get_mut(&id(1)).unwrap().since = COUNT_MAX;
    let wide_bytes = wide.bytes();
    let is_wide = |one: &[u8]| *one == COUNT_MAX.to_be_bytes();
    let at = wide_bytes.windows(8).position(is_wide).unwrap();
    let mut not_wide = wide_bytes.clone();
    not_wide[at..at + 8].copy_from_slice(&u64::from(u32::MAX).to_be_bytes());
    let refused = [
        ("another format", "malformed", with(&|b| b[1] = 5)),
        ("no version", "malformed", with(&|b| b[3] = 0)),
        ("a later version", "too_new", with(&|b| b[3] = 3)),
        (
            "the parts of version 1 as version 2",
            "malformed",
            with(&|b| b[3] = 2),
        ),
        (
            "version 2 without a number that needs it",
            "malformed",
            not_wide,
        ),
        ("another suite", "wrong_suite", with(&|b| b[5] ^= 1)),
        (
            "an account twice",
            "malformed",
            with(&|b| b.copy_within(fourth..fourth + 16, fifth)),
        ),
        (
            "accounts out of order",
            "malformed",
            with(&|b| b[fourth..].rotate_left(INVITED)),
        ),
        (
            "an id no server can say",
            "malformed",
            with(&|b| b[fifth..fifth + 16].fill(0xff)),
        ),
        ("no role", "malformed", with(&|b| b[HEAD + 16] = 0)),
        ("an unknown role", "malformed", with(&|b| b[HEAD + 16] = 5)),
        (
            "a list that is neither there nor missing",
            "malformed",
            with(&|b| b[HEAD + 21] = 2),
        ),
        ("a byte too many", "malformed", with(&|b| b.push(0))),
        (
            "a byte too few",
            "malformed",
            with(&|b| b.truncate(b.len() - 1)),
        ),
        ("nothing", "malformed", Vec::new()),
        (
            "one person too many",
            "malformed",
            roster(GROUP_PEOPLE + 1).bytes(),
        ),
    ];
    let refused = refused.map(|(what, code, bytes)| {
        let answer = Roster::read(&bytes).map_err(|error| error.code());
        assert_eq!(answer.err(), Some(code), "{what}");
        json!({ "what": what, "code": code, "roster": hex(&bytes) })
    });
    let full = roster(GROUP_PEOPLE);
    let all = json!({
        "note": "All hexadecimal. Printed by the example `rosters` of the core, always the same.",
        "roster": hex(&bytes),
        "people": people(&good),
        "wide": hex(&wide_bytes),
        "wide_people": people(&wide),
        "full": hex(&full.bytes()),
        "refused": refused,
    });
    println!("{}", serde_json::to_string_pretty(&all).unwrap());
}
