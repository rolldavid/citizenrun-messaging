//! Groups at random: people and their devices come, go, are taken out and begin anew, several write at the
//! same moment, and in every second run the server lies, holds back and changes the order.
//!
//! Beside the core a simple book says what each device can know: in which epoch it stands, which texts it
//! has read and which of its keys are gone. Every answer of the core is held against that book, so nothing
//! here is unexplained: a text is read by whoever its author saw in the group when it was written, once and
//! as it was written, and by nobody else.
//!
//! `RANDOM_GROUPS=<first>-<last>` runs other seeds, `RANDOM_STEPS` sets their length.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use protected_core::binding::{Kind, Person, Role, Roster};
use protected_core::chats::*;
use protected_core::core::{Core, LearnInput, Record};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::wire::id_of;
use serde_json::json;
use zeroize::Zeroizing;

#[path = "pair/page.rs"]
mod page;

const CHAT: Uid = Uid(id_of([0xc3; 16]));
const PEOPLE: usize = 7;
const AT_FIRST: usize = 4;
const DEVICES: usize = 3;

/// `RANDOM_TRACE` prints more of what came before a failure.
fn trace_lines() -> usize {
    let lines = std::env::var("RANDOM_TRACE").ok();
    lines.and_then(|n| n.parse().ok()).unwrap_or(60)
}

/// Why a text is not shown, though it was read.
const HAS_LEFT: &str = "of somebody who said before it that they leave";

struct Random(u64);
impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, end: usize) -> usize {
        (self.next() % end as u64) as usize
    }
    /// So many times in a hundred.
    fn is(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
    fn one<T: Copy>(&mut self, of: &[T]) -> Option<T> {
        (!of.is_empty()).then(|| of[self.below(of.len())])
    }
}

/// What stands in the queue of the chat, and what is true of it.
struct Slot {
    what: What,
    period: u32,
    /// The name under which the device that made it is told the answer.
    attempt: Option<Uid>,
    /// The epoch it was made in, and for a change or a start the one it leads to.
    from: Option<usize>,
    to: usize,
    /// At least so far on the chat is: whoever comes in by it is told no lower place.
    place: u64,
    /// The place its author expected for it: what a period says it begins after.
    begun_at: u64,
    author: DeviceRef,
    bytes: Raw,
    message: Option<Uid>,
    invitation: Option<Invitation>,
    /// People who were on their way out as the author knew it.
    leaving: BTreeSet<Uid>,
}
enum What {
    Start,
    Change {
        removed: Vec<DeviceRef>,
    },
    Text {
        body: String,
        leaves: bool,
        running: u32,
        before: u32,
    },
}

/// One epoch of one period: whoever is in it holds the same keys.
#[derive(Default)]
struct Epoch {
    /// The one its change was made in, or the one its period was begun from.
    from: Option<usize>,
    /// Roster and devices as the first device in it saw them. All others have to see the same.
    seen: Option<(String, BTreeSet<DeviceRef>, BTreeSet<Uid>)>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
enum Stand {
    /// Never in the chat.
    #[default]
    Outside,
    In,
    Broken,
    Out,
}
/// Since when somebody is in a group, under which identity and as what.
type People = BTreeMap<Uid, (u64, Option<Vec<u8>>, Role)>;
/// What the book says of one device.
#[derive(Clone, Default)]
struct Book {
    stand: Stand,
    epoch: Option<usize>,
    period: u32,
    place: u64,
    /// Its last number and its texts up to there, and whether it has come in since.
    heard: BTreeMap<DeviceRef, (u32, u32, bool)>,
    read: BTreeSet<usize>,
    running: u32,
    total: u32,
    /// Own texts whose place was not read yet.
    sent: Vec<usize>,
    refused: BTreeSet<usize>,
    /// An own change on its way.
    pending: Option<usize>,
    leaving: BTreeSet<Uid>,
    /// Others put the person into it, who has not said yes on this device.
    is_asked: bool,
    /// The last epoch it has seen, also when that took it out.
    known: Option<usize>,
    /// Changes went by while it was out.
    has_missed: bool,
    /// The people and roles the person said yes to.
    takes: Option<Vec<u8>>,
    /// What the server still has for this device, in the order it will give it.
    queue: VecDeque<usize>,
}
struct Device {
    name: DeviceRef,
    who: usize,
    core: Core,
    records: BTreeMap<String, Raw>,
    book: Book,
    /// Made and not sent yet.
    outgoing: Option<usize>,
    /// What stood here before a start that the server has not answered.
    before_start: Option<Book>,
    /// Taken out, or a stolen copy: it is given everything and may read nothing new.
    is_ghost: bool,
}

fn key() -> Zeroizing<[u8; 32]> {
    Zeroizing::new([5; 32])
}
/// Twenty days ago: the library holds the packages against the clock of the computer, and the hours of this
/// test must not come to stand ahead of it.
fn start_of_time() -> u64 {
    std::time::UNIX_EPOCH.elapsed().unwrap().as_secs() - 20 * 86_400
}
impl Device {
    fn open(account: Uid, records: &BTreeMap<String, Raw>, now: u64) -> Core {
        let (chats, own): (Vec<_>, Vec<_>) = records
            .iter()
            .map(|(key, value)| Record {
                key: key.clone(),
                value: value.clone(),
            })
            .partition(|record| record.key.starts_with("chat/"));
        let mut core = Core::open(account.0, Class::Ios, key(), own, None).unwrap();
        core.begin(now).unwrap();
        let mut each: BTreeMap<String, Vec<Record>> = BTreeMap::new();
        for record in chats {
            let chat = record.key.split('/').nth(1).unwrap().to_owned();
            each.entry(chat).or_default().push(record);
        }
        for (chat, records) in each {
            let chat = protected_core::wire::id_from(&chat).unwrap();
            core.chat_load(chat, records, now).unwrap();
        }
        core
    }
    fn new(who: usize, now: u64) -> Self {
        let core = Self::open(id(who), &BTreeMap::new(), now);
        let mut device = Self {
            name: core.name().into(),
            who,
            core,
            records: BTreeMap::new(),
            book: Book::default(),
            outgoing: None,
            before_start: None,
            is_ghost: false,
        };
        device.keep();
        device
    }
    fn keep(&mut self) {
        for write in self.core.take_writes() {
            match write.value {
                Some(value) => drop(self.records.insert(write.key, value)),
                None => drop(self.records.remove(&write.key)),
            }
        }
    }
    /// The application starts anew from what was stored.
    fn restart(&mut self, now: u64) {
        self.core = Self::open(id(self.who), &self.records, now);
        self.keep();
    }
    fn copy(&self, now: u64) -> Self {
        Self {
            name: self.name,
            who: self.who,
            core: Self::open(id(self.who), &self.records, now),
            records: self.records.clone(),
            book: self.book.clone(),
            outgoing: None,
            before_start: None,
            is_ghost: true,
        }
    }
    fn is_in(&self) -> bool {
        self.book.stand == Stand::In
    }
}
/// The people of these groups are all named by whoever acts.
fn everybody() -> Vec<Uid> {
    (0..PEOPLE).map(id).collect()
}
/// These people give every role themselves.
fn every_role() -> Vec<RoleGiven> {
    let roles = [Role::Owner, Role::Admin, Role::Member, Role::Invited];
    let of = |account| roles.map(|role| RoleGiven { account, role });
    everybody().into_iter().flat_map(of).collect()
}
fn id(who: usize) -> Uid {
    Uid(id_of([who as u8 + 1; 16]))
}

/// Every other world has a server that lies.
fn lies(seed: u64) -> bool {
    seed % 2 == 1
}

struct World {
    seed: u64,
    random: Random,
    now: u64,
    /// The server lies.
    is_false: bool,
    /// Two people are taken out and in all the time, and the server loses something now and then and says so.
    is_restless: bool,
    devices: Vec<Device>,
    /// The list of each account as the server has it, and the place of its own group.
    lists: Vec<Vec<Raw>>,
    own_places: Vec<u64>,
    epochs: Vec<Epoch>,
    /// So many things stand in the queue.
    taken: u64,
    /// The epochs in which own devices came in, by the name the core has for them.
    moments: Vec<(Moment, usize)>,
    slots: Vec<Slot>,
    /// The epoch and the period the server's book is in.
    head: usize,
    period: u32,
    stopped: BTreeMap<usize, bool>,
    /// Periods begun past a closed account, about which everybody else is asked too.
    asked_about: BTreeSet<usize>,
    counts: BTreeMap<&'static str, usize>,
    trace: Vec<String>,
    texts: usize,
    /// Every person says yes to the group as it is.
    takes_all: bool,
}

/// How a server gives something out that is not as it was.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lie {
    None,
    Altered,
    OtherMessage,
    OtherPeriod,
}

