//! What a group says about its chat, and who may change what in it. Every device decides from the
//! same facts: the roster before and after, and the lists at the numbers the roster names.

use std::collections::{BTreeMap, BTreeSet};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{max, CONTRACT_VERSION, GROUP_DEVICES, GROUP_PEOPLE};
use crate::lists::{coded, Class, List};
use crate::names::Name;
use crate::wire::{Format, Hash, Id, Reader, Writer, SUITE_NUMBER};
use serde::{Deserialize, Serialize};

/// Both in the range for private use of RFC 9420, 17.3 and 17.4.
pub const EXTENSION: u16 = 0xf0c1;
pub const ROSTER_CHANGE: u16 = 0xf0c2;

coded!(Kind { Dm = 1, Group = 2, Own = 3, });
coded!(Role { Owner = 1, Admin = 2, Member = 3, Invited = 4, });

impl Role {
    fn leads(self) -> bool {
        matches!(self, Role::Owner | Role::Admin)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Person {
    pub role: Role,
    /// The list the group goes by: identity and number. None for the invited alone.
    pub list: Option<(Hash, u32)>,
}

impl Person {
    fn write(&self, w: Writer) -> Writer {
        let list = self
            .list
            .map(|(identity, n)| Writer::default().raw(&identity).u32(n).done());
        w.u8(self.role as u8).opt(list.as_deref())
    }
    fn read(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            role: Role::read(r.u8()?)?,
            list: r.opt(|r| Ok((r.array()?, r.u32()?)))?,
        })
    }
}

/// Everybody in the chat, by account id.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Roster(pub BTreeMap<Id, Person>);

impl Roster {
    pub fn bytes(&self) -> Vec<u8> {
        let people = self
            .0
            .iter()
            .fold(Writer::default(), |w, (account, person)| {
                person.write(w.raw(account))
            });
        Writer::new(Format::Roster).vec(&people.done()).done()
    }

    pub fn read(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::Roster, bytes, max::ROSTER)?;
        let people = r.list(GROUP_PEOPLE, |r| Ok((r.array::<16>()?, Person::read(r)?)))?;
        r.end()?;
        if !people.windows(2).all(|two| two[0].0 < two[1].0) {
            return Err(Error::Malformed);
        }
        Ok(Self(people.into_iter().collect()))
    }

    /// What leads from this roster to the other.
    pub fn change_to(&self, after: &Self) -> Vec<u8> {
        let gone = self
            .0
            .keys()
            .filter(|account| !after.0.contains_key(*account))
            .map(|a| (a, None));
        let new = after
            .0
            .iter()
            .filter(|(a, p)| self.0.get(*a) != Some(p))
            .map(|(a, p)| (a, Some(p)));
        let all: BTreeMap<&Id, Option<&Person>> = gone.chain(new).collect();
        let people = all
            .into_iter()
            .fold(Writer::default(), |w, (account, person)| {
                let person = person.map(|p| p.write(Writer::default()).done());
                w.raw(account).opt(person.as_deref())
            });
        Writer::new(Format::RosterChange).vec(&people.done()).done()
    }

    pub fn changed(&self, change: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::RosterChange, change, max::ROSTER)?;
        let people = r.list(2 * GROUP_PEOPLE, |r| {
            Ok((r.array::<16>()?, r.opt(Person::read)?))
        })?;
        r.end()?;
        if !people.windows(2).all(|two| two[0].0 < two[1].0) {
            return Err(Error::Malformed);
        }
        let mut after = self.clone();
        for (account, person) in people {
            match person {
                Some(person) => after.0.insert(account, person),
                None => after.0.remove(&account),
            };
        }
        Ok(after)
    }

    fn check(&self, kind: Kind) -> Result<()> {
        if self.0.len() > GROUP_PEOPLE {
            return Err(Error::TooManyPeople);
        }
        let lists = self
            .0
            .values()
            .all(|p| (p.role == Role::Invited) == p.list.is_none());
        let people = match kind {
            Kind::Dm => self.0.len() == 2 && self.0.values().all(|p| p.role == Role::Member),
            Kind::Own => self.0.len() == 1 && self.0.values().all(|p| p.role == Role::Owner),
            Kind::Group => self.0.values().any(|p| p.role == Role::Owner),
        };
        if lists && people {
            Ok(())
        } else {
            Err(Error::BindingMismatch)
        }
    }

    /// Who leads the group when its last owner leaves: an admin before a member, the smaller id first.
    pub fn successor(&self, without: &Id) -> Option<Id> {
        self.0
            .iter()
            .filter(|(account, person)| *account != without && person.role != Role::Invited)
            .min_by_key(|(account, person)| (person.role as u8, **account))
            .map(|(account, _)| *account)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub contract: u16,
    pub kind: Kind,
    pub chat: Id,
    pub period: u32,
    pub suite: u16,
    pub people: u16,
    pub roster: Hash,
    pub previous_place: Option<u64>,
}

