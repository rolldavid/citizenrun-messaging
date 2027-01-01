//! Who follows the last owner of a group, by the cases a server reads as well.

use std::collections::BTreeSet;

use protected_core::binding::{check_people, Gone, Kind, Person, Role, Roster};
use protected_core::error::Error;
use protected_core::json::Uid;
use protected_core::wire::{id_of, Id};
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
    since: u64,
}
#[derive(Deserialize)]
struct Change {
    account: Uid,
    role: Option<Role>,
}

fn cases() -> Cases {
    serde_json::from_str(include_str!("../../check/heirs.json")).unwrap()
}
fn person(role: Role, since: u64) -> Person {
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

#[derive(Deserialize)]
struct Histories {
    histories: Vec<History>,
}
#[derive(Deserialize)]
struct History {
    title: String,
    steps: Vec<Step>,
    gone: Vec<Uid>,
    heir: Option<Uid>,
}
#[derive(Deserialize)]
struct Step {
    by: Uid,
    left: Vec<Uid>,
    people: Vec<Placed>,
}

#[test]
fn a_history_of_rosters_gives_everybody_the_same_numbers() {
    let read = include_str!("../../check/histories.json");
    let all: Histories = serde_json::from_str(read).unwrap();
    for History {
        title,
        steps,
        gone,
        heir,
    } in all.histories
    {
        let mut before = Roster::default();
        for Step { by, left, people } in steps {
            let after = roster(&people);
            for (account, person) in &after.0 {
                let counted = before.since_with(account, person.role);
                assert_eq!(counted, person.since, "{title}");
            }
            // And each step is one its author may take.
            if !before.0.is_empty() {
                let leaving: Vec<_> = left.iter().map(|one| one.0).collect();
                let gone = Gone {
                    leaving: &leaving,
                    closed: &[],
                    stopped: &[],
                };
                let checked = check_people(Kind::Group, &before, &after, &by.0, &gone);
                assert!(checked.is_ok(), "{title}");
            }
            before = after;
        }
        let gone: BTreeSet<_> = gone.iter().map(|one| one.0).collect();
        assert_eq!(before.heir(&gone).map(Uid), heir, "{title}");
    }
}

/// Somebody who would have been next and leaves too may have been named before that word was read. Nobody
/// behind them may, and nobody before every owner has said that they leave.
#[test]
fn that_somebody_leaves_makes_nobody_an_owner_out_of_turn() {
    let [ann, ben, cat, dan] = [1, 2, 3, 4].map(|n| id_of([n; 16]));
    let roles = [Role::Owner, Role::Member, Role::Admin, Role::Member];
    let people = [ann, ben, cat, dan].into_iter().zip(roles);
    let before = Roster(people.map(|(id, role)| (id, person(role, 1))).collect());
    let named_by = |by: Id, who: Id, leaving: &[Id]| {
        let mut after = before.clone();
        after.0.insert(who, person(Role::Owner, 2));
        let gone = Gone {
            leaving,
            closed: &[],
            stopped: &[],
        };
        check_people(Kind::Group, &before, &after, &by, &gone)
    };
    let named = |who: Id, leaving: &[Id]| named_by(dan, who, leaving);
    for (who, leaving) in [
        (cat, &[ann][..]),
        (cat, &[ann, cat]),
        (cat, &[ann, cat, ben]),
        (ben, &[ann, cat]),
        (ben, &[ann, cat, ben]),
    ] {
        assert_eq!(named(who, leaving), Ok(()));
        // Also with one phone, while the word was said on another one.
        assert_eq!(named_by(who, who, leaving), Ok(()));
    }
    for (who, leaving) in [
        (cat, &[][..]),
        (cat, &[cat]),
        (ben, &[ann]),
        (ben, &[ann, ben]),
        (ben, &[cat, ben]),
    ] {
        assert_eq!(named(who, leaving), Err(Error::ChangeRefused));
    }
    // Whoever names themselves may know of a closed account: the reader asks first.
    assert_eq!(named(dan, &[ann, cat]), Err(Error::ListOlder));
}
