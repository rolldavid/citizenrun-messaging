//! Groups: who may change what, what a device does before it writes, and what waits for somebody else.

use std::collections::{BTreeMap, BTreeSet};

use protected_core::binding::{Kind, Role, Roster};
use protected_core::chats::*;
use protected_core::core::{ContactState, Core, LearnInput, Record};
use protected_core::error::Error;
use protected_core::json::{Hex, Raw, Uid};
use protected_core::limits::GROUP_PEOPLE;
use protected_core::lists::Class;
use protected_core::recovery::PasskeySecret;
use protected_core::wire::id_of;
use serde::Deserialize;
use serde_json::json;
use zeroize::Zeroizing;

const CHAT: Uid = Uid(id_of([0xc3; 16]));
const ANN: usize = 0;
const BEN: usize = 1;
const CAT: usize = 2;
const DAN: usize = 3;

fn now() -> u64 {
    let real = || std::time::UNIX_EPOCH.elapsed().unwrap().as_secs();
    CLOCK.get().unwrap_or_else(real)
}
fn id(who: usize) -> Uid {
    Uid(id_of([who as u8 + 1; 16]))
}
fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}
/// A device with a list of its own.
fn phone(account: Uid) -> (Core, Raw) {
    let mut core = Core::open(account.0, Class::Ios, key(), Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    let entry = core.list_first(now()).unwrap().entry;
    core.list_accepted(&entry, now()).unwrap();
    (core, Raw(entry))
}
fn learn(core: &mut Core, account: Uid, entries: Vec<Raw>) {
    let input = LearnInput {
        account,
        entries,
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap();
}

struct World {
    /// What each of them made last and waits for.
    asked: BTreeMap<usize, Uid>,
    phones: Vec<Core>,
    /// The records of each, for a restart.
    kept: Vec<BTreeMap<String, Option<Raw>>>,
    entries: Vec<Raw>,
    /// A start has no bytes.
    queue: Vec<Option<(EnvelopeKind, Option<Uid>, Raw)>>,
}

impl World {
    /// Everybody knows everybody, and nobody is in a group yet.
    fn new(people: usize) -> Self {
        let (mut phones, entries): (Vec<_>, Vec<_>) = (0..people).map(|who| phone(id(who))).unzip();
        for (who, phone) in phones.iter_mut().enumerate() {
            for (other, entry) in entries.iter().enumerate() {
                if other != who {
                    learn(phone, id(other), vec![entry.clone()]);
                }
            }
        }
        Self {
            kept: vec![BTreeMap::new(); people],
            phones,
            entries,
            queue: Vec::new(),
            asked: BTreeMap::new(),
        }
    }
    /// The first is the owner, and the group stands with the roles given.
    fn group(roles: &[Role]) -> Self {
        let mut world = Self::new(roles.len());
        let invitation = world.start(roles);
        for who in 1..roles.len() {
            world.join(who, &invitation, 1).unwrap();
        }
        world
    }
    fn package(&mut self, who: usize) -> DevicePackage {
        let (package, _, _) = self.phones[who]
            .packages(1, false, now())
            .unwrap()
            .remove(0);
        let DeviceRef { account, device } = self.device(who);
        DevicePackage {
            account,
            device,
            package: Raw(package),
        }
    }
    fn device(&self, who: usize) -> DeviceRef {
        self.phones[who].name().into()
    }
    fn start(&mut self, roles: &[Role]) -> Invitation {
        let invitation = self.begin(ANN, roles, 1, 0);
        self.queue.push(None);
        invitation
    }
    /// A period begun by anybody, as if the server took it.
    fn begin(&mut self, by: usize, roles: &[Role], period: u32, after: u64) -> Invitation {
        let people = roles.iter().enumerate();
        let people = people.map(|(who, role)| role_of(who, *role)).collect();
        self.begin_as(by, people, period, after)
    }
    /// The same with a changed program, that gives roles as it likes. Ours goes by its own roster, unless it
    /// has none: so this one forgets it, and names good numbers for the roles.
    fn claim(&mut self, by: usize, roles: &[Role], period: u32, after: u64) -> Invitation {
        let known = self.status(by).binding.roster;
        let next = known.iter().map(|one| one.since).max().unwrap() + 1;
        let people = roles.iter().enumerate().map(|(who, role)| {
            let same = known
                .iter()
                .find(|one| (one.account, one.role) == (id(who), *role));
            RoleOf {
                since: Some(same.map_or(next, |one| one.since)),
                ..role_of(who, *role)
            }
        });
        let people = people.collect();
        self.phones[by].chat_forget(&CHAT.0).unwrap();
        self.begin_as(by, people, period, after)
    }
    /// A start the server has not answered yet.
    fn begin_only(&mut self, by: usize, roles: &[Role], period: u32, after: u64) -> Invitation {
        let others = (0..roles.len()).filter(|who| *who != by);
        let packages = others.map(|who| self.package(who)).collect();
        let people = roles.iter().enumerate();
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: people.map(|(who, role)| role_of(who, *role)).collect(),
            packages,
            previous_place: Some(after),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let (prepared, _) = self.phones[by].chat_start(input).unwrap();
        self.asked.insert(by, prepared.attempt);
        prepared.invitation.unwrap()
    }
    /// The server's answer to what this device made last.
    fn started(&mut self, who: usize) {
        let phone = &mut self.phones[who];
        phone
            .chat_started(&CHAT.0, self.asked[&who], now())
            .unwrap();
    }
    fn dropped(&mut self, who: usize) {
        let phone = &mut self.phones[who];
        phone.chat_dropped(&CHAT.0, self.asked[&who]).unwrap();
    }
    /// How many records of the chat this device has stored.
    fn kept_of(&mut self, who: usize) -> usize {
        for write in self.phones[who].take_writes() {
            self.kept[who].insert(write.key, write.value);
        }
        let kept = self.kept[who].iter();
        kept.filter(|(key, value)| key.starts_with("chat/") && value.is_some())
            .count()
    }
    fn begin_as(&mut self, by: usize, roster: Vec<RoleOf>, period: u32, after: u64) -> Invitation {
        let others = (0..roster.len()).filter(|who| *who != by);
        let packages = others.map(|who| self.package(who)).collect();
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster,
            packages,
            previous_place: (period > 1).then_some(after),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let (prepared, _) = self.phones[by].chat_start(input).unwrap();
        self.asked.insert(by, prepared.attempt);
        self.started(by);
        prepared.invitation.unwrap()
    }
    fn join(&mut self, who: usize, invitation: &Invitation, place: u64) -> Result<(), Error> {
        self.join_period(who, invitation, place, 1)
    }
    fn join_period(
        &mut self,
        who: usize,
        invitation: &Invitation,
        place: u64,
        period: u32,
    ) -> Result<(), Error> {
        self.join_as(Kind::Group, who, invitation, place, period)?;
        self.says_yes(who).map(|_| ())
    }
    /// The person says yes to what is open now.
    fn says_yes(&mut self, who: usize) -> Result<ChatBrief, Error> {
        let shown = self.status(who).brief.request;
        self.phones[who].chat_accept(&CHAT.0, shown, now())
    }
    /// Somebody is put into a group, and nobody has said yes yet.
    fn put_in(&mut self, who: usize, invitation: &Invitation, place: u64, period: u32) {
        self.join_as(Kind::Group, who, invitation, place, period)
            .unwrap();
    }
    /// The application starts anew from what was stored.
    fn restart(&mut self, who: usize) {
        for write in self.phones[who].take_writes() {
            self.kept[who].insert(write.key, write.value);
        }
        let kept = self.kept[who].clone().into_iter();
        let (chat, own): (Vec<_>, Vec<_>) = kept
            .filter_map(|(key, value)| value.map(|value| Record { key, value }))
            .partition(|record| record.key.starts_with("chat/"));
        let mut core = Core::open(id(who).0, Class::Ios, key(), own, None).unwrap();
        core.begin(now()).unwrap();
        core.chat_load(CHAT.0, chat, now()).unwrap();
        self.phones[who] = core;
    }
    /// Nothing goes out of this device: no text, no change, no period and no word that it leaves.
    fn is_asked(&mut self, who: usize) {
        assert_eq!(self.status(who).brief.state, ChatState::Request);
        assert_eq!(self.write(who, "not yet"), Err(Error::Held));
        assert_eq!(self.say(who, json!({ "t": "leave" })), Err(Error::Held));
        assert_eq!(self.change(who, nothing()).err(), Some(Error::Held));
        assert_eq!(self.own_start(who, 2, true).err(), Some(Error::Held));
    }
    fn own_start(&mut self, who: usize, period: u32, yes: bool) -> Result<PreparedStart, Error> {
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: vec![role_of(who, Role::Owner)],
            packages: vec![],
            previous_place: (period > 1).then_some(9),
            is_accepted: yes,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        self.phones[who]
            .chat_start(input)
            .map(|(prepared, _)| prepared)
    }
    fn join_as(
        &mut self,
        kind: Kind,
        who: usize,
        invitation: &Invitation,
        place: u64,
        period: u32,
    ) -> Result<(), Error> {
        let device = self.device(who).device;
        let ours = invitation.devices.iter().find(|one| one.device == device);
        let input = JoinInput {
            welcome: invitation.welcome.clone(),
            secrets: ours.unwrap().secrets.clone(),
            tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
            roster: invitation.roster.clone(),
            place,
            expected: Expected {
                chat: CHAT,
                kind,
                period,
                people: None,
            },
            now: now(),
        };
        self.phones[who].chat_join(input).map(|_| ())
    }
    fn say(&mut self, who: usize, content: serde_json::Value) -> Result<(), Error> {
        let message = Uid(id_of([self.queue.len() as u8 + 100; 16]));
        let sealed = self.phones[who].chat_seal(SealInput {
            chat: CHAT,
            message,
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: content.to_string(),
            files: Vec::new(),
        })?;
        let text = (EnvelopeKind::Text, Some(message), sealed.envelope);
        self.queue.push(Some(text));
        Ok(())
    }
    fn write(&mut self, who: usize, body: &str) -> Result<(), Error> {
        self.say(who, json!({ "t": "text", "body": body, "files": [] }))
    }
    fn change(&mut self, who: usize, mut input: ChangeInput) -> Result<PreparedChange, Error> {
        // Whoever comes was invited by this very person.
        input.invites = everybody();
        input.roles_given = every_role();
        let prepared = self.phones[who].chat_change(input)?;
        let change = (EnvelopeKind::Change, None, prepared.change.clone());
        self.queue.push(Some(change));
        Ok(prepared)
    }
    /// The change this device has to make before it writes.
    fn needed(&mut self, who: usize) -> Result<PreparedChange, Error> {
        let needed = self.status(who).needed.unwrap();
        assert!(needed.add.is_empty());
        self.change(
            who,
            ChangeInput {
                remove: needed.remove,
                roster: needed.roster,
                ..nothing()
            },
        )
    }
    fn status(&self, who: usize) -> ChatStatus {
        self.phones[who].chat_status(&CHAT.0, None, now()).unwrap()
    }
    fn next(&mut self, who: usize) -> Result<Item, Error> {
        self.next_of(who, 1)
    }
    fn envelope(&self, place: u64, period: u32) -> Envelope {
        let (kind, message, bytes) = self.queue[place as usize - 1].clone().unwrap();
        Envelope {
            chat: CHAT,
            period,
            place,
            kind,
            message,
            bytes,
        }
    }
    fn next_of(&mut self, who: usize, period: u32) -> Result<Item, Error> {
        let envelope = self.envelope(self.status(who).brief.place + 1, period);
        let opened = self.phones[who].chat_open(envelope, now());
        opened.map(|(item, _)| item)
    }
    /// Reads all there is and gives the last of it.
    fn read(&mut self, who: usize) -> Item {
        let mut last = None;
        while self.status(who).brief.place < self.queue.len() as u64 {
            last = Some(self.next(who).unwrap());
        }
        last.unwrap()
    }
    fn stop(&mut self, who: usize, account: usize, is_closed: bool) {
        let account = id(account);
        let stopped = vec![Stopped { account, is_closed }];
        let phone = &mut self.phones[who];
        phone
            .chat_absent(&CHAT.0, vec![], Some(stopped), now())
            .unwrap();
    }
    fn role(&self, who: usize, of: usize) -> Option<Role> {
        let roster = self.status(who).binding.roster;
        let person = roster.into_iter().find(|p| p.account == id(of));
        person.map(|p| p.role)
    }
}
/// All of these people were named by whoever acts.
fn everybody() -> Vec<Uid> {
    (0..72).map(id).collect()
}
/// These people give every role themselves.
fn every_role() -> Vec<RoleGiven> {
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Invited];
    let of = |account| roles.map(|role| RoleGiven { account, role });
    everybody().into_iter().flat_map(of).collect()
}
fn role_of(who: usize, role: Role) -> RoleOf {
    RoleOf {
        account: id(who),
        role,
        since: None,
    }
}
fn nothing() -> ChangeInput {
    ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: vec![],
        roster: vec![],
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    }
}
fn body(item: &Item) -> String {
    let Item::Text { content, .. } = item else {
        panic!("{item:?}")
    };
    let content: serde_json::Value = serde_json::from_str(content).unwrap();
    content["body"].as_str().unwrap().to_owned()
}
const GROUP: [Role; 4] = [Role::Owner, Role::Member, Role::Member, Role::Member];

#[test]
fn everybody_reads_everybody_and_a_stranger_only_once_their_list_is_here() {
    let mut world = World::new(4);
    // Dan has never heard of Cat.
    let (mut dan, entry) = phone(id(DAN));
    for who in [ANN, BEN] {
        learn(&mut dan, id(who), vec![world.entries[who].clone()]);
    }
    world.phones[DAN] = dan;
    world.entries[DAN] = entry.clone();
    for who in [ANN, BEN, CAT] {
        learn_new(&mut world.phones[who], id(DAN), &entry);
    }
    let invitation = world.start(&GROUP);
    for who in [BEN, CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    assert_eq!(world.status(DAN).unchecked, vec![id(CAT)]);
    assert!(world.status(BEN).unchecked.is_empty());
    world.write(BEN, "from Ben").unwrap();
    world.write(CAT, "from Cat").unwrap();
    assert_eq!(body(&world.read(ANN)), "from Cat");
    assert_eq!(body(&world.next(DAN).unwrap()), "from Ben");
    // Nothing has moved, and the same place opens afterwards.
    assert_eq!(world.next(DAN).unwrap_err(), Error::ListOlder);
    let cats = world.entries[CAT].clone();
    learn(&mut world.phones[DAN], id(CAT), vec![cats]);
    assert_eq!(body(&world.next(DAN).unwrap()), "from Cat");
}
/// Dan came in when he had never heard of Cat, and asks for her list only after she has lost her phone. The
/// Cat he knows is not the one in the group: hers is the newer list, since it was asked for afterwards.
#[test]
fn whoever_learns_of_a_stranger_who_has_another_identity_by_now_changes_the_group() {
    let mut world = World::new(4);
    let (mut dan, entry) = phone(id(DAN));
    for who in [ANN, BEN] {
        learn(&mut dan, id(who), vec![world.entries[who].clone()]);
    }
    world.phones[DAN] = dan;
    world.entries[DAN] = entry.clone();
    for who in [ANN, BEN, CAT] {
        learn_new(&mut world.phones[who], id(DAN), &entry);
    }
    let invitation = world.start(&GROUP);
    for who in [BEN, CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    let (cat, entry) = phone(id(CAT));
    world.phones[CAT] = cat;
    world.entries[CAT] = entry.clone();
    // A role is given to a person and not to a device: he needs no list to follow that.
    assert_eq!(world.status(DAN).unchecked, vec![id(CAT)]);
    let admin = RoleChange {
        account: id(CAT),
        role: Some(Role::Admin),
    };
    let input = ChangeInput {
        roster: vec![admin],
        ..nothing()
    };
    world.change(ANN, input).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
        assert_eq!(world.role(who, CAT), Some(Role::Admin));
    }
    for who in [ANN, BEN, DAN] {
        learn_new(&mut world.phones[who], id(CAT), &entry);
    }
    // He takes the old phone out and the new one in, like those who knew her before, and they follow.
    assert!(world.status(DAN).unchecked.is_empty());
    let needed = world.status(DAN).needed.unwrap();
    assert_eq!(world.status(BEN).needed.as_ref(), Some(&needed));
    assert_eq!((needed.add.len(), needed.remove.len()), (1, 1));
    let package = world.package(CAT);
    let input = ChangeInput {
        add: vec![package],
        remove: needed.remove,
        ..nothing()
    };
    let prepared = world.change(DAN, input).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
        learn_new(&mut world.phones[CAT], id(who), &world.entries[who].clone());
    }
    let place = world.queue.len() as u64;
    world
        .join(CAT, &prepared.invitation.unwrap(), place)
        .unwrap();
    world.write(CAT, "back again").unwrap();
    assert_eq!(body(&world.read(DAN)), "back again");
}

/// A person who was known under other keys, as after the loss of all devices.
fn learn_new(core: &mut Core, account: Uid, entry: &Raw) {
    learn(core, account, vec![entry.clone()]);
}

#[test]
fn a_device_the_inviter_was_deceived_about_is_never_shown() {
    // The server gave Ann a list of its own in Cat's name; Ben knows the true one.
    let mut world = World::new(4);
    let (false_cat, entry) = phone(id(CAT));
    let true_cat = std::mem::replace(&mut world.phones[CAT], false_cat);
    learn_new(&mut world.phones[ANN], id(CAT), &entry);
    for who in [ANN, BEN, DAN] {
        let theirs = world.entries[who].clone();
        learn(&mut world.phones[CAT], id(who), vec![theirs]);
    }
    let invitation = world.start(&GROUP);
    world.join(CAT, &invitation, 1).unwrap();
    world.write(CAT, "I am Cat").unwrap();
    assert_eq!(body(&world.read(ANN)), "I am Cat");
    // He asks for her list, there is no other one, and he stays out.
    assert_eq!(world.join(BEN, &invitation, 1), Err(Error::ListOlder));
    drop(true_cat);
}