impl Binding {
    pub fn bytes(&self) -> Vec<u8> {
        let place = self.previous_place.map(u64::to_be_bytes);
        Writer::new(Format::Binding)
            .u16(self.contract)
            .u8(self.kind as u8)
            .raw(&self.chat)
            .u32(self.period)
            .u16(self.suite)
            .u16(self.people)
            .raw(&self.roster)
            .opt(place.as_ref().map(|p| p.as_slice()))
            .done()
    }

    pub fn read(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::Binding, bytes, 256)?;
        let binding = Self {
            contract: r.u16()?,
            kind: Kind::read(r.u8()?)?,
            chat: r.array()?,
            period: r.u32()?,
            suite: r.u16()?,
            people: r.u16()?,
            roster: r.array()?,
            previous_place: r.opt(Reader::u64)?,
        };
        r.end()?;
        if binding.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        if binding.suite != SUITE_NUMBER {
            return Err(Error::WrongSuite);
        }
        if binding.period == 0 {
            return Err(Error::Malformed);
        }
        Ok(binding)
    }

    /// The same chat with another roster.
    pub fn with(&self, crypto: &Crypto, roster: &Roster) -> Result<Self> {
        roster.check(self.kind)?;
        let people = u16::try_from(roster.0.len()).map_err(|_| Error::TooManyPeople)?;
        Ok(Self {
            people,
            roster: crypto.hash(&roster.bytes())?,
            ..self.clone()
        })
    }

    /// Whether this is the roster the binding names, and one its kind of chat may have.
    pub fn check(&self, crypto: &Crypto, roster: &Roster) -> Result<()> {
        if self.with(crypto, roster)? == *self {
            Ok(())
        } else {
            Err(Error::BindingMismatch)
        }
    }
}

/// A device in the group, as the tree shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leaf {
    pub name: Name,
    pub key: Vec<u8>,
}

/// Where the lists this device knows come from.
pub trait Lists {
    fn list(&self, account: &Id) -> Option<&List>;
}

/// The devices of a person at the number the roster names. `ListOlder` when this device has to learn a
/// list first.
fn devices(lists: &impl Lists, account: &Id, person: &Person) -> Result<Vec<crate::lists::Listed>> {
    let Some((identity, number)) = person.list else {
        return Ok(Vec::new());
    };
    let list = lists.list(account).ok_or(Error::ListOlder)?;
    if list.identity != identity {
        return Err(Error::ListOlder);
    }
    list.at(number).ok_or(Error::ListOlder)
}

fn is_listed(devices: &[crate::lists::Listed], leaf: &Leaf) -> bool {
    devices
        .iter()
        .any(|d| d.class != Class::Recovery && d.device == leaf.name.device && d.key == leaf.key)
}

/// Everybody in the group belongs there. Answers with the people whose list is not known here yet: of
/// them nothing is shown before it is.
pub fn check_members(lists: &impl Lists, roster: &Roster, leaves: &[Leaf]) -> Result<BTreeSet<Id>> {
    if leaves.len() > GROUP_DEVICES {
        return Err(Error::TooManyDevices);
    }
    let names: BTreeSet<Name> = leaves.iter().map(|l| l.name).collect();
    if names.len() != leaves.len() {
        return Err(Error::ChangeRefused);
    }
    let mut unchecked = BTreeSet::new();
    let mut known = BTreeMap::new();
    for (account, person) in &roster.0 {
        match devices(lists, account, person) {
            Ok(devices) => {
                known.insert(*account, devices);
            }
            Err(Error::ListOlder) => {
                unchecked.insert(*account);
            }
            Err(other) => return Err(other),
        }
    }
    for leaf in leaves {
        let account = &leaf.name.account;
        if !roster.0.contains_key(account) {
            return Err(Error::ChangeRefused);
        }
        if known
            .get(account)
            .is_some_and(|devices| !is_listed(devices, leaf))
        {
            return Err(Error::ChangeRefused);
        }
    }
    Ok(unchecked)
}

