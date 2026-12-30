//! Groups: who may change what, what a device does before it writes, and what waits for somebody else.

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::wire::id_of;
use serde_json::json;
use zeroize::Zeroizing;

const CHAT: Uid = Uid(id_of([0xc3; 16]));
const ANN: usize = 0;
const BEN: usize = 1;
const CAT: usize = 2;
const DAN: usize = 3;

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}
fn id(who: usize) -> Uid {
    Uid(id_of([who as u8 + 1; 16]))
}
/// A device with a list of its own.
fn phone(account: Uid) -> (Core, Raw) {
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open(account.0, Class::Ios, key, Vec::new(), None).unwrap();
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
    phones: Vec<Core>,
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
            phones,
            entries,
            queue: Vec::new(),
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
        DevicePackage {
            account: id(who),
            device: self.device(who).device,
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
        let others = (0..roles.len()).filter(|who| *who != by);
        let packages = others.map(|who| self.package(who)).collect();
        let people = roles.iter().enumerate();
        let input = StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: people
                .map(|(who, role)| RoleOf {
                    account: id(who),
                    role: *role,
                })
                .collect(),
            packages,
            previous_place: (period > 1).then_some(after),
            now: now(),
        };
        let (prepared, _) = self.phones[by].chat_start(input).unwrap();
        self.phones[by].chat_started(&CHAT.0, now()).unwrap();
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
                kind: Kind::Group,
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
    fn change(&mut self, who: usize, input: ChangeInput) -> Result<PreparedChange, Error> {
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
        self.phones[who].chat_status(&CHAT.0, now()).unwrap()
    }
    fn next(&mut self, who: usize) -> Result<Item, Error> {
        let place = self.status(who).brief.place + 1;
        let (kind, message, bytes) = self.queue[place as usize - 1].clone().unwrap();
        let envelope = Envelope {
            chat: CHAT,
            period: 1,
            place,
            kind,
            message,
            bytes,
        };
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
fn nothing() -> ChangeInput {
    ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: vec![],
        roster: vec![],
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
/// Dan came in when he had never heard of Cat, and asks for her list only after she has lost her phone. He
/// knows a Cat who is not the one in the group, and cannot tell which of the two came first.
#[test]
fn a_stranger_with_another_identity_by_now_does_not_keep_anybody_from_changing_the_group() {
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
    for who in [ANN, BEN, DAN] {
        learn_new(&mut world.phones[who], id(CAT), &entry);
    }
    // He leaves her as she is in the group, and does everything else.
    assert_eq!(world.status(DAN).unchecked, vec![id(CAT)]);
    assert!(world.status(DAN).needed.is_none());
    world.change(DAN, nothing()).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
    }
    world.write(DAN, "I can write").unwrap();
    assert_eq!(body(&world.read(BEN)), "I can write");
    // A role is given to a person and not to a device: he needs no list to follow that.
    let admin = RoleChange {
        account: id(CAT),
        role: Some(Role::Admin),
    };
    let input = ChangeInput {
        roster: vec![admin],
        ..nothing()
    };
    world.read(ANN);
    world.change(ANN, input).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
        assert_eq!(world.role(who, CAT), Some(Role::Admin));
    }
    assert_eq!(world.status(DAN).unchecked, vec![id(CAT)]);
    // Whoever knew her before takes the old phone out and the new one in, and Dan follows.
    let needed = world.status(BEN).needed.unwrap();
    assert_eq!((needed.add.len(), needed.remove.len()), (1, 1));
    let package = world.package(CAT);
    let input = ChangeInput {
        add: vec![package],
        remove: needed.remove,
        ..nothing()
    };
    let prepared = world.change(BEN, input).unwrap();
    for who in [ANN, BEN, DAN] {
        assert!(matches!(world.read(who), Item::Change { .. }));
    }
    assert!(world.status(DAN).unchecked.is_empty());
    for who in [ANN, BEN, DAN] {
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
    world.join(BEN, &invitation, 1).unwrap();
    world.join(CAT, &invitation, 1).unwrap();
    assert_eq!(world.status(BEN).unchecked, vec![id(CAT)]);
    world.write(CAT, "I am Cat").unwrap();
    assert_eq!(body(&world.read(ANN)), "I am Cat");
    assert_eq!(world.next(BEN).unwrap_err(), Error::ListOlder);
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
    let status = world.status(BEN);
    assert_eq!(status.brief.state, ChatState::ChangeNeeded);
    assert!(world.write(BEN, "too early").is_err());
    let prepared = world.needed(BEN).unwrap();
    assert_eq!(prepared.removed, vec![world.device(CAT)]);
    assert!(matches!(world.read(BEN), Item::Change { is_own: true, .. }));
    world.write(BEN, "without Cat").unwrap();
    assert_eq!(body(&world.read(ANN)), "without Cat");
    assert_eq!(world.role(ANN, CAT), None);
    // Cat's device has no key left.
    assert!(!matches!(world.next(CAT).unwrap(), Item::Out { .. }));
    assert!(matches!(world.next(CAT).unwrap(), Item::Out { .. }));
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
    let invitation = world.begin(BEN, &taken, 2, 2);
    let refused = world.join_period(CAT, &invitation, 3, 2);
    assert_eq!(refused, Err(Error::ListOlder));
    // Ben gives the role to Cat, who did not ask for it.
    let given = [Role::Owner, Role::Member, Role::Owner, Role::Member];
    let mut other = World::group(&GROUP);
    other.write(ANN, "before").unwrap();
    other.read(CAT);
    let gift = other.begin(BEN, &given, 2, 2);
    assert_eq!(
        other.join_period(CAT, &gift, 3, 2),
        Err(Error::ChangeRefused)
    );
    // Out of the group by way of a new period: neither may a member do that.
    let short = other.begin(BEN, &[Role::Owner, Role::Member, Role::Member], 3, 2);
    assert_eq!(
        other.join_period(CAT, &short, 3, 3),
        Err(Error::ChangeRefused)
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
    let refused = Err(Error::ChangeRefused);
    // While she can follow, there is nothing to decide.
    let early = world.phones[CAT].chat_ask_again(&CHAT.0, true, now());
    assert_eq!(early.err(), Some(Error::Held));
    let first = world.begin(BEN, &given, 2, 2);
    assert_eq!(world.join_period(CAT, &first, 3, 2), refused);
    world.phones[CAT]
        .chat_skip(&CHAT.0, 3, true, now())
        .unwrap();
    world.phones[CAT]
        .chat_ask_again(&CHAT.0, false, now())
        .unwrap();
    let second = world.begin(BEN, &given, 3, 3);
    assert_eq!(world.join_period(CAT, &second, 4, 3), refused);
    world.phones[CAT]
        .chat_skip(&CHAT.0, 4, true, now())
        .unwrap();
    world.phones[CAT]
        .chat_ask_again(&CHAT.0, true, now())
        .unwrap();
    let third = world.begin(BEN, &given, 4, 4);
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
    let more = world.begin(BEN, &owners, 5, 6);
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