#[test]
fn somebody_who_comes_later_reads_from_then_on_and_nothing_before() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP[..3]);
    for who in [BEN, CAT] {
        world.join(who, &invitation, 1).unwrap();
    }
    world.write(BEN, "only the three of us").unwrap();
    for who in [ANN, BEN, CAT] {
        world.read(who);
    }
    let (_, message, old) = world.queue[1].clone().unwrap();
    let input = ChangeInput {
        add: vec![world.package(DAN)],
        roster: vec![RoleChange {
            account: id(DAN),
            role: Some(Role::Member),
        }],
        ..nothing()
    };
    let prepared = world.change(ANN, input).unwrap();
    for who in [ANN, BEN, CAT] {
        assert!(matches!(world.read(who), Item::Change { .. }));
        assert_eq!(world.role(who, DAN), Some(Role::Member));
    }
    let place = world.queue.len() as u64;
    world
        .join(DAN, &prepared.invitation.unwrap(), place)
        .unwrap();
    // A server that gives the old text a new place gains nothing by it.
    world.queue.push(Some((EnvelopeKind::Text, message, old)));
    let item = world.next(DAN).unwrap();
    assert!(matches!(item, Item::Unreadable { .. }), "{item:?}");
    for who in [ANN, BEN, CAT] {
        world.next(who).unwrap();
    }
    world.write(CAT, "welcome, Dan").unwrap();
    world.write(DAN, "hello everybody").unwrap();
    assert_eq!(body(&world.next(DAN).unwrap()), "welcome, Dan");
    for who in [ANN, BEN] {
        assert_eq!(body(&world.read(who)), "hello everybody");
    }
}

#[test]
fn somebody_who_leaves_is_taken_out_by_whoever_writes_next() {
    let mut world = World::group(&GROUP);
    world.say(CAT, json!({ "t": "leave" })).unwrap();
    world.read(BEN);
    // It is due, and holds up no text: else a word that nobody carries out would silence the group.
    let status = world.status(BEN);
    assert_eq!(status.brief.state, ChatState::Active);
    assert!(status.brief.is_change_needed);
    world.write(BEN, "Cat is going").unwrap();
    let prepared = world.needed(BEN).unwrap();
    assert_eq!(prepared.removed, vec![world.device(CAT)]);
    assert!(matches!(world.next(BEN).unwrap(), Item::Text { .. }));
    assert!(matches!(world.read(BEN), Item::Change { is_own: true, .. }));
    world.write(BEN, "without Cat").unwrap();
    assert_eq!(body(&world.read(ANN)), "without Cat");
    assert_eq!(world.role(ANN, CAT), None);
    // Cat's device has no key left.
    assert!(!matches!(world.next(CAT).unwrap(), Item::Out { .. }));
    assert_eq!(body(&world.next(CAT).unwrap()), "Cat is going");
    assert!(matches!(world.next(CAT).unwrap(), Item::Out { .. }));
    // What a server still hands it after that is passed, and leaves it out: it is not lost.
    let item = world.next(CAT).unwrap();
    assert!(
        matches!(
            item,
            Item::Unreadable {
                error: "not_a_member",
                ..
            }
        ),
        "{item:?}"
    );
    assert_eq!(world.status(CAT).brief.state, ChatState::Out);
    assert_eq!(world.status(CAT).brief.state, ChatState::Out);
}

#[test]
fn a_stopped_account_waits_for_an_owner_and_texts_go_on() {
    let mut world = World::group(&GROUP);
    for who in [ANN, BEN] {
        world.stop(who, CAT, false);
    }
    let bens = world.status(BEN);
    assert_eq!(bens.brief.state, ChatState::Active);
    assert_eq!((bens.needed, bens.waits_for_lead), (None, vec![id(CAT)]));
    world.write(BEN, "on we go").unwrap();
    assert_eq!(body(&world.read(ANN)), "on we go");
    // A member may not take somebody out, whatever a caller asks for.
    let cats = world.device(CAT);
    let out = ChangeInput {
        remove: vec![cats],
        roster: vec![RoleChange {
            account: id(CAT),
            role: None,
        }],
        ..nothing()
    };
    assert!(world.change(BEN, out).is_err());
    let anns = world.status(ANN);
    assert_eq!(anns.brief.state, ChatState::ChangeNeeded);
    assert!(anns.waits_for_lead.is_empty());
    world.needed(ANN).unwrap();
    world.read(ANN);
    world.read(BEN);
    assert!(world.status(BEN).waits_for_lead.is_empty());
    assert_eq!(world.role(BEN, CAT), None);
}

/// Cat has another phone, and before anybody has changed the group her account is stopped. Her old one waits
/// for Ann, and nobody else waits with it.
#[test]
fn a_stopped_account_whose_list_has_moved_holds_nobody_up() {
    let mut world = World::group(&GROUP);
    let (cat, entry) = phone(id(CAT));
    world.phones[CAT] = cat;
    for who in [ANN, BEN, DAN] {
        learn_new(&mut world.phones[who], id(CAT), &entry);
        world.stop(who, CAT, false);
    }
    let bens = world.status(BEN);
    assert_eq!((bens.needed, bens.waits_for_lead), (None, vec![id(CAT)]));
    world.change(BEN, nothing()).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
    }
    world.write(BEN, "on we go").unwrap();
    assert_eq!(body(&world.read(DAN)), "on we go");
    world.needed(ANN).unwrap();
    for who in [ANN, BEN, DAN] {
        world.read(who);
        assert_eq!(world.role(who, CAT), None);
    }
}

#[test]
fn a_group_whose_owner_is_gone_passes_to_the_one_longest_in_the_role() {
    let mut world = World::group(&GROUP);
    // Dan becomes an admin first, then Ben, whose id is smaller.
    for who in [DAN, BEN] {
        let roster = vec![RoleChange {
            account: id(who),
            role: Some(Role::Admin),
        }];
        world
            .change(
                ANN,
                ChangeInput {
                    roster,
                    ..nothing()
                },
            )
            .unwrap();
        for reader in [ANN, BEN, CAT, DAN] {
            world.read(reader);
        }
    }
    // A suspended owner stays the owner, and nobody waits for anything.
    for who in [BEN, CAT, DAN] {
        world.stop(who, ANN, false);
        let status = world.status(who);
        assert_eq!(status.brief.state, ChatState::Active);
        assert!(status.waits_for_lead.is_empty());
    }
    for who in [BEN, DAN] {
        world.stop(who, ANN, true);
    }
    assert_eq!(world.status(BEN).waits_for_lead, vec![id(ANN)]);
    assert_eq!(world.status(BEN).needed, None);
    world.needed(DAN).unwrap();
    world.read(DAN);
    world.read(BEN);
    assert_eq!(world.role(BEN, DAN), Some(Role::Owner));
    assert_eq!(world.role(BEN, ANN), None);
    // Cat has not heard that the account is closed, asks, and goes on at the same place.
    assert_eq!(world.next(CAT).unwrap_err(), Error::ListOlder);
    world.stop(CAT, ANN, true);
    world.read(CAT);
    world.write(CAT, "to Dan's group").unwrap();
    assert_eq!(body(&world.read(DAN)), "to Dan's group");
}

#[test]
fn an_owner_who_leaves_is_followed_whoever_makes_the_change() {
    let roles = [Role::Owner, Role::Member, Role::Admin, Role::Member];
    let mut world = World::group(&roles);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in [BEN, CAT, DAN] {
        world.read(who);
    }
    world.needed(BEN).unwrap();
    for who in [BEN, CAT, DAN] {
        world.read(who);
        assert_eq!(world.role(who, CAT), Some(Role::Owner));
        assert_eq!(world.role(who, ANN), None);
    }
}

/// Dan's change was made before he could read that Cat leaves too. The server takes both, and nobody may
/// lose the group over it: whoever is next follows with the next change.
#[test]
fn whoever_follows_an_owner_may_have_said_meanwhile_that_they_leave_too() {
    let roles = [Role::Owner, Role::Member, Role::Admin, Role::Member];
    let mut world = World::group(&roles);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in [BEN, CAT, DAN] {
        world.read(who);
    }
    world.needed(DAN).unwrap();
    let change = world.queue.pop().unwrap();
    world.say(CAT, json!({ "t": "leave" })).unwrap();
    world.queue.push(change);
    for who in [BEN, CAT, DAN] {
        world.read(who);
        assert_eq!(world.status(who).brief.state, ChatState::Active);
        assert_eq!(world.role(who, CAT), Some(Role::Owner));
    }
    world.needed(BEN).unwrap();
    for who in [BEN, DAN] {
        world.read(who);
        assert_eq!(world.role(who, BEN), Some(Role::Owner));
        assert_eq!(world.role(who, CAT), None);
    }
    world.write(BEN, "two of us").unwrap();
    assert_eq!(body(&world.read(DAN)), "two of us");
}

/// One after the other they leave, each before the change is in that names them or the one before. Whoever
/// stays has the group in the end and may do with it what an owner may.
#[test]
fn whoever_stays_last_has_the_group() {
    let mut world = World::group(&GROUP);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in [BEN, CAT, DAN] {
        world.read(who);
    }
    world.needed(DAN).unwrap();
    let change = world.queue.pop().unwrap();
    for who in [BEN, CAT] {
        world.say(who, json!({ "t": "leave" })).unwrap();
    }
    world.queue.push(change);
    for who in [BEN, CAT, DAN] {
        world.read(who);
        assert_eq!(world.role(who, BEN), Some(Role::Owner));
    }
    // Ben has it by the keys, and as long as the room names him nobody takes it from him.
    let room: BTreeSet<Uid> = [BEN, CAT, DAN].map(id).into();
    let status = |room| world.phones[DAN].chat_status(&CHAT.0, room, now());
    assert_eq!(status(Some(&room)).unwrap().needed, None);
    let last = world.needed(DAN).unwrap();
    assert_eq!(last.removed.len(), 2);
    world.read(DAN);
    assert_eq!(world.role(DAN, DAN), Some(Role::Owner));
    assert_eq!(world.status(DAN).devices.len(), 1);
    // He takes Cat in again, as an admin.
    let input = ChangeInput {
        add: vec![world.package(CAT)],
        roster: vec![RoleChange {
            account: id(CAT),
            role: Some(Role::Admin),
        }],
        ..nothing()
    };
    world.change(DAN, input).unwrap();
    world.read(DAN);
    assert_eq!(world.role(DAN, CAT), Some(Role::Admin));
}

/// Ben leads only once his change is in. Until then somebody whose account is stopped waits, and the change
/// that makes him the owner must not be held up by them.
#[test]
fn whoever_follows_an_owner_who_leaves_takes_a_stopped_account_out_afterwards() {
    let roles = [Role::Owner, Role::Member, Role::Member, Role::Member];
    let mut world = World::group(&roles);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    world.read(BEN);
    world.stop(BEN, DAN, false);
    let first = world.needed(BEN).unwrap();
    assert_eq!(first.removed, vec![world.device(ANN)]);
    world.read(BEN);
    assert_eq!(world.role(BEN, BEN), Some(Role::Owner));
    let second = world.needed(BEN).unwrap();
    assert_eq!(second.removed, vec![world.device(DAN)]);
    world.read(BEN);
    world.write(BEN, "two of us").unwrap();
    assert_eq!(body(&world.read(CAT)), "two of us");
    assert_eq!(world.role(CAT, DAN), None);
}

#[test]
fn an_admin_leads_nobody_who_leads() {
    let roles = [Role::Owner, Role::Admin, Role::Admin, Role::Member];
    let mut world = World::group(&roles);
    let mut give = |who: usize, role| {
        let account = id(who);
        let roster = vec![RoleChange { account, role }];
        let remove = match role {
            None => vec![world.device(who)],
            Some(_) => vec![],
        };
        let input = ChangeInput {
            roster,
            remove,
            ..nothing()
        };
        world.phones[BEN].chat_change(input).map(|_| ())
    };
    assert!(give(CAT, None).is_err());
    assert!(give(ANN, None).is_err());
    assert!(give(DAN, Some(Role::Admin)).is_err());
    assert!(give(BEN, Some(Role::Owner)).is_err());
    assert!(give(DAN, None).is_ok());
}

#[test]
fn a_new_period_gives_nobody_a_role_even_if_the_server_lets_it_through() {
    let mut world = World::group(&GROUP);
    world.write(ANN, "before").unwrap();
    for who in [ANN, BEN, CAT, DAN] {
        world.read(who);
    }
    // Dan's device lost a change on the way, so it cannot know how the roles were in the end.
    world.phones[DAN]
        .chat_skip(&CHAT.0, 3, true, now())
        .unwrap();

    // Ben begins a new period with himself as the owner, and the server takes it.
    let taken = [Role::Member, Role::Owner, Role::Member, Role::Member];
    let invitation = world.claim(BEN, &taken, 2, 2);
    let refused = world.join_period(CAT, &invitation, 3, 2);
    assert_eq!(refused, Err(Error::ListOlder));
    // Ben gives the role to Cat, who did not ask for it.
    let given = [Role::Owner, Role::Member, Role::Owner, Role::Member];
    let mut other = World::group(&GROUP);
    other.write(ANN, "before").unwrap();
    other.read(CAT);
    let gift = other.claim(BEN, &given, 2, 2);
    assert_eq!(
        other.join_period(CAT, &gift, 3, 2),
        Err(Error::RosterDiffers)
    );
    // Out of the group by way of a new period: neither may a member do that.
    let short = other.claim(BEN, &[Role::Owner, Role::Member, Role::Member], 3, 2);
    assert_eq!(
        other.join_period(CAT, &short, 3, 3),
        Err(Error::RosterDiffers)
    );

    // The place is passed like that of a wrong change, and the former roster still counts.
    let brief = world.phones[CAT].chat_skip(&CHAT.0, 3, true, now());
    assert_eq!(brief.unwrap().state, ChatState::Broken);
    assert!(world.join_period(CAT, &invitation, 3, 2).is_err());
    // One with the true roles is taken. Ann has refused the wrong one as well, and passed its place.
    assert!(world.join_period(ANN, &invitation, 3, 2).is_err());
    world.phones[ANN]
        .chat_skip(&CHAT.0, 3, true, now())
        .unwrap();
    let right = world.begin(ANN, &GROUP, 3, 3);
    world.join_period(CAT, &right, 4, 3).unwrap();
    world.join_period(DAN, &right, 4, 3).unwrap();
    assert_eq!(world.role(CAT, ANN), Some(Role::Owner));
    assert_eq!(world.role(CAT, BEN), Some(Role::Member));
}

/// The roster Cat knows does not lead to that of the new period, as when she missed the changes between.
/// Nobody can prove those to her, so her person decides. What she writes then is heard, and the numbers of
/// her texts go on.
#[test]
fn a_person_takes_a_group_as_it_is_and_no_device_does_it_alone() {
    let mut world = World::group(&GROUP);
    world.write(CAT, "before").unwrap();
    for who in [ANN, BEN, CAT, DAN] {
        world.read(who);
    }
    let given = [Role::Owner, Role::Member, Role::Owner, Role::Member];
    let refused = Err(Error::RosterDiffers);
    // While she can follow, there is nothing to decide.
    let early = world.phones[CAT].chat_ask_again(&CHAT.0, Some(Hex([7; 48])), now());
    assert_eq!(early.err(), Some(Error::Held));
    let first = world.claim(BEN, &given, 2, 2);
    assert_eq!(world.join_period(CAT, &first, 3, 2), refused);
    world.phones[CAT]
        .chat_skip(&CHAT.0, 3, true, now())
        .unwrap();
    world.phones[CAT]
        .chat_ask_again(&CHAT.0, None, now())
        .unwrap();
    let second = world.claim(BEN, &given, 3, 3);
    assert_eq!(world.join_period(CAT, &second, 4, 3), refused);
    let shown = world.status(CAT).offered.unwrap().hash;
    world.phones[CAT]
        .chat_skip(&CHAT.0, 4, true, now())
        .unwrap();
    world.phones[CAT]
        .chat_ask_again(&CHAT.0, Some(shown), now())
        .unwrap();
    let third = world.claim(BEN, &given, 4, 4);
    world.join_period(CAT, &third, 5, 4).unwrap();
    assert_eq!(world.role(CAT, CAT), Some(Role::Owner));

    world.write(CAT, "here again").unwrap();
    let (kind, message, bytes) = world.queue.last().cloned().unwrap().unwrap();
    let text = Envelope {
        chat: CHAT,
        period: 4,
        place: 6,
        kind,
        message,
        bytes,
    };
    world.phones[BEN]
        .chat_skip(&CHAT.0, 5, false, now())
        .unwrap();
    let (item, _) = world.phones[BEN].chat_open(text, now()).unwrap();
    assert_eq!(body(&item), "here again");
    // It was for that once: with the next period she goes by what she knows.
    let owners = [Role::Owner; 4];
    let more = world.claim(BEN, &owners, 5, 6);
    assert!(world.join_period(CAT, &more, 7, 5).is_err());
}

/// A change is large while whole branches of the tree have no keys. Those who renew at once have to stand
/// in all of them: 32 beside each other fill one branch, and every change after them stays as it was.
#[test]
fn those_who_renew_on_entering_make_the_changes_after_them_small() {
    const PEOPLE: usize = 72;
    let mut roles = vec![Role::Member; PEOPLE];
    roles[ANN] = Role::Owner;
    let mut world = World {
        kept: vec![],
        asked: BTreeMap::new(),
        phones: Vec::new(),
        entries: Vec::new(),
        queue: Vec::new(),
    };
    for who in 0..PEOPLE {
        let (phone, entry) = phone(id(who));
        world.phones.push(phone);
        world.entries.push(entry);
    }
    for who in 1..PEOPLE {
        let entry = world.entries[who].clone();
        learn_new(&mut world.phones[ANN], id(who), &entry);
        let entry = world.entries[ANN].clone();
        learn_new(&mut world.phones[who], id(ANN), &entry);
    }
    let invitation = world.start(&roles);
    let mut soon = Vec::new();
    for who in 1..PEOPLE {
        world.join(who, &invitation, 1).unwrap();
        if world.status(who).brief.renew_at <= now() {
            soon.push(who);
        }
    }
    assert!((20..=32).contains(&soon.len()), "{} renew", soon.len());
    let mut first = 0;
    for (at, who) in soon.iter().enumerate() {
        let change = world.change(*who, nothing()).unwrap().change;
        first = first.max(change.0.len());
        // Whoever has renewed is not needed any more.
        for reader in soon[at..].iter().chain([&ANN]) {
            world.read(*reader);
        }
    }
    let after = world.change(ANN, nothing()).unwrap().change.0.len();
    assert!(after * 3 < first, "{after} bytes after {first}");
}

