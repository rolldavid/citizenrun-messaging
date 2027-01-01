//! The largest group there may be, with the same rules as any other: a thousand people with three devices
//! each. It says what things weigh and how long they take on this computer.

use std::collections::BTreeMap;
use std::time::Instant;

use protected_core::binding::{Kind, Role};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput, Write};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::limits::{max, ADD_PER_CHANGE, GROUP_DEVICES, GROUP_PEOPLE};
use protected_core::lists::Class;
use protected_core::wire::id_of;
use serde_json::json;
use zeroize::Zeroizing;

const CHAT: Uid = Uid(id_of([0xc3; 16]));
const OWN: Uid = Uid(id_of([0xc4; 16]));
const DEVICES: usize = GROUP_DEVICES / GROUP_PEOPLE;
/// So many people come in at first; the devices of the others with a change.
const AT_FIRST: usize = GROUP_PEOPLE - LATER;
const LATER: usize = 33;
const ANN: usize = 0;
const BEN: usize = 1;
const GONE: usize = 500;
/// The last of the first, and the first of those who come later.
const EVE: usize = AT_FIRST - 1;
const FAY: usize = AT_FIRST;

fn now() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs()
}
fn id(who: usize) -> Uid {
    let mut id = [7; 16];
    id[..4].copy_from_slice(&(who as u32).to_be_bytes());
    Uid(id_of(id))
}
fn device(account: Uid) -> Core {
    let key = Zeroizing::new([5; 32]);
    let mut core = Core::open(account.0, Class::Ios, key, Vec::new(), None).unwrap();
    core.begin(now()).unwrap();
    core
}
fn package(core: &mut Core) -> DevicePackage {
    let (package, _, _) = core.packages(1, false, now()).unwrap().remove(0);
    let name: DeviceRef = core.name().into();
    DevicePackage {
        account: name.account,
        device: name.device,
        package: Raw(package),
    }
}

fn own(place: u64, kind: EnvelopeKind, message: Option<Uid>, bytes: Raw) -> Envelope {
    Envelope {
        chat: OWN,
        period: 1,
        place,
        kind,
        message,
        bytes,
    }
}
fn copy_of(envelope: &Envelope) -> Envelope {
    let bytes = envelope.bytes.clone();
    own(envelope.place, envelope.kind, envelope.message, bytes)
}
fn join_input(
    invitation: &Invitation,
    ours: usize,
    place: u64,
    (chat, kind): (Uid, Kind),
) -> JoinInput {
    JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: invitation.devices[ours].secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place,
        expected: Expected {
            chat,
            kind,
            period: 1,
            people: None,
        },
        now: now(),
    }
}

struct Person {
    first: Core,
    entries: Vec<Raw>,
    packages: Vec<DevicePackage>,
}
/// One more device of a person comes in by its code. `place` is the last one in the own group.
fn link(first: &mut Core, entries: &mut Vec<Raw>, place: &mut u64) -> Core {
    let mut new = device(Uid(first.name().account));
    let code = new.link_show(entries, now()).unwrap();
    first.link_read(&code.text, &code.offer.0, now()).unwrap();
    let approval = first
        .link_approve(&code.request.0, None, None, now())
        .unwrap();
    entries.push(Raw(approval.entry.entry));
    let entry = &entries[entries.len() - 1].0;
    first.list_accepted(entry, now()).unwrap();
    *place += 1;
    let change = approval.own_change.change;
    let change = own(*place, EnvelopeKind::Change, None, change);
    first.chat_open(change, now()).unwrap();
    let invitation = approval.own_change.invitation.unwrap();
    let input = join_input(&invitation, 0, *place, (OWN, Kind::Own));
    new.link_finish(entries, &approval.answer, input).unwrap();
    // A new device takes part once it was told everything.
    let summary = first.chat_seal(SealInput {
        chat: OWN,
        message: id(*place as usize),
        time: now(),
        reply_to: None,
        reply_mark: None,
        content: json!({ "t": "own_summary", "contacts": 0, "chats": 0 }).to_string(),
        files: Vec::new(),
    });
    *place += 1;
    let (kind, message) = (EnvelopeKind::Text, Some(id(*place as usize - 1)));
    let summary = own(*place, kind, message, summary.unwrap().envelope);
    first.chat_open(copy_of(&summary), now()).unwrap();
    new.chat_open(summary, now()).unwrap();
    new
}
/// Somebody with several devices, each of which came in by its code.
fn person(who: usize) -> Person {
    let account = id(who);
    let mut first = device(account);
    let entry = first.list_first(now()).unwrap().entry;
    first.list_accepted(&entry, now()).unwrap();
    let mut entries = vec![Raw(entry)];
    let mut packages = vec![package(&mut first)];
    let start = StartInput {
        chat: OWN,
        kind: Kind::Own,
        period: 1,
        roster: vec![RoleOf {
            account,
            role: Role::Owner,
            since: None,
        }],
        packages: Vec::new(),
        previous_place: None,
        is_accepted: false,
        invites: Vec::new(),
        roles_given: Vec::new(),
        now: now(),
    };
    let (begun, _) = first.chat_start(start).unwrap();
    first.chat_started(&OWN.0, begun.attempt, now()).unwrap();
    let mut place = 1;
    for _ in 1..DEVICES {
        let mut new = link(&mut first, &mut entries, &mut place);
        packages.push(package(&mut new));
    }
    Person {
        first,
        entries,
        packages,
    }
}

