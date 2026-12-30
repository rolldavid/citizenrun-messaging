//! Who follows the last owner of a group, by the cases a server reads as well.

use std::collections::BTreeSet;

use protected_core::binding::{Person, Role, Roster};
use protected_core::json::Uid;
use serde::Deserialize;

#[derive(Deserialize)]
struct Cases {
    numbers: Vec<Numbers>,
    heirs: Vec<Heir>,
}
#[derive(Deserialize)]
struct Numbers {
    title: String,
    before: Vec<Placed>,
    change: Vec<Change>,
    after: Vec<Placed>,
}
#[derive(Deserialize)]
struct Heir {
    title: String,
    roster: Vec<Placed>,
    /// Who left or closed the account. Nobody asks who is suspended.
    gone: Vec<Uid>,
    heir: Option<Uid>,
}
#[derive(Deserialize)]
struct Placed {
    account: Uid,
    role: Role,
    since: u32,
}
#[derive(Deserialize)]
struct Change {
    account: Uid,
    role: Option<Role>,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!("../../check/heirs.json")).unwrap()
}
fn person(role: Role, since: u32) -> Person {
    let list = None;
    Person { role, since, list }
}
fn roster(people: &[Placed]) -> Roster {
    let people = people.iter();
    Roster(
        people
            .map(|p| (p.account.0, person(p.role, p.since)))
            .collect(),
    )
}

#[test]
fn a_change_gives_the_numbers_a_server_counts_with() {
    for case in cases().numbers {
        let before = roster(&case.before);
        let mut after = before.clone();
        for Change { account, role } in &case.change {
            match role {
                Some(role) => {
                    let since = before.since_with(&account.0, *role);
                    after.0.insert(account.0, person(*role, since))
                }
                None => after.0.remove(&account.0),
            };
        }
        assert_eq!(after, roster(&case.after), "{}", case.title);
        assert!(before.numbers_follow(&after), "{}", case.title);
        // Any other number of anybody is refused.
        for account in after.0.keys() {
            let mut other = after.clone();
            other.0.get_mut(account).unwrap().since += 1;
            assert!(!before.numbers_follow(&other), "{}", case.title);
        }
    }
}

#[test]
fn the_one_who_follows_is_the_one_a_server_names() {
    for case in cases().heirs {
        let gone: BTreeSet<_> = case.gone.iter().map(|a| a.0).collect();
        let heir = roster(&case.roster).heir(&gone).map(Uid);
        assert_eq!(heir, case.heir, "{}", case.title);
    }
}