/// The time of a package is for whoever uses it. Whoever reads the change later, or by another clock, goes
/// by the change.
#[test]
fn a_change_is_read_after_the_package_in_it_has_ended() {
    let mut world = World::new(3);
    let invitation = world.start(&GROUP[..2]);
    world.join(BEN, &invitation, 1).unwrap();
    let until = now() + 6;
    let made = until - 84 * 86_400;
    let (package, _, _) = world.phones[CAT]
        .packages(1, false, made)
        .unwrap()
        .remove(0);
    let cat = world.device(CAT);
    let add = DevicePackage {
        account: cat.account,
        device: cat.device,
        package: Raw(package),
    };
    let role = Some(Role::Member);
    let input = ChangeInput {
        add: vec![add],
        roster: vec![RoleChange {
            account: id(CAT),
            role,
        }],
        ..nothing()
    };
    let change = world.change(ANN, input).unwrap();
    while now() <= until {
        std::thread::sleep(std::time::Duration::from_millis(200));
    }
    for who in [ANN, BEN] {
        let item = world.read(who);
        assert!(matches!(item, Item::Change { .. }), "{item:?}");
        assert_eq!(world.status(who).brief.state, ChatState::Active);
    }
    world.join(CAT, &change.invitation.unwrap(), 2).unwrap();
    world.write(BEN, "to all three").unwrap();
    for who in [ANN, CAT] {
        assert_eq!(body(&world.read(who)), "to all three");
    }
}

// ------------------------------------------------------------------ what one member alone cannot do

const ALL: [usize; 4] = [ANN, BEN, CAT, DAN];

impl World {
    /// Something that is no change, at the next place: whoever reads it cannot follow any more.
    fn rubbish(&mut self) {
        let bytes = Raw(vec![7; 500]);
        self.queue.push(Some((EnvelopeKind::Change, None, bytes)));
    }
    /// A group made by another program: under any name, with any roles, and as far on as one likes.
    fn made_up(&mut self, by: usize, epoch: u64, people: &[(usize, Role)]) -> Invitation {
        let core = &mut self.phones[by];
        core.chat_forget(&CHAT.0).unwrap();
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 1,
            roster: vec![role_of(by, Role::Owner)],
            packages: vec![],
            previous_place: None,
            is_accepted: false,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let (begun, _) = core.chat_start(input).unwrap();
        core.chat_started(&CHAT.0, begun.attempt, now()).unwrap();
        for epoch in 0..epoch {
            let envelope = Envelope {
                chat: CHAT,
                period: 1,
                place: epoch + 2,
                kind: EnvelopeKind::Change,
                message: None,
                bytes: core.chat_change(nothing()).unwrap().change,
            };
            core.chat_open(envelope, now()).unwrap();
        }
        let add = people.iter().map(|(who, _)| self.package(*who)).collect();
        let roster = people.iter().map(|(who, role)| RoleChange {
            account: id(*who),
            role: Some(*role),
        });
        let input = ChangeInput {
            add,
            roster: roster.collect(),
            invites: everybody(),
            ..nothing()
        };
        let prepared = self.phones[by].chat_change(input).unwrap();
        prepared.invitation.unwrap()
    }
    fn skip(&mut self, who: usize, to: u64) {
        let brief = self.phones[who].chat_skip(&CHAT.0, to, true, now());
        assert_eq!(brief.unwrap().state, ChatState::Broken);
    }
    /// A phone of somebody whose list nobody here has seen.
    fn false_phone(&mut self, account: usize, deceived: usize) -> Core {
        let (mut core, entry) = phone(id(account));
        learn_new(&mut self.phones[deceived], id(account), &entry);
        for who in ALL {
            if who != account {
                let theirs = self.entries[who].clone();
                learn(&mut core, id(who), vec![theirs]);
            }
        }
        core
    }
    fn waits(&self, who: usize) -> Vec<(HeldReason, Uid)> {
        let waits = self.status(who).brief.waits_for.into_iter();
        waits.map(|w| (w.reason, w.account.unwrap())).collect()
    }
}

/// A member breaks the group with rubbish and takes the others in again, into a group of his own under the
/// same name and period, where he is the owner. An honest server would hand that on.
#[test]
fn a_member_does_not_make_himself_the_owner_in_the_same_period() {
    let mut world = World::group(&GROUP);
    world.write(ANN, "before").unwrap();
    for who in ALL {
        world.read(who);
    }
    world.rubbish();
    for who in [ANN, CAT, DAN] {
        assert!(matches!(world.next(who).unwrap(), Item::Unreadable { .. }));
    }
    let people = [(CAT, Role::Member), (DAN, Role::Member)];
    let invitation = world.made_up(BEN, 2, &people);
    for who in [CAT, DAN] {
        // He could be the one who follows, had Ann closed her account. The server says that she has not.
        for _ in 0..2 {
            let refused = world.join(who, &invitation, 4);
            assert_eq!(refused, Err(Error::ListOlder));
            let core = &mut world.phones[who];
            core.chat_absent(&CHAT.0, vec![], Some(vec![]), now())
                .unwrap();
        }
        let status = world.status(who);
        assert_eq!(status.brief.state, ChatState::Broken);
        assert_eq!(world.role(who, ANN), Some(Role::Owner));
        // What the person is shown before saying yes or no.
        let offered = status.offered.unwrap();
        assert_eq!((offered.by, offered.is_behind), (id(BEN), false));
        let differs: Vec<_> = offered
            .changes
            .iter()
            .map(|c| (c.account, c.role))
            .collect();
        assert_eq!(differs, [(id(ANN), None), (id(BEN), Some(Role::Owner))]);
    }
    // The true owner begins anew, and everybody is in.
    let right = world.begin(ANN, &GROUP, 2, 4);
    for who in [CAT, DAN] {
        world.join_period(who, &right, 5, 2).unwrap();
        assert!(world.status(who).offered.is_none());
    }
}

/// The server says that a change is gone, or the device was taken out: what it knew still counts.
#[test]
fn a_device_that_missed_something_takes_no_other_roster_without_a_word() {
    for is_out in [false, true] {
        let mut world = World::group(&GROUP);
        if is_out {
            let remove = vec![world.device(CAT)];
            let roster = vec![RoleChange {
                account: id(CAT),
                role: None,
            }];
            let input = ChangeInput {
                remove,
                roster,
                ..nothing()
            };
            world.change(ANN, input).unwrap();
            assert!(matches!(world.next(CAT).unwrap(), Item::Out { .. }));
        } else {
            world.skip(CAT, 2);
        }
        let taken = [Role::Member, Role::Owner, Role::Member, Role::Member];
        let invitation = world.claim(BEN, &taken, 2, 2);
        let refused = world.join_period(CAT, &invitation, 3, 2);
        assert!(matches!(
            refused,
            Err(Error::RosterDiffers | Error::ListOlder)
        ));
        let offered = world.status(CAT).offered.unwrap();
        assert_eq!((offered.period, offered.is_behind), (2, !is_out));
        assert!(offered
            .roster
            .iter()
            .any(|p| p.account == id(BEN) && p.role == Role::Owner));
    }
}

/// The yes is for the people and roles that were shown, and for no others.
#[test]
fn a_yes_to_one_roster_is_no_yes_to_another() {
    let mut world = World::group(&GROUP);
    world.rubbish();
    world.next(CAT).unwrap();
    let shown = [Role::Owner, Role::Admin, Role::Member, Role::Member];
    let first = world.claim(BEN, &shown, 2, 2);
    let differs = Err(Error::RosterDiffers);
    assert_eq!(world.join_period(CAT, &first, 3, 2), differs);
    let hash = world.status(CAT).offered.unwrap().hash;
    world.phones[CAT]
        .chat_ask_again(&CHAT.0, Some(hash), now())
        .unwrap();
    // Another one comes instead.
    let taken = [Role::Member, Role::Owner, Role::Member, Role::Member];
    let second = world.claim(BEN, &taken, 3, 3);
    assert!(world.join_period(CAT, &second, 4, 3).is_err());
    assert_ne!(world.status(CAT).offered.unwrap().hash, hash);
    // The one that was shown is taken, by the invitation that is there already.
    world.join_period(CAT, &first, 3, 2).unwrap();
    assert_eq!(world.role(CAT, BEN), Some(Role::Admin));
}

/// Whoever begins the group, or a new period of it, puts a device of their own under Cat's name.
#[test]
fn a_false_device_under_the_name_of_somebody_known_brings_nobody_in() {
    let roles = [Role::Owner, Role::Owner, Role::Member, Role::Member];
    let mut world = World::new(4);
    let ghost = world.false_phone(CAT, ANN);
    let true_cat = std::mem::replace(&mut world.phones[CAT], ghost);
    let invitation = world.start(&roles);
    for who in [BEN, DAN] {
        assert_eq!(world.join(who, &invitation, 1), Err(Error::ListOlder));
        // The list is asked for, and there is no other one.
        let cats = world.entries[CAT].clone();
        learn_new(&mut world.phones[who], id(CAT), &cats);
        assert_eq!(world.join(who, &invitation, 1), Err(Error::ListOlder));
    }
    drop(true_cat);

    let mut world = World::group(&roles);
    let ghost = world.false_phone(CAT, ANN);
    world.phones[CAT] = ghost;
    let invitation = world.begin(ANN, &roles, 2, 1);
    for who in [BEN, DAN] {
        let refused = world.join_period(who, &invitation, 2, 2);
        assert_eq!(refused, Err(Error::ListOlder));
    }
}

/// Dan has never heard of Cat, and Ann has put a device of her own under that name.
fn a_ghost_among_strangers() -> World {
    let mut world = World::new(4);
    let (mut dan, entry) = phone(id(DAN));
    for who in [ANN, BEN] {
        learn(&mut dan, id(who), vec![world.entries[who].clone()]);
    }
    world.phones[DAN] = dan;
    world.entries[DAN] = entry.clone();
    for who in [ANN, BEN] {
        learn_new(&mut world.phones[who], id(DAN), &entry);
    }
    world.phones[CAT] = world.false_phone(CAT, ANN);
    let invitation = world.start(&GROUP);
    for who in [CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    world
}

/// Before his first text he asks for her list, and what does not fit goes.
#[test]
fn a_false_device_under_the_name_of_a_stranger_reads_nothing() {
    let mut world = a_ghost_among_strangers();
    assert_eq!(world.waits(DAN), [(HeldReason::ListsMissing, id(CAT))]);
    assert_eq!(world.status(DAN).brief.state, ChatState::Held);
    assert_eq!(world.write(DAN, "is Cat here?"), Err(Error::Held));
    let cats = world.entries[CAT].clone();
    learn_new(&mut world.phones[DAN], id(CAT), &cats);
    let status = world.status(DAN);
    assert!(status.unchecked.is_empty());
    assert_eq!(status.brief.state, ChatState::ChangeNeeded);
    let needed = status.needed.unwrap();
    assert_eq!(needed.remove, [world.device(CAT)]);
    assert_eq!(world.write(DAN, "is Cat here?"), Err(Error::Held));
    let input = ChangeInput {
        remove: needed.remove,
        ..nothing()
    };
    world.change(DAN, input).unwrap();
    world.read(DAN);
    world.write(DAN, "for those who are here").unwrap();
    // It is not on the list that the group goes by now, and has no key for what comes after.
    assert_eq!(world.next(CAT).unwrap_err(), Error::ListOlder);
    world.skip(CAT, 2);
    let item = world.next(CAT).unwrap();
    assert!(matches!(item, Item::Unreadable { .. }), "{item:?}");
}

#[test]
fn a_text_of_a_false_device_is_not_shown_and_stops_nobody() {
    let mut world = a_ghost_among_strangers();
    world.write(CAT, "it is me").unwrap();
    assert_eq!(world.next(DAN).unwrap_err(), Error::ListOlder);
    let cats = world.entries[CAT].clone();
    learn_new(&mut world.phones[DAN], id(CAT), &cats);
    let item = world.next(DAN).unwrap();
    assert!(
        matches!(item, Item::Unreadable { from: None, .. }),
        "{item:?}"
    );
}

#[test]
fn a_person_without_a_device_holds_nobody_up() {
    let mut world = World::group(&GROUP);
    let cats = world.device(CAT);
    let out = world.phones[CAT]
        .list_remove(cats.device.0, None, now())
        .unwrap();
    let entries = vec![world.entries[CAT].clone(), Raw(out.signed.entry)];
    for who in [ANN, BEN, DAN] {
        learn(&mut world.phones[who], id(CAT), entries.clone());
        // Her device has to go first.
        assert_eq!(world.status(who).brief.state, ChatState::ChangeNeeded);
    }
    assert_eq!(world.write(BEN, "too early"), Err(Error::Held));
    world.needed(BEN).unwrap();
    for who in [ANN, BEN, DAN] {
        world.read(who);
        assert_eq!(world.status(who).brief.state, ChatState::Active);
        assert_eq!(world.role(who, CAT), Some(Role::Member));
    }
    world.write(BEN, "on we go").unwrap();
    assert_eq!(body(&world.read(DAN)), "on we go");
}

/// Two lists of one person under one number. Whoever leads takes the person out, and the others see who it
/// is and go on.
#[test]
fn a_person_with_two_lists_holds_nobody_up_and_is_named() {
    let mut world = World::group(&GROUP);
    let other = world.phones[CAT].list_own_from(0);
    let writes = world.phones[CAT].take_writes().into_iter();
    let stored = writes.filter(|write| !write.key.starts_with("chat/"));
    let stored = stored.filter_map(|write| {
        let key = write.key;
        write.value.map(|value| Record { key, value })
    });
    let key = Zeroizing::new([5; 32]);
    let mut twin = Core::open(id(CAT).0, Class::Ios, key, stored.collect(), None).unwrap();
    twin.begin(now()).unwrap();
    let cats = world.device(CAT).device.0;
    let one = world.phones[CAT]
        .list_remove(cats, None, now())
        .unwrap()
        .signed
        .entry;
    let two = twin
        .list_remove(cats, None, now() + 1)
        .unwrap()
        .signed
        .entry;
    for who in [ANN, BEN, DAN] {
        for entry in [&one, &two] {
            let entries = vec![other[0].clone(), Raw(entry.clone())];
            learn(&mut world.phones[who], id(CAT), entries);
        }
        assert!(world.phones[who].contact(&id(CAT).0, now()).state == ContactState::Fraud);
    }
    let bens = world.status(BEN);
    assert_eq!((bens.waits_for_lead, bens.needed), (vec![id(CAT)], None));
    assert_eq!(bens.brief.state, ChatState::Active);
    world.write(BEN, "on we go").unwrap();
    assert_eq!(body(&world.read(ANN)), "on we go");
    let needed = world.needed(ANN).unwrap();
    assert_eq!(needed.removed, [world.device(CAT)]);
    for who in [ANN, BEN, DAN] {
        world.read(who);
        assert_eq!(world.role(who, CAT), None);
        assert_eq!(world.status(who).brief.state, ChatState::Active);
    }
}

#[test]
fn a_package_that_nobody_can_use_keeps_nobody_else_out() {
    let mut world = World::new(4);
    let packages = vec![world.package(BEN)];
    let people = GROUP.iter().enumerate();
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 1,
        roster: people.map(|(who, role)| role_of(who, *role)).collect(),
        packages,
        previous_place: None,
        is_accepted: false,
        invites: everybody(),
        roles_given: every_role(),
        now: now(),
    };
    let (prepared, _) = world.phones[ANN].chat_start(start).unwrap();
    world.asked.insert(ANN, prepared.attempt);
    world.started(ANN);
    world.queue.push(None);
    world.join(BEN, &prepared.invitation.unwrap(), 1).unwrap();
    // Cat and Dan have to come in. That holds up no text: whoever comes later reads from then on.
    let status = world.status(BEN);
    assert_eq!(status.brief.state, ChatState::Active);
    assert!(status.brief.is_change_needed);
    world.write(BEN, "the two of us").unwrap();
    assert_eq!(body(&world.read(ANN)), "the two of us");
    world.read(BEN);

    let dans = world.package(DAN);
    let made = now() - 100 * 86_400;
    let (ended, _, _) = world.phones[CAT]
        .packages(1, false, made)
        .unwrap()
        .remove(0);
    let cats = DevicePackage {
        account: id(CAT),
        device: world.device(CAT).device,
        package: Raw(ended),
    };
    let add = |add| ChangeInput { add, ..nothing() };
    let alone = world.change(BEN, add(vec![cats.clone()]));
    assert_eq!(alone.err(), Some(Error::ClockWrong));
    // One of somebody nobody here knows, handed out under Cat's name: no list to ask for makes it good.
    let (mut stranger, _) = phone(id(77));
    let (foreign, _, _) = stranger.packages(1, false, now()).unwrap().remove(0);
    let foreign = DevicePackage {
        package: Raw(foreign),
        ..cats.clone()
    };
    let with_foreign = add(vec![foreign, dans.clone()]);
    let with_foreign = world.phones[BEN].chat_change(with_foreign).unwrap();
    assert_eq!(with_foreign.unusable[0].error, "change_refused");
    let refused = with_foreign.attempt;
    world.phones[BEN].chat_dropped(&CHAT.0, refused).unwrap();
    let both = world.change(BEN, add(vec![cats.clone(), dans])).unwrap();
    let unusable = &both.unusable[0];
    assert_eq!((unusable.account, unusable.error), (id(CAT), "clock_wrong"));
    let invitation = both.invitation.unwrap();
    assert_eq!(invitation.devices.len(), 1);
    for who in [ANN, BEN] {
        world.read(who);
    }
    world.join(DAN, &invitation, 3).unwrap();

    // Somebody who is to be taken in again by a bad one stays as they are.
    let again = ChangeInput {
        add: vec![DevicePackage {
            account: id(DAN),
            device: world.device(DAN).device,
            ..cats
        }],
        remove: vec![world.device(DAN)],
        roster: vec![RoleChange {
            account: id(DAN),
            role: Some(Role::Admin),
        }],
        ..nothing()
    };
    let prepared = world.change(ANN, again).unwrap();
    assert!(prepared.removed.is_empty() && prepared.unusable.len() == 1);
    assert!(matches!(world.read(DAN), Item::Change { .. }));
}

