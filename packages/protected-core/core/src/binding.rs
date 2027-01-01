//! What a group says about its chat, and who may change what in it. Every device decides from the
//! same facts: the roster before and after, and the lists at the numbers the roster names.

use std::collections::{BTreeMap, BTreeSet};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::limits::{max, CONTRACT_VERSION, GROUP_DEVICES, GROUP_PEOPLE, TURN_MAX};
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
    pub fn leads(self) -> bool {
        matches!(self, Role::Owner | Role::Admin)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Person {
    pub role: Role,
    /// Which change of roles gave it: the smaller, the longer in the role. It decides who follows.
    pub since: u64,
    /// The list the group goes by: identity and number. None for the invited alone.
    pub list: Option<(Hash, u32)>,
}

impl Person {
    fn is_wide(&self) -> bool {
        u32::try_from(self.since).is_err()
    }
    fn write(&self, w: Writer, version: u16) -> Writer {
        let list = self
            .list
            .map(|(identity, n)| Writer::default().raw(&identity).u32(n).done());
        let w = w.u8(self.role as u8);
        let w = match version {
            WIDE => w.u64(self.since),
            _ => w.u32(self.since as u32),
        };
        w.opt(list.as_deref())
    }
    fn read(r: &mut Reader<'_>, version: u16) -> Result<Self> {
        Ok(Self {
            role: Role::read(r.u8()?)?,
            since: match version {
                WIDE => r.count()?,
                _ => r.u32()?.into(),
            },
            list: r.opt(|r| Ok((r.array()?, r.u32()?)))?,
        })
    }
}

/// The version of a roster, and of a change of one, in which the numbers have 64 bits. It is written only where
/// one of them needs it, and read only there: so every other roster, those of two people above all, stays as it was.
const WIDE: u16 = 2;

fn version_of<'a>(mut people: impl Iterator<Item = &'a Person>) -> u16 {
    if people.any(Person::is_wide) {
        WIDE
    } else {
        1
    }
}

/// Everybody in the chat, by account id.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Roster(pub BTreeMap<Id, Person>);

impl Roster {
    pub fn bytes(&self) -> Vec<u8> {
        let version = version_of(self.0.values());
        let people = self
            .0
            .iter()
            .fold(Writer::default(), |w, (account, person)| {
                person.write(w.raw(account), version)
            });
        Writer::of_version(Format::Roster, version)
            .vec(&people.done())
            .done()
    }