pub struct Change<'a> {
    pub kind: Kind,
    pub before: &'a Roster,
    pub after: &'a Roster,
    pub by: Name,
    pub added: &'a [Leaf],
    pub removed: &'a [Leaf],
    /// Who is in the group once the change counts.
    pub leaves: &'a [Leaf],
    /// People who said in the chat that they leave.
    pub leaving: &'a [Id],
}

/// Whether a change is one its author may make. The same rule for the own ones before they are sent.
/// Only people the change is about are looked up: `ListOlder` names a list that is not here yet.
pub fn check_change(lists: &impl Lists, change: &Change<'_>) -> Result<()> {
    let Change {
        kind,
        before,
        after,
        by,
        added,
        removed,
        leaves,
        leaving,
    } = change;
    let refused = Err(Error::ChangeRefused);
    after.check(*kind)?;
    let role = before.0.get(&by.account).ok_or(Error::ChangeRefused)?.role;
    let owner_stays = before
        .0
        .iter()
        .any(|(account, p)| p.role == Role::Owner && !leaving.contains(account));
    let heir = if owner_stays {
        None
    } else {
        leaving.iter().find_map(|account| before.successor(account))
    };
    for (account, person) in &after.0 {
        match before.0.get(account) {
            None => {
                let may = role == Role::Owner || (role == Role::Admin && !person.role.leads());
                if *kind != Kind::Group || !may {
                    return refused;
                }
            }
            Some(old) => {
                let joins = old.role == Role::Invited && person.role == Role::Member;
                let follows = person.role == Role::Owner && heir == Some(*account);
                if old.role != person.role && !joins && !follows && role != Role::Owner {
                    return refused;
                }
                match (old.list, person.list) {
                    (Some((identity, number)), Some((now, next))) if identity == now => {
                        if next < number {
                            return refused;
                        }
                    }
                    // Another identity: only the one this device knows as the current one.
                    (Some(_), Some((now, _)))
                        if lists.list(account).ok_or(Error::ListOlder)?.identity != now =>
                    {
                        return Err(Error::ListOlder);
                    }
                    _ => {}
                }
            }
        }
    }
    for (account, old) in &before.0 {
        if !after.0.contains_key(account) {
            let may = role == Role::Owner
                || (role == Role::Admin && !old.role.leads())
                || leaving.contains(account);
            if *kind != Kind::Group || !may {
                return refused;
            }
        }
    }
    if leaves.len() > GROUP_DEVICES {
        return Err(Error::TooManyDevices);
    }
    let names: BTreeSet<Name> = leaves.iter().map(|l| l.name).collect();
    if names.len() != leaves.len() {
        return refused;
    }
    // People whose list moved, and those a device of whom comes or goes.
    let touched: BTreeSet<Id> = after
        .0
        .iter()
        .filter(|(account, person)| before.0.get(*account) != Some(person))
        .map(|(account, _)| *account)
        .chain(
            added
                .iter()
                .chain(removed.iter())
                .map(|leaf| leaf.name.account),
        )
        .collect();
    for account in touched {
        let Some(person) = after.0.get(&account) else {
            continue;
        };
        let devices = devices(lists, &account, person)?;
        if leaves
            .iter()
            .any(|leaf| leaf.name.account == account && !is_listed(&devices, leaf))
        {
            return refused;
        }
        // A listed device goes only to come back with the same change.
        let lost = |leaf: &&Leaf| leaf.name.account == account && is_listed(&devices, leaf);
        if removed
            .iter()
            .filter(lost)
            .any(|leaf| !names.contains(&leaf.name))
        {
            return refused;
        }
    }
    if leaves
        .iter()
        .any(|leaf| !after.0.contains_key(&leaf.name.account))
    {
        return refused;
    }
    Ok(())
}