/// Whoever begins a period says who has been in a role how long, and so who follows the owner.
#[test]
fn a_new_period_changes_nothing_in_who_follows() {
    let mut world = World::group(&GROUP);
    for who in [DAN, BEN] {
        let role = Some(Role::Admin);
        let account = id(who);
        let input = ChangeInput {
            roster: vec![RoleChange { account, role }],
            ..nothing()
        };
        let prepared = world.change(ANN, input).unwrap();
        // The server keeps the same numbers, by the roster beside the change.
        let roster = Roster::read(&prepared.roster.unwrap().0).unwrap();
        assert_eq!(roster.0[&account.0].since, if who == DAN { 2 } else { 3 });
        for reader in ALL {
            world.read(reader);
        }
    }
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Admin];
    world.phones[BEN].chat_forget(&CHAT.0).unwrap();
    let false_one = world.begin(BEN, &roles, 2, 3);
    for who in [ANN, CAT, DAN] {
        let refused = world.join_period(who, &false_one, 4, 2);
        assert_eq!(refused, Err(Error::RosterDiffers));
    }
    // A device that has lost what was goes by the numbers of the server.
    let packages = [ANN, CAT, DAN].map(|who| world.package(who)).to_vec();
    let numbers = [1, 3, 1, 2];
    let people = roles.iter().enumerate().map(|(who, role)| RoleOf {
        since: Some(numbers[who]),
        ..role_of(who, *role)
    });
    let input = StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 2,
        roster: people.collect(),
        packages,
        previous_place: Some(3),
        is_accepted: true,
        invites: everybody(),
        roles_given: every_role(),
        now: now(),
    };
    world.phones[BEN].chat_forget(&CHAT.0).unwrap();
    let (prepared, _) = world.phones[BEN].chat_start(input).unwrap();
    let invitation = prepared.invitation.unwrap();
    for who in [ANN, CAT, DAN] {
        world.join_period(who, &invitation, 4, 2).unwrap();
    }
}

/// Dan knows that Cat has begun anew. An admin who does not brings in the phone she has lost.
#[test]
fn a_text_of_a_phone_of_before_says_so() {
    let mut world = World::new(4);
    let invitation = {
        let packages = vec![world.package(BEN), world.package(DAN)];
        let roles = [(ANN, Role::Owner), (BEN, Role::Admin), (DAN, Role::Member)];
        let start = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 1,
            roster: roles.map(|(who, role)| role_of(who, role)).to_vec(),
            packages,
            previous_place: None,
            is_accepted: false,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let (prepared, _) = world.phones[ANN].chat_start(start).unwrap();
        world.asked.insert(ANN, prepared.attempt);
        world.started(ANN);
        world.queue.push(None);
        prepared.invitation.unwrap()
    };
    for who in [BEN, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    let (_, entry) = phone(id(CAT));
    learn_new(&mut world.phones[DAN], id(CAT), &entry);
    let input = ChangeInput {
        add: vec![world.package(CAT)],
        roster: vec![RoleChange {
            account: id(CAT),
            role: Some(Role::Member),
        }],
        ..nothing()
    };
    let made = world.change(BEN, input).unwrap();
    world.read(BEN);
    world.read(DAN);
    world.join(CAT, &made.invitation.unwrap(), 2).unwrap();
    world.write(CAT, "I am Cat").unwrap();
    world.write(BEN, "hello").unwrap();
    for (who, is_former) in [(CAT, true), (BEN, false)] {
        let Item::Text {
            from,
            is_former: said,
            ..
        } = world.next(DAN).unwrap()
        else {
            panic!("a text")
        };
        assert_eq!((from.account, said), (id(who), is_former));
    }
    // Nothing goes to that phone.
    assert_eq!(world.write(DAN, "is it you?"), Err(Error::Held));
}

#[test]
fn a_word_that_somebody_leaves_goes_on_through_a_new_period() {
    let mut world = World::group(&GROUP);
    world.say(CAT, json!({ "t": "leave" })).unwrap();
    for who in [ANN, DAN] {
        world.read(who);
    }
    // Ben did not read it.
    world.skip(BEN, 2);
    let invitation = world.begin(BEN, &GROUP, 2, 2);
    for who in [ANN, DAN] {
        world.join_period(who, &invitation, 3, 2).unwrap();
        let needed = world.status(who).needed.unwrap();
        assert_eq!(needed.remove, [world.device(CAT)]);
    }
}

#[test]
fn somebody_who_was_taken_out_and_is_put_in_again_is_asked_again() {
    let mut world = World::group(&GROUP);
    let role = |role| {
        let account = id(DAN);
        vec![RoleChange { account, role }]
    };
    let out = ChangeInput {
        remove: vec![world.device(DAN)],
        roster: role(None),
        ..nothing()
    };
    world.change(ANN, out).unwrap();
    for who in ALL {
        world.read(who);
    }
    assert_eq!(world.status(DAN).brief.state, ChatState::Out);
    let again = ChangeInput {
        add: vec![world.package(DAN)],
        roster: role(Some(Role::Member)),
        ..nothing()
    };
    let prepared = world.change(ANN, again).unwrap();
    let place = world.queue.len() as u64;
    // The roster follows from the one he knows, so that is no question. Whether he wants to be in it is.
    world.put_in(DAN, &prepared.invitation.unwrap(), place, 1);
    world.is_asked(DAN);
}

/// He is shown the group with himself in it, and says yes to that. One question is enough.
#[test]
fn a_yes_to_the_people_shown_is_a_yes_to_being_among_them() {
    let mut world = World::group(&GROUP);
    let role = |who: usize, role| RoleChange {
        account: id(who),
        role,
    };
    let out = ChangeInput {
        remove: vec![world.device(DAN)],
        roster: vec![role(DAN, None)],
        ..nothing()
    };
    world.change(ANN, out).unwrap();
    for who in ALL {
        world.read(who);
    }
    // While he is out Ben gets another role, of which he hears nothing.
    let other = ChangeInput {
        roster: vec![role(BEN, Some(Role::Admin))],
        ..nothing()
    };
    world.change(ANN, other).unwrap();
    world.read(ANN);
    let again = ChangeInput {
        add: vec![world.package(DAN)],
        roster: vec![role(DAN, Some(Role::Member))],
        ..nothing()
    };
    let invitation = world.change(ANN, again).unwrap().invitation.unwrap();
    let place = world.queue.len() as u64;
    let refused = world.join_as(Kind::Group, DAN, &invitation, place, 1);
    assert_eq!(refused, Err(Error::RosterDiffers));
    let hash = world.status(DAN).offered.unwrap().hash;
    world.phones[DAN]
        .chat_ask_again(&CHAT.0, Some(hash), now())
        .unwrap();
    world.put_in(DAN, &invitation, place, 1);
    assert_eq!(world.status(DAN).brief.state, ChatState::Active);
}

/// The core compares them itself, also when nobody told it whom to expect.
#[test]
fn a_chat_of_two_never_gets_another_person() {
    let mut world = World::new(4);
    let start = |world: &mut World, by, period| {
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Dm,
            period,
            roster: vec![role_of(by, Role::Member), role_of(BEN, Role::Member)],
            packages: vec![world.package(BEN)],
            previous_place: (period > 1).then_some(1),
            is_accepted: false,
            invites: Vec::new(),
            roles_given: Vec::new(),
            now: now(),
        };
        let (prepared, _) = world.phones[by].chat_start(input).unwrap();
        prepared.invitation.unwrap()
    };
    let anns = start(&mut world, ANN, 1);
    world.join_as(Kind::Dm, BEN, &anns, 1, 1).unwrap();
    let cats = start(&mut world, CAT, 2);
    let joined = world.join_as(Kind::Dm, BEN, &cats, 2, 2);
    assert_eq!(joined, Err(Error::BindingMismatch));
}

#[test]
fn nobody_is_in_a_group_before_their_own_yes() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    world.put_in(BEN, &invitation, 1, 1);
    world.join(CAT, &invitation, 1).unwrap();
    world.is_asked(BEN);
    world.restart(BEN);
    world.is_asked(BEN);
    // He keeps up with the group, so that a yes opens it where it is by then. Nobody waits for him.
    world.write(ANN, "is Ben there?").unwrap();
    assert_eq!(body(&world.read(BEN)), "is Ben there?");
    world.read(CAT);
    world.change(CAT, nothing()).unwrap();
    assert!(matches!(world.read(BEN), Item::Change { .. }));
    world.is_asked(BEN);
    let brief = world.says_yes(BEN).unwrap();
    assert_eq!(brief.state, ChatState::Active);
    world.restart(BEN);
    world.read(CAT);
    world.write(BEN, "now I am").unwrap();
    assert_eq!(body(&world.read(CAT)), "now I am");
}

#[test]
fn a_no_is_no_yes_to_being_put_in_once_more() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    for who in [BEN, CAT] {
        world.join(who, &invitation, 1).unwrap();
    }
    world.put_in(DAN, &invitation, 1, 1);
    // Dan says no, and the device forgets the group. Somebody takes it in again.
    world.phones[DAN].chat_forget(&CHAT.0).unwrap();
    let again = |world: &mut World| ChangeInput {
        add: vec![world.package(DAN)],
        remove: vec![world.device(DAN)],
        ..nothing()
    };
    let input = again(&mut world);
    let prepared = world.change(CAT, input).unwrap();
    world.put_in(DAN, &prepared.invitation.unwrap(), 2, 1);
    world.is_asked(DAN);
    // He says yes to that, and leaves later. That is a no as well, whoever puts him in after it.
    world.says_yes(DAN).unwrap();
    for who in [ANN, BEN, CAT] {
        world.read(who);
    }
    world.say(DAN, json!({ "t": "leave" })).unwrap();
    for who in ALL {
        world.read(who);
    }
    world.needed(BEN).unwrap();
    for who in ALL {
        world.read(who);
    }
    let input = ChangeInput {
        add: vec![world.package(DAN)],
        roster: vec![RoleChange {
            account: id(DAN),
            role: Some(Role::Admin),
        }],
        ..nothing()
    };
    let prepared = world.change(ANN, input).unwrap();
    let place = world.queue.len() as u64;
    world.put_in(DAN, &prepared.invitation.unwrap(), place, 1);
    world.is_asked(DAN);
}

#[test]
fn a_group_stays_a_question_through_every_period_and_every_loss() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    for who in [CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    world.put_in(BEN, &invitation, 1, 1);
    let invitation = world.begin(ANN, &GROUP, 2, 1);
    world.put_in(BEN, &invitation, 2, 2);
    world.join_period(CAT, &invitation, 2, 2).unwrap();
    world.is_asked(BEN);
    // Taken in again after a loss, also when the person said yes to who is in it. That is another question.
    world.skip(BEN, 3);
    let taken = [Role::Member, Role::Member, Role::Owner];
    let invitation = world.claim(CAT, &taken, 3, 3);
    let refused = world.join_as(Kind::Group, BEN, &invitation, 4, 3);
    // As long as it could be that Ann's account is closed.
    assert_eq!(refused, Err(Error::ListOlder));
    let hash = world.status(BEN).offered.unwrap().hash;
    world.phones[BEN]
        .chat_ask_again(&CHAT.0, Some(hash), now())
        .unwrap();
    world.put_in(BEN, &invitation, 4, 3);
    world.is_asked(BEN);
    // One yes, and it lasts through what comes.
    world.says_yes(BEN).unwrap();
    world.skip(BEN, 5);
    let invitation = world.claim(CAT, &taken, 4, 5);
    world.put_in(BEN, &invitation, 6, 4);
    assert_eq!(world.status(BEN).brief.state, ChatState::Active);
}

/// Whatever comes through the server, the yes is not in it.
#[test]
fn no_word_of_others_is_a_persons_yes() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    for who in [CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    world.put_in(BEN, &invitation, 1, 1);
    // The owner makes him an admin, and somebody takes his device out and in.
    let role = Some(Role::Admin);
    let input = ChangeInput {
        roster: vec![RoleChange {
            account: id(BEN),
            role,
        }],
        ..nothing()
    };
    world.change(ANN, input).unwrap();
    for who in ALL {
        world.read(who);
    }
    world.is_asked(BEN);
    let input = ChangeInput {
        add: vec![world.package(BEN)],
        remove: vec![world.device(BEN)],
        ..nothing()
    };
    let prepared = world.change(CAT, input).unwrap();
    assert!(matches!(world.read(BEN), Item::Out { .. }));
    world.put_in(BEN, &prepared.invitation.unwrap(), 3, 1);
    world.is_asked(BEN);
    // A device without a record, as after a restore, begins no period of a group that others began.
    world.phones[BEN].chat_forget(&CHAT.0).unwrap();
    assert_eq!(world.own_start(BEN, 2, false).err(), Some(Error::Held));
    let prepared = world.own_start(BEN, 2, true).unwrap();
    // Nobody is invited, so the server gets the roster beside the start.
    let roster = Roster::read(&prepared.roster.unwrap().0).unwrap();
    assert_eq!(roster.0[&id(BEN).0].since, 1);
}

/// With a changed program somebody says so and stays in the room, where the server refuses to take them out.
#[test]
fn somebody_who_says_they_leave_and_stays_silences_nobody() {
    let mut world = World::group(&GROUP);
    world.write(CAT, "before").unwrap();
    world.say(CAT, json!({ "t": "leave" })).unwrap();
    // What she still writes after that word is shown to nobody.
    world.write(CAT, "I am still here").unwrap();
    for who in [ANN, BEN, DAN] {
        let item = world.read(who);
        let Item::Unreadable { error, from, .. } = item else {
            panic!("{item:?}");
        };
        assert_eq!((error, from), ("wants_to_leave", Some(world.device(CAT))));
    }
    // Nor does her own program write any more, once the word has come back.
    world.read(CAT);
    assert_eq!(world.write(CAT, "and here"), Err(Error::Held));
    for (who, words) in [(DAN, "one"), (ANN, "two"), (DAN, "three")] {
        world.write(who, words).unwrap();
        for reader in [ANN, BEN, DAN] {
            assert_eq!(body(&world.read(reader)), words);
            let status = world.status(reader);
            assert_eq!(status.brief.state, ChatState::Active);
            assert_eq!(status.needed.unwrap().remove, [world.device(CAT)]);
        }
        world.read(CAT);
    }
    // A device of hers that goes off her list is another matter: a thief may hold it.
    let lost = world.device(CAT);
    let (_, entry) = phone(id(CAT));
    learn_new(&mut world.phones[ANN], id(CAT), &entry);
    let status = world.status(ANN);
    assert_eq!(status.brief.state, ChatState::ChangeNeeded);
    assert_eq!(status.needed.unwrap().remove, [lost]);
    assert_eq!(world.write(ANN, "to whom?"), Err(Error::Held));
}

/// What the server names for an own start is held against the known roster like the start of somebody else.
#[test]
fn whoever_begins_a_period_goes_by_their_own_roster() {
    let mut world = World::group(&GROUP);
    for who in [DAN, BEN] {
        let role = Some(Role::Admin);
        let account = id(who);
        let input = ChangeInput {
            roster: vec![RoleChange { account, role }],
            ..nothing()
        };
        world.change(ANN, input).unwrap();
        for who in ALL {
            world.read(who);
        }
    }
    // One wrong number would make everybody refuse the period of an honest owner: none is read.
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Admin];
    let told = |world: &mut World, by: usize, roles: &[Role]| {
        let people = roles.iter().enumerate().map(|(who, role)| RoleOf {
            since: Some(9 - who as u64),
            ..role_of(who, *role)
        });
        let others = (0..roles.len()).filter(|who| *who != by);
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 2,
            roster: people.collect(),
            packages: others.map(|who| world.package(who)).collect(),
            previous_place: Some(3),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        world.phones[by].chat_start(input).map(|(made, _)| made)
    };
    // An owner may give a role, and still nobody gets one because the server says so.
    let more = [Role::Owner, Role::Admin, Role::Admin, Role::Admin];
    let refused = told(&mut world, ANN, &more);
    assert_eq!(refused.err(), Some(Error::RosterDiffers));
    let offered = world.status(ANN).offered.unwrap();
    assert_eq!((offered.by, offered.period), (id(ANN), 2));
    let [change] = &offered.changes[..] else {
        panic!("{:?}", offered.changes)
    };
    assert_eq!((change.account, change.role), (id(CAT), Some(Role::Admin)));
    assert_eq!(world.status(ANN).brief.state, ChatState::Active);
    // Her person says yes to these people and roles, and to no others.
    let ask = |world: &mut World, hash| world.phones[ANN].chat_ask_again(&CHAT.0, hash, now());
    let wrong = ask(&mut world, Some(Hex([7; 48])));
    assert_eq!(wrong.err(), Some(Error::Held));
    ask(&mut world, Some(offered.hash)).unwrap();
    assert!(told(&mut world, ANN, &[Role::Owner; 4]).is_err());
    let made = told(&mut world, ANN, &more).unwrap();
    world.asked.insert(ANN, made.attempt);
    world.dropped(ANN);

    let prepared = told(&mut world, ANN, &roles).unwrap();
    let invitation = prepared.invitation.unwrap();
    let roster = Roster::read(&invitation.roster.0).unwrap();
    let numbers = ALL.map(|who| roster.0[&id(who).0].since);
    assert_eq!(numbers, [1, 3, 1, 2]);
    for who in [BEN, CAT, DAN] {
        world.join_period(who, &invitation, 4, 2).unwrap();
    }
}

/// The server tells Ben that he is the owner and Ann is gone. His device never heard that she left.
#[test]
fn nobody_becomes_the_owner_of_an_own_start_by_the_servers_word() {
    let mut world = World::group(&GROUP);
    let without = |world: &mut World| {
        let people = [(BEN, Role::Owner), (CAT, Role::Member), (DAN, Role::Member)];
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 2,
            roster: people.map(|(who, role)| role_of(who, role)).to_vec(),
            packages: [CAT, DAN].map(|who| world.package(who)).to_vec(),
            previous_place: Some(1),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        world.phones[BEN].chat_start(input).map(|(made, _)| made)
    };
    // It may be that her account is closed: that is asked first, like at the start of somebody else.
    assert_eq!(without(&mut world).err(), Some(Error::ListOlder));
    world.phones[BEN]
        .chat_absent(&CHAT.0, vec![], Some(vec![]), now())
        .unwrap();
    assert_eq!(without(&mut world).err(), Some(Error::ListOlder));
    let offered = world.status(BEN).offered.unwrap();
    assert_eq!(offered.leads_as_offered, Some(id(BEN)));
    assert_eq!(offered.leads_by_keys, Some(id(ANN)));
    assert_eq!(world.role(BEN, ANN), Some(Role::Owner));
    world.write(BEN, "still here").unwrap();
    assert_eq!(body(&world.read(ANN)), "still here");
    // Once she has said it herself he follows without a question.
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in ALL {
        world.read(who);
    }
    without(&mut world).unwrap();
}