/// Prints how long a step took and starts the next.
struct Clock(Instant);
impl Clock {
    fn lap(&mut self, what: &str) {
        println!("{:>7.0} ms  {what}", self.0.elapsed().as_secs_f64() * 1e3);
        self.0 = Instant::now();
    }
}
fn kb(bytes: usize) -> String {
    format!("{:.1} KB", bytes as f64 / 1024.0)
}

struct Reader {
    core: Core,
    place: u64,
}
impl Reader {
    fn open(&mut self, kind: EnvelopeKind, message: Option<Uid>, bytes: &Raw) -> Item {
        self.place += 1;
        let envelope = Envelope {
            chat: CHAT,
            period: 1,
            place: self.place,
            kind,
            message,
            bytes: bytes.clone(),
        };
        self.core.chat_open(envelope, now()).unwrap().0
    }
    fn change(&mut self, change: &Raw) -> Item {
        self.open(EnvelopeKind::Change, None, change)
    }
    fn say(&mut self, message: u8, body: &str) -> Raw {
        let sealed = self.core.chat_seal(SealInput {
            chat: CHAT,
            message: Uid(id_of([message; 16])),
            time: now(),
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "text", "body": body, "files": [] }).to_string(),
            files: Vec::new(),
        });
        sealed.unwrap().envelope
    }
    fn reads(&mut self, message: u8, bytes: &Raw, body: &str) {
        let item = self.open(EnvelopeKind::Text, Some(Uid(id_of([message; 16]))), bytes);
        let Item::Text { content, .. } = item else {
            panic!("{item:?}")
        };
        assert!(content.contains(body));
    }
    fn change_with(&mut self, input: ChangeInput) -> Result<PreparedChange, Error> {
        self.core.chat_change(input)
    }
    fn records(&mut self, all: &mut BTreeMap<String, usize>) -> usize {
        let writes = self.core.take_writes();
        let bytes = |w: &Write| w.value.as_ref().map_or(0, |v| v.0.len());
        all.extend(writes.iter().map(|w| (w.key.clone(), bytes(w))));
        writes.iter().map(bytes).sum()
    }
}
fn everybody() -> Vec<Uid> {
    (0..=GROUP_PEOPLE).map(id).collect()
}
/// These people give every role themselves.
fn every_role() -> Vec<RoleGiven> {
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Invited];
    let of = |account| roles.map(|role| RoleGiven { account, role });
    everybody().into_iter().flat_map(of).collect()
}
fn nothing() -> ChangeInput {
    ChangeInput {
        chat: CHAT,
        add: vec![],
        remove: vec![],
        roster: vec![],
        invites: everybody(),
        roles_given: every_role(),
        now: now(),
    }
}
fn join(mut core: Core, invitation: &Invitation, place: u64) -> Reader {
    let device = core.name().device;
    let ours = invitation.devices.iter().position(|d| d.device.0 == device);
    let input = join_input(invitation, ours.unwrap(), place, (CHAT, Kind::Group));
    let shown = core.chat_join(input).unwrap().request;
    core.chat_accept(&CHAT.0, shown, now()).unwrap();
    Reader { core, place }
}
fn weigh(invitation: &Invitation, pieces_before: Option<&Invitation>) {
    let tree: usize = invitation.tree.iter().map(|p| p.bytes.0.len()).sum();
    let largest = invitation.tree.iter().map(|p| p.bytes.0.len()).max();
    let secrets = invitation.devices.iter().map(|d| d.secrets.0.len()).max();
    let known = |piece: &&Piece| {
        pieces_before.is_some_and(|before| before.tree.iter().any(|p| p.hash.0 == piece.hash.0))
    };
    println!(
        "            welcome {}, secrets {}, roster {}, tree {} in {} pieces of {} at most, {} of them known",
        kb(invitation.welcome.0.len()),
        kb(secrets.unwrap()),
        kb(invitation.roster.0.len()),
        kb(tree),
        invitation.tree.len(),
        kb(largest.unwrap()),
        invitation.tree.iter().filter(known).count(),
    );
    assert!(invitation.welcome.0.len() <= max::WELCOME);
    assert!(secrets.unwrap() <= max::WELCOME_SECRETS);
    assert!(invitation.roster.0.len() <= max::ROSTER);
    assert!(tree <= max::TREE && largest.unwrap() <= max::TREE_PIECE);
}