impl World {
    fn new(seed: u64, is_restless: bool) -> Self {
        let mut world = Self {
            seed,
            random: Random(seed),
            now: start_of_time(),
            is_false: lies(seed),
            is_restless,
            devices: Vec::new(),
            lists: vec![Vec::new(); PEOPLE],
            own_places: vec![1; PEOPLE],
            epochs: Vec::new(),
            taken: 0,
            moments: Vec::new(),
            slots: Vec::new(),
            head: 0,
            period: 0,
            stopped: BTreeMap::new(),
            asked_about: BTreeSet::new(),
            counts: BTreeMap::new(),
            trace: Vec::new(),
            texts: 0,
            takes_all: false,
        };
        for who in 0..PEOPLE {
            world.fresh(who);
            for _ in 1..=world.random.below(2) {
                world.link(who);
            }
        }
        world.begin_first();
        world
    }
    fn count(&mut self, what: &'static str) {
        self.trace.push(format!("    {what}"));
        *self.counts.entry(what).or_default() += 1;
    }
    fn note(&mut self, line: String) {
        self.trace.push(line);
    }
    fn fail(&self, why: &str) -> ! {
        let from = self.trace.len().saturating_sub(trace_lines());
        for line in &self.trace[from..] {
            println!("{line}");
        }
        panic!("seed {}: {why}", self.seed);
    }
    /// The lists a device knows and those of its group.
    fn explain(&self, at: usize) {
        let status = self.status(at);
        for person in &status.binding.roster {
            let known = self.devices[at]
                .core
                .contact(&person.account.0, self.now)
                .list;
            let who = person.account.0[0] - 1;
            let of = |identity: &[u8]| format!("{:02x}{:02x}", identity[0], identity[1]);
            println!(
                "{who}: {:?}, in the group {:?} {:?}, known {:?}",
                person.role,
                person.identity.as_ref().map(|i| of(&i.0)),
                person.list_number,
                known.map(|list| (of(&list.identity.0), list.number, list.devices.len())),
            );
        }
        for (i, device) in self.devices.iter().enumerate() {
            if status
                .devices
                .iter()
                .any(|one| one.device == device.name.device)
            {
                println!("in it is {i} of {}", device.who);
            }
        }
    }
    fn must<T>(&self, what: &str, result: Result<T, Error>) -> T {
        result.unwrap_or_else(|error| self.fail(&format!("{what}: {error:?}")))
    }

    // -------------------------------------------------------------------------- people and devices