/// The room names Dan as the one who follows, and the keys name Ben. Nobody's group was ever broken.
#[test]
fn a_person_says_yes_to_a_start_while_the_group_still_works() {
    let mut world = World::group(&GROUP);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in ALL {
        world.read(who);
    }
    let roles = [Role::Member, Role::Member, Role::Member, Role::Owner];
    let invitation = world.claim(DAN, &roles, 2, 2);
    // It may be that Ben's account is closed. Asked for that or not, she is shown the same.
    let refused = world.join_period(CAT, &invitation, 3, 2);
    assert_eq!(refused, Err(Error::ListOlder));
    let status = world.status(CAT);
    assert_eq!(status.brief.state, ChatState::Active);
    let offered = status.offered.unwrap();
    assert_eq!(offered.leads_as_offered, Some(id(DAN)));
    assert_eq!(offered.leads_by_keys, Some(id(BEN)));
    let ask = |world: &mut World, hash| {
        let asked = world.phones[CAT].chat_ask_again(&CHAT.0, Some(hash), now());
        asked.map(|_| ())
    };
    assert_eq!(ask(&mut world, Hex([7; 48])), Err(Error::Held));
    ask(&mut world, offered.hash).unwrap();
    world.join_period(CAT, &invitation, 3, 2).unwrap();
    assert_eq!(world.role(CAT, DAN), Some(Role::Owner));
}

/// The server takes another start first. Everything is then as if the own one had never been made.
#[test]
fn a_start_the_server_refused_changes_nothing() {
    let mut world = World::group(&GROUP);
    world.write(BEN, "before").unwrap();
    for who in ALL {
        world.read(who);
    }
    let known = world.status(BEN);
    world.restart(BEN);
    world.begin_only(BEN, &GROUP, 2, 2);
    assert_eq!(world.status(BEN).brief.state, ChatState::Starting);
    // Also when the application ended before the answer came.
    world.restart(BEN);
    world.dropped(BEN);
    world.restart(BEN);
    let again = world.status(BEN);
    assert_eq!(again.brief.state, ChatState::Active);
    assert_eq!(again.brief.period, known.brief.period);
    assert_eq!(again.brief.epoch, known.brief.epoch);
    // The former period goes on, both ways.
    world.write(ANN, "one").unwrap();
    assert_eq!(body(&world.read(BEN)), "one");
    world.write(BEN, "two").unwrap();
    assert_eq!(body(&world.read(ANN)), "two");

    // A false period is held against the roster that counted, and not against that of the own start.
    world.begin_only(ANN, &GROUP, 2, 4);
    let taken = [Role::Member, Role::Owner, Role::Member, Role::Member];
    let false_one = world.claim(BEN, &taken, 2, 4);
    let refused = world.join_period(ANN, &false_one, 5, 2);
    assert_eq!(refused, Err(Error::ListOlder));
    let anns = world.status(ANN).offered.unwrap();
    assert_eq!(anns.leads_by_keys, Some(id(ANN)));
    // Of a start that was taken nothing of before is left.
    let kept = world.kept_of(CAT);
    world.begin(CAT, &GROUP, 2, 4);
    assert!(world.kept_of(CAT) <= kept);
}

/// Whatever came behind the own start is of the new period, and a refusal would bring the old one back.
#[test]
fn whoever_has_begun_a_period_reads_on_once_the_start_is_answered() {
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Member];
    let mut world = World::group(&roles);
    let begun = world.begin_only(ANN, &roles, 2, 1);
    world.queue.push(None);
    for who in [BEN, CAT, DAN] {
        world.join_period(who, &begun, 2, 2).unwrap();
    }
    let out = ChangeInput {
        remove: vec![world.device(DAN)],
        roster: vec![RoleChange {
            account: id(DAN),
            role: None,
        }],
        ..nothing()
    };
    world.change(BEN, out).unwrap();
    let waits = |world: &mut World| {
        assert_eq!(world.next_of(ANN, 2).err(), Some(Error::ChangePending));
        let page = [world.envelope(3, 2)];
        let page = world.phones[ANN].chat_open_page(&page, now()).unwrap();
        assert!(page.items.is_empty());
        assert_eq!(page.stopped, Some(Error::ChangePending));
        for is_lost in [true, false] {
            let skipped = world.phones[ANN].chat_skip(&CHAT.0, 3, is_lost, now());
            assert_eq!(skipped.err(), Some(Error::ChangePending));
        }
        let brief = world.status(ANN).brief;
        assert_eq!((brief.state, brief.place), (ChatState::Starting, 2));
    };
    waits(&mut world);
    world.restart(ANN);
    waits(&mut world);
    // The answer was that it is taken, and only now Dan goes.
    world.started(ANN);
    assert!(matches!(world.next_of(ANN, 2), Ok(Item::Change { .. })));
    assert_eq!(world.role(ANN, DAN), None);

    // Something nobody can read came behind this one. It breaks nothing before the answer is there, and
    // the next period is open to her.
    let mut world = World::group(&GROUP);
    let begun = world.begin_only(ANN, &GROUP, 2, 1);
    world.queue.push(None);
    world.join_period(BEN, &begun, 2, 2).unwrap();
    world.rubbish();
    assert_eq!(world.next_of(ANN, 2).err(), Some(Error::ChangePending));
    world.started(ANN);
    assert!(matches!(world.next_of(ANN, 2), Ok(Item::Unreadable { .. })));
    assert_eq!(world.status(ANN).brief.state, ChatState::Broken);
    let next = world.begin(BEN, &GROUP, 3, 3);
    world.join_period(ANN, &next, 4, 3).unwrap();
}

/// The server took the start and says that it did not. The others have read what was written in it.
#[test]
fn a_start_that_was_taken_after_all_costs_no_text() {
    let mut world = World::group(&GROUP);
    world.write(ANN, "before").unwrap();
    for who in ALL {
        world.read(who);
    }
    let begun = world.begin_only(ANN, &GROUP, 2, 2);
    world.queue.push(None);
    let seal = |world: &mut World, message: u8, body: &str| {
        let input = SealInput {
            chat: CHAT,
            message: Uid(id_of([message; 16])),
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "text", "body": body, "files": [] }).to_string(),
            files: Vec::new(),
        };
        let sealed = world.phones[ANN].chat_seal(input).unwrap();
        let text = (EnvelopeKind::Text, Some(sealed.message), sealed.envelope);
        world.queue.push(Some(text));
        sealed.mark.0
    };
    let marks = [1, 2].map(|message| seal(&mut world, message, "in the new period"));
    for who in [BEN, CAT, DAN] {
        world.join_period(who, &begun, 3, 2).unwrap();
        for _ in marks {
            assert!(matches!(world.next_of(who, 2), Ok(Item::Text { .. })));
        }
    }
    world.dropped(ANN);
    world.restart(ANN);
    // She takes it for refused, and so do her texts of it. Each keeps its mark when it is sealed again.
    assert_eq!(world.status(ANN).brief.period, 1);
    world.phones[ANN]
        .chat_unsent(&CHAT.0, Uid(id_of([2; 16])))
        .unwrap();
    assert_eq!(seal(&mut world, 1, "in the new period"), marks[0]);
    world.queue.pop();
    // Ben takes her into the period there is.
    world.phones[ANN]
        .chat_skip(&CHAT.0, 5, true, now())
        .unwrap();
    world.phones[ANN]
        .chat_ask_again(&CHAT.0, None, now())
        .unwrap();
    let again = ChangeInput {
        add: vec![world.package(ANN)],
        remove: vec![world.device(ANN)],
        ..nothing()
    };
    let again = world.change(BEN, again).unwrap().invitation.unwrap();
    for who in [BEN, CAT, DAN] {
        world.next_of(who, 2).unwrap();
    }
    world.join_period(ANN, &again, 6, 2).unwrap();
    seal(&mut world, 3, "since");
    for who in [BEN, CAT, DAN] {
        let item = world.next_of(who, 2).unwrap();
        assert_eq!(body(&item), "since");
        assert!(matches!(
            item,
            Item::Text {
                missing_before: 0,
                ..
            }
        ));
    }
}

/// She has begun a period and written in it, and then goes into that of somebody else, or begins it once more.
/// No number comes twice, and a text that is sealed again keeps its mark.
#[test]
fn a_text_of_an_own_start_that_was_overtaken_keeps_its_mark() {
    for joins in [true, false] {
        let mut world = World::group(&GROUP);
        world.write(ANN, "before").unwrap();
        for who in ALL {
            world.read(who);
        }
        let seal = |world: &mut World| {
            let input = SealInput {
                chat: CHAT,
                message: Uid(id_of([1; 16])),
                time: now(),
                reply_to: None,
                reply_mark: None,
                content: json!({ "t": "text", "body": "once more", "files": [] }).to_string(),
                files: Vec::new(),
            };
            let sealed = world.phones[ANN].chat_seal(input).unwrap();
            (sealed.message, sealed.envelope, sealed.mark.0)
        };
        let theirs = world.begin(BEN, &GROUP, 2, 2);
        let own = world.begin_only(ANN, &GROUP, 2, 2);
        world.queue.push(None);
        let first = seal(&mut world);
        // Cat goes by Ann's own start, as if the server had taken that.
        world.join_period(CAT, &own, 3, 2).unwrap();
        world
            .queue
            .push(Some((EnvelopeKind::Text, Some(first.0), first.1)));
        assert_eq!(body(&world.next_of(CAT, 2).unwrap()), "once more");
        world.restart(ANN);
        let invitation = if joins {
            world.join_period(ANN, &theirs, 3, 2).unwrap();
            theirs
        } else {
            let again = world.begin_only(ANN, &GROUP, 2, 2);
            world.started(ANN);
            again
        };
        let again = seal(&mut world);
        assert_eq!(again.2, first.2, "joins: {joins}");
        world.queue.pop();
        world
            .queue
            .push(Some((EnvelopeKind::Text, Some(again.0), again.1)));
        // The refused one is none that is missing.
        world.join_period(DAN, &invitation, 3, 2).unwrap();
        let item = world.next_of(DAN, 2).unwrap();
        let Item::Text { missing_before, .. } = item else {
            panic!("{item:?}")
        };
        assert_eq!(missing_before, 0);
    }
}

/// Each answer names what it answers. One that comes late is about something that is long decided.
#[test]
fn a_late_answer_changes_nothing() {
    let mut world = World::group(&GROUP);
    let first = world.phones[ANN].chat_change(nothing()).unwrap();
    // Ben's came before it, and hers counts for nobody. She makes another, and that one is taken.
    world.change(BEN, nothing()).unwrap();
    world.read(ANN);
    let second = world.change(ANN, nothing()).unwrap();
    assert_ne!(first.attempt, second.attempt);
    world.phones[ANN]
        .chat_dropped(&CHAT.0, first.attempt)
        .unwrap();
    assert!(matches!(
        world.next(ANN),
        Ok(Item::Change { is_own: true, .. })
    ));

    world.begin_only(ANN, &GROUP, 2, 3);
    let refused = world.asked[&ANN];
    world.dropped(ANN);
    world.begin_only(ANN, &GROUP, 2, 3);
    world.restart(ANN);
    let late = &mut world.phones[ANN];
    late.chat_started(&CHAT.0, refused, now()).unwrap();
    late.chat_dropped(&CHAT.0, refused).unwrap();
    assert_eq!(world.status(ANN).brief.state, ChatState::Starting);
    world.started(ANN);
    world.dropped(ANN);
    let brief = world.status(ANN).brief;
    assert_eq!((brief.state, brief.period), (ChatState::Active, 2));
}

/// Whoever forgets a chat counts from the beginning when they are in again. The others know it from the keys.
#[test]
fn whoever_has_forgotten_a_group_and_comes_again_is_read() {
    for (forgets, is_new_period) in [(true, false), (false, false), (true, true), (false, true)] {
        let mut world = World::group(&GROUP);
        for words in ["one", "two", "three"] {
            world.write(DAN, words).unwrap();
        }
        for who in ALL {
            world.read(who);
        }
        let of_dan = |role| {
            vec![RoleChange {
                account: id(DAN),
                role,
            }]
        };
        let out = ChangeInput {
            remove: vec![world.device(DAN)],
            roster: of_dan(None),
            ..nothing()
        };
        world.change(ANN, out).unwrap();
        for who in ALL {
            world.read(who);
        }
        if forgets {
            world.phones[DAN].chat_forget(&CHAT.0).unwrap();
        }
        let again = ChangeInput {
            add: vec![world.package(DAN)],
            roster: of_dan(Some(Role::Member)),
            ..nothing()
        };
        let made = world.change(ANN, again).unwrap();
        for who in [ANN, BEN, CAT] {
            world.read(who);
        }
        world.join(DAN, &made.invitation.unwrap(), 6).unwrap();
        let mut period = 1;
        if is_new_period {
            if forgets {
                world.phones[DAN].chat_forget(&CHAT.0).unwrap();
            }
            let next = world.begin(ANN, &GROUP, 2, 6);
            world.queue.push(None);
            for who in [BEN, CAT, DAN] {
                world.join_period(who, &next, 7, 2).unwrap();
            }
            period = 2;
        }
        for words in ["four", "five", "six", "seven"] {
            world.write(DAN, words).unwrap();
            for who in [ANN, BEN, CAT] {
                let item = world.next_of(who, period).unwrap();
                assert_eq!(body(&item), words);
                assert!(matches!(
                    item,
                    Item::Text {
                        missing_before: 0,
                        ..
                    }
                ));
            }
        }
        // One that is not given to somebody is missing to them as before.
        world.write(DAN, "eight").unwrap();
        world.phones[BEN]
            .chat_skip(&CHAT.0, world.queue.len() as u64, false, now())
            .unwrap();
        world.write(DAN, "nine").unwrap();
        let item = world.next_of(BEN, period).unwrap();
        assert!(matches!(
            item,
            Item::Text {
                missing_before: 1,
                ..
            }
        ));
    }
}

/// The first of his texts since he came back is lost on the way: the count says so all the same.
#[test]
fn what_is_lost_since_somebody_came_again_is_missing() {
    let mut world = World::group(&GROUP);
    for words in ["one", "two", "three"] {
        world.write(DAN, words).unwrap();
    }
    for who in ALL {
        world.read(who);
    }
    world.phones[DAN].chat_forget(&CHAT.0).unwrap();
    let again = ChangeInput {
        add: vec![world.package(DAN)],
        remove: vec![world.device(DAN)],
        ..nothing()
    };
    let made = world.change(ANN, again).unwrap();
    for who in [ANN, BEN, CAT] {
        world.read(who);
    }
    world.join(DAN, &made.invitation.unwrap(), 5).unwrap();
    world.write(DAN, "lost").unwrap();
    world.write(DAN, "here").unwrap();
    world.phones[ANN]
        .chat_skip(&CHAT.0, 6, false, now())
        .unwrap();
    let item = world.next(ANN).unwrap();
    assert_eq!(body(&item), "here");
    assert!(matches!(
        item,
        Item::Text {
            missing_before: 1,
            ..
        }
    ));
}

/// Whoever began the group names a number for Cat that her list does not have. Those who know her stay out.
/// Dan does not know her, and must not wait for that list for ever.
#[test]
fn a_list_number_that_never_was_ends_the_period() {
    let stranger = || {
        let mut world = World::new(4);
        let (mut dan, entry) = phone(id(DAN));
        for who in [ANN, BEN] {
            learn(&mut dan, id(who), vec![world.entries[who].clone()]);
            learn_new(&mut world.phones[who], id(DAN), &entry);
        }
        world.phones[DAN] = dan;
        world.entries[DAN] = entry;
        // To Dan and Ben it is as if nobody had ever made it: they are not shown the entry.
        let secret = PasskeySecret::Prf {
            credential: "Y2F0".to_owned(),
            output: Raw(vec![9; 32]),
        };
        let made = {
            let held = world.phones[CAT].recovery_hold(&secret, now()).unwrap().0;
            world.phones[CAT].recovery_create(&held, None, now())
        }
        .unwrap();
        let second = Raw(made.made.signed.entry);
        world.phones[CAT].list_accepted(&second.0, now()).unwrap();
        learn(&mut world.phones[ANN], id(CAT), vec![second.clone()]);
        let invitation = world.start(&GROUP);
        assert_eq!(world.join(BEN, &invitation, 1), Err(Error::ListOlder));
        world.join(DAN, &invitation, 1).unwrap();
        let brief = world.status(DAN).brief;
        assert_eq!(brief.state, ChatState::Held);
        assert_eq!(brief.waits_for[0].reason, HeldReason::ListsMissing);
        let first = world.entries[CAT].clone();
        learn(&mut world.phones[DAN], id(CAT), vec![first]);
        (world, second)
    };
    let (mut world, _) = stranger();
    for is_new in [false, true] {
        if is_new {
            world.restart(DAN);
        }
        let status = world.status(DAN);
        assert_eq!(status.brief.state, ChatState::Broken);
        assert!(status.brief.waits_for.is_empty());
        assert_eq!(status.unchecked, vec![id(CAT)]);
        assert_eq!(world.write(DAN, "hello?"), Err(Error::ListOlder));
        let change = world.change(DAN, nothing());
        assert_eq!(change.err(), Some(Error::ListOlder));
    }
    // The next period names what is true. That goes behind what Dan has, so he is asked, and it is his way out.
    let next = world.begin(BEN, &GROUP, 2, 1);
    world.queue.push(None);
    assert_eq!(
        world.join_period(DAN, &next, 2, 2),
        Err(Error::RosterDiffers)
    );
    // He has missed no change. It is Cat's list that falls back, and no other device of hers comes with it.
    let offered = world.status(DAN).offered.unwrap();
    assert!(!offered.is_behind);
    let [one] = &offered.falls_back[..] else {
        panic!("{:?}", offered.falls_back)
    };
    assert_eq!((one.account, one.from, one.to), (id(CAT), 2, 1));
    assert!(one.devices.is_empty());
    world.phones[DAN]
        .chat_ask_again(&CHAT.0, Some(offered.hash), now())
        .unwrap();
    world.join_period(DAN, &next, 2, 2).unwrap();
    assert_eq!(world.status(DAN).brief.state, ChatState::Active);
    world.write(DAN, "here I am").unwrap();

    // It was there after all, and the server had kept it back: then nothing has happened.
    let (mut world, second) = stranger();
    learn(&mut world.phones[DAN], id(CAT), vec![second]);
    assert_eq!(world.status(DAN).brief.state, ChatState::Active);
    world.write(DAN, "hello").unwrap();
}