#[test]
fn a_thousand_people_with_three_devices_each_write_in_one_group() {
    let mut clock = Clock(Instant::now());
    // Of most only what a server knows is kept.
    let mut watched = BTreeMap::new();
    let mut entries = Vec::new();
    let mut packages: Vec<Vec<DevicePackage>> = Vec::new();
    for who in 0..=GROUP_PEOPLE {
        let person = person(who);
        if [ANN, BEN, GONE, EVE, FAY].contains(&who) {
            watched.insert(who, person.first);
        }
        entries.push(person.entries);
        packages.push(person.packages);
    }
    clock.lap("everybody has three devices");
    for (me, core) in &mut watched {
        for (who, entries) in entries.iter().enumerate().filter(|(who, _)| who != me) {
            let input = LearnInput {
                account: id(who),
                entries: entries.clone(),
                proof: None,
                handle: None,
                now: now(),
            };
            core.learn(input).unwrap();
        }
        let bytes: usize = core.take_writes().iter().map(size_of_write).sum();
        if *me == ANN {
            clock.lap(&format!(
                "one device reads a thousand lists and keeps {}",
                kb(bytes)
            ));
        }
    }
    clock.lap("four more do");

    // The start, with every device of the first.
    let member = |who| RoleOf {
        account: id(who),
        role: if who == ANN {
            Role::Owner
        } else {
            Role::Member
        },
        since: None,
    };
    let mut start = StartInput {
        chat: CHAT,
        kind: Kind::Group,
        period: 1,
        roster: (0..AT_FIRST).map(member).collect(),
        packages: packages[..AT_FIRST]
            .iter_mut()
            .flat_map(std::mem::take)
            .collect(),
        previous_place: None,
        is_accepted: false,
        invites: everybody(),
        roles_given: every_role(),
        now: now(),
    };
    // The own device is in already.
    start.packages.remove(0);
    let mut ann = watched.remove(&ANN).unwrap();
    let (prepared, _) = ann.chat_start(start).unwrap();
    ann.chat_started(&CHAT.0, prepared.attempt, now()).unwrap();
    let invitation = prepared.invitation.unwrap();
    clock.lap(&format!(
        "a start with {} devices",
        invitation.devices.len() + 1
    ));
    weigh(&invitation, None);
    let mut ann = Reader {
        core: ann,
        place: 1,
    };
    let mut kept = BTreeMap::new();
    ann.records(&mut kept);
    println!("            records of {}", kb(kept.values().sum()));
    // The library writes the tree as numbers in JSON; a record holds it as bytes.
    assert!(kept.values().sum::<usize>() < 16 << 20);
    let mut take = |who: usize, invitation: &Invitation, place| {
        join(watched.remove(&who).unwrap(), invitation, place)
    };
    clock.lap("records counted");
    let mut ben = take(BEN, &invitation, 1);
    clock.lap("one device enters");
    let mut gone = take(GONE, &invitation, 1);
    let mut eve = take(EVE, &invitation, 1);
    clock.lap("two more enter");

    // The first change after a start is the largest: hardly a node has a key of its own.
    let first = ben.change_with(nothing()).unwrap();
    clock.lap(&format!(
        "the first change is made, {}",
        kb(first.change.0.len())
    ));
    assert!(first.change.0.len() <= max::CHANGE);
    ann.change(&first.change);
    clock.lap("and read");
    for one in [&mut ben, &mut gone, &mut eve] {
        one.change(&first.change);
    }
    clock.lap("and read by three more");

    // As many as one change may add, and no device more than a group may have.
    let later: Vec<_> = packages[AT_FIRST..GROUP_PEOPLE]
        .iter_mut()
        .flat_map(std::mem::take)
        .collect();
    assert_eq!(later.len(), 99);
    let roles = |people: std::ops::Range<usize>| -> Vec<RoleChange> {
        let role = Some(Role::Member);
        people
            .map(|who| RoleChange {
                account: id(who),
                role,
            })
            .collect()
    };
    let by_a_member = ChangeInput {
        roster: roles(FAY..FAY + 1),
        add: later[..DEVICES].iter().map(copy).collect(),
        ..nothing()
    };
    let refused = eve.change_with(by_a_member).err();
    assert_eq!(refused, Some(Error::ChangeRefused));
    let many = ChangeInput {
        roster: roles(FAY..GROUP_PEOPLE),
        add: later.iter().chain(&later[..2]).map(copy).collect(),
        ..nothing()
    };
    assert_eq!(many.add.len(), ADD_PER_CHANGE + 1);
    assert_eq!(ann.change_with(many).err(), Some(Error::TooManyDevices));
    clock.lap("two changes are refused");
    let input = ChangeInput {
        roster: roles(FAY..GROUP_PEOPLE),
        add: later,
        ..nothing()
    };
    let more = ann.change_with(input).unwrap();
    clock.lap(&format!("99 devices added, {}", kb(more.change.0.len())));
    assert!(more.change.0.len() <= max::CHANGE);
    let second = more.invitation.unwrap();
    weigh(&second, Some(&invitation));
    clock.lap("weighed");
    ann.change(&more.change);
    ben.change(&more.change);
    clock.lap("read by two");
    gone.change(&more.change);
    eve.change(&more.change);
    let mut fay = take(FAY, &second, 3);
    clock.lap("read by two, and one enters");
    let status = fay.core.chat_status(&CHAT.0, None, now()).unwrap();
    assert_eq!(status.binding.roster.len(), GROUP_PEOPLE);
    assert!(status.unchecked.is_empty());

    // One person too many.
    let one_more = ChangeInput {
        roster: roles(GROUP_PEOPLE..GROUP_PEOPLE + 1),
        add: packages[GROUP_PEOPLE].iter().map(copy).collect(),
        ..nothing()
    };
    assert_eq!(ann.change_with(one_more).err(), Some(Error::TooManyPeople));

    clock.lap("the state is told, one person is too many");
    let text = fay.say(1, "from the last");
    clock.lap(&format!("a text is written, {}", kb(text.0.len())));
    ann.reads(1, &text, "from the last");
    clock.lap("and read");
    for one in [&mut ben, &mut gone, &mut eve, &mut fay] {
        one.open(EnvelopeKind::Text, Some(Uid(id_of([1; 16]))), &text);
    }
    let mut kept = BTreeMap::new();
    eve.records(&mut kept);
    let text = ben.say(2, "from Ben");
    eve.reads(2, &text, "from Ben");
    let bytes = eve.records(&mut kept);
    println!("            one text changes records of {}", kb(bytes));
    for one in [&mut ann, &mut ben, &mut gone, &mut fay] {
        one.open(EnvelopeKind::Text, Some(Uid(id_of([2; 16]))), &text);
    }
    clock.lap("another text");

    // Ben gets a fourth device. There is no place for it, and nobody is held up for that.
    let mut longer = entries[BEN].clone();
    let mut last = 2 * DEVICES as u64 - 1;
    let mut fourth = link(&mut ben.core, &mut longer, &mut last);
    // Everybody learns the longer list: the next change names it.
    for one in [&mut ann, &mut gone, &mut eve, &mut fay] {
        learn(&mut one.core, id(BEN), &longer);
    }
    let status = ann.core.chat_status(&CHAT.0, None, now()).unwrap();
    assert!(status.needed.is_none(), "{:?}", status.needed);
    assert_eq!(status.brief.state, ChatState::Active);
    clock.lap("a device that does not fit");

    // Somebody is taken out with all devices and reads nothing more.
    let status = ann.core.chat_status(&CHAT.0, None, now()).unwrap();
    let account = id(GONE);
    let out: Vec<DeviceRef> = devices_of(&entries[GONE], account);
    assert_eq!(out.len(), DEVICES);
    drop(status);
    let input = ChangeInput {
        remove: out,
        roster: vec![RoleChange {
            account,
            role: None,
        }],
        ..nothing()
    };
    let removal = ann.change_with(input).unwrap();
    clock.lap(&format!(
        "one person is taken out, {}",
        kb(removal.change.0.len())
    ));
    assert!(removal.change.0.len() <= max::CHANGE);
    ann.change(&removal.change);
    clock.lap("and read");
    // Now there is room for it.
    let needed = ann.core.chat_status(&CHAT.0, None, now()).unwrap().needed;
    assert_eq!(needed.unwrap().add, [DeviceRef::from(fourth.name())]);
    for one in [&mut ben, &mut eve, &mut fay] {
        one.change(&removal.change);
    }
    let item = gone.change(&removal.change);
    assert!(matches!(item, Item::Out { .. }), "{item:?}");
    let input = ChangeInput {
        add: vec![package(&mut fourth)],
        ..nothing()
    };
    let comes = eve.change_with(input).unwrap();
    for one in [&mut ann, &mut ben, &mut eve, &mut fay] {
        one.change(&comes.change);
    }
    let place = eve.place;
    for who in [ANN, EVE] {
        learn(&mut fourth, id(who), &entries[who]);
    }
    let mut fourth = join(fourth, &comes.invitation.unwrap(), place);
    clock.lap("the waiting device comes in");
    let text = eve.say(3, "without them");
    for one in [&mut ann, &mut ben, &mut fay, &mut fourth] {
        one.reads(3, &text, "without them");
    }
    clock.lap("five have the text after it");
    let brief = ben.core.chat_status(&CHAT.0, None, now()).unwrap();
    assert_eq!(brief.binding.roster.len(), GROUP_PEOPLE - 1);
}
fn learn(core: &mut Core, account: Uid, entries: &[Raw]) {
    let input = LearnInput {
        account,
        entries: entries.to_vec(),
        proof: None,
        handle: None,
        now: now(),
    };
    core.learn(input).unwrap();
}
fn copy(one: &DevicePackage) -> DevicePackage {
    DevicePackage {
        account: one.account,
        device: one.device,
        package: one.package.clone(),
    }
}
fn size_of_write(write: &Write) -> usize {
    write.value.as_ref().map_or(0, |v| v.0.len())
}
fn devices_of(entries: &[Raw], account: Uid) -> Vec<DeviceRef> {
    let of = |bytes: &Raw| protected_core::lists::claims(&bytes.0).unwrap().0.device;
    entries
        .iter()
        .map(|bytes| DeviceRef {
            account,
            device: Uid(of(bytes)),
        })
        .collect()
}