    pub fn read(bytes: &[u8]) -> Result<Self> {
        let (mut r, version) = Reader::up_to(Format::Roster, WIDE, bytes, max::ROSTER)?;
        let people = r.list(GROUP_PEOPLE, |r| Ok((r.id()?, Person::read(r, version)?)))?;
        r.end()?;
        let is_right = version_of(people.iter().map(|(_, person)| person)) == version;
        if !is_right || !people.windows(2).all(|two| two[0].0 < two[1].0) {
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
        let version = version_of(all.values().copied().flatten());
        let people = all
            .into_iter()
            .fold(Writer::default(), |w, (account, person)| {
                let person = person.map(|p| p.write(Writer::default(), version).done());
                w.raw(account).opt(person.as_deref())
            });
        Writer::of_version(Format::RosterChange, version)
            .vec(&people.done())
            .done()
    }

    pub fn changed(&self, change: &[u8]) -> Result<Self> {
        let (mut r, version) = Reader::up_to(Format::RosterChange, WIDE, change, max::ROSTER)?;
        let people = r.list(2 * GROUP_PEOPLE, |r| {
            Ok((r.array::<16>()?, r.opt(|r| Person::read(r, version))?))
        })?;
        r.end()?;
        let new = people.iter().filter_map(|(_, person)| person.as_ref());
        let is_right = version_of(new) == version;
        if !is_right || !people.windows(2).all(|two| two[0].0 < two[1].0) {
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

    /// Who leads the group when none of its owners is left: whoever has been an admin longest, else
    /// whoever has been a member longest.
    pub fn heir(&self, gone: &BTreeSet<Id>) -> Option<Id> {
        let left = || {
            self.0
                .iter()
                .filter(|(account, _)| !gone.contains(*account))
        };
        if left().any(|(_, person)| person.role == Role::Owner) {
            return None;
        }
        left()
            .filter(|(_, person)| person.role != Role::Invited)
            .min_by_key(|(account, person)| (person.role as u8, person.since, **account))
            .map(|(account, _)| *account)
    }

    /// Whether somebody may be named as the one who follows. They may have said meanwhile that they leave
    /// too, and whoever named them, a phone of their own for one, had not read it: everybody before them in
    /// the line has to be gone.
    fn may_follow(&self, account: &Id, gone: &BTreeSet<Id>) -> bool {
        let others = gone.iter().filter(|one| *one != account);
        self.heir(gone) == Some(*account) || self.heir(&others.copied().collect()) == Some(*account)
    }

    /// What a person is shown of a group and says yes to: who is in it, as what, and since which change.
    pub fn people_hash(&self, crypto: &Crypto) -> Result<Hash> {
        let mut shown = self.clone();
        for person in shown.0.values_mut() {
            person.list = None;
        }
        crypto.hash(&shown.bytes())
    }

    /// Whether everybody in `after` has the number that a change from here gives: whoever is new or has
    /// another role the next one, and all others the one they had. It decides who follows an owner.
    pub fn numbers_follow(&self, after: &Self) -> bool {
        let next = self.next_since();
        let all = &mut after.0.iter();
        all.all(|(account, person)| person.since == self.since_or(next, account, person.role))
    }
    /// The number of somebody whom a change from here gives this role.
    pub fn since_with(&self, account: &Id, role: Role) -> u64 {
        self.since_or(self.next_since(), account, role)
    }
    fn since_or(&self, next: u64, account: &Id, role: Role) -> u64 {
        let same = self.0.get(account).filter(|old| old.role == role);
        same.map_or(next, |old| old.since)
    }

    /// Who leads: the owner who is not gone, else the one who follows.
    pub fn leader(&self, gone: &BTreeSet<Id>) -> Option<Id> {
        let owners = self.0.iter();
        let owners = owners.filter(|(one, p)| p.role == Role::Owner && !gone.contains(*one));
        let first = owners.min_by_key(|(one, person)| (person.since, **one));
        first.map(|(one, _)| *one).or_else(|| self.heir(gone))
    }

    /// Whoever is new in `after`, or in a role that is not due to them. A device does that on the word of its
    /// own person alone. The server's word is enough for the rest: somebody invited comes in, and the one who
    /// follows the owner leads.
    pub fn not_due(&self, after: &Self, gone: &BTreeSet<Id>) -> Vec<(Id, Role)> {
        let heir = self.heir(gone);
        let is_due = |account: &Id, role: Role| {
            let before = self.0.get(account).map(|old| old.role);
            let joins = before == Some(Role::Invited) && role == Role::Member;
            let follows = role == Role::Owner && heir == Some(*account);
            before == Some(role) || joins || follows
        };
        let all = after
            .0
            .iter()
            .map(|(account, person)| (*account, person.role));
        all.filter(|(account, role)| !is_due(account, *role))
            .collect()
    }

    /// The number a change gives to everybody whose role it changes.
    pub fn next_since(&self) -> u64 {
        let last = self.0.values().map(|p| p.since).max();
        last.map_or(1, |last| last.saturating_add(1))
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
            chat: r.id()?,
            period: r.u32()?,
            suite: r.u16()?,
            people: r.u16()?,
            roster: r.array()?,
            previous_place: r.opt(Reader::count)?,
        };
        r.end()?;
        if binding.contract > CONTRACT_VERSION {
            return Err(Error::TooNew);
        }
        if binding.suite != SUITE_NUMBER {
            return Err(Error::WrongSuite);
        }
        if binding.period == 0 || u64::from(binding.period) > TURN_MAX {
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
    /// The list of an identity the person had before, and whether two lists were shown under it.
    fn former(&self, _account: &Id, _identity: &Hash) -> Option<(&List, bool)> {
        None
    }
}

/// The devices of a person at the number the roster names. `ListOlder` when this device has to learn a
/// list first.
pub fn devices(
    lists: &impl Lists,
    account: &Id,
    person: &Person,
) -> Result<Vec<crate::lists::Listed>> {
    let Some((identity, number)) = person.list else {
        return Ok(Vec::new());
    };
    let list = lists.list(account).ok_or(Error::ListOlder)?;
    if list.identity == identity {
        return list.at(number).ok_or(Error::ListOlder);
    }
    // The group still goes by the identity before: what its devices wrote then can be checked.
    match lists.former(account, &identity) {
        None => Err(Error::ListOlder),
        Some((_, true)) => Err(Error::ListFraud),
        Some((list, false)) => list.at(number).ok_or(Error::ListOlder),
    }
}

pub fn is_listed(devices: &[crate::lists::Listed], leaf: &Leaf) -> bool {
    devices
        .iter()
        .any(|d| d.class != Class::Recovery && d.device == leaf.name.device && d.key == leaf.key)
}

/// Everybody in the group belongs there. Answers with the people of whom no list is known here yet: of
/// them nothing is shown before it is. Of whom one is known, it has to be the list the roster names:
/// `ListOlder` until it is learned, and for good when somebody has put another device under that name.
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
            Err(Error::ListOlder) if lists.list(account).is_none() => {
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
    /// People whose account is closed for good, by the server's word.
    pub closed: &'a [Id],
}

/// People who are on their way out, as this device knows it.
pub struct Gone<'a> {
    /// Who said so in the chat.
    pub leaving: &'a [Id],
    /// Whose account is closed for good, by the server's word.
    pub closed: &'a [Id],
    /// With a new period they may simply be missing: whose account the server has stopped.
    pub stopped: &'a [Id],
}

/// Whether `by` may make one set of people and roles into the other.
pub fn check_people(
    kind: Kind,
    before: &Roster,
    after: &Roster,
    by: &Id,
    gone: &Gone<'_>,
) -> Result<()> {
    let role_after = |account: &Id| after.0.get(account).map(|p| p.role);
    let mut role = before.0.get(by).ok_or(Error::ChangeRefused)?.role;
    let left: BTreeSet<Id> = gone.leaving.iter().copied().collect();
    // Once every owner has said that they leave, anybody may name the one who follows.
    let is_named = role_after(by) == Some(Role::Owner);
    if role != Role::Owner && is_named && !before.may_follow(by, &left) {
        // That the last owner's account is closed is the server's word, and nobody but the one who
        // follows acts on it. A device that has not heard of it asks the server first.
        let all = left.iter().chain(gone.closed.iter()).copied().collect();
        if before.heir(&all) != Some(*by) {
            return Err(Error::ListOlder);
        }
        role = Role::Owner;
    }
    let may_all = role == Role::Owner;
    let may_place = |person: &Person| may_all || (role == Role::Admin && !person.role.leads());
    let is_right = |account: &Id, person: &Person| match before.0.get(account) {
        None => kind == Kind::Group && may_place(person),
        Some(old) => {
            let joins = old.role == Role::Invited && person.role == Role::Member;
            let follows = person.role == Role::Owner && before.may_follow(account, &left);
            old.role == person.role || joins || follows || may_all
        }
    };
    let may_go = |account: &Id, old: &Person| {
        kind == Kind::Group
            && (may_place(old) || left.contains(account) || gone.stopped.contains(account))
    };
    let all_right = after.0.iter().all(|(account, p)| is_right(account, p))
        && before
            .0
            .iter()
            .all(|(account, p)| after.0.contains_key(account) || may_go(account, p));
    if all_right {
        Ok(())
    } else {
        Err(Error::ChangeRefused)
    }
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
        closed,
    } = change;
    let refused = Err(Error::ChangeRefused);
    after.check(*kind)?;
    check_people(
        *kind,
        before,
        after,
        &by.account,
        &Gone {
            leaving,
            closed,
            stopped: &[],
        },
    )?;
    if !before.numbers_follow(after) {
        return refused;
    }
    for (account, person) in &after.0 {
        let Some(old) = before.0.get(account) else {
            continue;
        };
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
        .filter(|(account, person)| before.0.get(*account).map(|old| old.list) != Some(person.list))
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