/// Her own text from the period before, which nobody in the new one can open, does not count as sent there.
#[test]
fn an_own_text_of_the_period_before_is_not_sent_in_the_next() {
    let mut world = World::group(&GROUP);
    world.write(ANN, "too late").unwrap();
    let (_, message, bytes) = world.queue.pop().unwrap().unwrap();
    let next = world.begin(BEN, &GROUP, 2, 1);
    world.queue.push(None);
    world.join_period(ANN, &next, 2, 2).unwrap();
    world.queue.push(Some((EnvelopeKind::Text, message, bytes)));
    let opened = world.next_of(ANN, 2);
    assert!(!matches!(opened, Ok(Item::Text { .. })), "{opened:?}");
}

/// Cat has put a new phone in the place of her old one. Then a group begins, and Dan, who has never heard of
/// her, comes into it. The server shows him and Ben her list without that last entry.
struct OldPhone {
    world: World,
    name: DeviceRef,
    /// Of the phone that is not hers any more.
    packages: Vec<DevicePackage>,
    last: Raw,
}
impl OldPhone {
    fn new() -> Self {
        let mut world = World::new(4);
        let (mut dan, entry) = phone(id(DAN));
        for who in [ANN, BEN] {
            learn(&mut dan, id(who), vec![world.entries[who].clone()]);
            learn_new(&mut world.phones[who], id(DAN), &entry);
        }
        learn_new(&mut world.phones[CAT], id(DAN), &entry);
        world.phones[DAN] = dan;
        world.entries[DAN] = entry;
        let name = world.device(CAT);
        let packages = (0..2).map(|_| world.package(CAT)).collect();
        let last = Raw(world.phones[CAT].list_replace(now()).unwrap().signed.entry);
        world.phones[CAT].list_accepted(&last.0, now()).unwrap();
        learn(&mut world.phones[ANN], id(CAT), vec![last.clone()]);
        let invitation = world.start(&GROUP);
        for who in [CAT, DAN] {
            world.join(who, &invitation, 1).unwrap();
        }
        Self {
            world,
            name,
            packages,
            last,
        }
    }
    /// Dan hears of Cat, and of her last entry nothing.
    fn dan_hears_of_her(&mut self) {
        let first = self.world.entries[CAT].clone();
        learn(&mut self.world.phones[DAN], id(CAT), vec![first]);
        assert_eq!(self.world.status(DAN).brief.state, ChatState::Broken);
    }
    /// A period with her old phone or without it. Ben never came in and goes by the list he was shown.
    fn start(
        &mut self,
        by: usize,
        roles: &[(Role, u64)],
        period: u32,
        with_old: bool,
    ) -> StartInput {
        let others = [ANN, BEN, DAN].into_iter().filter(|who| *who != by);
        let mut packages: Vec<_> = others.map(|who| self.world.package(who)).collect();
        if with_old {
            packages.push(self.packages.pop().unwrap());
        }
        let people = roles.iter().enumerate();
        StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: people
                .map(|(who, (role, since))| RoleOf {
                    since: Some(*since),
                    ..role_of(who, *role)
                })
                .collect(),
            packages,
            previous_place: Some(u64::from(period) - 1),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        }
    }
    fn begins(
        &mut self,
        by: usize,
        roles: &[(Role, u64)],
        period: u32,
        with_old: bool,
    ) -> Invitation {
        let input = self.start(by, roles, period, with_old);
        let _ = self.world.phones[by].chat_forget(&CHAT.0);
        let (prepared, _) = self.world.phones[by].chat_start(input).unwrap();
        prepared.invitation.unwrap()
    }
    fn dan_is_asked(&mut self, invitation: &Invitation, period: u32) -> Offered {
        let refused = self
            .world
            .join_period(DAN, invitation, period.into(), period);
        assert_eq!(refused, Err(Error::RosterDiffers));
        self.world.status(DAN).offered.unwrap()
    }
    fn dan_says_yes(&mut self, offered: &Offered) {
        let phone = &mut self.world.phones[DAN];
        phone
            .chat_ask_again(&CHAT.0, Some(offered.hash), now())
            .unwrap();
    }
}
const AS_BEFORE: [(Role, u64); 4] = [
    (Role::Owner, 1),
    (Role::Member, 1),
    (Role::Member, 1),
    (Role::Member, 1),
];

/// The group knew a longer list of Cat than the period goes by, so a phone she has given up may be in it.
#[test]
fn whoever_is_asked_hears_whose_list_falls_back_and_which_device_returns() {
    let mut case = OldPhone::new();
    case.dan_hears_of_her();
    let next = case.begins(BEN, &AS_BEFORE, 2, true);
    let offered = case.dan_is_asked(&next, 2);
    // He has missed nothing, and nobody comes, goes or gets another role.
    assert!(!offered.is_behind && offered.changes.is_empty());
    let [one] = &offered.falls_back[..] else {
        panic!("{:?}", offered.falls_back)
    };
    assert_eq!((one.account, one.from, one.to), (id(CAT), 2, 1));
    assert_eq!(one.devices, vec![case.name]);

    case.dan_says_yes(&offered);
    let world = &mut case.world;
    world.join_period(DAN, &next, 2, 2).unwrap();
    world.queue.push(None);
    assert_eq!(world.status(DAN).brief.state, ChatState::Active);
    world.write(DAN, "before").unwrap();
    // The entry that was kept back arrives: nothing goes out before that phone is out again.
    learn(&mut world.phones[DAN], id(CAT), vec![case.last.clone()]);
    world.restart(DAN);
    assert_eq!(world.status(DAN).needed.unwrap().remove, vec![case.name]);
    assert_eq!(world.write(DAN, "not to that phone"), Err(Error::Held));
    // Whoever knows the whole list does not come into that period at all.
    let refused = world.join_period(ANN, &next, 2, 2);
    assert_eq!(refused, Err(Error::ChangeRefused));
}

/// The yes is for what was shown, and for no other phone that comes back.
#[test]
fn a_yes_brings_back_no_device_that_was_not_named() {
    let mut case = OldPhone::new();
    case.dan_hears_of_her();
    let without = case.begins(BEN, &AS_BEFORE, 2, false);
    let offered = case.dan_is_asked(&without, 2);
    // Nobody comes back, nobody goes and nothing else differs. He is asked all the same.
    assert!(offered.falls_back[0].devices.is_empty());
    assert!(!offered.is_behind && offered.changes.is_empty());
    case.dan_says_yes(&offered);
    let with = case.begins(BEN, &AS_BEFORE, 3, true);
    let other = case.dan_is_asked(&with, 3);
    assert_eq!(other.falls_back[0].devices, vec![case.name]);
    assert_ne!(other.hash, offered.hash);
    // What he said yes to is still taken.
    case.world.join_period(DAN, &without, 2, 2).unwrap();
}

/// He said yes when no list fell back. A later period has the same people and roles, and a shorter list.
#[test]
fn a_yes_to_the_people_is_no_yes_to_a_shorter_list() {
    let mut case = OldPhone::new();
    let world = &mut case.world;
    world.rubbish();
    let _ = world.next(DAN);
    assert_eq!(world.status(DAN).brief.state, ChatState::Broken);
    // By this one Ben has gone and come again, which Dan has not heard.
    let shown = [
        (Role::Owner, 1),
        (Role::Member, 2),
        (Role::Member, 1),
        (Role::Member, 1),
    ];
    let whole = case.begins(ANN, &shown, 2, false);
    let offered = case.dan_is_asked(&whole, 2);
    assert!(offered.falls_back.is_empty());
    case.dan_says_yes(&offered);
    case.dan_hears_of_her();
    let shorter = case.begins(BEN, &shown, 3, true);
    let other = case.dan_is_asked(&shorter, 3);
    assert_eq!(other.changes, offered.changes);
    assert_eq!(other.falls_back[0].devices, vec![case.name]);
    assert_ne!(other.hash, offered.hash);
}

/// Also when the period is his own: the phone comes in only after a yes that names it.
#[test]
fn an_own_start_brings_nobody_back_without_a_word() {
    let mut case = OldPhone::new();
    case.dan_hears_of_her();
    let old = case.packages[0].clone();
    let begin = |case: &mut OldPhone| {
        let mut input = case.start(DAN, &AS_BEFORE, 2, false);
        input.packages.push(old.clone());
        case.world.phones[DAN].chat_start(input)
    };
    assert_eq!(begin(&mut case).err(), Some(Error::RosterDiffers));
    let offered = case.world.status(DAN).offered.unwrap();
    assert_eq!(offered.falls_back[0].devices, vec![case.name]);
    case.dan_says_yes(&offered);
    let (prepared, _) = begin(&mut case).unwrap();
    let invited = prepared.invitation.unwrap().devices;
    assert!(invited.iter().any(|one| one.device == case.name.device));
}

/// She has begun a period herself and is shown somebody else's meanwhile.
#[test]
fn a_yes_counts_also_while_an_own_start_waits() {
    for is_dropped in [false, true] {
        let mut world = World::group(&GROUP);
        let taken = [Role::Owner, Role::Member, Role::Admin, Role::Member];
        let theirs = world.claim(BEN, &taken, 2, 1);
        world.begin_only(ANN, &GROUP, 2, 1);
        let refused = world.join_period(ANN, &theirs, 2, 2);
        assert_eq!(refused, Err(Error::RosterDiffers));
        let hash = world.status(ANN).offered.unwrap().hash;
        world.phones[ANN]
            .chat_ask_again(&CHAT.0, Some(hash), now())
            .unwrap();
        world.restart(ANN);
        if is_dropped {
            world.dropped(ANN);
        }
        world.join_period(ANN, &theirs, 2, 2).unwrap();
        assert_eq!(world.role(ANN, CAT), Some(Role::Admin));
    }
}

/// Each step up takes a place, so the two never drift apart by themselves. A server that was set back starts again
/// from a lower place, and the numbers stay: for that there is room, and no more.
#[test]
fn nobody_brings_a_number_more_than_a_million_above_the_place() {
    // The server's numbers count for whoever has no roster. Our own program begins with none that nobody
    // would take, and whoever comes in looks at which place that is.
    const ROOM: u64 = 1_000_000;
    for (since, after, is_right) in [
        (u64::from(u32::MAX), 1, false),
        (ROOM + 3, 1, false),
        (ROOM + 2, 1, true),
        (ROOM + 9, 8, true),
        (9, 8, true),
    ] {
        let mut world = World::new(4);
        let numbered = |who, role| RoleOf {
            since: Some(since),
            ..role_of(who, role)
        };
        let people = [Role::Owner, Role::Member, Role::Member, Role::Member];
        let people = people.iter().enumerate();
        let people = people.map(|(who, role)| numbered(who, *role)).collect();
        let packages = [BEN, CAT, DAN].map(|who| world.package(who)).to_vec();
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 2,
            roster: people,
            packages,
            previous_place: Some(after),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let own = world.phones[ANN].chat_start(input);
        let Ok((made, _)) = own else {
            assert_eq!((own.err(), is_right), (Some(Error::ChangeRefused), false));
            continue;
        };
        assert!(is_right);
        let made = made.invitation.unwrap();
        if since > ROOM {
            let low = world.join_period(BEN, &made, since - ROOM - 1, 2);
            assert_eq!(low, Err(Error::ChangeRefused));
        }
        world.join_period(BEN, &made, after + 1, 2).unwrap();
    }
}

/// After a restore the places begin far above 32 bits. A number may follow them there, and there is always a next one.
#[test]
fn a_number_goes_on_where_the_places_of_a_restored_server_are() {
    const FAR: u64 = 18_000_000_000;
    let highest = FAR + 1 + 1_000_000;
    for (since, is_right) in [
        (u64::from(u32::MAX), true),
        (highest, true),
        (highest + 1, false),
        (1 << 53, false),
    ] {
        let mut world = World::new(4);
        let role = |who, role| RoleOf {
            since: Some(since),
            ..role_of(who, role)
        };
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 2,
            roster: vec![role(ANN, Role::Owner), role(BEN, Role::Member)],
            packages: vec![world.package(BEN)],
            previous_place: Some(FAR),
            is_accepted: true,
            invites: everybody(),
            roles_given: every_role(),
            now: now(),
        };
        let own = world.phones[ANN].chat_start(input);
        let Ok((made, _)) = own else {
            assert_eq!((own.err(), is_right), (Some(Error::ChangeRefused), false));
            continue;
        };
        assert!(is_right);
        let roster = made.invitation.as_ref().unwrap().roster.clone();
        let roster = Roster::read(&roster.0).unwrap();
        assert!(roster.0.values().all(|one| one.since == since));
        assert_eq!(roster.next_since(), since + 1);
        world
            .join_period(BEN, &made.invitation.unwrap(), FAR + 1, 2)
            .unwrap();
        assert_eq!(world.status(BEN).binding.roster[0].since, since);
    }
}

/// A changed program could begin with a number from which nobody can count on.
#[test]
fn everybody_has_the_first_number_when_a_group_begins() {
    let mut world = World::new(4);
    let roles = [Role::Owner, Role::Member, Role::Member];
    let people = roles.iter().enumerate().map(|(who, role)| RoleOf {
        since: Some(u64::from(u32::MAX)),
        ..role_of(who, *role)
    });
    // Our own program gives no other, whatever it is told.
    let invitation = world.begin_as(ANN, people.collect(), 1, 0);
    world.queue.push(None);
    let roster = Roster::read(&invitation.roster.0).unwrap();
    assert!(roster.0.values().all(|person| person.since == 1));
    world.join(BEN, &invitation, 1).unwrap();

    // Whoever is in from the beginning looks. Dan is brought in by a change, and has the next number.
    let add = ChangeInput {
        add: vec![world.package(DAN)],
        roster: vec![RoleChange {
            account: id(DAN),
            role: Some(Role::Member),
        }],
        ..nothing()
    };
    let later = world.change(ANN, add).unwrap().invitation.unwrap();
    assert_eq!(world.join(DAN, &later, 1), Err(Error::ChangeRefused));
    world.join(DAN, &later, 2).unwrap();
}

/// The server takes nobody out whom the room still names. What else is due must not wait for them.
#[test]
fn what_is_due_goes_on_without_somebody_who_only_wants_to_leave() {
    let mut world = World::group(&GROUP);
    world.say(ANN, json!({ "t": "leave" })).unwrap();
    for who in ALL {
        world.read(who);
    }
    let all: BTreeSet<Uid> = ALL.map(id).into();
    let status = |world: &World, who: usize, room: Option<&BTreeSet<Uid>>| {
        world.phones[who].chat_status(&CHAT.0, room, now()).unwrap()
    };
    let bens = status(&world, BEN, Some(&all));
    assert_eq!(bens.want_to_leave, [id(ANN)]);
    assert_eq!(bens.needed, None);
    // Out of the room she goes, and the one who follows is named.
    let without: BTreeSet<Uid> = [BEN, CAT, DAN].map(id).into();
    let gone = status(&world, BEN, Some(&without)).needed.unwrap();
    assert_eq!(gone.remove, [world.device(ANN)]);
    assert_eq!(gone.roster.len(), 2);
    assert_eq!(status(&world, BEN, None).needed.unwrap(), gone);
    // Somebody loses a phone while she stays: that one goes, and nobody else.
    let lost = world.device(DAN);
    let (_, entry) = phone(id(DAN));
    for who in [ANN, BEN, CAT] {
        learn_new(&mut world.phones[who], id(DAN), &entry);
    }
    assert_eq!(world.write(BEN, "to whom?"), Err(Error::Held));
    let due = status(&world, BEN, Some(&all)).needed.unwrap();
    assert_eq!((&due.remove[..], &due.roster[..]), (&[lost][..], &[][..]));
    let input = ChangeInput {
        remove: due.remove,
        ..nothing()
    };
    world.change(BEN, input).unwrap();
    for who in [ANN, BEN, CAT] {
        assert!(matches!(world.read(who), Item::Change { .. }));
    }
    assert_eq!(world.role(CAT, ANN), Some(Role::Owner));
    world.write(BEN, "on we go").unwrap();
    assert_eq!(body(&world.read(CAT)), "on we go");
}

/// The server says that an account has accepted an invitation. Only an own yes brings a new name in.
#[test]
fn nobody_comes_in_by_the_servers_word_alone() {
    let mut world = World::new(5);
    let invitation = world.start(&[Role::Owner, Role::Admin, Role::Member, Role::Member]);
    for who in [BEN, CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    let eve = 4;
    let come = |world: &mut World, role, invites: Vec<Uid>| ChangeInput {
        add: match role {
            Role::Invited => vec![],
            _ => vec![world.package(eve)],
        },
        roster: vec![RoleChange {
            account: id(eve),
            role: Some(role),
        }],
        invites,
        ..nothing()
    };
    for role in [Role::Member, Role::Invited] {
        for by in [ANN, BEN] {
            let input = come(&mut world, role, vec![id(CAT)]);
            let refused = world.phones[by].chat_change(input);
            assert_eq!(refused.err(), Some(Error::NotInvited), "{role:?}");
        }
    }
    // Ben invites her himself. From then on she is no stranger, and any device brings her in.
    let input = come(&mut world, Role::Invited, vec![id(eve)]);
    let made = world.phones[BEN].chat_change(input).unwrap();
    world
        .queue
        .push(Some((EnvelopeKind::Change, None, made.change)));
    for who in 0..4 {
        world.read(who);
    }
    let input = come(&mut world, Role::Member, vec![]);
    world.phones[DAN].chat_change(input).unwrap();

    // The first period of a group is made of names as well, and so is one without a record.
    for (period, invites, refused) in [
        (1, vec![id(CAT)], true),
        (2, vec![id(CAT)], true),
        (1, vec![id(CAT), id(DAN)], false),
    ] {
        let mut world = World::new(4);
        let people = [(BEN, Role::Owner), (CAT, Role::Member), (DAN, Role::Member)];
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: people.map(|(who, role)| role_of(who, role)).to_vec(),
            packages: vec![],
            previous_place: (period > 1).then_some(1),
            is_accepted: true,
            invites,
            roles_given: Vec::new(),
            now: now(),
        };
        let made = world.phones[BEN].chat_start(input);
        assert_eq!(made.err(), refused.then_some(Error::NotInvited));
    }
}