    fn own_chat(&self, who: usize) -> Uid {
        // Another identity has another one.
        let identity = protected_core::lists::claims(&self.lists[who][0].0).unwrap();
        let mut id = identity.0.device;
        id[0] ^= 0xff;
        Uid(id_of(id))
    }
    fn of(&self, who: usize) -> Vec<usize> {
        let live = |d: &Device| d.who == who && !d.is_ghost;
        (0..self.devices.len())
            .filter(|at| live(&self.devices[*at]))
            .collect()
    }
    fn live(&self) -> Vec<usize> {
        (0..self.devices.len())
            .filter(|at| !self.devices[*at].is_ghost)
            .collect()
    }
    /// The first device of an account, or the first of a new identity after all others were lost.
    fn fresh(&mut self, who: usize) {
        for at in self.of(who) {
            self.devices[at].is_ghost = true;
        }
        let now = self.now;
        let mut device = Device::new(who, now);
        let entry = device.core.list_first(now).unwrap().entry;
        device.core.list_accepted(&entry, now).unwrap();
        self.lists[who] = vec![Raw(entry)];
        self.own_places[who] = 1;
        let chat = self.own_chat(who);
        let role = Role::Owner;
        let start = StartInput {
            chat,
            kind: Kind::Own,
            period: 1,
            roster: vec![RoleOf {
                account: id(who),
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
        let (begun, _) = device.core.chat_start(start).unwrap();
        device
            .core
            .chat_started(&chat.0, begun.attempt, now)
            .unwrap();
        device.keep();
        self.devices.push(device);
    }
    /// The own devices read what one of them has put into the own group.
    fn own_group(&mut self, who: usize, kind: EnvelopeKind, message: Option<Uid>, bytes: &Raw) {
        self.own_places[who] += 1;
        let chat = self.own_chat(who);
        for at in self.of(who) {
            let envelope = Envelope {
                chat,
                period: 1,
                place: self.own_places[who],
                kind,
                message,
                bytes: bytes.clone(),
            };
            let now = self.now;
            let opened = self.devices[at].core.chat_open(envelope, now);
            let (item, _) = self.must("the own group", opened);
            if matches!(item, Item::Unreadable { .. } | Item::Out { .. }) {
                self.fail(&format!("in the own group: {item:?}"));
            }
            self.devices[at].keep();
        }
    }
    fn link(&mut self, who: usize) {
        let devices = self.of(who);
        if devices.len() >= DEVICES || devices.is_empty() {
            return;
        }
        let (now, chat) = (self.now, self.own_chat(who));
        let mut new = Device::new(who, now);
        let code = new.core.link_show(&self.lists[who], now).unwrap();
        let old = &mut self.devices[devices[0]];
        old.core.link_read(&code.text, &code.offer.0, now).unwrap();
        let approval = old.core.link_approve(&code.request.0, None, None, now);
        let approval = self.must("a device is let in", approval);
        let entry = Raw(approval.entry.entry);
        self.devices[devices[0]]
            .core
            .list_accepted(&entry.0, now)
            .unwrap();
        self.lists[who].push(entry);
        for at in &devices {
            self.learn(*at, who);
        }
        let change = approval.own_change;
        self.own_group(who, EnvelopeKind::Change, None, &change.change);
        let invitation = change.invitation.unwrap();
        let join = join_input(&invitation, new.name, self.own_places[who], chat, 1, now);
        let entries = &self.lists[who];
        let linked = new.core.link_finish(entries, &approval.answer, join);
        self.must("a new device comes in", linked);
        new.keep();
        self.devices.push(new);
        let message = Uid(id_of([0x55; 16]));
        let summary = self.devices[devices[0]].core.chat_seal(SealInput {
            chat,
            message,
            time: now,
            reply_to: None,
            reply_mark: None,
            content: json!({ "t": "own_summary", "contacts": 0, "chats": 0 }).to_string(),
            files: Vec::new(),
        });
        let summary = self.must("the summary", summary).envelope;
        self.own_group(who, EnvelopeKind::Text, Some(message), &summary);
        self.note(format!("{who} has another device"));
        self.count("devices linked");
    }
    /// A device is lost: whoever has it now keeps all it knew.
    fn unlink(&mut self, who: usize) {
        let devices = self.of(who);
        if devices.len() < 2 {
            return;
        }
        let now = self.now;
        let lost = devices[1 + self.random.below(devices.len() - 1)];
        let name = self.devices[lost].name;
        let signed = self.devices[devices[0]]
            .core
            .list_remove(name.device.0, None, now);
        let entry = self.must("a device goes off the list", signed).signed.entry;
        self.devices[devices[0]]
            .core
            .list_accepted(&entry, now)
            .unwrap();
        self.lists[who].push(Raw(entry));
        self.devices[lost].is_ghost = true;
        for at in self.of(who) {
            self.learn(at, who);
        }
        let chat = self.own_chat(who);
        let core = &mut self.devices[devices[0]].core;
        let needed = core
            .chat_status(&chat.0, None, now)
            .unwrap()
            .needed
            .unwrap();
        let change = core.chat_change(ChangeInput {
            chat,
            add: Vec::new(),
            remove: needed.remove,
            roster: needed.roster,
            invites: Vec::new(),
            roles_given: Vec::new(),
            now,
        });
        let change = self.must("the own group without it", change).change;
        self.own_group(who, EnvelopeKind::Change, None, &change);
        self.note(format!("{who} takes a device off the list"));
        self.count("devices taken off");
    }
    fn learn(&mut self, at: usize, who: usize) {
        let input = LearnInput {
            account: id(who),
            entries: self.lists[who].clone(),
            proof: None,
            handle: None,
            now: self.now,
        };
        let learned = self.devices[at].core.learn(input);
        self.must("a list is learned", learned);
        self.devices[at].keep();
    }
    /// What an honest server tells a device that asks: every list, and whose account is stopped.
    fn learn_all(&mut self, at: usize) {
        for who in 0..PEOPLE {
            // The keys of a ghost are on its own list no longer. It does not ask.
            if !(self.devices[at].is_ghost && self.devices[at].who == who) {
                self.learn(at, who);
            }
        }
        if self.devices[at].book.stand != Stand::Outside {
            let stopped = self.stopped.iter().map(|(who, is_closed)| Stopped {
                account: id(*who),
                is_closed: *is_closed,
            });
            let (stopped, now) = (stopped.collect(), self.now);
            let core = &mut self.devices[at].core;
            core.chat_absent(&CHAT.0, Vec::new(), Some(stopped), now)
                .unwrap();
            self.devices[at].keep();
        }
    }
    fn is_stopped(&self, at: usize) -> bool {
        self.stopped.contains_key(&self.devices[at].who)
    }

    // ----------------------------------------------------------------------------------- the group

    fn status(&self, at: usize) -> ChatStatus {
        let status = self.devices[at].core.chat_status(&CHAT.0, None, self.now);
        self.must("the state is told", status)
    }
    /// The people of the chat as this device knows them: as what, since when and with which list.
    fn people_of(&self, at: usize) -> People {
        if self.devices[at].book.stand == Stand::Outside {
            return BTreeMap::new();
        }
        let roster = self.status(at).binding.roster.into_iter();
        roster
            .map(|p| {
                let identity = p.identity.map(|i| i.0.to_vec());
                (p.account, (p.since, identity, p.role))
            })
            .collect()
    }
    /// Whether the person was out since: the same role under another number, or any after a `leave`. With the
    /// same number nobody can say, unless it is the first or the device has read all up to here.
    fn was_out(&self, at: usize, before: &People, has_read_all: bool) -> bool {
        let own = id(self.devices[at].who);
        let after = self.people_of(at);
        let Some((old, new)) = before.get(&own).zip(after.get(&own)) else {
            return true;
        };
        let has_left = self.devices[at].book.leaving.contains(&own);
        old.0 != new.0 && (old.2 == new.2 || has_left) || new.0 > 1 && !has_read_all
    }
    /// What is true: whether the person was in every epoch between these two. None when they are not of one
    /// line, or nobody has seen one of them.
    fn stayed(&self, who: usize, known: Option<usize>, to: usize) -> Option<bool> {
        let (known, mut at) = (known?, to);
        let mut is_in = true;
        loop {
            is_in &= self.epochs[at].seen.as_ref()?.2.contains(&id(who));
            if at == known {
                return Some(is_in);
            }
            at = self.epochs[at].from?;
        }
    }
    /// Counts who is asked although they have been in it all the time, and finds who is not asked and was out.
    fn weighs(&mut self, at: usize, before: &Book, to: usize, is_put_in: bool, has_read_all: bool) {
        let stayed = self.stayed(self.devices[at].who, before.known, to);
        // Also when it has become honest since: its places went wrong before.
        let has_lied = lies(self.seed);
        match (is_put_in, stayed) {
            (false, Some(false)) if has_lied => {
                self.count("asked nobody: out and in again, and the server had lied about it")
            }
            (false, Some(false)) => self.fail(&format!("{at} was out, and nobody asks")),
            (true, Some(false)) => self.count("asked anew: was out"),
            (true, None) => self.count("asked anew: another line of the group"),
            (true, Some(true)) if before.is_asked => {}
            (true, Some(true)) if before.stand == Stand::Broken => {
                self.count("asked twice: a change was lost")
            }
            (true, Some(true)) if before.stand == Stand::Out => {
                self.count("asked twice: the device was out without its person")
            }
            (true, Some(true)) if has_lied && !has_read_all => {
                self.count("asked twice: the server kept something back")
            }
            (true, Some(true)) => self.fail(&format!("{at} is asked twice for nothing")),
            (false, _) => self.count("came in again without a question"),
        }
    }
    /// The epoch of the newest state that the core names here.
    fn named(&mut self, at: usize) {
        let brief = self.status(at).brief;
        let newest = brief.request.or(brief.said).and_then(|one| one.moment);
        let (Some(moment), Some(epoch)) = (newest, self.devices[at].book.epoch) else {
            return;
        };
        if self.moments.iter().all(|(known, _)| *known != moment) {
            self.moments.push((moment, epoch));
        }
    }
    /// The other own devices hear of a yes. It counts only where the person has been in it from there on.
    fn tells_the_others(&mut self, by: usize) {
        let Some(said) = self.status(by).brief.said else {
            return;
        };
        let (who, now) = (self.devices[by].who, self.now);
        let found = self.moments.iter().find(|one| Some(one.0) == said.moment);
        let Some(&(_, epoch)) = found else {
            self.fail("a yes names a state that nobody has seen");
        };
        for at in self.of(who) {
            if at == by || !self.devices[at].book.is_asked {
                continue;
            }
            let device = &mut self.devices[at];
            let heard = device.core.chat_accept(&CHAT.0, Some(said), now);
            device.keep();
            let known = device.book.known;
            match heard {
                Ok(_) => {
                    self.devices[at].book.is_asked = false;
                    let stayed = known.and_then(|known| {
                        let later = self.stayed(who, Some(epoch), known);
                        later.or_else(|| self.stayed(who, Some(known), epoch))
                    });
                    if stayed != Some(true) {
                        self.fail(&format!("{at} takes the yes of {by} to something else"));
                    }
                    self.count("own devices that took the yes of another one");
                }
                Err(Error::RequestChanged) => {
                    self.count("own devices for which it was no yes yet");
                }
                Err(error) => self.fail(&format!("{at} hears of a yes: {error:?}")),
            }
        }
    }
    fn says_yes(&mut self, at: usize) {
        if self.devices[at].book.is_asked {
            let now = self.now;
            let device = &mut self.devices[at];
            let shown = device
                .core
                .chat_status(&CHAT.0, None, now)
                .unwrap()
                .brief
                .request;
            device.core.chat_accept(&CHAT.0, shown, now).unwrap();
            device.keep();
            device.book.is_asked = false;
            self.count("people who said yes");
            if self.random.is(60) {
                self.tells_the_others(at);
            }
        }
    }
    /// Who said that they leave does so in the next period too, but for somebody who came in anew.
    fn still_leave(&mut self, at: usize, before: &People) {
        let after = self.people_of(at);
        let leaving = &mut self.devices[at].book.leaving;
        leaving.retain(|of| after.get(of).is_some_and(|now| before.get(of) == Some(now)));
    }
    /// Whoever comes into an epoch sees what all others there see. Else the group had split unseen.
    fn sees(&mut self, at: usize) {
        self.named(at);
        self.devices[at].book.known = self.devices[at].book.epoch;
        let status = self.status(at);
        let name = self.devices[at].name;
        let devices: BTreeSet<DeviceRef> = status
            .devices
            .iter()
            .map(|one| DeviceRef {
                account: one.account,
                device: one.device,
            })
            .collect();
        let is_asked = self.devices[at].book.is_asked;
        // A loss is told first, and takes nothing of the question away.
        let is_lost = matches!(status.brief.state, ChatState::Broken | ChatState::Out);
        if !is_lost && (status.brief.state == ChatState::Request) != is_asked {
            self.explain(at);
            self.fail(&format!(
                "{at} is asked: {is_asked}, {:?}",
                status.brief.state
            ));
        }
        let roster = format!("{:?}", status.binding.roster);
        let people: BTreeSet<Uid> = status.binding.roster.iter().map(|p| p.account).collect();
        if !devices.contains(&name) {
            self.fail("a device is in a group that does not name it");
        }
        let leaving = &mut self.devices[at].book.leaving;
        leaving.retain(|account| people.contains(account));
        let epoch = self.devices[at].book.epoch.unwrap();
        let seen = (roster, devices, people);
        match &self.epochs[epoch].seen {
            None => self.epochs[epoch].seen = Some(seen),
            Some(before) if *before == seen => {}
            Some(before) => self.fail(&format!(
                "two views of one epoch:\n{before:?}\nand\n{seen:?}"
            )),
        }
    }
    /// Fresh packages of the devices named, those that still exist.
    fn packages(&mut self, of: &[DeviceRef]) -> Vec<DevicePackage> {
        let now = self.now;
        let live = self.live();
        let mut packages = Vec::new();
        for name in of {
            let Some(at) = live.iter().find(|at| self.devices[**at].name == *name) else {
                continue;
            };
            let device = &mut self.devices[*at];
            let (package, _, _) = device.core.packages(1, false, now).unwrap().remove(0);
            device.keep();
            packages.push(DevicePackage {
                account: name.account,
                device: name.device,
                package: Raw(package),
            });
        }
        packages
    }
    fn names_of(&self, who: usize) -> Vec<DeviceRef> {
        self.of(who)
            .iter()
            .map(|at| self.devices[*at].name)
            .collect()
    }

    fn begin_first(&mut self) {
        let mut roster = vec![(0, Role::Owner)];
        roster.extend((1..AT_FIRST).map(|who| (who, Role::Member)));
        for at in self.of(0) {
            self.learn_all(at);
        }
        self.begin(0, &roster);
        self.post(0);
        self.head = 0;
    }
    /// A period begun by a device that knows how the last one stood.
    fn begin(&mut self, at: usize, people: &[(usize, Role)]) {
        let own = self.devices[at].name;
        let others: Vec<DeviceRef> = people
            .iter()
            .filter(|(_, role)| *role != Role::Invited)
            .flat_map(|(who, _)| self.names_of(*who))
            .filter(|name| *name != own)
            .collect();
        let packages = self.packages(&others);
        let (now, period) = (self.now, self.devices[at].book.period + 1);
        let before = self.devices[at].book.clone();
        let people_before = self.people_of(at);
        let input = || StartInput {
            chat: CHAT,
            kind: Kind::Group,
            period,
            roster: people
                .iter()
                .map(|(who, role)| RoleOf {
                    account: id(*who),
                    role: *role,
                    since: None,
                })
                .collect(),
            packages: packages.clone(),
            previous_place: (period > 1).then_some(before.place),
            is_accepted: false,
            invites: everybody(),
            roles_given: every_role(),
            now,
        };
        let device = &mut self.devices[at];
        let mut started = device.core.chat_start(input());
        if matches!(started, Err(Error::RosterDiffers)) && self.has_closed_heir(at) {
            // That an account is closed is the server's word: its person is shown who leads, and says yes.
            let hash = self.status(at).offered.unwrap().hash;
            let core = &mut self.devices[at].core;
            core.chat_ask_again(&CHAT.0, Some(hash), now).unwrap();
            started = core.chat_start(input());
            self.asked_about.insert(self.slots.len());
            self.count("starts past a closed account");
        }
        if started.is_err() {
            self.note(format!("{at} may not begin with {people:?}"));
            self.explain(at);
        }
        let (prepared, _) = self.must("a period is begun", started);
        let to = self.epochs.len();
        self.epochs.push(Epoch {
            from: before.known,
            seen: None,
        });
        self.slots.push(Slot {
            what: What::Start,
            attempt: Some(prepared.attempt),
            period,
            from: before.epoch,
            to,
            place: prepared.place,
            begun_at: prepared.place,
            author: own,
            bytes: Raw(Vec::new()),
            message: None,
            invitation: prepared.invitation,
            leaving: before.leaving.clone(),
        });
        let device = &mut self.devices[at];
        device.keep();
        device.outgoing = Some(self.slots.len() - 1);
        device.book = Book {
            stand: Stand::In,
            epoch: Some(to),
            period,
            place: prepared.place,
            pending: None,
            has_missed: false,
            ..before.clone()
        };
        for heard in device.book.heard.values_mut() {
            heard.2 = true;
        }
        device.before_start = Some(before);
        self.note(format!("{at} begins period {period} as epoch {to}"));
        self.still_leave(at, &people_before);
        self.sees(at);
    }
    /// A change that waits to be sent.
    fn change(&mut self, at: usize, input: ChangeInput) {
        let numbers = |names: Vec<DeviceRef>| -> Vec<String> {
            let of = |name: &DeviceRef| {
                let at = self.devices.iter().position(|d| d.name == *name);
                at.map_or("?".to_owned(), |at| {
                    format!("{at} of {}", self.devices[at].who)
                })
            };
            names.iter().map(of).collect()
        };
        let come = input.add.iter().map(|one| DeviceRef {
            account: one.account,
            device: one.device,
        });
        let what = format!(
            "{at} of {} prepares: {:?} come, {:?} go, {} roles; unchecked {:?}",
            self.devices[at].who,
            numbers(come.collect()),
            numbers(input.remove.clone()),
            input.roster.len(),
            self.status(at)
                .unchecked
                .iter()
                .map(|a| a.0[0] - 1)
                .collect::<Vec<_>>(),
        );
        self.note(what);
        let removed = input.remove.clone();
        let asked = format!("{:?} {:?}", input.remove, input.roster);
        let made = self.devices[at].core.chat_change(input);
        if let Err(error) = &made {
            self.explain(at);
            self.fail(&format!("a change is refused with {error:?}: {asked}"));
        }
        let prepared = self.must("a change is made", made);
        let book = &self.devices[at].book;
        let to = self.epochs.len();
        self.slots.push(Slot {
            what: What::Change { removed },
            attempt: Some(prepared.attempt),
            period: book.period,
            from: book.epoch,
            to,
            place: book.place + 1,
            begun_at: book.place + 1,
            author: self.devices[at].name,
            bytes: prepared.change,
            message: None,
            invitation: prepared.invitation,
            leaving: book.leaving.clone(),
        });
        self.epochs.push(Epoch {
            from: self.devices[at].book.epoch,
            seen: None,
        });
        let slot = self.slots.len() - 1;
        let device = &mut self.devices[at];
        device.keep();
        device.book.pending = Some(slot);
        device.outgoing = Some(slot);
        self.note(format!(
            "  as {slot}, from epoch {:?} to {to}",
            self.slots[slot].from
        ));
    }
    /// What the device has to do before it writes. True when that is on its way now.
    fn makes_what_is_due(&mut self, at: usize) -> bool {
        let status = self.status(at);
        let Some(needed) = status.needed else {
            return false;
        };
        let add = self.packages(&needed.add);
        if add.len() < needed.add.len() {
            // The server kept to itself that the list has moved.
            if !self.is_false {
                self.fail("a device on a list is nowhere");
            }
            self.count("devices on a list of before");
            self.learn_all(at);
            return self.makes_what_is_due(at);
        }
        let now = self.now;
        self.count("changes that were due");
        self.change(
            at,
            ChangeInput {
                chat: CHAT,
                add,
                remove: needed.remove,
                roster: needed.roster,
                invites: Vec::new(),
                roles_given: Vec::new(),
                now,
            },
        );
        true
    }
    fn is_ready(&self, at: usize) -> bool {
        let device = &self.devices[at];
        device.is_in()
            && !device.is_ghost
            && !self.is_stopped(at)
            && device.outgoing.is_none()
            && device.book.pending.is_none()
            && !device.book.is_asked
            && !device.book.leaving.contains(&id(device.who))
    }
    fn write(&mut self, at: usize, leaves: bool) {
        if self.is_ready(at) {
            self.write_text(at, leaves);
        }
    }
    fn write_text(&mut self, at: usize, leaves: bool) {
        // The server can keep to itself that a list has moved. Then the text goes to those of before.
        let is_silent = self.is_false && self.random.is(30);
        // But for the list of a stranger the device asks until it has it.
        if !is_silent || !self.status(at).unchecked.is_empty() {
            self.learn_all(at);
        }
        // What holds up no text may wait: somebody to be taken in, or out who said that they leave.
        let may_wait = self.status(at).brief.state == ChatState::Active && self.random.is(40);
        if !may_wait && self.makes_what_is_due(at) {
            return;
        }
        self.texts += 1;
        let body = format!("text {}", self.texts);
        let content = if leaves {
            json!({ "t": "leave" })
        } else {
            json!({ "t": "text", "body": body, "files": [] })
        };
        let mut message = [0xaa; 16];
        message[..8].copy_from_slice(&(self.texts as u64).to_be_bytes());
        let message = Uid(id_of(message));
        let sealed = self.devices[at].core.chat_seal(SealInput {
            chat: CHAT,
            message,
            time: self.now,
            reply_to: None,
            reply_mark: None,
            content: content.to_string(),
            files: Vec::new(),
        });
        let bytes = self.must("a text is written", sealed).envelope;
        let slot = self.slots.len();
        let device = &mut self.devices[at];
        device.keep();
        device.book.running += 1;
        device.book.total += 1;
        device.book.sent.push(slot);
        device.outgoing = Some(slot);
        let book = &device.book;
        self.slots.push(Slot {
            what: What::Text {
                body: content.to_string(),
                leaves,
                running: book.running,
                before: book.total - 1,
            },
            attempt: None,
            period: book.period,
            from: book.epoch,
            to: book.epoch.unwrap(),
            place: book.place + 1,
            begun_at: book.place + 1,
            author: device.name,
            bytes,
            message: Some(message),
            invitation: None,
            leaving: BTreeSet::new(),
        });
        self.note(format!(
            "{at} writes {slot} in epoch {}{}",
            self.slots[slot].to,
            if leaves { ", that they leave" } else { "" }
        ));
        self.count("texts written");
    }

    // ---------------------------------------------------------------------------------- the server

    /// The server takes what a device has made, or refuses it.
    fn post(&mut self, at: usize) {
        let Some(slot) = self.devices[at].outgoing.take() else {
            return;
        };
        let made = &self.slots[slot];
        let attempt = made.attempt.unwrap_or(CHAT);
        let is_start = matches!(made.what, What::Start);
        // Whoever begins a period has read everything there is, else it is refused.
        let is_next = if is_start {
            made.period == self.period + 1 && self.devices[at].book.queue.is_empty()
        } else {
            made.from == Some(self.head) && made.period == self.period
        };
        let is_text = matches!(made.what, What::Text { .. });
        let (from, to, period) = (made.from, made.to, made.period);
        // One that lies takes a second change of one epoch, or a text of an epoch that is over.
        let is_forked = !is_next && self.is_false && self.random.is(40);
        let is_given = is_next || is_forked;
        // It may also say no and hand it on all the same, or say yes and hand it to nobody.
        let says_yes = is_given != (self.is_false && !is_start && self.random.is(4));
        if is_given {
            if !is_text && (is_next || self.random.is(50)) {
                (self.head, self.period) = (to, period);
            }
            self.taken += 1;
            self.slots[slot].place = self.slots[slot].place.max(self.taken);
            if is_forked {
                self.count("things taken out of turn");
            }
            for device in &mut self.devices {
                device.book.queue.push_back(slot);
            }
        }
        self.note(format!(
            "{at} sends {slot}: given {is_given}, yes {says_yes}, from {from:?}"
        ));
        let now = self.now;
        let device = &mut self.devices[at];
        if is_start {
            let before = device.before_start.take();
            if says_yes {
                device.core.chat_started(&CHAT.0, attempt, now).unwrap();
                device.keep();
                // What came before it is over for this device.
                device.book.queue.clear();
                self.named(at);
            } else {
                // All is as it was, or none of the changes that wait in the queue could be read.
                let queue = std::mem::take(&mut device.book.queue);
                device.core.chat_dropped(&CHAT.0, attempt).unwrap();
                device.keep();
                device.book = Book {
                    queue,
                    ..before.unwrap()
                };
                if self.random.is(30) {
                    device.restart(now);
                }
                self.count("starts refused");
            }
            return;
        }
        if says_yes {
            return;
        }
        if is_text {
            let message = self.slots[slot].message.unwrap();
            device.core.chat_unsent(&CHAT.0, message).unwrap();
            if device.book.sent.contains(&slot) && device.book.refused.insert(slot) {
                device.book.total -= 1;
            }
            device.keep();
            self.count("texts refused");
        } else if device.book.pending == Some(slot) {
            device.core.chat_dropped(&CHAT.0, attempt).unwrap();
            device.book.pending = None;
            device.keep();
            self.count("changes refused");
        }
    }

    /// The next thing the server has for a device, or a lie.
    fn give_all(&mut self, at: usize) {
        // An own start on its way is answered before anything else is read.
        self.post(at);
        while !self.devices[at].book.queue.is_empty() {
            self.give(at);
        }
    }
    /// Reads what lies ahead as one page, on a copy, and holds it against the same one by one. A server
    /// that lies spoils some of it, leaves places out and gives others twice.
    fn try_page(&mut self, at: usize) {
        if self.devices[at].book.stand == Stand::Outside {
            return;
        }
        let ahead: Vec<usize> = self.devices[at].book.queue.iter().copied().collect();
        let texts_and_changes = ahead
            .into_iter()
            .take_while(|slot| !matches!(self.slots[*slot].what, What::Start));
        let ahead: Vec<usize> = texts_and_changes.take(8).collect();
        let mut page = Vec::new();
        for slot in ahead {
            let lies = [Lie::Altered, Lie::OtherMessage, Lie::OtherPeriod];
            let is_spoiled = self.is_false && self.random.is(12);
            let lie = if is_spoiled {
                self.random.one(&lies).unwrap()
            } else {
                Lie::None
            };
            let mut envelope = self.envelope(at, slot, lie);
            envelope.place += page.len() as u64;
            if self.is_false && self.random.is(2) {
                envelope.place = envelope.place + 1 - 2 * self.random.below(2) as u64;
            }
            page.push(envelope);
        }
        if page.is_empty() {
            return;
        }
        let device = &self.devices[at];
        let (who, now) = (id(device.who), self.now);
        let open = |records: &page::Records| Device::open(who, records, now);
        let read = page::reads_like_singles(&open, &device.records, &page, now);
        let read = read.unwrap_or_else(|why| self.fail(&format!("{at}: {why}")));
        self.count("pages read as one and one by one");
        if read < page.len() {
            self.count("pages that stopped");
        }
    }
    fn give(&mut self, at: usize) {
        if self.devices[at]
            .outgoing
            .is_some_and(|slot| matches!(self.slots[slot].what, What::Start))
        {
            return;
        }
        if self.devices[at].book.queue.len() > 1 && self.random.is(12) {
            self.try_page(at);
        }
        if self.is_false && !self.slots.is_empty() {
            match self.random.below(100) {
                0..=3 => {
                    // Something old again, or something a newcomer should never see.
                    let old = self.random.below(self.slots.len());
                    self.count("old things given again");
                    return self.deliver(at, old, Lie::None);
                }
                4..=5 if self.devices[at].book.queue.len() > 1 => {
                    self.devices[at].book.queue.swap(0, 1);
                    self.count("orders changed");
                }
                6..=7 => {
                    if let Some(slot) = self.devices[at].book.queue.pop_front() {
                        self.keep_back(at, slot);
                    }
                    return;
                }
                8..=10 => {
                    if let Some(slot) = self.devices[at].book.queue.front().copied() {
                        let lies = [Lie::Altered, Lie::OtherMessage, Lie::OtherPeriod];
                        let lie = self.random.one(&lies).unwrap();
                        self.count("things altered");
                        self.deliver(at, slot, lie);
                        // Sometimes the true one follows, sometimes never.
                        if self.random.is(50) {
                            self.devices[at].book.queue.pop_front();
                        }
                    }
                    return;
                }
                _ => {}
            }
        }
        if let Some(slot) = self.devices[at].book.queue.pop_front() {
            if self.is_restless && self.random.is(3) {
                self.count("places the server lost");
                return self.lost_a_change(at);
            }
            // The records of one call are not stored: the application begins again from those before.
            if self.random.is(5) && self.devices[at].book.stand != Stand::Outside {
                let before = (
                    self.devices[at].records.clone(),
                    self.devices[at].book.clone(),
                );
                let outgoing = self.devices[at].outgoing;
                self.deliver(at, slot, Lie::None);
                let now = self.now;
                let device = &mut self.devices[at];
                (device.records, device.book) = before;
                device.outgoing = outgoing;
                device.restart(now);
                self.count("transactions lost");
            }
            self.deliver(at, slot, Lie::None);
        }
    }
    /// A place is passed, with the truth about it, a lie or not a word.
    fn keep_back(&mut self, at: usize, slot: usize) {
        self.count("things kept back");
        let is_change = !matches!(self.slots[slot].what, What::Text { .. });
        let now = self.now;
        let device = &mut self.devices[at];
        self.trace.push(format!("{at} is not given {slot}"));
        if device.book.stand == Stand::Outside || self.random.is(50) {
            return;
        }
        let says_change = is_change != self.random.is(30);
        let to = device.book.place + 1;
        device
            .core
            .chat_skip(&CHAT.0, to, says_change, now)
            .unwrap();
        device.keep();
        device.book.place = to;
        device.book.has_missed |= says_change;
        if says_change && device.book.stand == Stand::In {
            device.book.stand = Stand::Broken;
        }
    }

    // -------------------------------------------------------------------------------------- reading

    fn deliver(&mut self, at: usize, slot: usize, lie: Lie) {
        let name = self.devices[at].name;
        let made = &self.slots[slot];
        let is_invited = made.invitation.as_ref().is_some_and(|i| {
            i.devices
                .iter()
                .any(|d| (d.account, d.device) == (name.account, name.device))
        });
        let (from, author) = (made.from, made.author);
        let book = &self.devices[at].book;
        self.trace.push(format!(
            "{at} is given {slot} ({lie:?}) at place {}, {:?} in epoch {:?} of period {}",
            book.place + 1,
            book.stand,
            book.epoch,
            book.period
        ));
        let is_start = matches!(made.what, What::Start);
        if author == name && is_start {
            return;
        }
        // Whoever stands where the change begins reads it, also when it takes the device out and in again.
        let follows = book.stand == Stand::In && !is_start && book.epoch == from;
        if is_invited && !follows {
            return self.join(at, slot);
        }
        if is_start {
            // It names this device not: the chat goes on without it.
            return self.lost_a_change(at);
        }
        if self.devices[at].book.stand == Stand::Outside {
            return;
        }
        if matches!(self.slots[slot].what, What::Text { .. }) {
            self.open_text(at, slot, lie);
        } else {
            self.open_change(at, slot, lie);
            if is_invited && self.devices[at].book.stand == Stand::Out {
                self.join(at, slot);
            }
        }
    }
    fn lost_a_change(&mut self, at: usize) {
        let now = self.now;
        let device = &mut self.devices[at];
        if device.book.stand == Stand::Outside {
            return;
        }
        let to = device.book.place + 1;
        device.core.chat_skip(&CHAT.0, to, true, now).unwrap();
        device.keep();
        device.book.place = to;
        device.book.has_missed = true;
        if device.book.stand == Stand::In {
            device.book.stand = Stand::Broken;
        }
    }
    fn envelope(&mut self, at: usize, slot: usize, lie: Lie) -> Envelope {
        let made = &self.slots[slot];
        let (mut bytes, mut message, mut period) = (made.bytes.clone(), made.message, made.period);
        let kind = match made.what {
            What::Text { .. } => EnvelopeKind::Text,
            _ => EnvelopeKind::Change,
        };
        match lie {
            Lie::None => {}
            Lie::OtherMessage if message.is_some() => message = Some(CHAT),
            Lie::OtherPeriod => period += 1,
            _ => {
                let place = self.random.below(bytes.0.len());
                bytes.0[place] ^= 1 << self.random.below(8);
            }
        }
        Envelope {
            chat: CHAT,
            period,
            place: self.devices[at].book.place + 1,
            kind,
            message,
            bytes,
        }
    }
    /// Opens what the server gave. A list that is missing is asked for, and the place opened again.
    fn open(&mut self, at: usize, slot: usize, lie: Lie) -> Option<Item> {
        for is_asked in [false, true] {
            let mut envelope = self.envelope(at, slot, lie);
            if is_asked && lie == Lie::None {
                envelope.bytes = self.slots[slot].bytes.clone();
            }
            let now = self.now;
            let opened = self.devices[at].core.chat_open(envelope, now);
            self.devices[at].keep();
            match opened {
                Ok((item, brief)) => {
                    self.devices[at].book.place += 1;
                    if brief.place != self.devices[at].book.place {
                        self.fail("a place was lost");
                    }
                    return Some(item);
                }
                Err(Error::ListOlder) if !is_asked => self.learn_all(at),
                Err(Error::ListOlder) => return None,
                Err(error) => self.fail(&format!("{at} opens {slot}: {error:?}")),
            }
        }
        None
    }
    fn open_text(&mut self, at: usize, slot: usize, lie: Lie) {
        let made = &self.slots[slot];
        let What::Text {
            body,
            leaves,
            running,
            before,
        } = &made.what
        else {
            unreachable!()
        };
        let (body, leaves, running, before) = (body.clone(), *leaves, *running, *before);
        let (author, message, epoch, period) = (made.author, made.message, made.to, made.period);
        let book = &self.devices[at].book;
        let is_own = author == self.devices[at].name;
        let heard = book.heard.get(&author).copied();
        let is_in = matches!(book.stand, Stand::In | Stand::Broken);
        // The one rule. Everything below only names the reasons.
        let why_not = if lie != Lie::None {
            Some("altered")
        } else if !is_in {
            Some("not in the group")
        } else if period != book.period {
            Some("of another period")
        } else if is_own && book.sent.contains(&slot) {
            None
        } else if is_own {
            Some("an own one that was read")
        } else if book.epoch != Some(epoch) {
            Some("of another epoch")
        } else if book.read.contains(&slot) {
            Some("read before")
        } else if heard.is_some_and(|(last, _, is_anew)| running <= last && !is_anew) {
            Some("after a later one of its author")
        } else if book.leaving.contains(&author.account) {
            Some(HAS_LEFT)
        } else {
            None
        };
        let missing = match heard {
            // It has forgotten the chat, and counts from the beginning.
            Some((last, _, true)) if !is_own && running <= last => before,
            Some((_, total, _)) if !is_own => before.saturating_sub(total),
            _ => 0,
        };
        let is_ghost = self.devices[at].is_ghost;
        match (self.open(at, slot, lie), why_not) {
            (
                Some(Item::Text {
                    from,
                    message: named,
                    content,
                    missing_before,
                    ..
                }),
                None,
            ) => {
                let is_true = from == author
                    && Some(named) == message
                    && content == body
                    && missing_before == missing;
                if !is_true {
                    self.fail(&format!(
                        "{at} reads {slot} otherwise than it was written: {content}, {missing_before} missing and not {missing}"
                    ));
                }
                // Its author saw this device in the group when it was written.
                let (_, devices, _) = self.epochs[epoch].seen.as_ref().unwrap();
                if !devices.contains(&self.devices[at].name) {
                    self.fail("somebody read what was not written to them");
                }
                let book = &mut self.devices[at].book;
                if is_own {
                    book.sent.retain(|one| *one != slot);
                } else {
                    book.heard.insert(author, (running, before + 1, false));
                    book.read.insert(slot);
                }
                if leaves {
                    book.leaving.insert(author.account);
                }
                self.count(if is_ghost {
                    "texts read by a stolen copy, of its own epoch"
                } else {
                    "texts read"
                });
            }
            (Some(Item::Unreadable { error, from, .. }), Some(HAS_LEFT)) => {
                if (error, from) != ("wants_to_leave", Some(author)) {
                    self.fail(&format!("{at} opens {slot} of somebody who left: {error}"));
                }
                // It came, so nothing is missing after it.
                let book = &mut self.devices[at].book;
                book.heard.insert(author, (running, before + 1, false));
                self.count(HAS_LEFT);
            }
            (Some(Item::Unreadable { .. }), Some(why)) => self.count(why),
            // Its author has another identity by now, and this device never knew the former one.
            (Some(Item::Unreadable { from: None, .. }), None) if self.has_new_identity(author) => {
                self.count("texts whose author cannot be checked any more");
            }
            (item, why) => self.fail(&format!("{at} opens {slot}, expected {why:?}: {item:?}")),
        }
    }
    /// The list the server has now does not hold this device, nor the entry that took it off.
    fn has_new_identity(&self, of: DeviceRef) -> bool {
        let who = (0..PEOPLE).find(|who| id(*who) == of.account).unwrap();
        !self.lists[who].iter().any(|entry| {
            let (claim, _) = protected_core::lists::claims(&entry.0).unwrap();
            claim.device == of.device.0
        })
    }

    fn open_change(&mut self, at: usize, slot: usize, lie: Lie) {
        let made = &self.slots[slot];
        let What::Change { removed } = &made.what else {
            unreachable!()
        };
        let name = self.devices[at].name;
        let takes_out = removed.contains(&name);
        let (author, from, to, period) = (made.author, made.from, made.to, made.period);
        let book = &self.devices[at].book;
        let is_in = matches!(book.stand, Stand::In | Stand::Broken);
        let is_own = book.pending == Some(slot);
        // Who may go is judged by who said so, and this device may not have been given that.
        let has_heard = made.leaving.is_subset(&book.leaving);
        let come = made.invitation.iter().flat_map(|one| &one.devices);
        let come: Vec<DeviceRef> = come
            .map(|one| DeviceRef {
                account: one.account,
                device: one.device,
            })
            .collect();
        let why_not = if lie != Lie::None {
            Some("a change that was altered")
        } else if !is_in {
            Some("a change for those in the group")
        } else if period != book.period || book.epoch != from {
            Some("a change of another epoch")
        } else if author == name && !is_own {
            Some("an own change that was given up")
        } else {
            None
        };
        let (author, leaving) = (author, has_heard);
        match (self.open(at, slot, lie), why_not) {
            (Some(Item::Out { by, .. }), None) if takes_out && by == author => {
                let device = &mut self.devices[at];
                device.book = Book {
                    stand: Stand::Out,
                    epoch: None,
                    known: Some(to),
                    has_missed: false,
                    pending: None,
                    sent: Vec::new(),
                    ..device.book.clone()
                };
                device.outgoing = None;
                self.count("devices taken out");
                if self.random.is(40) {
                    self.forget(at);
                }
            }
            (
                Some(Item::Change {
                    by, is_own: own, ..
                }),
                None,
            ) if !takes_out && by == author && own == is_own => {
                let device = &mut self.devices[at];
                device.book.epoch = Some(to);
                for one in &come {
                    if let Some(heard) = device.book.heard.get_mut(one) {
                        heard.2 = true;
                    }
                }
                if device.book.pending.take().is_some() && !is_own {
                    // Another one was faster. What was made here is not sent any more.
                    device.outgoing = None;
                }
                self.sees(at);
                self.count("changes read");
            }
            (Some(Item::Unreadable { .. }), Some(why)) => {
                self.count(why);
                let book = &mut self.devices[at].book;
                book.has_missed = true;
                if book.stand == Stand::In {
                    book.stand = Stand::Broken;
                }
            }
            (Some(Item::Unreadable { .. }), None) if !leaving => {
                self.count("changes by somebody's word that was kept back");
                self.devices[at].book.stand = Stand::Broken;
            }
            // Somebody has had two other identities since, and this device knows the last one alone.
            (None, None) => {
                self.count("changes whose lists are gone");
                self.lost_a_change(at);
            }
            (item, why) => self.fail(&format!("{at} opens {slot}, expected {why:?}: {item:?}")),
        }
    }

    fn join(&mut self, at: usize, slot: usize) {
        let (now, name) = (self.now, self.devices[at].name);
        let (period, from, to) = {
            let made = &self.slots[slot];
            (made.period, made.from, made.to)
        };
        let inviter = self.slots[slot].author;
        let place = self.slots[slot].place;
        // The change that took it out and in again is one place, and it has read that.
        let book = &self.devices[at].book;
        let is_same = book.stand == Stand::Out && book.known == Some(to);
        let place = place.max(book.place + u64::from(!is_same));
        let people_before = self.people_of(at);
        let begun_at = self.slots[slot].begun_at;
        let people = self.slots[slot].invitation.as_ref().unwrap();
        let people = protected_core::binding::Roster::read(&people.roster.0).unwrap();
        let people = people.people_hash(&Default::default()).unwrap().to_vec();
        for asked in 0..4 {
            let invitation = self.slots[slot].invitation.as_ref().unwrap();
            let input = join_input(invitation, name, place, CHAT, period, now);
            let joined = self.devices[at].core.chat_join(input);
            self.devices[at].keep();
            let book = &self.devices[at].book;
            let is_lost = matches!(book.stand, Stand::Broken | Stand::Out);
            // Another roster was known where it was begun, or somebody's word that they leave.
            let is_other = book.epoch != from
                || !self.slots[slot].leaving.is_subset(&book.leaving)
                || self.asked_about.contains(&slot);
            if let Err(error) = &joined {
                self.trace.push(format!("  {at} is not let in: {error:?}"));
            }
            // What a person is shown is of this invitation and of no other.
            let is_known = book.stand != Stand::Outside;
            let offered = is_known.then(|| self.status(at).offered).flatten();
            let is_judged = matches!(joined, Err(Error::RosterDiffers | Error::ListOlder));
            if is_judged && offered.as_ref().is_some_and(|o| o.period != period) {
                self.fail(&format!("{at} is shown another period than {period}"));
            }
            match joined {
                Ok(_) => {
                    let may = match book.stand {
                        Stand::Outside => true,
                        Stand::In => period == book.period + 1,
                        _ => period >= book.period,
                    };
                    if !may {
                        self.fail("a device went back to a period of before");
                    }
                    let before = book.clone();
                    let is_next = if period == before.period {
                        place - before.place <= 1
                    } else {
                        begun_at == before.place + 1
                    };
                    let has_read_all =
                        is_next && before.stand != Stand::Broken && !before.has_missed;
                    let device = &mut self.devices[at];
                    device.outgoing = None;
                    device.book = Book {
                        stand: Stand::In,
                        epoch: Some(to),
                        period,
                        place,
                        pending: None,
                        has_missed: false,
                        ..device.book.clone()
                    };
                    for heard in self.devices[at].book.heard.values_mut() {
                        heard.2 = true;
                    }
                    self.note(format!("  and {at} is in epoch {to}"));
                    let is_new = people_before.is_empty();
                    let has_said_so = self.devices[at].book.takes.take() == Some(people);
                    let is_put_in = inviter.account != name.account
                        && (is_new
                            || self.was_out(at, &people_before, has_read_all) && !has_said_so);
                    self.devices[at].book.is_asked |= is_put_in;
                    self.still_leave(at, &people_before);
                    self.sees(at);
                    if !is_new && !has_said_so && inviter.account != name.account {
                        self.weighs(at, &before, to, is_put_in, has_read_all);
                    }
                    if self.random.is(70) {
                        self.says_yes(at);
                    }
                    return self.count("devices that came in");
                }
                // Its person is shown who is in it, and takes it or leaves it. What was shown is taken.
                // `ListOlder` when it has asked and it is still so: an owner whose account may be closed.
                Err(error @ (Error::RosterDiffers | Error::ListOlder))
                    if is_other
                        && (error == Error::RosterDiffers || asked > 0 && offered.is_some()) =>
                {
                    let offered = offered.unwrap();
                    self.count("starts out of another epoch");
                    if self.devices[at].book.place < place {
                        self.lost_a_change(at);
                    }
                    if !(self.takes_all || self.random.is(30)) {
                        return;
                    }
                    self.count("people who took the group as it is");
                    let device = &mut self.devices[at];
                    let yes = device.core.chat_ask_again(&CHAT.0, Some(offered.hash), now);
                    yes.unwrap();
                    device.keep();
                    device.book.takes = Some(offered.hash.0.to_vec());
                }
                // Somebody is not in it any more, and nobody has told this device that their account is stopped.
                // It asks once, before it asks its person.
                Err(Error::RosterDiffers) if asked == 0 && !self.stopped.is_empty() => {
                    self.count("people who were missing until it was asked why");
                    self.learn_all(at);
                }
                // Somebody in it has had two other identities since, and this device knows the last alone.
                Err(Error::ListOlder) if asked > 0 && self.names_somebody_gone(at, slot) => {
                    self.count("starts with somebody who cannot be checked any more");
                    return self.lost_a_change(at);
                }
                Err(Error::ListOlder) => {
                    if self.has_new_identity(inviter) {
                        self.count("invitations of somebody with another identity by now");
                        return self.lost_a_change(at);
                    }
                    // It has asked for all there is: a roster that does not follow, as with `ChangeRefused`.
                    if asked > 0 && is_other {
                        self.count("starts out of another epoch");
                        return self.lost_a_change(at);
                    }
                    self.learn_all(at);
                }
                // It heard nothing of the period between: it asks, and its state is lost.
                Err(Error::WrongPeriod) if book.stand == Stand::In && period > book.period + 1 => {
                    self.lost_a_change(at);
                }
                Err(Error::WrongPeriod)
                    if period <= book.period && !(is_lost && period == book.period) =>
                {
                    return self.count("invitations to what is over");
                }
                Err(Error::ChangeRefused) if self.is_used(at, slot) => {
                    return self.count("invitations that were used");
                }
                // Begun by somebody whose roster was another one.
                Err(Error::ChangeRefused) if is_other => {
                    self.count("starts out of another epoch");
                    return self.lost_a_change(at);
                }
                Err(error) => self.fail(&format!("{at} does not come in by {slot}: {error:?}")),
            }
        }
        self.fail("a device asks for lists without an end");
    }
    fn names_somebody_gone(&self, at: usize, slot: usize) -> bool {
        let roster = &self.slots[slot].invitation.as_ref().unwrap().roster;
        let roster = protected_core::binding::Roster::read(&roster.0).unwrap();
        roster.0.iter().any(|(account, person)| {
            let known = self.devices[at].core.contact(account, self.now).list;
            let named = person.list.map(|list| list.0);
            known.is_some_and(|known| named.is_some_and(|named| named != known.identity.0))
        })
    }
    /// The private part of the package is gone, or was never in this copy of the device.
    fn is_used(&self, at: usize, slot: usize) -> bool {
        let to = self.slots[slot].to;
        self.devices[at].is_ghost || self.trace.contains(&format!("  and {at} is in epoch {to}"))
    }

    // ------------------------------------------------------------------------------------ the steps

    fn step(&mut self) {
        self.now += 60;
        let live = self.live();
        let at = self.random.one(&live).unwrap();
        match self.random.below(100) {
            0..=44 => {
                let every = (0..self.devices.len()).collect::<Vec<_>>();
                let at = self.random.one(&every).unwrap();
                if !self.is_stopped(at) || self.random.is(10) {
                    for _ in 0..=self.random.below(6) {
                        self.give(at);
                    }
                }
            }
            45..=56 if self.is_restless => {
                self.give_all(at);
                self.says_yes(at);
                self.lead(at);
                self.give_all(at);
            }
            57..=64 if self.is_restless => self.ask_again(at),
            45..=64 => self.write(at, false),
            65..=84 => {
                let waiting: Vec<usize> = live
                    .into_iter()
                    .filter(|at| self.devices[*at].outgoing.is_some() && !self.is_stopped(*at))
                    .collect();
                if let Some(at) = self.random.one(&waiting) {
                    self.post(at);
                }
            }
            85..=90 => self.lead(at),
            91 => {
                let who = self.random.below(PEOPLE);
                if !self.stopped.contains_key(&who) {
                    self.link(who);
                }
            }
            92 => {
                let who = self.random.below(PEOPLE);
                if !self.stopped.contains_key(&who) {
                    let copies = self
                        .of(who)
                        .iter()
                        // Before its own start is answered it reads nothing more.
                        .filter(|at| self.devices[**at].before_start.is_none())
                        .map(|at| self.devices[*at].copy(self.now))
                        .collect::<Vec<_>>();
                    self.unlink(who);
                    for copy in copies.into_iter().take(1) {
                        self.note(format!("  {} is a stolen copy", self.devices.len()));
                        self.devices.push(copy);
                    }
                }
            }
            93 => {
                if self.random.is(40) {
                    let who = self.random.below(PEOPLE);
                    if !self.stopped.contains_key(&who) {
                        self.fresh(who);
                        self.note(format!("{who} has lost everything and begins anew"));
                        self.count("people who began anew");
                    }
                }
            }
            94 => {
                let now = self.now;
                if self.devices[at].before_start.is_none() {
                    self.devices[at].restart(now);
                }
            }
            95 => self.write(at, true),
            96 => self.ask_again(at),
            97 if self.random.is(50) => self.forget(at),
            97 => self.ask_again(at),
            98 => {
                self.says_yes(at);
                if self.is_ready(at) || self.devices[at].book.stand == Stand::Broken {
                    self.begin_again(at);
                }
            }
            _ => {
                if self.stopped.is_empty() && self.random.is(30) {
                    let who = self.random.below(PEOPLE);
                    let is_closed = self.random.is(50);
                    self.stopped.insert(who, is_closed);
                    self.note(format!(
                        "the account of {who} is stopped, closed {is_closed}"
                    ));
                }
            }
        }
    }
    /// An owner or admin changes who is in it, or somebody renews the keys.
    fn lead(&mut self, at: usize) {
        if !self.is_ready(at) {
            return;
        }
        self.learn_all(at);
        if self.makes_what_is_due(at) {
            return;
        }
        let status = self.status(at);
        let own = id(self.devices[at].who);
        let roles: BTreeMap<Uid, Role> = status
            .binding
            .roster
            .iter()
            .map(|person| (person.account, person.role))
            .collect();
        let mine = roles[&own];
        let who = match self.is_restless {
            true => self.random.below(2) + 1,
            false => self.random.below(PEOPLE),
        };
        let account = id(who);
        let mut input = ChangeInput {
            chat: CHAT,
            add: Vec::new(),
            remove: Vec::new(),
            roster: Vec::new(),
            invites: everybody(),
            roles_given: every_role(),
            now: self.now,
        };
        match roles.get(&account) {
            None if mine != Role::Member && !self.stopped.contains_key(&who) => {
                // Some are asked first, and have no device in the group until they have said yes.
                let role = match self.random.is(40) {
                    true => Role::Invited,
                    false => Role::Member,
                };
                if role == Role::Member {
                    let names = self.names_of(who);
                    input.add = self.packages(&names);
                }
                input.roster.push(RoleChange {
                    account,
                    role: Some(role),
                });
            }
            Some(Role::Invited) if self.random.is(60) => {
                let names = self.names_of(who);
                input.add = self.packages(&names);
                input.invites = Vec::new();
                input.roles_given = Vec::new();
                input.roster.push(RoleChange {
                    account,
                    role: Some(Role::Member),
                });
            }
            Some(theirs)
                if account != own
                    && (mine == Role::Owner || (mine == Role::Admin && !theirs.leads())) =>
            {
                let role = match self.random.below(4) {
                    0 | 1 => None,
                    2 if mine == Role::Owner => Some(Role::Admin),
                    3 if mine == Role::Owner => Some(Role::Owner),
                    _ => return,
                };
                if role == Some(*theirs) {
                    return;
                }
                if role.is_none() {
                    input.remove = status
                        .devices
                        .iter()
                        .filter(|one| one.account == account)
                        .map(|one| DeviceRef {
                            account,
                            device: one.device,
                        })
                        .collect();
                    // Somebody has copied one of these phones before.
                    let copied = self.of(who).first().map(|at| &self.devices[*at]);
                    // Before its own start is answered it reads nothing more.
                    if let Some(copied) = copied.filter(|one| one.before_start.is_none()) {
                        let copy = copied.copy(self.now);
                        self.note(format!("  {} is a stolen copy", self.devices.len()));
                        self.devices.push(copy);
                    }
                }
                input.roster.push(RoleChange { account, role });
            }
            // It renews the keys.
            _ => {}
        }
        self.change(at, input);
    }
    /// The person deletes the chat on this device, which counts from the beginning when it is in again.
    fn forget(&mut self, at: usize) {
        let device = &mut self.devices[at];
        if device.book.stand == Stand::Outside || device.is_ghost || device.outgoing.is_some() {
            return;
        }
        device.core.chat_forget(&CHAT.0).unwrap();
        device.keep();
        device.book = Book {
            queue: std::mem::take(&mut device.book.queue),
            ..Book::default()
        };
        self.count("chats forgotten");
    }
    /// A device that cannot follow is taken out and in again by somebody else.
    fn ask_again(&mut self, by: usize) {
        if !self.is_ready(by) {
            return;
        }
        self.learn_all(by);
        if self.makes_what_is_due(by) {
            return;
        }
        let status = self.status(by);
        let in_it = |name: &DeviceRef| {
            status
                .devices
                .iter()
                .any(|one| (one.account, one.device) == (name.account, name.device))
        };
        let people: Vec<Uid> = status.binding.roster.iter().map(|p| p.account).collect();
        let lost: Vec<usize> = self
            .live()
            .into_iter()
            .filter(|at| {
                let device = &self.devices[*at];
                *at != by
                    && device.book.stand != Stand::In
                    && device.outgoing.is_none()
                    && people.contains(&id(device.who))
                    && in_it(&device.name)
            })
            .collect();
        let Some(at) = self.random.one(&lost) else {
            return;
        };
        let now = self.now;
        let device = &mut self.devices[at];
        let package = if device.book.stand == Stand::Outside {
            device.core.packages(1, false, now).unwrap().remove(0).0
        } else {
            device.core.chat_ask_again(&CHAT.0, None, now).unwrap()
        };
        device.keep();
        let name = device.name;
        self.count("devices that asked to come in again");
        self.change(
            by,
            ChangeInput {
                chat: CHAT,
                add: vec![DevicePackage {
                    account: name.account,
                    device: name.device,
                    package: Raw(package),
                }],
                remove: vec![name],
                roster: Vec::new(),
                invites: Vec::new(),
                roles_given: Vec::new(),
                now,
            },
        );
    }
    /// People and roles as this device has them.
    fn keys_of(&self, at: usize) -> Roster {
        let people = self.status(at).binding.roster;
        let person = |one: &RosterView| Person {
            role: one.role,
            since: one.since,
            list: None,
        };
        Roster(people.iter().map(|p| (p.account.0, person(p))).collect())
    }
    /// Who has said that they leave, and with the closed accounts beside them.
    fn gone_for(&self, at: usize, with_closed: bool) -> BTreeSet<[u8; 16]> {
        let left = self.devices[at].book.leaving.iter().map(|of| of.0);
        let closed = self.stopped.iter().filter(|(_, is_closed)| **is_closed);
        let closed = closed.filter(|_| with_closed).map(|(who, _)| id(*who).0);
        left.chain(closed).collect()
    }
    /// By the keys another one leads than by the server's word.
    fn has_closed_heir(&self, at: usize) -> bool {
        let keys = self.keys_of(at);
        let [without, with] = [false, true].map(|closed| keys.leader(&self.gone_for(at, closed)));
        without != with
    }
    fn begin_again(&mut self, at: usize) {
        if self.devices[at].is_ghost || self.is_stopped(at) || self.devices[at].outgoing.is_some() {
            return;
        }
        self.learn_all(at);
        let status = self.status(at);
        let mut roster: BTreeMap<Uid, Role> = status
            .binding
            .roster
            .iter()
            .map(|person| (person.account, person.role))
            .collect();
        for RoleChange { account, role } in status.needed.map(|n| n.roster).unwrap_or_default() {
            match role {
                Some(role) => drop(roster.insert(account, role)),
                None => drop(roster.remove(&account)),
            }
        }
        // A period names the people of the room. Whose account is closed is not in it, and the one who
        // follows by the keys has it then.
        let closed =
            |account: &Uid| self.stopped.get(&usize::from(account.0[0] - 1)) == Some(&true);
        roster.retain(|account, _| !closed(account));
        if !roster.values().any(|role| *role == Role::Owner) {
            let heir = self.keys_of(at).heir(&self.gone_for(at, true)).unwrap();
            roster.insert(Uid(heir), Role::Owner);
        }
        let people: Vec<(usize, Role)> = roster
            .into_iter()
            .map(|(account, role)| {
                let who = (0..PEOPLE).find(|who| id(*who) == account).unwrap();
                (who, role)
            })
            .collect();
        self.begin(at, &people);
    }

    // -------------------------------------------------------------------------------------- the end

    /// An honest server again. Whoever is in the group by then reads everybody.
    fn end(&mut self) {
        self.is_false = false;
        self.is_restless = false;
        self.note("the server is honest from here on".to_owned());
        for round in 0..16 {
            self.now += 3_600;
            self.note(format!("round {round}"));
            for at in self.live() {
                self.says_yes(at);
                self.post(at);
            }
            for at in 0..self.devices.len() {
                self.give_all(at);
            }
            let stands = |world: &Self, at: usize| {
                world.is_ready(at) && world.devices[at].book.epoch == Some(world.head)
            };
            let live: Vec<usize> = self
                .live()
                .into_iter()
                .filter(|at| !self.is_stopped(*at))
                .collect();
            // Something was sent in this very round: that is read first.
            if live
                .iter()
                .any(|at| !self.devices[*at].book.queue.is_empty())
            {
                continue;
            }
            let Some(first) = live.iter().copied().find(|at| stands(self, *at)) else {
                // Nobody can follow the server's book any more: whoever came furthest begins again.
                let can = |at: &usize| {
                    let book = &self.devices[*at].book;
                    matches!(book.stand, Stand::In | Stand::Broken)
                        && !book.leaving.contains(&id(self.devices[*at].who))
                };
                let Some(at) = live
                    .iter()
                    .copied()
                    .filter(can)
                    .max_by_key(|at| self.devices[*at].book.period)
                else {
                    return self.count("groups that nobody was left in");
                };
                self.period = self.devices[at].book.period;
                self.says_yes(at);
                self.begin_again(at);
                continue;
            };
            // A word that the server kept from the one is known to another.
            let ready: Vec<usize> = live
                .iter()
                .copied()
                .filter(|at| stands(self, *at))
                .collect();
            if ready.into_iter().any(|at| {
                self.learn_all(at);
                self.makes_what_is_due(at)
            }) {
                continue;
            }
            // Nobody who is in it by now has heard that word: it is said again in the new period.
            let unheard = live.iter().copied().find(|at| {
                let Device { book, who, .. } = &self.devices[*at];
                let is_there = book.stand == Stand::In && book.epoch == Some(self.head);
                is_there && book.leaving.contains(&id(*who))
            });
            if let Some(at) = unheard {
                self.count("people who said again that they leave");
                self.write_text(at, true);
                continue;
            }
            let status = self.status(first);
            let missing = status.devices.iter().any(|one| {
                live.iter().any(|at| {
                    let device = &self.devices[*at];
                    device.name.device == one.device && !stands(self, *at)
                })
            });
            if missing {
                self.takes_all |= round == 8;
                if round % 4 == 3 {
                    self.begin_again(first);
                } else {
                    self.ask_again(first);
                }
                continue;
            }
            return self.everybody_reads_everybody(&status);
        }
        self.fail("the group does not come together again");
    }
    fn everybody_reads_everybody(&mut self, status: &ChatStatus) {
        let all: Vec<usize> = self
            .live()
            .into_iter()
            .filter(|at| {
                let name = self.devices[*at].name;
                status.devices.iter().any(|one| one.device == name.device)
            })
            .filter(|at| !self.is_stopped(*at))
            .collect();
        for at in &all {
            self.write(*at, false);
            let slot = self.devices[*at].outgoing;
            self.post(*at);
            for reader in 0..self.devices.len() {
                self.give_all(reader);
            }
            let Some(slot) =
                slot.filter(|slot| matches!(self.slots[*slot].what, What::Text { .. }))
            else {
                self.fail("a change was due where none was");
            };
            for reader in all.iter().filter(|reader| *reader != at) {
                if !self.devices[*reader].book.read.contains(&slot) {
                    self.fail(&format!("{reader} did not read {slot} of {at}"));
                }
            }
        }
        self.count("groups in which everybody reads everybody at the end");
    }
}

fn join_input(
    invitation: &Invitation,
    name: DeviceRef,
    place: u64,
    chat: Uid,
    period: u32,
    now: u64,
) -> JoinInput {
    let ours = invitation.devices.iter().find(|d| d.device == name.device);
    JoinInput {
        welcome: invitation.welcome.clone(),
        secrets: ours.unwrap().secrets.clone(),
        tree: invitation.tree.iter().map(|p| p.bytes.clone()).collect(),
        roster: invitation.roster.clone(),
        place,
        expected: Expected {
            chat,
            kind: if chat == CHAT { Kind::Group } else { Kind::Own },
            period,
            people: None,
        },
        now,
    }
}

fn runs(is_restless: bool) -> BTreeMap<&'static str, usize> {
    let of = |name: &str| std::env::var(name).ok();
    let (first, last) = of("RANDOM_GROUPS").map_or((1, 6), |seeds| {
        let (first, last) = seeds.split_once('-').expect("first-last");
        (first.parse().unwrap(), last.parse().unwrap())
    });
    let steps = of("RANDOM_STEPS").map_or(400, |steps| steps.parse().unwrap());
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    for seed in first..=last {
        let mut world = World::new(seed, is_restless);
        for _ in 0..steps {
            world.step();
        }
        world.end();
        for (what, count) in world.counts {
            *counts.entry(what).or_default() += count;
        }
    }
    for (what, count) in &counts {
        println!("{count:>7}  {what}");
    }
    counts
}

#[test]
fn whatever_happens_in_a_group_is_explained() {
    runs(false);
}
/// Whoever was out is asked, and whoever was in it all the time only after something was lost.
#[test]
fn whoever_was_out_in_between_is_asked_again() {
    let counts = runs(true);
    assert!(counts["asked anew: was out"] > 0);
}