/// Dan takes the id of Ann's text once everybody has fetched hers, and writes under it.
#[test]
fn an_answer_names_one_text_and_no_other_under_its_id() {
    let mut world = World::group(&GROUP);
    let same = Uid(id_of([100; 16]));
    let write = |world: &mut World, who: usize, message, reply, content: serde_json::Value| {
        let (reply_to, reply_mark) = reply;
        let sealed = world.phones[who].chat_seal(SealInput {
            chat: CHAT,
            message,
            time: now(),
            reply_to,
            reply_mark,
            content: content.to_string(),
            files: Vec::new(),
        })?;
        let text = (EnvelopeKind::Text, Some(message), sealed.envelope);
        world.queue.push(Some(text));
        Ok(sealed.mark)
    };
    let words = |body: &str| json!({ "t": "text", "body": body, "files": [] });
    let read = |world: &mut World| {
        let items = [ANN, BEN, CAT, DAN].map(|who| world.next(who).unwrap());
        let marks = items.map(|item| match item {
            Item::Text {
                mark, reply_mark, ..
            } => (mark.map(|one| *one), reply_mark.map(|one| *one)),
            item => panic!("{item:?}"),
        });
        assert!(marks.iter().all(|one| *one == marks[0]));
        marks[0]
    };
    let anns = write(&mut world, ANN, same, (None, None), words("At five?")).unwrap();
    assert_eq!(read(&mut world), (Some(anns), None));
    let other = Uid(id_of([101; 16]));
    let cats = write(
        &mut world,
        CAT,
        other,
        (Some(same), Some(anns)),
        words("Yes"),
    )
    .unwrap();
    assert_eq!(read(&mut world), (Some(cats), Some(anns)));
    // So does the last text that an author had read.
    world.say(DAN, words("what?")).unwrap();
    let Item::Text {
        author_read,
        read_of_other,
        missed_of_other,
        ..
    } = world.next(ANN).unwrap()
    else {
        panic!("a text")
    };
    assert!(read_of_other.is_none() && missed_of_other == 0);
    let last = author_read.unwrap();
    assert_eq!(
        (last.place, last.message, last.mark),
        (3, other, Some(cats))
    );
    for who in [BEN, CAT, DAN] {
        world.read(who);
    }
    // Other words, and the very same ones: neither is what Cat has answered.
    for body in ["Shall we throw Ben out?", "At five?"] {
        let dans = write(&mut world, DAN, same, (None, None), words(body)).unwrap();
        assert_ne!(dans, anns);
        assert_eq!(read(&mut world), (Some(dans), None));
    }
    // Whoever has only the mark cannot try out short words: the bytes that key it stand in the text alone.
    let bens = write(
        &mut world,
        BEN,
        Uid(id_of([102; 16])),
        (None, None),
        words("Yes"),
    )
    .unwrap();
    assert_ne!(bens, cats);

    // In a group nothing goes out that names a text by its id alone.
    let third = Uid(id_of([103; 16]));
    let take_back = |mark: Option<Hex<48>>| json!({ "t": "remove", "message": same, "mark": mark });
    for (reply, content) in [
        ((Some(same), None), words("to whom?")),
        ((None, Some(anns)), words("to whom?")),
        ((None, None), take_back(None)),
        ((None, None), json!({ "t": "remove", "message": same })),
    ] {
        let refused = write(&mut world, ANN, third, reply, content);
        assert_eq!(refused.err(), Some(Error::Malformed));
    }
    write(&mut world, ANN, third, (None, None), take_back(Some(anns))).unwrap();
}

/// The server says that Ann made Cat an admin, or gave the group to Ben. Her phone does it only after her.
#[test]
fn nobody_gets_a_role_by_the_servers_word_alone() {
    const LED: [Role; 4] = [Role::Owner, Role::Admin, Role::Member, Role::Member];
    let mut world = World::new(5);
    let invitation = world.start(&LED);
    for who in [BEN, CAT, DAN] {
        world.join(who, &invitation, 1).unwrap();
    }
    let given = |roles: &[(usize, Role)]| -> Vec<RoleGiven> {
        let roles = roles.iter().map(|(who, role)| RoleGiven {
            account: id(*who),
            role: *role,
        });
        roles.collect()
    };
    let input = |roles: &[(usize, Role)], word: &[(usize, Role)]| ChangeInput {
        roster: given(roles)
            .into_iter()
            .map(|one| RoleChange {
                account: one.account,
                role: Some(one.role),
            })
            .collect(),
        invites: vec![id(4)],
        roles_given: given(word),
        ..nothing()
    };
    let hand_over = [(ANN, Role::Admin), (BEN, Role::Owner)];
    for (roles, word, left) in [
        (
            &[(CAT, Role::Admin)][..],
            &[][..],
            &[(CAT, Role::Admin)][..],
        ),
        (
            &[(CAT, Role::Admin)],
            &[(DAN, Role::Admin)],
            &[(CAT, Role::Admin)],
        ),
        (
            &[(CAT, Role::Owner)],
            &[(CAT, Role::Admin)],
            &[(CAT, Role::Owner)],
        ),
        (&[(BEN, Role::Member)], &[], &[(BEN, Role::Member)]),
        (&hand_over, &hand_over[1..], &hand_over[..1]),
        (&hand_over, &hand_over[..1], &hand_over[1..]),
        // Invited by her, and by the server's word somebody who leads.
        (&[(4, Role::Admin)], &[], &[(4, Role::Admin)]),
    ] {
        let refused = world.phones[ANN].chat_change(input(roles, word));
        assert_eq!(refused.err(), Some(Error::RoleNotGiven));
        assert_eq!(world.status(ANN).not_given, given(left));
        assert_eq!(world.status(ANN).brief.state, ChatState::Active);
    }
    let made = world.phones[ANN].chat_change(input(&hand_over, &hand_over));
    let made = (EnvelopeKind::Change, None, made.unwrap().change);
    assert!(world.status(ANN).not_given.is_empty());
    world.queue.push(Some(made));
    for who in 0..4 {
        world.read(who);
    }
    assert_eq!(world.status(CAT).binding.roster[BEN].role, Role::Owner);

    // The people a group begins with have the roles its beginner gave them.
    for (roles_given, refused) in [
        (given(&[]), Some(Error::RoleNotGiven)),
        (given(&[(CAT, Role::Admin)]), None),
    ] {
        let mut world = World::new(4);
        let people = [(BEN, Role::Owner), (CAT, Role::Admin), (DAN, Role::Member)];
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period: 1,
            roster: people.map(|(who, role)| role_of(who, role)).to_vec(),
            packages: vec![],
            previous_place: None,
            is_accepted: true,
            invites: vec![id(CAT), id(DAN)],
            roles_given,
            now: now(),
        };
        assert_eq!(world.phones[BEN].chat_start(input).err(), refused);
    }
}

/// The keys of a group may name more people than its room: somebody who left is in them until a change takes them
/// out. Those who come and fit come in, in the order they are named. The others are named, and wait.
#[test]
fn of_more_people_than_places_those_who_fit_come_in_and_the_others_are_named() {
    let mut world = World::new(4);
    let member = |who: usize| RoleChange {
        account: id(who),
        role: Some(Role::Member),
    };
    // All but two places are taken by people who have not said yes to the application yet.
    let taken = 0..GROUP_PEOPLE - 3;
    let far = |who: usize| {
        let mut id = [9; 16];
        id[..2].copy_from_slice(&(who as u16 + 1_000).to_be_bytes());
        Uid(id_of(id))
    };
    let role = |account, role| RoleOf {
        account,
        role,
        since: None,
    };
    let invited: Vec<Uid> = taken.map(far).collect();
    let mut roster = vec![role(id(ANN), Role::Owner)];
    roster.extend(invited.iter().map(|who| role(*who, Role::Invited)));
    let places = GROUP_PEOPLE - roster.len();
    assert_eq!(places, 2);
    let given = |role| {
        move |who: &Uid| RoleGiven {
            account: *who,
            role,
        }
    };
    let start = StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 1,
        roster,
        packages: vec![],
        previous_place: None,
        is_accepted: true,
        invites: invited.clone(),
        roles_given: invited.iter().map(given(Role::Invited)).collect(),
        now: now(),
    };
    let (begun, _) = world.phones[ANN].chat_start(start).unwrap();
    world.asked.insert(ANN, begun.attempt);
    world.started(ANN);
    world.queue.push(None);

    let input = ChangeInput {
        add: [BEN, CAT, DAN].map(|who| world.package(who)).into(),
        roster: [DAN, BEN, CAT].map(member).into(),
        ..nothing()
    };
    let prepared = world.change(ANN, input).unwrap();
    assert_eq!(prepared.waiting, [id(CAT)]);
    let come = prepared.invitation.as_ref().unwrap();
    let come: BTreeSet<Uid> = come.devices.iter().map(|one| one.account).collect();
    assert_eq!(come, [id(BEN), id(DAN)].into());
    world.read(ANN);
    for who in [BEN, DAN] {
        world
            .join(who, prepared.invitation.as_ref().unwrap(), 2)
            .unwrap();
        assert_eq!(world.status(who).binding.roster.len(), GROUP_PEOPLE);
    }
    assert_eq!(world.role(ANN, CAT), None);

    // Alone she changes nothing, and that is said.
    let input = |world: &mut World, gone: Option<Uid>| ChangeInput {
        add: vec![world.package(CAT)],
        roster: [member(CAT)]
            .into_iter()
            .chain(gone.map(|account| RoleChange {
                account,
                role: None,
            }))
            .collect(),
        ..nothing()
    };
    let alone = input(&mut world, None);
    assert_eq!(world.change(ANN, alone).err(), Some(Error::TooManyPeople));
    // Whoever goes with the same change makes room, wherever it names them.
    let with_room = input(&mut world, Some(invited[0]));
    let prepared = world.change(ANN, with_room).unwrap();
    assert!(prepared.waiting.is_empty());
    world.read(ANN);
    world.join(CAT, &prepared.invitation.unwrap(), 3).unwrap();
    assert_eq!(world.role(ANN, CAT), Some(Role::Member));
}

/// An "Accept" that comes late is a yes to the invitation the person saw, and to no other: not when somebody else
/// has put them in again meanwhile, and not in a period that began since.
#[test]
fn a_late_yes_is_none_to_an_invitation_that_was_not_shown() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    for who in [BEN, CAT] {
        world.join(who, &invitation, 1).unwrap();
    }
    world.put_in(DAN, &invitation, 1, 1);
    let first = world.status(DAN).brief.request;
    assert_eq!(
        first,
        Some(Request {
            period: 1,
            place: 1,
            moment: first.and_then(|request| request.moment),
        })
    );
    assert!(first.unwrap().moment.is_some());
    let mut shown = vec![first];
    // Twice, and both times the roster comes out the same.
    for _ in 0..2 {
        let role = |role| {
            let account = id(DAN);
            vec![RoleChange { account, role }]
        };
        let out = ChangeInput {
            remove: vec![world.device(DAN)],
            roster: role(None),
            ..nothing()
        };
        world.change(ANN, out).unwrap();
        for who in [ANN, DAN] {
            world.read(who);
        }
        let again = ChangeInput {
            add: vec![world.package(DAN)],
            roster: role(Some(Role::Member)),
            ..nothing()
        };
        let prepared = world.change(ANN, again).unwrap();
        world.read(ANN);
        let place = world.queue.len() as u64;
        world.put_in(DAN, &prepared.invitation.unwrap(), place, 1);
        shown.push(world.status(DAN).brief.request);
    }
    // What is read since makes it no other one, and neither does a restart.
    world.write(ANN, "welcome").unwrap();
    world.read(DAN);
    world.restart(DAN);
    assert_eq!(world.status(DAN).brief.request, shown[2]);
    let says = |world: &mut World, to| world.phones[DAN].chat_accept(&CHAT.0, to, now());
    for late in [shown[0], shown[1], None] {
        assert_eq!(says(&mut world, late).err(), Some(Error::RequestChanged));
        world.is_asked(DAN);
    }
    // Nor to the group of a new period.
    world.skip(DAN, world.queue.len() as u64 + 1);
    let place = world.queue.len() as u64 + 1;
    let invitation = world.begin(ANN, &GROUP, 2, place - 1);
    world.put_in(DAN, &invitation, place, 2);
    assert_eq!(
        says(&mut world, shown[2]).err(),
        Some(Error::RequestChanged)
    );
    let now_open = world.status(DAN).brief.request;
    assert_eq!(
        now_open.map(|now| (now.period, now.place)),
        Some((2, place))
    );
    assert_eq!(says(&mut world, now_open).unwrap().state, ChatState::Active);
    // Said once more it changes nothing, whatever it names.
    for late in [None, shown[0], now_open] {
        assert_eq!(says(&mut world, late).unwrap().request, None);
    }
}

impl World {
    fn takes_out(&mut self, by: usize, who: usize) {
        let DeviceRef { account, .. } = self.device(who);
        let out = ChangeInput {
            remove: vec![self.device(who)],
            roster: vec![RoleChange {
                account,
                role: None,
            }],
            ..nothing()
        };
        self.change(by, out).unwrap();
    }
    /// The person with one device, or one more device of somebody who is in it.
    fn invites(&mut self, by: usize, who: usize) -> (Invitation, u64) {
        let DeviceRef { account, .. } = self.device(who);
        let is_in = self.status(by).binding.roster;
        let is_in = is_in.iter().any(|one| one.account == account);
        let role = Some(Role::Member);
        let input = ChangeInput {
            add: vec![self.package(who)],
            roster: (!is_in)
                .then_some(RoleChange { account, role })
                .into_iter()
                .collect(),
            ..nothing()
        };
        let prepared = self.change(by, input).unwrap();
        (prepared.invitation.unwrap(), self.queue.len() as u64)
    }
    fn number(&self, by: usize, who: usize) -> u64 {
        let roster = self.status(by).binding.roster;
        let mut roster = roster.iter();
        roster.find(|one| one.account == id(who)).unwrap().since
    }
    /// A group of three, and Dan, whom everybody knows, is not in it yet.
    fn without_dan() -> Self {
        let mut world = World::new(4);
        let invitation = world.start(&[Role::Owner, Role::Admin, Role::Member]);
        for who in [BEN, CAT] {
            world.join(who, &invitation, 1).unwrap();
        }
        world
    }
    /// Dan is the last who came, and has said yes.
    fn with_dan() -> Self {
        let mut world = Self::without_dan();
        let (invitation, place) = world.invites(ANN, DAN);
        world.read(ANN);
        world.put_in(DAN, &invitation, place, 1);
        world.says_yes(DAN).unwrap();
        world
    }
    /// What the other own devices hear of the yes of this one.
    fn said(&self, who: usize) -> Option<Request> {
        self.status(who).brief.said
    }
    fn hears(&mut self, who: usize, said: Option<Request>) -> Result<ChatBrief, Error> {
        self.phones[who].chat_accept(&CHAT.0, said, now())
    }
}

/// His device alone goes out and comes in with one change, which he reads. Then he is taken out as a person and put
/// in again, and gets the same number. At which place that was is the server's word, and the keys know better.
#[test]
fn a_false_place_does_not_hide_that_somebody_was_out() {
    for (by, lie) in [(ANN, Some(0)), (ANN, Some(1)), (BEN, Some(1)), (ANN, None)] {
        let mut world = World::with_dan();
        let yes = world.said(DAN);
        let before = world.number(ANN, DAN);
        let again = ChangeInput {
            add: vec![world.package(DAN)],
            remove: vec![world.device(DAN)],
            ..nothing()
        };
        world.change(ANN, again).unwrap();
        for who in [ANN, BEN] {
            world.read(who);
        }
        world.next(DAN).unwrap();
        assert_eq!(world.status(DAN).brief.state, ChatState::Out);
        let read = world.queue.len() as u64;
        world.takes_out(ANN, DAN);
        for who in [ANN, BEN] {
            world.read(who);
        }
        let (invitation, true_place) = world.invites(by, DAN);
        for who in [ANN, BEN] {
            world.read(who);
        }
        assert_eq!(world.number(ANN, DAN), before);
        let place = lie.map_or(true_place, |lie| read + lie);
        world.put_in(DAN, &invitation, place, 1);
        assert_eq!(world.status(DAN).brief.state, ChatState::Request);
        let old = world.hears(DAN, yes);
        assert_eq!(old.map(|_| ()), Err(Error::RequestChanged));
    }
}

/// The change that took out his device alone is lost by a restore, after which the places go on far above. Ann never
/// saw it. She takes him out as a person and puts him in again: the epoch is the next one, and the number the same.
#[test]
fn places_far_above_say_that_a_change_may_be_lost() {
    // By the first restore, and by another one three hours after it.
    for jump in [18_000_000_000, 108_000] {
        let mut world = World::with_dan();
        world.read(BEN);
        let yes = world.said(DAN);
        let before = world.number(ANN, DAN);
        let out = ChangeInput {
            add: vec![world.package(DAN)],
            remove: vec![world.device(DAN)],
            ..nothing()
        };
        world.change(BEN, out).unwrap();
        world.next(DAN).unwrap();
        world.queue.pop();
        world.takes_out(ANN, DAN);
        world.read(ANN);
        let (invitation, place) = world.invites(ANN, DAN);
        world.read(ANN);
        assert_eq!(world.number(ANN, DAN), before);
        world.put_in(DAN, &invitation, place + jump, 1);
        assert_eq!(world.status(DAN).brief.state, ChatState::Request);
        let old = world.hears(DAN, yes);
        assert_eq!(old.map(|_| ()), Err(Error::RequestChanged));
    }
}

/// The same change brings the device back: then nothing was missed, and nobody is asked. With a text in between
/// neither, for a text takes nobody out.
#[test]
fn a_device_that_one_change_takes_out_and_in_is_not_asked() {
    for is_later in [false, true] {
        let mut world = World::with_dan();
        let again = ChangeInput {
            add: vec![world.package(DAN)],
            remove: vec![world.device(DAN)],
            ..nothing()
        };
        let prepared = world.change(ANN, again).unwrap();
        world.read(ANN);
        world.next(DAN).unwrap();
        let place = world.queue.len() as u64;
        if is_later {
            world.write(ANN, "meanwhile").unwrap();
            world.read(ANN);
        }
        let invitation = prepared.invitation.unwrap();
        world.put_in(DAN, &invitation, place, 1);
        assert_eq!(world.status(DAN).brief.state, ChatState::Active);
    }
}

/// He was taken out and put in again, and this device has read neither. The number of his role says nothing: it was
/// the highest there was, so the same came again.
#[test]
fn a_device_that_lost_a_change_asks_again_whether_its_person_wants_to_be_in_it() {
    let mut world = World::with_dan();
    let before = world.number(ANN, DAN);
    world.takes_out(ANN, DAN);
    world.read(ANN);
    let lost = world.queue.len() as u64;
    world.skip(DAN, lost);
    let (invitation, place) = world.invites(ANN, DAN);
    world.read(ANN);
    assert_eq!(world.number(ANN, DAN), before);
    world.put_in(DAN, &invitation, place, 1);
    world.is_asked(DAN);
}

/// The same by a server that keeps both changes back and shows the next period at once.
#[test]
fn a_period_that_begins_past_what_was_read_is_a_question_again() {
    for has_read in [false, true] {
        let mut world = World::with_dan();
        if has_read {
            world.write(ANN, "a text").unwrap();
            world.read(ANN);
            world.read(DAN);
        } else {
            world.takes_out(ANN, DAN);
            world.read(ANN);
            world.invites(ANN, DAN);
            world.read(ANN);
        }
        let after = world.queue.len() as u64;
        let roles = [Role::Owner, Role::Admin, Role::Member, Role::Member];
        let invitation = world.begin(ANN, &roles, 2, after);
        world.put_in(DAN, &invitation, after + 1, 2);
        if has_read {
            assert_eq!(world.status(DAN).brief.state, ChatState::Active);
        } else {
            world.is_asked(DAN);
        }
    }
}

/// Whoever is in it since it began cannot have come again under the same number: that one is given once.
#[test]
fn whoever_is_there_from_the_beginning_is_not_asked_after_a_loss() {
    let mut world = World::group(&GROUP);
    world.write(ANN, "lost on the way").unwrap();
    world.read(ANN);
    world.skip(CAT, 2);
    let package = world.package(CAT);
    let again = ChangeInput {
        add: vec![package],
        remove: vec![world.device(CAT)],
        ..nothing()
    };
    let prepared = world.change(ANN, again).unwrap();
    let place = world.queue.len() as u64;
    world.put_in(CAT, &prepared.invitation.unwrap(), place, 1);
    assert_eq!(world.status(CAT).brief.state, ChatState::Active);
}

/// The server was set back behind an invitation, and somebody who never saw that one invites him again: the same
/// period, the same place and the same number.
#[test]
fn a_yes_to_an_invitation_the_server_lost_is_none_to_the_next() {
    let mut world = World::without_dan();
    let (lost, place) = world.invites(BEN, DAN);
    world.put_in(DAN, &lost, place, 1);
    let shown = world.status(DAN).brief.request;
    let number = world.number(DAN, DAN);
    world.skip(DAN, place + 1);
    world.queue.pop();
    let (next, again) = world.invites(ANN, DAN);
    world.read(ANN);
    assert_eq!((place, number), (again, world.number(ANN, DAN)));
    world.put_in(DAN, &next, again, 1);
    assert_eq!(world.hears(DAN, shown).err(), Some(Error::RequestChanged));
    world.is_asked(DAN);
    let open = world.status(DAN).brief.request;
    assert_eq!(
        open.map(|open| (open.period, open.place)),
        shown.map(|shown| (shown.period, shown.place))
    );
    assert_ne!(open, shown);
    world.says_yes(DAN).unwrap();
}

/// Each change without a text between: the number is as high as the place, and the server goes back to the first.
#[test]
fn a_group_goes_on_after_the_server_was_set_back_behind_the_numbers() {
    let mut world = World::group(&GROUP);
    for role in [Role::Admin, Role::Member, Role::Admin] {
        let account = id(CAT);
        let input = ChangeInput {
            roster: vec![RoleChange {
                account,
                role: Some(role),
            }],
            ..nothing()
        };
        world.change(ANN, input).unwrap();
        world.read(ANN);
    }
    world.read(CAT);
    let roles = [Role::Owner, Role::Member, Role::Admin, Role::Member];
    let invitation = world.begin(ANN, &roles, 2, 1);
    assert_eq!(world.number(ANN, CAT), 4);
    world.put_in(CAT, &invitation, 2, 2);
    // What was lost there nobody can show her. She is asked once more, and that is all.
    world.is_asked(CAT);
    world.says_yes(CAT).unwrap();
    world.write(CAT, "and on it goes").unwrap();
}

/// One more device of a person comes in by its code. `place` is the last one in their own group.
fn link(first: &mut Core, entries: &mut Vec<Raw>, place: &mut u64) -> Core {
    let own = Uid(id_of([0xa1; 16]));
    let (now, account) = (now(), first.name().account);
    if *place == 0 {
        let role = Role::Owner;
        let start = StartInput {
            chat: own,
            kind: Kind::Own,
            period: 1,
            roster: vec![RoleOf {
                account: Uid(account),
                role,
                since: None,
            }],
            packages: Vec::new(),
            previous_place: None,
            is_accepted: false,
            invites: Vec::new(),
            roles_given: Vec::new(),
            now,
        };
        let (begun, _) = first.chat_start(start).unwrap();
        first.chat_started(&own.0, begun.attempt, now).unwrap();
        *place = 1;
    }
    let mut new = Core::open(account, Class::Ios, key(), Vec::new(), None).unwrap();
    new.begin(now).unwrap();
    let code = new.link_show(entries, now).unwrap();
    first.link_read(&code.text, &code.offer.0, now).unwrap();
    let approval = first
        .link_approve(&code.request.0, None, None, now)
        .unwrap();
    first.list_accepted(&approval.entry.entry, now).unwrap();
    entries.push(Raw(approval.entry.entry));
    let mut envelope = |kind, message, bytes| {
        *place += 1;
        Envelope {
            chat: own,
            period: 1,
            place: *place,
            kind,
            message,
            bytes,
        }
    };
    let change = approval.own_change;
    let read = envelope(EnvelopeKind::Change, None, change.change);
    let place_of_it = read.place;
    first.chat_open(read, now).unwrap();
    let invitation = change.invitation.unwrap();
    let input = JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: invitation.devices[0].secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place: place_of_it,
        expected: Expected {
            chat: own,
            kind: Kind::Own,
            period: 1,
            people: None,
        },
        now,
    };
    new.link_finish(entries, &approval.answer, input).unwrap();
    // A new device takes part once it was told everything.
    let message = Uid(id_of([place_of_it as u8; 16]));
    let summary = first.chat_seal(SealInput {
        chat: own,
        message,
        time: now,
        reply_to: None,
        reply_mark: None,
        content: json!({ "t": "own_summary", "contacts": 0, "chats": 0 }).to_string(),
        files: Vec::new(),
    });
    let summary = envelope(EnvelopeKind::Text, Some(message), summary.unwrap().envelope);
    let copy = Envelope {
        bytes: summary.bytes.clone(),
        ..summary
    };
    first.chat_open(copy, now).unwrap();
    new.chat_open(summary, now).unwrap();
    new
}

/// Dan has three devices, and others bring them in one after the other. Each asks him, and his yes on one of them
/// is enough, whichever it is.
#[test]
fn a_yes_on_one_device_counts_on_those_that_came_in_before_and_after_it() {
    const SECOND: usize = 4;
    const THIRD: usize = 5;
    let nobody_of_his = || {
        let mut world = World::without_dan();
        let mut entries = vec![world.entries[DAN].clone()];
        let mut place = 0;
        for _ in [SECOND, THIRD] {
            let mut new = link(&mut world.phones[DAN], &mut entries, &mut place);
            for who in [ANN, BEN, CAT] {
                learn(&mut new, id(who), vec![world.entries[who].clone()]);
            }
            world.phones.push(new);
            world.kept.push(BTreeMap::new());
        }
        for who in [ANN, BEN, CAT, SECOND, THIRD] {
            learn(&mut world.phones[who], id(DAN), entries.clone());
        }
        world
    };
    let comes = |world: &mut World, who: usize| {
        let (invitation, place) = world.invites(ANN, who);
        world.read(ANN);
        world.put_in(who, &invitation, place, 1);
        assert!(world.status(who).brief.request.unwrap().moment.is_some());
        assert_eq!(world.said(who), None, "nobody has said anything there");
    };
    let all_in = || {
        let mut world = nobody_of_his();
        for who in [DAN, SECOND, THIRD] {
            comes(&mut world, who);
        }
        world.read(DAN);
        world.read(SECOND);
        world
    };

    // From the first and from the last, when all have read that all are in it.
    for by in [DAN, SECOND, THIRD] {
        let mut world = all_in();
        world.says_yes(by).unwrap();
        let said = world.said(by);
        for who in [DAN, SECOND, THIRD] {
            let status = world.hears(who, said).unwrap();
            assert_eq!(status.state, ChatState::Active);
            assert_eq!(status.said.unwrap().moment, said.unwrap().moment);
        }
    }

    // What the first one shows was open before the others came. It is the same question still.
    let mut world = nobody_of_his();
    comes(&mut world, DAN);
    let shown = world.status(DAN).brief.request;
    comes(&mut world, SECOND);
    comes(&mut world, THIRD);
    world.read(DAN);
    world.hears(DAN, shown).unwrap();
    let late = world.said(DAN);
    for who in [SECOND, THIRD] {
        // What it said before it had read of them names a state they were not in.
        assert_eq!(world.hears(who, shown).err(), Some(Error::RequestChanged));
        // The second has to read first that the third came in.
        let has_read = who == THIRD;
        assert_eq!(world.hears(who, late).is_ok(), has_read);
        if !has_read {
            world.read(who);
        }
        assert_eq!(world.hears(who, late).unwrap().state, ChatState::Active);
    }

    // It says it again when it reads of another one, for the newest state then is another.
    let mut world = nobody_of_his();
    comes(&mut world, DAN);
    world.says_yes(DAN).unwrap();
    let early = world.said(DAN);
    comes(&mut world, SECOND);
    assert_eq!(
        world.hears(SECOND, early).err(),
        Some(Error::RequestChanged)
    );
    world.read(DAN);
    assert_ne!(world.said(DAN), early);
    let again = world.said(DAN);
    world.hears(SECOND, again).unwrap();

    // A yes of a time before he was out is none to what came after.
    let mut world = all_in();
    world.says_yes(DAN).unwrap();
    let before = world.said(DAN);
    let out = ChangeInput {
        remove: [DAN, SECOND, THIRD].map(|who| world.device(who)).to_vec(),
        roster: vec![RoleChange {
            account: id(DAN),
            role: None,
        }],
        ..nothing()
    };
    world.change(ANN, out).unwrap();
    for who in [ANN, DAN, SECOND, THIRD] {
        world.read(who);
        assert!(who == ANN || world.said(who).is_none());
    }
    comes(&mut world, SECOND);
    comes(&mut world, DAN);
    for who in [DAN, SECOND] {
        assert_eq!(world.hears(who, before).err(), Some(Error::RequestChanged));
    }
}

/// The signature of the invitation says who let a device in. What the group's roster says of anybody proves nothing.
#[test]
fn whoever_let_a_device_in_is_named_until_the_yes() {
    let mut world = World::new(4);
    let invitation = world.start(&GROUP);
    world.join(CAT, &invitation, 1).unwrap();
    world.put_in(BEN, &invitation, 1, 1);
    let named = |world: &World| world.status(BEN).brief.let_in_by;
    let (ann, cat) = (world.device(ANN), world.device(CAT));
    assert_eq!(named(&world), Some(ann));
    world.restart(BEN);
    assert_eq!(named(&world), Some(ann));
    // Nobody else is named for what they do in it.
    world.change(CAT, nothing()).unwrap();
    for who in [CAT, BEN] {
        world.read(who);
    }
    assert_eq!(named(&world), Some(ann));
    // Lost, and let in again by somebody else.
    world.skip(BEN, 3);
    let again = ChangeInput {
        add: vec![world.package(BEN)],
        remove: vec![world.device(BEN)],
        ..nothing()
    };
    world.queue.push(None);
    world.phones[CAT]
        .chat_skip(&CHAT.0, 3, false, now())
        .unwrap();
    let prepared = world.change(CAT, again).unwrap();
    let place = world.queue.len() as u64;
    world.put_in(BEN, &prepared.invitation.unwrap(), place, 1);
    assert_eq!(named(&world), Some(cat));
    assert_eq!(world.says_yes(BEN).unwrap().let_in_by, None);
    world.restart(BEN);
    assert_eq!(named(&world), None);
    // Nobody let in who began it, and nobody is asked.
    assert_eq!(world.status(ANN).brief.let_in_by, None);
}

/// What the core before this one has stored of a group, in every state a group can be in. It did not note who let
/// a device in, and that is never taken for a word of anybody.
#[derive(Deserialize)]
struct StoredGroup {
    now: u64,
    entries: Vec<Raw>,
    /// Whether it is a text, and its id.
    queue: Vec<Option<(bool, Option<Uid>, Raw)>>,
    /// Ann leads, Ben was asked, Cat was taken out, and Dan has lost his place.
    phones: Vec<BTreeMap<String, Raw>>,
    /// Ann once more, when she has begun the next period and nobody has answered.
    starting: BTreeMap<String, Raw>,
    attempt: Uid,
}
/// The bytes stand there in hexadecimal: in letters of every kind some of them look like the key of a service.
fn from_hex(value: serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Array(all) => all.into_iter().map(from_hex).collect(),
        Value::Object(all) => match all.get("$b").and_then(Value::as_str) {
            Some(hex) => {
                let digits = |at| u8::from_str_radix(&hex[at..at + 2], 16).unwrap();
                let bytes = (0..hex.len()).step_by(2).map(digits).collect();
                serde_json::to_value(Raw(bytes)).unwrap()
            }
            None => all
                .into_iter()
                .map(|(key, one)| (key, from_hex(one)))
                .collect(),
        },
        other => other,
    }
}
// The time of a world that was stored.
thread_local! { static CLOCK: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) } }
impl World {
    fn stored(text: &str) -> (Self, StoredGroup) {
        let stored: StoredGroup = serde_json::from_value(from_hex(text.parse().unwrap())).unwrap();
        CLOCK.set(Some(stored.now));
        let mut world = Self {
            asked: BTreeMap::new(),
            phones: Vec::new(),
            kept: Vec::new(),
            entries: stored.entries.clone(),
            queue: Vec::new(),
        };
        for one in &stored.queue {
            let kind = |is_text| match is_text {
                true => EnvelopeKind::Text,
                false => EnvelopeKind::Change,
            };
            let one = one.clone();
            world
                .queue
                .push(one.map(|(is_text, id, bytes)| (kind(is_text), id, bytes)));
        }
        for records in &stored.phones {
            let none = Core::open([9; 16], Class::Ios, key(), Vec::new(), None).unwrap();
            let kept = records
                .iter()
                .map(|(key, one)| (key.clone(), Some(one.clone())));
            world.phones.push(none);
            world.kept.push(kept.collect());
        }
        for who in ALL {
            world.restart(who);
        }
        (world, stored)
    }
}

#[test]
fn a_group_of_the_core_before_is_read_on_in_every_state() {
    let (mut world, stored) = World::stored(include_str!("stored-groups.json"));
    let states = ALL.map(|who| world.status(who).brief.state);
    assert_eq!(
        states,
        [
            ChatState::Active,
            ChatState::Request,
            ChatState::Out,
            ChatState::Broken
        ]
    );
    // It says nothing of who let Ben in, so nobody is named.
    for who in ALL {
        assert_eq!(world.status(who).brief.let_in_by, None);
    }
    // Ben reads on, his yes counts, and they write to each other.
    assert_eq!(body(&world.next(BEN).unwrap()), "before Cat went");
    assert!(matches!(world.read(BEN), Item::Change { .. }));
    world.is_asked(BEN);
    assert_eq!(world.says_yes(BEN).unwrap().state, ChatState::Active);
    world.write(BEN, "here I am").unwrap();
    assert_eq!(body(&world.read(ANN)), "here I am");
    world.read(BEN);
    // Dan is taken in again without a question, and Cat with one.
    let again = ChangeInput {
        add: vec![world.package(DAN), world.package(CAT)],
        remove: vec![world.device(DAN)],
        roster: vec![RoleChange {
            account: id(CAT),
            role: Some(Role::Member),
        }],
        ..nothing()
    };
    let invitation = world.change(ANN, again).unwrap().invitation.unwrap();
    let place = world.queue.len() as u64;
    world.put_in(DAN, &invitation, place, 1);
    world.put_in(CAT, &invitation, place, 1);
    assert_eq!(world.status(DAN).brief.state, ChatState::Active);
    assert_eq!(world.status(DAN).brief.let_in_by, None);
    world.is_asked(CAT);
    assert_eq!(world.status(CAT).brief.let_in_by, Some(world.device(ANN)));
    world.says_yes(CAT).unwrap();
    world.read(ANN);
    world.write(ANN, "all of us").unwrap();
    for who in [CAT, DAN] {
        assert_eq!(body(&world.read(who)), "all of us");
    }
    // The start that had no answer yet, taken by the server and not.
    for is_taken in [true, false] {
        world.kept[ANN] = BTreeMap::new();
        for (key, one) in &stored.starting {
            world.kept[ANN].insert(key.clone(), Some(one.clone()));
        }
        world.phones[ANN] = phone(id(ANN)).0;
        world.phones[ANN].take_writes();
        world.restart(ANN);
        assert_eq!(world.status(ANN).brief.state, ChatState::Starting);
        world.asked.insert(ANN, stored.attempt);
        match is_taken {
            true => world.started(ANN),
            false => world.dropped(ANN),
        }
        let brief = world.status(ANN).brief;
        let period = if is_taken { 2 } else { 1 };
        assert_eq!((brief.state, brief.period), (ChatState::Active, period));
    }
}
