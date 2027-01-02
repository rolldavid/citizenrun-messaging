//! The chats of a device. Each is one MLS group with a store of its own, so that opening one says
//! nothing about the others. What the library refuses, and what the rules of `binding` refuse, leaves
//! the chat as it was stored last.

use std::collections::{BTreeMap, BTreeSet};

use openmls::prelude::tls_codec::{DeserializeBytes, Serialize as _};
use openmls::prelude::*;
use openmls::treesync::RatchetTree;
use openmls_rust_crypto::OpenMlsRustCrypto;
use serde::{Deserialize, Serialize};

use crate::binding::{
    check_change, check_members, check_people, devices, is_listed, Binding, Change, Gone, Kind,
    Leaf, Lists, Person, Role, Roster, EXTENSION, ROSTER_CHANGE,
};
use crate::core::{Core, Record};
use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::*;
use crate::lists::{Class, List};
use crate::names::{takes_sealed, Name, SUITE};
use crate::state::{DeviceState, Saved};
use crate::text::{open_part, read_content, written_content, Marked, Meaning, Seen, Text, TextAt};
use crate::tree::{branch_keys, cut_tree, cut_welcome, whole_tree, whole_welcome};
use crate::wire::{id_text, within, Hash, Id, Reader, Writer, SUITE_NUMBER};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatState {
    Starting,
    Request,
    Active,
    ChangeNeeded,
    Held,
    Broken,
    Out,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct DeviceRef {
    pub account: Uid,
    pub device: Uid,
}
impl From<Name> for DeviceRef {
    fn from(name: Name) -> Self {
        Self {
            account: Uid(name.account),
            device: Uid(name.device),
        }
    }
}
impl From<DeviceRef> for Name {
    fn from(one: DeviceRef) -> Self {
        Self {
            account: one.account.0,
            device: one.device.0,
        }
    }
}

/// What was heard of another device.
#[derive(Clone, Copy, Serialize, Deserialize)]
struct Heard {
    from: DeviceRef,
    running: u32,
    /// Its texts up to there, by its own count.
    total: u32,
    /// It was brought in again since. If it has forgotten the chat meanwhile, it counts from the beginning.
    #[serde(default)]
    is_anew: bool,
}

/// An own text until its place is read: nobody can decrypt what they encrypted.
#[derive(Clone, Serialize, Deserialize)]
struct Sent {
    message: Uid,
    hash: Hex<48>,
    text: Raw,
    refused: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Pending {
    hash: Hex<48>,
    roster: Raw,
}

/// A state of the group by MLS's own `epoch_authenticator` (RFC 9420, 8.7). All who are in the same state have the
/// same, and after a server was set back no other state has it. It is for the own devices alone: never in a log or
/// an error, and printed without what it is.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Moment(Hex<48>);
impl std::fmt::Debug for Moment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a moment")
    }
}
impl Moment {
    fn of(group: &MlsGroup) -> Result<Self> {
        let value = group.epoch_authenticator().as_slice();
        Ok(Self(Hex(value.try_into().map_err(failed)?)))
    }
}
#[derive(Clone, Copy, Serialize, Deserialize)]
struct Entered {
    place: u64,
    moment: Moment,
}

#[derive(Clone, Serialize, Deserialize)]
struct Meta {
    state: ChatState,
    binding: Raw,
    roster: Raw,
    place: u64,
    sent: u32,
    running: u32,
    /// Own texts without the refused ones.
    total: u32,
    heard: Vec<Heard>,
    /// The last text that was read here, own ones included.
    last_text: Option<TextAt>,
    /// In a chat of two: the last one of the other person, and how many of theirs were missing so far.
    #[serde(default)]
    read_of_other: Option<Marked>,
    #[serde(default)]
    missed_of_other: u32,
    outbox: Vec<Sent>,
    pending: Option<Pending>,
    /// The start or change of this device that was made last. An answer to another one comes late.
    #[serde(default)]
    attempt: Option<Uid>,
    leaving: Vec<Uid>,
    absent: Vec<DeviceRef>,
    stopped: Vec<Stopped>,
    /// A change was lost on the way here: the roster may be older than the group's.
    is_behind: bool,
    /// What somebody was shown of a period and takes, although it does not follow from the roster.
    #[serde(default)]
    takes: Option<Hex<48>>,
    /// Somebody else began this chat of two or put the person into this group, and the person has not said
    /// yes. Only their yes ends it: no state of the chat and no period does.
    waits_for_yes: bool,
    /// The place at which this device was let in, while the yes is open. Not there in a record of an older version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asked_at: Option<u64>,
    /// Of a group, while the yes is open: whose device let this one in, by its signature. Not there in a record of
    /// an older version, which says nothing of who it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    let_in_by: Option<DeviceRef>,
    /// Of a group: the states in which a device of this person came in, as far as this device has read them, the
    /// newest last. Since the last time the person was out, or may have been. They name what a yes is said to.
    /// Not there in a record of an older version.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    entered: Vec<Entered>,
    /// The epoch with which this device was taken out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    out_at: Option<u64>,
    renew_at: u64,
    /// While an own start waits for the server: the chat as it counts until then.
    #[serde(default)]
    before: Option<Before>,
}
/// The chat that a start is to take the place of, and the names of its records of the library.
#[derive(Clone, Serialize, Deserialize)]
struct Before {
    meta: Box<Meta>,
    records: Vec<Raw>,
}
/// A chat as it counts. An own start the server has not taken yet changes nothing in it.
struct Settled {
    meta: Meta,
    binding: Binding,
    roster: Roster,
    records: BTreeSet<Vec<u8>>,
}

impl Meta {
    /// Of an own start that does not count, or not yet: the chat as it was `before`, with what was learned
    /// since. Should the server have taken the start after all, the others have read its texts. So no number
    /// comes again, and a text that is sealed again keeps its mark. For this device they are refused.
    fn as_if_refused(&self, before: &Self) -> Self {
        let mut meta = Self {
            sent: self.sent,
            running: self.running,
            total: self.total,
            outbox: self.outbox.clone(),
            absent: self.absent.clone(),
            stopped: self.stopped.clone(),
            ..before.clone()
        };
        let is_new = |sent: &&Sent| !before.outbox.iter().any(|one| one.hash == sent.hash);
        let new: Vec<Uid> = self
            .outbox
            .iter()
            .filter(is_new)
            .map(|s| s.message)
            .collect();
        for message in new {
            meta.refuse(message);
        }
        meta
    }
    /// The server said no to this text. False when there was none that waited.
    fn refuse(&mut self, message: Uid) -> bool {
        let sent = self.outbox.iter_mut();
        let sent = sent.filter(|s| s.message == message && !s.refused);
        let refused = sent.map(|sent| sent.refused = true).count() as u32;
        self.total -= refused;
        refused > 0
    }
    /// The state without what somebody has to do first.
    fn state(&self) -> ChatState {
        match self.state {
            ChatState::Active if self.waits_for_yes => ChatState::Request,
            state => state,
        }
    }
    /// A device of the person came in at this place.
    fn enters(&mut self, place: u64, moment: Moment) {
        self.entered.push(Entered { place, moment });
        let too_many = self.entered.len().saturating_sub(ENTERED_KEPT);
        self.entered.drain(..too_many);
    }
    /// Accounts that are closed for good.
    fn closed(&self) -> Vec<Id> {
        let closed = self.stopped.iter().filter(|one| one.is_closed);
        closed.map(|one| one.account.0).collect()
    }
}

pub struct Chat {
    provider: OpenMlsRustCrypto,
    saved: Saved,
    group: Option<MlsGroup>,
    meta: Meta,
    pub(crate) binding: Binding,
    roster: Roster,
    /// A change or start that was seen here and did not count. Passing its place loses nothing.
    refused: Option<u64>,
    offered: Option<Offered>,
    /// Why the last own change was refused: roles and newcomers its person had not given.
    not_given: Vec<RoleGiven>,
}

// ------------------------------------------------------------------------- shapes of the interface

/// A package that brings its device in, and whose it is.
type Newcomer = (KeyPackage, Name);

#[derive(Deserialize, Clone)]
pub struct DevicePackage {
    pub account: Uid,
    pub device: Uid,
    pub package: Raw,
}
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub struct RoleOf {
    pub account: Uid,
    pub role: Role,
    /// Which change of roles gave it, as the server has copied it from the rosters. It counts only where the
    /// device has no roster of the group itself.
    pub since: Option<u64>,
}
/// A period of a group that was refused, since its people or roles do not follow from those known here.
/// The person may take it all the same, by its `hash`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offered {
    pub period: u32,
    pub by: Uid,
    pub hash: Hex<48>,
    pub roster: Vec<RoleOf>,
    /// Who leads by this period, and who does by the roster this device knows.
    pub leads_as_offered: Option<Uid>,
    pub leads_by_keys: Option<Uid>,
    /// Who comes, goes or gets another role, against what this device knows.
    pub changes: Vec<RoleView>,
    /// This device missed changes, so all of it may have come about in the ordinary way.
    pub is_behind: bool,
    /// Of whom the group went by a longer list than this period does. Nobody can say here whether that list
    /// is kept back or never was.
    pub falls_back: Vec<FallsBack>,
}
/// Somebody whose list falls back with a period, and what may come with that.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FallsBack {
    pub account: Uid,
    /// The number the group went by, and that of the period.
    pub from: u32,
    pub to: u32,
    /// Their devices that come in with it and were not in the group here. The longer list may have taken
    /// them off. There may be none: the person is asked all the same.
    pub devices: Vec<DeviceRef>,
}
/// A device whose package brought nobody in, and why.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Unusable {
    pub account: Uid,
    pub device: Uid,
    pub error: &'static str,
}
/// Somebody whose account the server has stopped: suspended, or closed for good.
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Stopped {
    pub account: Uid,
    pub is_closed: bool,
}
#[derive(Default)]
struct Due {
    add: Vec<DeviceRef>,
    remove: Vec<DeviceRef>,
    roster: Vec<RoleChange>,
    waits_for_lead: Vec<Uid>,
}
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub struct RoleGiven {
    pub account: Uid,
    pub role: Role,
}
#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub struct RoleChange {
    pub account: Uid,
    pub role: Option<Role>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartInput {
    pub chat: Uid,
    pub kind: Kind,
    pub period: u32,
    pub roster: Vec<RoleOf>,
    pub packages: Vec<DevicePackage>,
    pub previous_place: Option<u64>,
    /// The person said yes to this group, as the client knows from its own notes and never from the server.
    /// Asked for only when this device has no record of a group that goes on.
    #[serde(default)]
    pub is_accepted: bool,
    /// As in a change. Read where no roster of the group is known: whoever stands in that needs no invitation.
    #[serde(default)]
    pub invites: Vec<Uid>,
    /// The roles the person of this device gives, by an own act and never by the server's word. Any other new
    /// role is `RoleNotGiven`, but for what is due by itself.
    #[serde(default)]
    pub roles_given: Vec<RoleGiven>,
    pub now: u64,
}
#[derive(Deserialize)]
pub struct Expected {
    pub chat: Uid,
    pub kind: Kind,
    pub period: u32,
    pub people: Option<Vec<Uid>>,
}
#[derive(Deserialize)]
pub struct JoinInput {
    pub welcome: Raw,
    pub secrets: Raw,
    pub tree: Vec<Raw>,
    pub roster: Raw,
    pub place: u64,
    pub expected: Expected,
    pub now: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeInput {
    pub chat: Uid,
    pub add: Vec<DevicePackage>,
    pub remove: Vec<DeviceRef>,
    pub roster: Vec<RoleChange>,
    /// Whom the person of this device invites or lets in, by an own act and never by the server's word.
    /// Nobody else can come into a roster: `NotInvited`.
    #[serde(default)]
    pub invites: Vec<Uid>,
    /// The roles the person of this device gives, by an own act and never by the server's word. Any other new
    /// role is `RoleNotGiven`, but for what is due by itself.
    #[serde(default)]
    pub roles_given: Vec<RoleGiven>,
    pub now: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SealInput {
    pub chat: Uid,
    pub message: Uid,
    pub time: u64,
    pub reply_to: Option<Uid>,
    /// The `mark` of that text, as it was given out with it.
    #[serde(default)]
    pub reply_mark: Option<Hex<48>>,
    /// JSON, letter for letter what is encrypted.
    pub content: String,
    pub files: Vec<Raw>,
}
#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EnvelopeKind {
    Text,
    Change,
}
#[derive(Deserialize)]
pub struct Envelope {
    pub chat: Uid,
    pub period: u32,
    pub place: u64,
    pub kind: EnvelopeKind,
    pub message: Option<Uid>,
    pub bytes: Raw,
}

/// What a page of envelopes came to. `stopped`: why the next one was not opened.
pub struct OpenedPage {
    pub items: Vec<Item>,
    pub stopped: Option<Error>,
    pub status: ChatBrief,
}
/// What the person of this device has done, and nobody else can say for them.
struct OwnWord<'a> {
    invites: &'a [Uid],
    roles: &'a [RoleGiven],
}
impl OwnWord<'_> {
    /// Leaves over what the person did not do. To lead takes a word of its own, for somebody new as well.
    fn not_given(&self, changes: Vec<(Id, Role)>, before: &Roster) -> Vec<RoleGiven> {
        let changes = changes.into_iter().map(|(account, role)| RoleGiven {
            account: Uid(account),
            role,
        });
        let is_given = |one: &RoleGiven| {
            let is_invited = !before.0.contains_key(&one.account.0)
                && !one.role.leads()
                && self.invites.contains(&one.account);
            is_invited || self.roles.contains(one)
        };
        changes.filter(|one| !is_given(one)).collect()
    }
    fn refusal(&self, not_given: &[RoleGiven], before: &Roster) -> Result<()> {
        let is_stranger = |one: &RoleGiven| {
            !before.0.contains_key(&one.account.0) && !self.invites.contains(&one.account)
        };
        match not_given {
            [] => Ok(()),
            some if some.iter().any(is_stranger) => Err(Error::NotInvited),
            _ => Err(Error::RoleNotGiven),
        }
    }
}
struct Point {
    meta: Meta,
    binding: Binding,
    roster: Roster,
}

#[derive(Serialize)]
pub struct Secrets {
    pub account: Uid,
    pub device: Uid,
    pub secrets: Raw,
}
#[derive(Serialize)]
pub struct Piece {
    pub hash: Hex<48>,
    pub bytes: Raw,
}
#[derive(Serialize)]
pub struct Invitation {
    pub welcome: Raw,
    pub devices: Vec<Secrets>,
    pub tree: Vec<Piece>,
    pub roster: Raw,
}
#[derive(Serialize)]
pub struct PreparedStart {
    /// Its name for `chat_started` and `chat_dropped`.
    pub attempt: Uid,
    pub chat: Uid,
    pub period: u32,
    pub epoch: u64,
    pub place: u64,
    pub invitation: Option<Invitation>,
    /// The roster of a group that nobody else is invited into: an invitation has its own.
    pub roster: Option<Raw>,
    pub unusable: Vec<Unusable>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedChange {
    /// Its name for `chat_dropped`.
    pub attempt: Uid,
    pub chat: Uid,
    pub period: u32,
    pub epoch: u64,
    pub change: Raw,
    pub invitation: Option<Invitation>,
    pub removed: Vec<DeviceRef>,
    /// The roster it leads to, when people or roles change and no invitation brings it.
    pub roster: Option<Raw>,
    pub unusable: Vec<Unusable>,
    /// Who is not in it for want of room, in the order they were named.
    pub waiting: Vec<Uid>,
    pub send_number: u32,
    pub is_renewal: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SealedText {
    pub message: Uid,
    pub period: u32,
    pub epoch: u64,
    pub envelope: Raw,
    /// Kept with the text: an answer to it, and taking it back, name it.
    pub mark: Hex<48>,
    pub send_number: u32,
    pub remove_token: Raw,
    pub remove_hash: Hex<48>,
    pub status: ChatBrief,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum HeldReason {
    ListsMissing,
    Fraud,
    /// The log of keys names other devices than the server.
    LogDiffers,
    NoProtectedDevice,
    DeviceWaiting,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Waits {
    pub reason: HeldReason,
    pub account: Option<Uid>,
}
/// An invitation: the period, and the place in the queue at which this device was let in. 0: a record of an older
/// version does not say. Period and place come again when the server was set back. So in a group `moment` is what
/// counts, the newest state this device knows in which one of the person's devices came in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub period: u32,
    pub place: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub moment: Option<Moment>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatBrief {
    /// What the person is asked, as long as they have not said yes.
    pub request: Option<Request>,
    /// Of a group the person has said yes to: what the other own devices are told, so that nobody asks there.
    /// Another one when one more of them came in.
    pub said: Option<Request>,
    /// Of a group, as long as there is a `request`: the device that let this one in, by its signature. None where
    /// that is not known, which is never a word for anybody.
    pub let_in_by: Option<DeviceRef>,
    pub chat: Uid,
    pub state: ChatState,
    pub period: u32,
    pub epoch: u64,
    pub place: u64,
    pub waits_for: Vec<Waits>,
    pub is_change_needed: bool,
    pub renew_at: u64,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct NeededChange {
    pub add: Vec<DeviceRef>,
    pub remove: Vec<DeviceRef>,
    pub roster: Vec<RoleChange>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberView {
    pub account: Uid,
    pub device: Uid,
    pub device_class: Option<Class>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RosterView {
    pub account: Uid,
    pub role: Role,
    pub since: u64,
    pub identity: Option<Hex<48>>,
    pub list_number: Option<u32>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingView {
    pub contract_version: u16,
    pub kind: Kind,
    pub chat: Uid,
    pub period: u32,
    pub suite: u16,
    pub roster: Vec<RosterView>,
    pub previous_place: Option<u64>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatStatus {
    #[serde(flatten)]
    pub brief: ChatBrief,
    pub binding: BindingView,
    pub devices: Vec<MemberView>,
    pub needed: Option<NeededChange>,
    pub absent: Vec<DeviceRef>,
    pub waits_for_lead: Vec<Uid>,
    /// Who said so. They are in the group until a change has taken them out.
    pub want_to_leave: Vec<Uid>,
    pub unchecked: Vec<Uid>,
    pub offered: Option<Offered>,
    /// Whom the last change was about that was `NotInvited` or `RoleNotGiven`.
    pub not_given: Vec<RoleGiven>,
    pub has_web_device: bool,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RoleView {
    pub account: Uid,
    pub role: Option<Role>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Item {
    Text {
        place: u64,
        message: Uid,
        from: DeviceRef,
        time: u64,
        reply_to: Option<Uid>,
        /// Of the text that is answered. None in a text of an older version.
        reply_mark: Option<Box<Hex<48>>>,
        /// What other texts name this one by, beside its id.
        mark: Option<Box<Hex<48>>>,
        /// JSON, letter for letter what was encrypted.
        content: String,
        files: Vec<Raw>,
        content_hash: Hex<48>,
        missing_before: u32,
        /// The last text its author had read, own ones included. The author's word, which nothing here judges.
        author_read: Option<Box<TextAt>>,
        /// In a chat of two, in the author's word as well: the last text of the other person it had read, and
        /// how many of theirs were missing up to there.
        read_of_other: Option<Box<Marked>>,
        missed_of_other: u32,
        /// Written by a device that is not on its person's list as this device knows it by now.
        is_former: bool,
        newer_lists: bool,
    },
    Change {
        place: u64,
        by: DeviceRef,
        added: Vec<DeviceRef>,
        removed: Vec<DeviceRef>,
        roster: Vec<RoleView>,
        is_own: bool,
    },
    Out {
        place: u64,
        by: DeviceRef,
    },
    Unreadable {
        place: u64,
        kind: &'static str,
        error: &'static str,
        /// Who wrote the text, where that much was certain.
        from: Option<DeviceRef>,
    },
}

// ------------------------------------------------------------------------------------- the library

fn failed<E>(_: E) -> Error {
    Error::Internal
}

fn group_id(chat: &Id, period: u32) -> GroupId {
    GroupId::from_slice(&Writer::default().raw(chat).u32(period).done())
}

/// What every device must understand, or it cannot come in: our extension and our proposal.
fn required() -> Extension {
    Extension::RequiredCapabilities(RequiredCapabilitiesExtension::new(
        &[ExtensionType::Unknown(EXTENSION)],
        &[ProposalType::Custom(ROSTER_CHANGE)],
        &[CredentialType::Basic],
    ))
}

fn extension(binding: &Binding) -> Result<Extensions<GroupContext>> {
    let binding = Extension::Unknown(EXTENSION, UnknownExtension(binding.bytes()));
    Extensions::from_vec(vec![required(), binding]).map_err(failed)
}

/// The binding of a group. It has these two extensions and no other.
fn binding_of(extensions: &Extensions<GroupContext>) -> Result<Binding> {
    let all: Vec<&Extension> = extensions.iter().collect();
    match all.as_slice() {
        [first, Extension::Unknown(EXTENSION, bytes)] if **first == required() => {
            Binding::read(&bytes.0)
        }
        _ => Err(Error::BindingMismatch),
    }
}

/// How many devices and people a chat has room for.
#[derive(Clone, Copy)]
struct Room {
    devices: usize,
    people: usize,
}
impl Room {
    fn of(kind: Kind) -> Self {
        match kind {
            Kind::Group => Self {
                devices: GROUP_DEVICES,
                people: GROUP_PEOPLE,
            },
            Kind::Dm | Kind::Own => Self {
                devices: usize::MAX,
                people: 0,
            },
        }
    }
}

/// Of the devices that are missing in a group those that still fit beside `stays`. Whose person has the
/// fewest devices there comes first, so that nobody is left without one for somebody else's third. For
/// everybody who can still come one place stays free: a second or later device takes none of those, for
/// nothing is taken from anybody afterwards. The others hold nobody up: they come in when there is room.
/// Nobody can bring in one that is `absent`, so it takes no place from another.
fn fitting(
    mut add: Vec<DeviceRef>,
    absent: &[DeviceRef],
    stays: &BTreeSet<Name>,
    most: Room,
) -> Vec<DeviceRef> {
    add.retain(|one| !absent.contains(one));
    let mut has: BTreeMap<Id, usize> = BTreeMap::new();
    for name in stays {
        *has.entry(name.account).or_default() += 1;
    }
    let come: BTreeSet<Id> = add.iter().map(|one| one.account.0).collect();
    let first = come.iter().filter(|who| !has.contains_key(*who)).count();
    let kept_free = most.people.saturating_sub(has.len() + first);
    let room = most.devices.saturating_sub(stays.len());
    if add.len() <= room.saturating_sub(kept_free) {
        return add;
    }
    let room = room.min(first.max(room.saturating_sub(kept_free)));
    let mut ranked: Vec<(usize, DeviceRef)> = Vec::with_capacity(add.len());
    for one in add.drain(..) {
        let count = has.entry(one.account.0).or_default();
        ranked.push((*count, one));
        *count += 1;
    }
    // The order among equals is that of the names, on every device the same.
    ranked.sort_by_key(|(count, _)| *count);
    ranked.truncate(room);
    ranked.into_iter().map(|(_, one)| one).collect()
}

/// The newcomers of a new period or a change that fit beside the devices that are in, by the same rule. Whoever
/// is left out is so in every group that is full, and no reason to refuse all others. A device that comes back
/// with the change that takes it out keeps its place: `stays` names it.
fn that_fit<T>(mut added: Vec<(T, Name)>, stays: &BTreeSet<Name>, most: Room) -> Vec<(T, Name)> {
    let new = added.iter().filter(|(_, name)| !stays.contains(name));
    let mut all: Vec<DeviceRef> = new.map(|(_, name)| (*name).into()).collect();
    all.sort();
    let fit = fitting(all, &[], stays, most);
    let fit: BTreeSet<DeviceRef> = fit.into_iter().collect();
    added.retain(|(_, name)| stays.contains(name) || fit.contains(&(*name).into()));
    added
}

/// The people and roles a change names, without the newcomers a group has no room for, and who these are. The
/// first named come first. Whoever goes with the same change makes room, wherever it names them.
fn people_that_fit(
    before: &Roster,
    asked: &[RoleChange],
    most: usize,
) -> (Vec<RoleChange>, Vec<Uid>) {
    let mut there: BTreeSet<Id> = before.0.keys().copied().collect();
    for one in asked.iter().filter(|one| one.role.is_none()) {
        there.remove(&one.account.0);
    }
    let (mut fit, mut waiting) = (Vec::with_capacity(asked.len()), Vec::new());
    for one in asked {
        let is_in = one.role.is_none() || there.contains(&one.account.0);
        if is_in || there.len() < most {
            there.extend(one.role.map(|_| one.account.0));
            fit.push(*one);
        } else {
            waiting.push(one.account);
        }
    }
    (fit, waiting)
}

/// Texts of one epoch come in the order in which they were written, so no key of a skipped one is kept.
fn ratchet() -> SenderRatchetConfiguration {
    SenderRatchetConfiguration::new(0, 10_000)
}

fn join_config() -> MlsGroupJoinConfig {
    MlsGroupJoinConfig::builder()
        .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
        .padding_size(PADDING)
        .max_past_epochs(0)
        .number_of_resumption_psks(0)
        .sender_ratchet_configuration(ratchet())
        .use_ratchet_tree_extension(false)
        .build()
}

fn leaf_of(credential: &Credential, key: &[u8]) -> Result<Leaf> {
    Ok(Leaf {
        name: Name::read(credential)?,
        key: key.to_vec(),
    })
}

fn leaves(members: impl Iterator<Item = Member>) -> Result<Vec<(LeafNodeIndex, Leaf)>> {
    members
        .map(|m| Ok((m.index, leaf_of(&m.credential, &m.signature_key)?)))
        .collect()
}

fn kind_name(kind: EnvelopeKind) -> &'static str {
    match kind {
        EnvelopeKind::Text => "text",
        EnvelopeKind::Change => "change",
    }
}

fn roster_views(before: &Roster, after: &Roster) -> Vec<RoleView> {
    let role = |roster: &Roster, account: &Id| roster.0.get(account).map(|p: &Person| p.role);
    let all: BTreeSet<&Id> = before.0.keys().chain(after.0.keys()).collect();
    all.into_iter()
        .filter(|account| role(before, account) != role(after, account))
        .map(|account| RoleView {
            account: Uid(*account),
            role: role(after, account),
        })
        .collect()
}

impl Chat {
    /// The invitation the person has not said yes to.
    fn request(&self) -> Option<Request> {
        self.meta.waits_for_yes.then(|| Request {
            period: self.binding.period,
            place: self.meta.asked_at.unwrap_or(0),
            moment: self.meta.entered.last().map(|last| last.moment),
        })
    }

    fn said(&self) -> Option<Request> {
        let is_open = self.meta.waits_for_yes || self.meta.state == ChatState::Starting;
        let last = self.meta.entered.last().filter(|_| !is_open)?;
        Some(Request {
            period: self.binding.period,
            place: last.place,
            moment: Some(last.moment),
        })
    }

    /// Whether the yes to `request` is one to what is open here. Each own device came in at its own place, and
    /// one that came in earlier has read of the later ones: so any of the noted states will do.
    fn is_open(&self, request: Option<Request>) -> bool {
        if self.meta.entered.is_empty() {
            return self.request() == request;
        }
        let moment = request.and_then(|request| request.moment);
        moment.is_some_and(|moment| self.meta.entered.iter().any(|one| one.moment == moment))
    }

    fn group(&self) -> Result<&MlsGroup> {
        self.group.as_ref().ok_or(Error::NotAMember)
    }

    /// When this device is to renew its keys here. A time further away than one whole interval was set by
    /// a clock that stood ahead: it is due.
    fn renew_at(&self, now: u64) -> u64 {
        let at = self.meta.renew_at;
        let devices = || self.group.as_ref().map_or(0, |g| g.members().count());
        if at > now + RENEW_AFTER && at > now + Core::renew_every(devices()) {
            now
        } else {
            at
        }
    }

    fn members(&self) -> Result<Vec<(LeafNodeIndex, Leaf)>> {
        match &self.group {
            Some(group) => leaves(group.members()),
            None => Ok(Vec::new()),
        }
    }

    /// Back to what was stored last.
    fn reset(&mut self) -> Result<()> {
        self.saved.restore(&self.provider)?;
        if self.group.is_some() {
            let id = group_id(&self.binding.chat, self.binding.period);
            self.group = MlsGroup::load(self.provider.storage(), &id).map_err(failed)?;
        }
        Ok(())
    }

    fn settled(&self) -> Result<Settled> {
        let Some(before) = &self.meta.before else {
            return Ok(Settled {
                meta: self.meta.clone(),
                binding: self.binding.clone(),
                roster: self.roster.clone(),
                records: self.saved.0.keys().cloned().collect(),
            });
        };
        let damaged = |_| Error::StateDamaged;
        Ok(Settled {
            binding: Binding::read(&before.meta.binding.0).map_err(damaged)?,
            roster: Roster::read(&before.meta.roster.0).map_err(damaged)?,
            meta: self.meta.as_if_refused(&before.meta),
            records: before.records.iter().map(|name| name.0.clone()).collect(),
        })
    }

    /// The devices of the group as it counts: none once this one was taken out of it.
    fn settled_devices(&self, settled: &Settled) -> Result<BTreeSet<DeviceRef>> {
        let members = if self.meta.before.is_none() {
            self.members()?
        } else {
            let id = group_id(&settled.binding.chat, settled.binding.period);
            let group = MlsGroup::load(self.provider.storage(), &id).map_err(failed)?;
            group.map_or(Ok(Vec::new()), |group| leaves(group.members()))?
        };
        Ok(members
            .into_iter()
            .map(|(_, leaf)| leaf.name.into())
            .collect())
    }

    /// Whether this is what the device made last in this chat.
    fn is_last(&self, attempt: Uid) -> bool {
        self.meta.attempt.is_none_or(|last| last == attempt)
    }

    /// Whether an own start still waits for the server. Whatever is behind it belongs to the new period, and
    /// a refusal would bring back what stood before: somebody who was taken out in between, for one.
    fn reads_on(&self) -> Result<()> {
        match self.meta.state {
            ChatState::Starting => Err(Error::ChangePending),
            _ => Ok(()),
        }
    }

    fn set(&mut self, binding: Binding, roster: Roster) {
        self.meta.binding = Raw(binding.bytes());
        self.meta.roster = Raw(roster.bytes());
        self.binding = binding;
        self.roster = roster;
    }

    /// An own text that the server refused no longer counts. True when there was one.
    fn refuse(&mut self, message: Uid) -> bool {
        self.meta.refuse(message)
    }
}

impl Core {
    fn chat(&self, id: &Id) -> Result<&Chat> {
        self.chats.get(id).ok_or(Error::ChatNotOpen)
    }
    fn chat_mut(&mut self, id: &Id) -> Result<&mut Chat> {
        self.chats.get_mut(id).ok_or(Error::ChatNotOpen)
    }

    fn save_chat(&mut self, id: &Id) -> Result<()> {
        let Self {
            chats,
            crypto,
            sealer,
            writes,
            ..
        } = self;
        let chat = chats.get_mut(id).ok_or(Error::ChatNotOpen)?;
        let prefix = format!("chat/{}/", id_text(id));
        chat.saved.changes(
            &chat.provider,
            crypto,
            sealer,
            &format!("{prefix}m/"),
            writes,
        )?;
        let name = format!("{prefix}meta");
        let plain =
            zeroize::Zeroizing::new(serde_json::to_vec(&chat.meta).map_err(|_| Error::Internal)?);
        writes.insert(name.clone(), Some(sealer.seal(crypto, &name, &plain)?));
        Ok(())
    }

    pub fn chat_load(&mut self, id: Id, records: Vec<Record>, now: u64) -> Result<ChatBrief> {
        let prefix = format!("chat/{}/", id_text(&id));
        let mut meta: Option<Meta> = None;
        let mut saved = Saved::default();
        for Record { key, value } in &records {
            match key.strip_prefix(&prefix) {
                Some("meta") => meta = Some(self.sealer.open_json(&self.crypto, key, &value.0)?),
                Some(rest) if rest.starts_with("m/") => {
                    saved.read(&self.crypto, &self.sealer, key, &value.0)?
                }
                _ => return Err(Error::StateDamaged),
            }
        }
        let damaged = |_| Error::StateDamaged;
        let meta = meta.ok_or(Error::StateDamaged)?;
        let binding = Binding::read(&meta.binding.0).map_err(damaged)?;
        let roster = Roster::read(&meta.roster.0).map_err(damaged)?;
        let provider = OpenMlsRustCrypto::default();
        saved.restore(&provider)?;
        let group = match meta.state {
            ChatState::Out => None,
            _ => {
                let group = MlsGroup::load(provider.storage(), &group_id(&id, binding.period));
                Some(
                    group
                        .map_err(|_| Error::StateDamaged)?
                        .ok_or(Error::StateDamaged)?,
                )
            }
        };
        self.chats.insert(
            id,
            Chat {
                provider,
                saved,
                group,
                meta,
                binding,
                roster,
                refused: None,
                offered: None,
                not_given: Vec::new(),
            },
        );
        self.brief(&id, now)
    }

    /// The memory is given back; the records stay as they are.
    pub fn chat_unload(&mut self, id: &Id) {
        self.chats.remove(id);
    }

    pub fn chat_forget(&mut self, id: &Id) -> Result<()> {
        let Some(mut chat) = self.chats.remove(id) else {
            return Err(Error::ChatNotOpen);
        };
        let prefix = format!("chat/{}/", id_text(id));
        chat.provider = OpenMlsRustCrypto::default();
        let Self {
            crypto,
            sealer,
            writes,
            ..
        } = self;
        chat.saved.changes(
            &chat.provider,
            crypto,
            sealer,
            &format!("{prefix}m/"),
            writes,
        )?;
        writes.insert(format!("{prefix}meta"), None);
        Ok(())
    }

    // ------------------------------------------------------------------------------------- status

    /// The person with the list known here. The invited have none.
    /// Somebody in a new roster. `before` is the one it follows, if any.
    fn person(&self, before: Option<&Roster>, account: &Id, role: Role) -> Result<Person> {
        let since = before.map_or(1, |roster| roster.since_with(account, role));
        if role == Role::Invited {
            return Ok(Person {
                role,
                since,
                list: None,
            });
        }
        let list = self.known.list(account).ok_or(Error::Held)?;
        Ok(Person {
            role,
            since,
            list: Some((list.identity, list.number())),
        })
    }

    /// The list of somebody in the chat, if this device knows it, and not only an older state of it than
    /// the group goes by. One of another identity is always the newer: nobody comes into a group that names
    /// an identity other than the known one, and of a stranger the list is asked for afterwards.
    /// Whether this device can follow no more, and may have missed a period.
    fn is_lost(&self, chat: &Settled) -> bool {
        matches!(chat.meta.state, ChatState::Broken | ChatState::Out)
            || self.is_beyond(chat.binding.kind, &chat.roster)
    }

    fn list_in(&self, account: &Id, person: &Person) -> Option<&List> {
        let list = self.known.list(account)?;
        let is_older = person
            .list
            .is_some_and(|(identity, number)| list.identity == identity && number > list.number());
        (!is_older).then_some(list)
    }

    fn is_fraud(&self, account: &Id) -> bool {
        let contact = self.known.contacts.get(account);
        contact.is_some_and(|contact| contact.record.fraud)
    }

    /// People whose list has to be asked for. Two lists of one person are no reason to ask again.
    fn unlisted(&self, chat: &Chat) -> Vec<Uid> {
        let is_group = chat.binding.kind == Kind::Group;
        let people = chat.roster.0.iter();
        people
            .filter(|(a, person)| person.list.is_some() && self.list_in(a, person).is_none())
            .filter(|(a, _)| !(is_group && self.is_fraud(a)))
            .map(|(a, _)| Uid(*a))
            .collect()
    }

    /// Whether the group goes by a list of somebody that their list does not reach. Nobody comes into a group
    /// with a shorter list than it names, so this one was learned afterwards, from a server that knows them
    /// all: either there never was such an entry, or it is kept back. Nobody can tell which, and waiting would
    /// have no end. It is over as soon as the list has that entry.
    fn is_beyond(&self, kind: Kind, roster: &Roster) -> bool {
        let is_beyond = |(account, person): (&Id, &Person)| self.beyond(account, person).is_some();
        kind == Kind::Group && roster.0.iter().any(is_beyond)
    }
    /// The end of the list that is known here, when `person` names one behind it.
    fn beyond(&self, account: &Id, person: &Person) -> Option<(Hash, u32)> {
        let (identity, number) = person.list?;
        let list = self.known.list(account)?;
        let is_beyond = list.identity == identity && number > list.number();
        is_beyond.then(|| (identity, list.number()))
    }

    fn needed(&self, chat: &Chat, room: Option<&BTreeSet<Uid>>) -> Result<Option<NeededChange>> {
        let due = self.due(chat, room)?;
        let is_any = due.add.len() + due.remove.len() + due.roster.len() > 0;
        Ok(is_any.then_some(NeededChange {
            add: due.add,
            remove: due.remove,
            roster: due.roster,
        }))
    }

    /// What has to change. A device does what it may do itself before it writes; the rest waits for an
    /// owner or admin, and texts go on. Whoever wants to leave and is still in the room, if that is given,
    /// stays: the server would refuse the whole change.
    fn due(&self, chat: &Chat, room: Option<&BTreeSet<Uid>>) -> Result<Due> {
        let members: Vec<Leaf> = chat.members()?.into_iter().map(|(_, l)| l).collect();
        let own = self.known.account;
        let is_out = |one: &&Uid| room.is_none_or(|room| !room.contains(one));
        let left = chat.meta.leaving.iter().filter(is_out);
        let left: BTreeSet<Id> = left.map(|a| a.0).collect();
        let gone: BTreeSet<Id> = left.iter().copied().chain(chat.meta.closed()).collect();
        let roster = &chat.roster;
        let mut due = Due::default();

        // Who follows the last owner: named by anybody when all of them left, else by themselves.
        let named = roster.heir(&left);
        let follows = roster.heir(&gone) == Some(own);
        let is_led = roster.0.get(&own).map(|p| p.role);
        if chat.binding.kind == Kind::Group {
            let heir = named.or(follows.then_some(own));
            due.roster.extend(heir.map(|account| RoleChange {
                account: Uid(account),
                role: Some(Role::Owner),
            }));
        }
        // Whoever is only named by this change leads from the next one on.
        let takes_over = follows && named.is_none();
        let may_remove = |person: &Person| {
            takes_over
                || is_led == Some(Role::Owner)
                || (is_led == Some(Role::Admin) && !person.role.leads())
        };

        let mut wanted: BTreeSet<Name> = BTreeSet::new();
        let mut stays: BTreeSet<Name> = BTreeSet::new();
        for (account, person) in &roster.0 {
            let theirs = || members.iter().filter(|leaf| leaf.name.account == *account);
            let stopped = chat.meta.stopped.iter().find(|s| s.account.0 == *account);
            let is_gone = *account != own
                && chat.binding.kind == Kind::Group
                && (left.contains(account) || stopped.is_some() || self.is_fraud(account));
            // The one owner of a group keeps it while the account is only suspended.
            let keeps = person.role == Role::Owner
                && !gone.contains(account)
                && !roster.0.iter().any(|(other, p)| {
                    p.role == Role::Owner && other != account && !gone.contains(other)
                });
            if is_gone && !keeps {
                if left.contains(account) || may_remove(person) {
                    due.roster.push(RoleChange {
                        account: Uid(*account),
                        role: None,
                    });
                } else {
                    due.waits_for_lead.push(Uid(*account));
                    stays.extend(theirs().map(|leaf| leaf.name));
                }
                continue;
            }
            if person.role == Role::Invited {
                continue;
            }
            match self.list_in(account, person) {
                // Nothing is known of this person yet: nobody is taken out for that.
                None => stays.extend(theirs().map(|leaf| leaf.name)),
                Some(list) => {
                    // While the log names others, none of theirs comes in that is not there.
                    let may_come = !self.differs(account);
                    wanted.extend(list.chatting().filter(|_| may_come).map(|d| Name {
                        account: *account,
                        device: d.device,
                    }));
                    // The name alone is not enough: the key has to be the one on the list.
                    let listed = theirs().filter(|leaf| is_listed(&list.devices, leaf));
                    stays.extend(listed.map(|leaf| leaf.name));
                }
            }
        }
        due.add = wanted
            .difference(&stays)
            .map(|name| DeviceRef::from(*name))
            .collect();
        let most = Room::of(chat.binding.kind);
        due.add = fitting(due.add, &chat.meta.absent, &stays, most);
        due.remove = members
            .iter()
            .filter(|leaf| !stays.contains(&leaf.name))
            .map(|leaf| leaf.name.into())
            .collect();
        Ok(due)
    }

    fn waits_for(&self, chat: &Chat, needed: Option<&NeededChange>) -> Result<Vec<Waits>> {
        let mut out = Vec::new();
        if self.state() != DeviceState::Active {
            out.push(Waits {
                reason: HeldReason::DeviceWaiting,
                account: None,
            });
        }
        // Nobody is held up in a group by somebody else, but for the one question who a stranger is: a
        // false device under their name would read what is written now.
        if chat.binding.kind == Kind::Group {
            let gone = chat.meta.stopped.iter().map(|one| one.account);
            let gone: BTreeSet<Uid> = gone.chain(chat.meta.leaving.iter().copied()).collect();
            // Where a list is here and does not reach that far, nothing is waited for.
            let is_known = |a: &Uid| self.known.list(&a.0).is_some();
            let unlisted = self.unlisted(chat).into_iter();
            let unlisted = unlisted.filter(|a| !gone.contains(a) && !is_known(a));
            out.extend(unlisted.map(|account| Waits {
                reason: HeldReason::ListsMissing,
                account: Some(account),
            }));
            return Ok(out);
        }
        let is_dm = chat.binding.kind == Kind::Dm;
        let members = chat.members()?;
        for (account, person) in &chat.roster.0 {
            if *account == self.account() || person.role == Role::Invited {
                continue;
            }
            let contact = self.known.contacts.get(account);
            let reason = match contact {
                Some(contact) if contact.record.fraud => HeldReason::Fraud,
                Some(_) if self.differs(account) => HeldReason::LogDiffers,
                None if is_dm => HeldReason::ListsMissing,
                Some(contact) if contact.list.chatting().next().is_none() => {
                    HeldReason::NoProtectedDevice
                }
                Some(_)
                    if is_dm
                        && !members
                            .iter()
                            .any(|(_, leaf)| leaf.name.account == *account)
                        && !needed
                            .is_some_and(|n| n.add.iter().any(|one| one.account.0 == *account)) =>
                {
                    HeldReason::NoProtectedDevice
                }
                _ => continue,
            };
            out.push(Waits {
                reason,
                account: Some(Uid(*account)),
            });
        }
        Ok(out)
    }

    pub fn brief(&self, id: &Id, now: u64) -> Result<ChatBrief> {
        Ok(self.brief_and_needed(id, now)?.0)
    }

    fn brief_and_needed(&self, id: &Id, now: u64) -> Result<(ChatBrief, Option<NeededChange>)> {
        let chat = self.chat(id)?;
        let needed = if chat.group.is_some() {
            self.needed(chat, None)?
        } else {
            None
        };
        let waits_for = self.waits_for(chat, needed.as_ref())?;
        let is_beyond = self.is_beyond(chat.binding.kind, &chat.roster);
        let state = match chat.meta.state() {
            ChatState::Active if is_beyond => ChatState::Broken,
            ChatState::Active if !waits_for.is_empty() => ChatState::Held,
            ChatState::Active if self.goes_first(chat, needed.as_ref()) => ChatState::ChangeNeeded,
            state => state,
        };
        let brief = ChatBrief {
            chat: Uid(*id),
            request: chat.request(),
            said: chat.said(),
            let_in_by: chat.meta.let_in_by,
            state,
            period: chat.binding.period,
            epoch: chat.group.as_ref().map_or(0, |g| g.epoch().as_u64()),
            place: chat.meta.place,
            waits_for,
            is_change_needed: needed.is_some(),
            renew_at: chat.renew_at(now),
        };
        Ok((brief, needed))
    }

    /// Whether a change has to come before the next text. In a group a device that only has to come in
    /// holds nothing up: a package that nobody can use would silence everybody. Nor does the word of
    /// somebody that they leave: whoever says so and stays in the room could never be taken out. It holds
    /// for their true devices alone, those on the list this device knows.
    fn goes_first(&self, chat: &Chat, needed: Option<&NeededChange>) -> bool {
        let only_leaves = |one: &DeviceRef| {
            let is_stopped = chat.meta.stopped.iter().any(|s| s.account == one.account);
            let list = self.known.list(&one.account.0);
            let is_listed = list.is_some_and(|list| list.device(&one.device.0).is_some());
            let is_true = is_listed && !self.is_fraud(&one.account.0);
            is_true && !is_stopped && chat.meta.leaving.contains(&one.account)
        };
        needed.is_some_and(|due| {
            chat.binding.kind != Kind::Group || !due.remove.iter().all(only_leaves)
        })
    }

    /// `room`: whom the room still names, so that `needed` holds only what the server takes.
    pub fn chat_status(
        &self,
        id: &Id,
        room: Option<&BTreeSet<Uid>>,
        now: u64,
    ) -> Result<ChatStatus> {
        let (brief, mut needed) = self.brief_and_needed(id, now)?;
        let chat = self.chat(id)?;
        if room.is_some() && needed.is_some() {
            needed = self.needed(chat, room)?;
        }
        let class = |name: &Name| Some(self.known.list(&name.account)?.device(&name.device)?.class);
        let devices: Vec<MemberView> = chat
            .members()?
            .iter()
            .map(|(_, leaf)| MemberView {
                account: Uid(leaf.name.account),
                device: Uid(leaf.name.device),
                device_class: class(&leaf.name),
            })
            .collect();
        let binding = &chat.binding;
        Ok(ChatStatus {
            brief,
            binding: BindingView {
                contract_version: binding.contract,
                kind: binding.kind,
                chat: Uid(binding.chat),
                period: binding.period,
                suite: binding.suite,
                roster: chat
                    .roster
                    .0
                    .iter()
                    .map(|(account, person)| RosterView {
                        account: Uid(*account),
                        role: person.role,
                        since: person.since,
                        identity: person.list.map(|(identity, _)| Hex(identity)),
                        list_number: person.list.map(|(_, number)| number),
                    })
                    .collect(),
                previous_place: binding.previous_place,
            },
            has_web_device: devices.iter().any(|d| d.device_class == Some(Class::Web)),
            devices,
            needed,
            absent: chat.meta.absent.clone(),
            waits_for_lead: self.due(chat, room)?.waits_for_lead,
            want_to_leave: chat.meta.leaving.clone(),
            unchecked: self.unlisted(chat),
            offered: chat.offered.clone(),
            not_given: chat.not_given.clone(),
        })
    }

    /// Whole days between two renewals of one device, so that all together keep to the limit.
    fn renew_every(devices: usize) -> u64 {
        (devices as u64 * DAY)
            .div_ceil(RENEWALS_PER_DAY)
            .max(RENEW_AFTER)
    }

    /// Those who renew at once stand evenly in the tree. Beside each other they would fill one branch, and
    /// every later change would still be as long as there are devices in all the others.
    fn renew_on_entering(&self, own: LeafNodeIndex, devices: usize, now: u64) -> Result<u64> {
        if (own.u32() as usize).is_multiple_of(devices.div_ceil(RENEW_ON_ENTERING)) {
            return Ok(now);
        }
        let chance = u64::from_be_bytes(self.crypto.random()?);
        Ok(now + chance % Self::renew_every(devices))
    }

    // ----------------------------------------------------------------------------- start and join

    fn invitation(
        &self,
        welcome: &[u8],
        tree: RatchetTree,
        roster: &Roster,
        added: &[(KeyPackage, Name)],
    ) -> Result<Invitation> {
        let cut = cut_welcome(welcome)?;
        let mut each: BTreeMap<Vec<u8>, Vec<u8>> = cut.each.into_iter().collect();
        let mut devices = Vec::with_capacity(added.len());
        for (package, name) in added {
            let of = package.hash_ref(self.crypto.0.crypto()).map_err(failed)?;
            let secrets = each.remove(of.as_slice()).ok_or(Error::Internal)?;
            devices.push(Secrets {
                account: Uid(name.account),
                device: Uid(name.device),
                secrets: Raw(secrets),
            });
        }
        let tree = tree.tls_serialize_detached().map_err(failed)?;
        let piece = |bytes: Vec<u8>| {
            Ok(Piece {
                hash: Hex(self.crypto.hash(&bytes)?),
                bytes: Raw(bytes),
            })
        };
        Ok(Invitation {
            welcome: Raw(cut.common),
            devices,
            tree: cut_tree(&tree)?
                .into_iter()
                .map(piece)
                .collect::<Result<_>>()?,
            roster: Raw(roster.bytes()),
        })
    }

    /// The package of a device that stands on its person's list, under the name it was asked for.
    fn read_package_of(
        &self,
        one: &DevicePackage,
        inside: &BTreeSet<Name>,
        now: u64,
    ) -> Result<Newcomer> {
        let asked = Name {
            account: one.account.0,
            device: one.device.0,
        };
        // Who was in it stays, also in a new period.
        if self.differs(&asked.account) && !inside.contains(&asked) {
            return Err(Error::Held);
        }
        self.known_package(&one.package.0, &asked, now)
    }
    /// The first reason, when nothing is left to do.
    fn why_unusable(&self, packages: &[DevicePackage], inside: &BTreeSet<Name>, now: u64) -> Error {
        let mut read = packages
            .iter()
            .map(|one| self.read_package_of(one, inside, now));
        read.find_map(Result::err).unwrap_or(Error::ChangeRefused)
    }
    /// Those that bring their device in, and the others with the reason. One bad package is its device's
    /// own matter and keeps nobody else out.
    fn read_packages(
        &self,
        packages: &[DevicePackage],
        inside: &BTreeSet<Name>,
        now: u64,
    ) -> Result<(Vec<Newcomer>, Vec<Unusable>)> {
        let (mut good, mut unusable) = (Vec::new(), Vec::new());
        for one in packages {
            match self.read_package_of(one, inside, now) {
                Ok(package) => good.push(package),
                // That is about this device, which has to learn a list first.
                Err(Error::ListOlder) => return Err(Error::ListOlder),
                Err(error) => unusable.push(Unusable {
                    account: one.account,
                    device: one.device,
                    error: error.code(),
                }),
            }
        }
        Ok((good, unusable))
    }

    /// Takes out the packages with a key that somebody else has as well, in the group or in another package
    /// of the same step. Each of them is good alone, and the library refuses the whole step for it. Whose a
    /// key is that two packages name nobody can say, so neither brings its device in.
    fn without_shared_keys(
        group: &MlsGroup,
        remove: &[DeviceRef],
        (packages, mut unusable): (Vec<Newcomer>, Vec<Unusable>),
    ) -> Result<(Vec<Newcomer>, Vec<Unusable>)> {
        fn as_written(key: &impl tls_codec::Serialize) -> Result<Vec<u8>> {
            key.tls_serialize_detached().map_err(failed)
        }
        if packages.is_empty() {
            return Ok((packages, unusable));
        }
        let mut seen: BTreeMap<Vec<u8>, usize> = BTreeMap::new();
        for (_, leaf) in group.treesync().full_leaves() {
            *seen.entry(as_written(leaf.encryption_key())?).or_default() += 1;
            // A device that is taken in again has the key it had.
            let name = Name::read(leaf.credential())?;
            if !remove.contains(&name.into()) {
                *seen.entry(as_written(leaf.signature_key())?).or_default() += 1;
            }
        }
        // Whoever comes in compares the keys of the branches as well. Each stands first in its node.
        let length = as_written(packages[0].0.leaf_node().encryption_key())?.len();
        for (_, node) in group.treesync().full_parents() {
            let node = as_written(node)?;
            let key = node.get(..length).ok_or(Error::Internal)?;
            *seen.entry(key.to_vec()).or_default() += 1;
        }
        let mut keys = Vec::with_capacity(packages.len());
        for (package, _) in &packages {
            let leaf = package.leaf_node();
            let three = [
                as_written(leaf.signature_key())?,
                as_written(leaf.encryption_key())?,
                as_written(package.hpke_init_key())?,
            ];
            for key in &three {
                *seen.entry(key.clone()).or_default() += 1;
            }
            keys.push(three);
        }
        let mut good = Vec::with_capacity(packages.len());
        for (one, three) in packages.into_iter().zip(keys) {
            if three.iter().all(|key| seen[key] == 1) {
                good.push(one);
            } else {
                let DeviceRef { account, device } = one.1.into();
                let error = Error::ChangeRefused.code();
                unusable.push(Unusable {
                    account,
                    device,
                    error,
                });
            }
        }
        Ok((good, unusable))
    }

    pub fn chat_start(&mut self, input: StartInput) -> Result<(PreparedStart, ChatBrief)> {
        self.must_be_active()?;
        within(input.period.into(), TURN_MAX)?;
        let id = input.chat.0;
        let settled = self.chats.get(&id).map(Chat::settled).transpose()?;
        if let Some(chat) = &settled {
            // An invitation of the own account opens a chat on the other own devices: it takes a yes.
            if chat.meta.waits_for_yes {
                return Err(Error::Held);
            }
            let known = chat.binding.period;
            let is_lost = self.is_lost(chat);
            let follows = known.checked_add(1) == Some(input.period);
            if input.period <= known || !(follows || is_lost) {
                return Err(Error::WrongPeriod);
            }
            // The kind of a chat never changes, nor do the people of a chat of two.
            let stays = |one: &RoleOf| chat.roster.0.contains_key(&one.account.0);
            let is_same = input.kind == Kind::Group || input.roster.iter().all(stays);
            if input.kind != chat.binding.kind || !is_same {
                return Err(Error::BindingMismatch);
            }
        } else if input.kind == Kind::Group && input.period > 1 && !input.is_accepted {
            // After a restore for example. That the person was in it is the server's word alone.
            return Err(Error::Held);
        }
        // Who has led longest stays known through a new period. The server's numbers count only where there
        // is no roster, and in a first period everybody has the same.
        let before = settled.as_ref().map(|chat| &chat.roster);
        let is_told = before.is_none() && input.period > 1;
        let mut roster = Roster::default();
        for one in &input.roster {
            let account = &one.account.0;
            let mut person = self.person(before, account, one.role)?;
            if let Some(since) = one.since.filter(|_| is_told) {
                person.since = since;
            }
            if roster.0.insert(one.account.0, person).is_some() {
                return Err(Error::Malformed);
            }
        }
        if input.kind == Kind::Dm && roster.0.keys().any(|one| self.differs(one)) {
            return Err(Error::Held);
        }
        let own = self.name();
        let unbound = Binding {
            contract: CONTRACT_VERSION,
            kind: input.kind,
            chat: id,
            period: input.period,
            suite: SUITE_NUMBER,
            people: 0,
            roster: [0; 48],
            previous_place: input.previous_place,
        };
        if input.period == 0 || !roster.0.get(&own.account).is_some_and(|p| p.list.is_some()) {
            return Err(Error::BindingMismatch);
        }
        let binding = unbound.with(&self.crypto, &roster)?;
        if input.kind == Kind::Group {
            if before.is_none() {
                let nobody = Roster::default();
                let word = OwnWord {
                    invites: &input.invites,
                    roles: &input.roles_given,
                };
                let mut all = nobody.not_due(&roster, &BTreeSet::new());
                all.retain(|(account, _)| *account != own.account);
                word.refusal(&word.not_given(all, &nobody), &nobody)?;
            }
            // The people and roles of an own start are the server's word as well.
            self.check_new_period(&binding, &roster, &own.account, None)?;
        }
        let inside: BTreeSet<Name> = match self.chats.get(&id) {
            Some(chat) if input.kind == Kind::Group => {
                let known = chat.members()?.into_iter();
                known.map(|(_, leaf)| leaf.name).collect()
            }
            _ => BTreeSet::new(),
        };
        let packages = self.read_packages(&input.packages, &inside, input.now)?;

        // The chat as it was stays beside the new one until the server has taken that.
        let provider = OpenMlsRustCrypto::default();
        let saved = self.saved_of(&id);
        if let Some(settled) = &settled {
            saved.restore(&provider)?;
            only(&provider, |name| settled.records.contains(name))?;
        }
        let keys = self.device.keys.pair()?;
        let signer = keys.signer(provider.crypto());
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(SUITE)
            .capabilities(Self::capabilities())
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .padding_size(PADDING)
            .max_past_epochs(0)
            .number_of_resumption_psks(0)
            .sender_ratchet_configuration(ratchet())
            .use_ratchet_tree_extension(false)
            .with_group_context_extensions(extension(&binding)?)
            .build();
        let mut group = MlsGroup::new_with_group_id(
            &provider,
            &signer,
            &config,
            group_id(&id, input.period),
            self.credential(),
        )
        .map_err(failed)?;
        let (added, unusable) = Self::without_shared_keys(&group, &[], packages)?;
        if input.kind != Kind::Group && !unusable.is_empty() {
            return Err(self.why_unusable(&input.packages, &inside, input.now));
        }
        let stays = BTreeSet::from([self.name()]);
        let added = that_fit(added, &stays, Room::of(input.kind));
        let is_reached = added.iter().any(|(_, name)| name.account != own.account);
        if input.kind == Kind::Dm && !is_reached {
            return Err(Error::Held);
        }
        if added.len() >= GROUP_DEVICES {
            return Err(Error::TooManyDevices);
        }

        let mut invitation = None;
        if !added.is_empty() {
            let bundle = group
                .commit_builder()
                .force_self_update(false)
                .propose_adds(added.iter().map(|(package, _)| package.clone()))
                .load_psks(provider.storage())
                .map_err(failed)?
                .build(provider.rand(), provider.crypto(), &signer, |_| true)
                .map_err(|_| Error::ChangeRefused)?
                .stage_commit(&provider)
                .map_err(failed)?;
            let welcome = bundle.into_welcome_msg().ok_or(Error::Internal)?;
            let welcome = welcome.tls_serialize_detached().map_err(failed)?;
            // Nobody else is in the group, so nobody has to agree.
            group.merge_pending_commit(&provider).map_err(failed)?;
            let tree = group.export_ratchet_tree();
            invitation = Some(self.invitation(&welcome, tree, &roster, &added)?);
        }
        let members = leaves(group.members())?;
        let after: Vec<Leaf> = members.iter().map(|(_, leaf)| leaf.clone()).collect();
        if !check_members(&self.known, &roster, &after)?.is_empty() {
            return Err(Error::Held);
        }

        let place = input.previous_place.unwrap_or(0) + 1;
        check_numbers(&binding, &roster, place)?;
        let was_lost = settled.as_ref().is_some_and(|chat| self.is_lost(chat));
        let old = settled.as_ref().map(|chat| chat.meta.clone());
        let before = settled.map(|chat| Before {
            meta: Box::new(chat.meta),
            records: chat.records.into_iter().map(Raw).collect(),
        });
        let attempt = Uid(self.crypto.id()?);
        let mut meta = Meta {
            attempt: Some(attempt),
            state: ChatState::Starting,
            place,
            renew_at: input.now + Self::renew_every(members.len()),
            before,
            ..Self::meta(old, &binding, &roster)?
        };
        if input.kind == Kind::Group {
            if was_lost {
                meta.entered.clear();
            }
            meta.enters(place, Moment::of(&group)?);
        }
        let epoch = group.epoch().as_u64();
        self.chats.insert(
            id,
            Chat {
                provider,
                saved,
                group: Some(group),
                meta,
                binding,
                roster,
                refused: None,
                offered: None,
                not_given: Vec::new(),
            },
        );
        // Whoever is on a list and was not given has no package.
        let missing = self
            .needed(self.chat(&id)?, None)?
            .map(|n| n.add)
            .unwrap_or_default();
        self.chat_mut(&id)?.meta.absent = missing;
        self.save_chat(&id)?;
        let is_alone = input.kind == Kind::Group && invitation.is_none();
        let roster = is_alone.then(|| self.chat(&id).map(|chat| Raw(chat.roster.bytes())));
        let prepared = PreparedStart {
            attempt,
            chat: input.chat,
            period: input.period,
            epoch,
            place,
            invitation,
            roster: roster.transpose()?,
            unusable,
        };
        Ok((prepared, self.brief(&id, input.now)?))
    }

    /// Numbers and what was seen go on through a new period.
    fn meta(old: Option<Meta>, binding: &Binding, roster: &Roster) -> Result<Meta> {
        let fresh = Meta {
            state: ChatState::Starting,
            binding: Raw(binding.bytes()),
            roster: Raw(roster.bytes()),
            place: 0,
            sent: 0,
            running: 0,
            total: 0,
            heard: Vec::new(),
            last_text: None,
            read_of_other: None,
            missed_of_other: 0,
            outbox: Vec::new(),
            pending: None,
            attempt: None,
            leaving: Vec::new(),
            absent: Vec::new(),
            stopped: Vec::new(),
            is_behind: false,
            takes: None,
            waits_for_yes: false,
            asked_at: None,
            let_in_by: None,
            entered: Vec::new(),
            out_at: None,
            renew_at: 0,
            before: None,
        };
        let Some(old) = old else {
            return Ok(fresh);
        };
        // Who said that they leave still does, unless they have gone and come again since.
        let before = Roster::read(&old.roster.0)?;
        let is_same = |account: &Uid| {
            let now = roster.0.get(&account.0);
            let old = before.0.get(&account.0);
            let of = |person: &Person| (person.since, person.list.map(|list| list.0));
            now.is_some() && now.map(of) == old.map(of)
        };
        let leaving = old.leaving.iter().copied().filter(is_same);
        Ok(Meta {
            leaving: leaving.collect(),
            sent: old.sent,
            running: old.running,
            total: old.total,
            // In a new period all are brought in again.
            heard: old
                .heard
                .into_iter()
                .map(|heard| Heard {
                    is_anew: true,
                    ..heard
                })
                .collect(),
            last_text: old.last_text,
            read_of_other: old.read_of_other,
            missed_of_other: old.missed_of_other,
            outbox: old.outbox,
            absent: old.absent,
            stopped: old.stopped,
            waits_for_yes: old.waits_for_yes,
            entered: old.entered,
            ..fresh
        })
    }

    /// What is stored of the period before, so that its records are taken away.
    fn saved_of(&self, id: &Id) -> Saved {
        self.chats
            .get(id)
            .map(|c| Saved(c.saved.0.clone()))
            .unwrap_or_default()
    }

    /// The server took the start with this name. An answer to anything else changes nothing.
    pub fn chat_started(&mut self, id: &Id, attempt: Uid, now: u64) -> Result<ChatBrief> {
        let chat = self.chat_mut(id)?;
        if chat.is_last(attempt) && chat.meta.state == ChatState::Starting {
            chat.meta.state = ChatState::Active;
            if let Some(before) = chat.meta.before.take() {
                let gone: BTreeSet<Vec<u8>> = before.records.into_iter().map(|n| n.0).collect();
                only(&chat.provider, |name| !gone.contains(name))?;
            }
        }
        self.save_chat(id)?;
        self.brief(id, now)
    }

    pub fn chat_join(&mut self, input: JoinInput) -> Result<ChatBrief> {
        if !matches!(self.state(), DeviceState::Active | DeviceState::Waiting) {
            return Err(Error::DeviceNotActive);
        }
        let expected = &input.expected;
        within(expected.period.into(), TURN_MAX)?;
        let id = expected.chat.0;
        // The same period again only for a device that was lost in it.
        let old = self.chats.get(&id).map(Chat::settled).transpose()?;
        let old = old.as_ref();
        let is_lost = old.is_some_and(|chat| self.is_lost(chat));
        if old.is_some_and(|c| {
            expected.period < c.binding.period || (expected.period == c.binding.period && !is_lost)
        }) {
            return Err(Error::WrongPeriod);
        }
        let roster = Roster::read(&input.roster.0)?;
        let welcome = whole_welcome(&input.welcome.0, &input.secrets.0)?;
        let message =
            MlsMessageIn::tls_deserialize_exact_bytes(&welcome).map_err(|_| Error::Malformed)?;
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Err(Error::Malformed);
        };
        let shown = whole_tree(&input.tree)?;
        let tree =
            RatchetTreeIn::tls_deserialize_exact_bytes(&shown).map_err(|_| Error::Malformed)?;

        // On a copy of the packages: nothing is used up before all of it holds.
        let provider = OpenMlsRustCrypto::default();
        self.packages_saved.restore(&provider)?;
        let refused = |_| Error::ChangeRefused;
        let staged = StagedWelcome::build_from_welcome(&provider, &join_config(), welcome)
            .map_err(refused)?
            .with_ratchet_tree(tree)
            // A package lives 84 days, a device in the group much longer.
            .skip_lifetime_validation()
            .build()
            .map_err(|_| Error::ChangeRefused)?;
        let context = staged.group_context();
        if context.ciphersuite() != SUITE {
            return Err(Error::WrongSuite);
        }
        let epoch = context.epoch().as_u64();
        within(epoch, TURN_MAX)?;
        let binding = binding_of(context.extensions())?;
        binding.check(&self.crypto, &roster)?;
        let people = expected
            .people
            .as_ref()
            .map(|p| p.iter().map(|a| a.0).collect::<BTreeSet<_>>());
        let is_expected = binding.chat == id
            && binding.kind == expected.kind
            && old.is_none_or(|c| c.binding.kind == binding.kind)
            && binding.period == expected.period
            && *context.group_id() == group_id(&id, expected.period)
            && people.is_none_or(|people| people.iter().eq(roster.0.keys()));
        if !is_expected {
            return Err(Error::BindingMismatch);
        }
        let sender = staged.welcome_sender().map_err(failed)?;
        let by = leaf_of(sender.credential(), sender.signature_key().as_slice())?;
        let members = leaves(staged.members())?;
        let own = self.name();
        let is_in = |leaf: &Leaf| leaf.name == own && leaf.key == self.device.keys.public();
        if !members.iter().any(|(_, leaf)| is_in(leaf)) {
            return Err(Error::NotAMember);
        }
        // Else nobody could renew: every change seals something for each of them.
        let is_good = |member: Member| self.crypto.can_seal_for(&member.encryption_key);
        let mut branches = branch_keys(&shown)?.into_iter();
        if !staged.members().all(is_good) || !branches.all(|key| self.crypto.can_seal_for(key)) {
            return Err(Error::ChangeRefused);
        }
        let all: Vec<Leaf> = members.iter().map(|(_, leaf)| leaf.clone()).collect();
        // What was shown of an earlier one is not of this one.
        if let Some(chat) = self.chats.get_mut(&id) {
            chat.offered = None;
        }
        let unchecked = check_members(&self.known, &roster, &all)?;
        check_numbers(&binding, &roster, input.place)?;
        let coming = Some((input.place, &all[..]));
        let has_said_so = self.check_new_period(&binding, &roster, &by.name.account, coming)?;
        // Whoever is in the chat hears of every period. Only a device that lost its place may have missed some.
        if old.is_some_and(|c| {
            let next = u64::from(c.binding.period) + 1;
            !is_lost && u64::from(binding.period) != next
        }) {
            return Err(Error::WrongPeriod);
        }
        // In a group the lists of strangers may come later, but not that of whoever invites.
        let mut may_wait = unchecked
            .iter()
            .filter(|a| binding.kind == Kind::Group && **a != by.name.account);
        if may_wait.by_ref().count() != unchecked.len() {
            return Err(Error::ListOlder);
        }
        let own_index = staged.own_leaf_index();
        let renew_at = self.renew_on_entering(own_index, members.len(), input.now)?;
        let group = staged.into_group(&provider).map_err(failed)?;
        self.split_packages(&provider)?;

        let old = old.map(|chat| chat.meta.clone());
        // Somebody new asks first. A chat that is known goes on as it was, and so do the own devices. Whoever
        // was out of a group as a person is asked anew.
        let is_by_others = binding.kind != Kind::Own && by.name.account != own.account;
        let is_anew = self.is_put_in_anew(&binding, &roster, &own.account, (epoch, input.place))?;
        let is_put_in = is_by_others && !has_said_so && is_anew;
        let waits_for_yes = old
            .as_ref()
            .map_or(is_by_others, |old| old.waits_for_yes || is_put_in);
        let is_asked = waits_for_yes && binding.kind == Kind::Group;
        let mut meta = Meta {
            state: ChatState::Active,
            waits_for_yes,
            asked_at: waits_for_yes.then_some(input.place),
            let_in_by: is_asked.then(|| by.name.into()),
            place: input.place,
            renew_at,
            ..Self::meta(old, &binding, &roster)?
        };
        if binding.kind == Kind::Group {
            // A yes of before is none to this.
            if is_anew {
                meta.entered.clear();
            }
            meta.enters(input.place, Moment::of(&group)?);
        }
        let saved = self.saved_of(&id);
        self.chats.insert(
            id,
            Chat {
                provider,
                saved,
                group: Some(group),
                meta,
                binding,
                roster,
                refused: None,
                offered: None,
                not_given: Vec::new(),
            },
        );
        self.save_packages()?;
        self.save_chat(&id)?;
        self.brief(&id, input.now)
    }

    /// Whether the person was out of this group since this device last knew it, or may have been: whoever comes
    /// back can get the same number, when it was the highest or the server was set back. Not asked when they were
    /// shown these very people, themselves among them, and said yes.
    fn is_put_in_anew(
        &self,
        binding: &Binding,
        roster: &Roster,
        own: &Id,
        (epoch, place): (u64, u64),
    ) -> Result<bool> {
        let Some(chat) = self.chats.get(&binding.chat) else {
            return Ok(false);
        };
        let chat = chat.settled()?;
        if binding.kind != Kind::Group {
            return Ok(false);
        }
        let Some((before, now)) = chat.roster.0.get(own).zip(roster.0.get(own)) else {
            return Ok(true);
        };
        // Another number for the same role: gone and come. With another role it may have been given in the
        // group, unless the person had said that they leave.
        let had_left = chat.meta.leaving.contains(&Uid(*own));
        if before.since != now.since && (before.role == now.role || had_left) {
            return Ok(true);
        }
        // The first number is given once, to those with whom the group began. Any other may be a new one, also
        // when it is the same, unless this device has read every change up to here. Within a period the keys vouch
        // for that, by the epoch: a place is the server's word. But places that go on far above, or below, tell of a
        // server that was set back, and with it a change can be lost whose epoch comes again.
        let is_next = if binding.period == chat.binding.period {
            // While an own start waits, the group at hand is that of the next period, and says nothing here.
            let at_hand = self.chats.get(&binding.chat);
            let at_hand = at_hand.filter(|one| one.binding.period == binding.period);
            let of_group = at_hand.and_then(|one| one.group.as_ref());
            let known = chat
                .meta
                .out_at
                .or(of_group.map(|group| group.epoch().as_u64()));
            let after = known.and_then(|known| epoch.checked_sub(known));
            let on = place.checked_sub(chat.meta.place);
            after.is_some_and(|after| after <= 1) && on.is_some_and(|on| on <= u64::from(u16::MAX))
        } else {
            binding.previous_place == Some(chat.meta.place)
        };
        let has_read_all = is_next && chat.meta.state != ChatState::Broken && !chat.meta.is_behind;
        Ok(now.since > 1 && !has_read_all)
    }

    /// After a join: the packages that are left stay with the device, the rest belongs to the chat.
    fn split_packages(&mut self, joined: &OpenMlsRustCrypto) -> Result<()> {
        let mut values = joined.storage().values.write().map_err(failed)?;
        let mut packages = self.packages.storage().values.write().map_err(failed)?;
        packages.retain(|key, _| values.contains_key(key));
        values.retain(|key, _| !packages.contains_key(key));
        Ok(())
    }

    /// The person said yes. It counts in every state, also when the chat has to begin anew first.
    /// The person's yes to what they were shown. In the meantime they may have been taken out and put in again, by
    /// somebody else and among others: that is another question.
    pub fn chat_accept(
        &mut self,
        id: &Id,
        request: Option<Request>,
        now: u64,
    ) -> Result<ChatBrief> {
        let chat = self.chat_mut(id)?;
        if chat.meta.waits_for_yes && !chat.is_open(request) {
            return Err(Error::RequestChanged);
        }
        chat.meta.waits_for_yes = false;
        chat.meta.asked_at = None;
        chat.meta.let_in_by = None;
        self.save_chat(id)?;
        self.brief(id, now)
    }

    /// What only the server knows: who has no package there, and whose account is stopped. Without
    /// `stopped` the latter stays as it was.
    pub fn chat_absent(
        &mut self,
        id: &Id,
        devices: Vec<DeviceRef>,
        stopped: Option<Vec<Stopped>>,
        now: u64,
    ) -> Result<ChatBrief> {
        let meta = &mut self.chat_mut(id)?.meta;
        meta.absent = devices;
        if let Some(stopped) = stopped {
            meta.stopped = stopped;
        }
        self.save_chat(id)?;
        self.brief(id, now)
    }

    // ------------------------------------------------------------------------------------ changes

    pub fn chat_change(&mut self, input: ChangeInput) -> Result<PreparedChange> {
        let id = input.chat.0;
        self.must_be_active()?;
        let result = self.prepare_change(&input);
        if result.is_err() {
            if let Some(chat) = self.chats.get_mut(&id) {
                chat.reset()?;
            }
        }
        let prepared = result?;
        self.save_chat(&id)?;
        Ok(prepared)
    }

    fn prepare_change(&mut self, input: &ChangeInput) -> Result<PreparedChange> {
        let id = input.chat.0;
        let chat = self.chat(&id)?;
        if chat.meta.state() != ChatState::Active {
            return Err(Error::Held);
        }
        if self.is_beyond(chat.binding.kind, &chat.roster) {
            return Err(Error::ListOlder);
        }
        if chat.meta.pending.is_some() {
            return Err(Error::ChangePending);
        }
        if input.add.len() > ADD_PER_CHANGE {
            return Err(Error::TooManyDevices);
        }
        let (roster, waiting) = match chat.binding.kind {
            Kind::Group => people_that_fit(&chat.roster, &input.roster, GROUP_PEOPLE),
            Kind::Dm | Kind::Own => (input.roster.clone(), Vec::new()),
        };
        let comes = |one: &&DevicePackage| !waiting.contains(&one.account);
        let add: Vec<DevicePackage> = input.add.iter().filter(comes).cloned().collect();
        if !waiting.is_empty() && roster.is_empty() && add.is_empty() && input.remove.is_empty() {
            return Err(Error::TooManyPeople);
        }
        let packages = self.read_packages(&add, &BTreeSet::new(), input.now)?;
        let group = chat.group.as_ref().ok_or(Error::NotAMember)?;
        let (added, unusable) = Self::without_shared_keys(group, &input.remove, packages)?;
        // Somebody who was to be taken in again by a bad package stays as they are.
        let is_unusable = |one: &DeviceRef| {
            let named = |bad: &Unusable| (bad.account, bad.device) == (one.account, one.device);
            unusable.iter().any(named)
        };
        let remove = input.remove.iter().filter(|one| !is_unusable(one));
        let remove: Vec<DeviceRef> = remove.copied().collect();
        if !unusable.is_empty() && added.is_empty() && remove.is_empty() && roster.is_empty() {
            return Err(self.why_unusable(&add, &BTreeSet::new(), input.now));
        }
        let members = chat.members()?;
        let mut removed = Vec::new();
        for one in &remove {
            let found = members
                .iter()
                .find(|(_, leaf)| leaf.name == Name::from(*one));
            removed.push(found.ok_or(Error::NotAMember)?.clone());
        }
        let is_there = |(_, leaf): &&(LeafNodeIndex, Leaf)| {
            added.iter().any(|(_, name)| *name == leaf.name)
                || !removed.iter().any(|(_, gone)| gone.name == leaf.name)
        };
        let there = members.iter().filter(is_there);
        let there = there.map(|(_, leaf)| leaf.name).collect();
        let added = that_fit(added, &there, Room::of(chat.binding.kind));
        if added.is_empty() && !add.is_empty() && removed.is_empty() && roster.is_empty() {
            return Err(Error::TooManyDevices);
        }
        let mut after = chat.roster.clone();
        for RoleChange { account, role } in &roster {
            match role {
                None => after.0.remove(&account.0),
                Some(role) => {
                    let person = self.person(Some(&chat.roster), &account.0, *role)?;
                    after.0.insert(account.0, person)
                }
            };
        }
        // Everybody goes by the lists this device knows now, but for those of whom an old device stays: it
        // waits for an owner or admin, or its identity was never seen here and may be the newer one.
        let mut stays: BTreeSet<Id> = BTreeSet::new();
        for (_, leaf) in &members {
            let is_out = removed.iter().any(|(_, gone)| gone.name == leaf.name);
            let list = self.known.list(&leaf.name.account);
            if !is_out && list.is_none_or(|list| !is_listed(&list.devices, leaf)) {
                stays.insert(leaf.name.account);
            }
        }
        for (account, person) in &mut after.0 {
            let before = chat.roster.0.get(account).and_then(|person| person.list);
            person.list = match (person.list, self.known.list(account)) {
                (Some(_), _) if before.is_some() && stays.contains(account) => before,
                (Some(_), Some(list)) => Some((list.identity, list.number())),
                (list, _) => list,
            };
        }
        let binding = chat.binding.with(&self.crypto, &after)?;
        let change = chat.roster.change_to(&after);
        let has_roster = after != chat.roster;

        let keys = self.device.keys.pair()?;
        let own = self.name();
        let chat = self.chats.get_mut(&id).ok_or(Error::ChatNotOpen)?;
        let period = chat.binding.period;
        let group = chat.group.as_mut().ok_or(Error::NotAMember)?;
        let epoch = group.epoch().as_u64();
        within(epoch + 1, TURN_MAX)?;
        let signer = keys.signer(chat.provider.crypto());
        group.set_aad(open_part(&id, period, None));
        // Somebody who only comes in needs no new keys of the others; it keeps the change small.
        let only_adds = !added.is_empty() && removed.is_empty();
        let mut builder = group
            .commit_builder()
            .consume_proposal_store(false)
            .force_self_update(!only_adds)
            .propose_removals(removed.iter().map(|(index, _)| *index))
            .propose_adds(added.iter().map(|(package, _)| package.clone()));
        if has_roster {
            builder = builder
                .propose_group_context_extensions(extension(&binding)?)
                .map_err(failed)?
                .add_proposal(Proposal::Custom(Box::new(CustomProposal::new(
                    ROSTER_CHANGE,
                    change,
                ))));
        }
        let crypto = chat.provider.crypto();
        #[cfg(test)]
        let crypto = &outside::Branches::of(crypto);
        let bundle = builder
            .load_psks(chat.provider.storage())
            .map_err(failed)?
            .build(chat.provider.rand(), crypto, &signer, |_| true)
            .map_err(|_| Error::ChangeRefused)?
            .stage_commit(&chat.provider)
            .map_err(failed)?;
        let (commit, welcome, _) = bundle.into_messages();
        let commit = commit.tls_serialize_detached().map_err(failed)?;
        if commit.len() > max::CHANGE {
            return Err(Error::ChangeRefused);
        }
        let staged = group.pending_commit().ok_or(Error::Internal)?;
        let tree = staged
            .export_ratchet_tree(chat.provider.crypto(), group.export_ratchet_tree())
            .map_err(failed)?
            .ok_or(Error::Internal)?;
        let hash = self.crypto.hash(&commit)?;

        // The same check everybody else will make, before anything goes out.
        let gone: Vec<Leaf> = removed.iter().map(|(_, leaf)| leaf.clone()).collect();
        let come = added
            .iter()
            .map(|(package, name)| Leaf {
                name: *name,
                key: package.leaf_node().signature_key().as_slice().to_vec(),
            })
            .collect::<Vec<_>>();
        let left = members
            .iter()
            .map(|(_, leaf)| leaf)
            .filter(|leaf| !gone.contains(leaf));
        let now_in: Vec<Leaf> = left.cloned().chain(come.iter().cloned()).collect();
        let leaving: Vec<Id> = chat.meta.leaving.iter().map(|a| a.0).collect();
        let closed = chat.meta.closed();
        check_change(
            &self.known,
            &Change {
                kind: binding.kind,
                before: &chat.roster,
                after: &after,
                by: own,
                added: &come,
                removed: &gone,
                leaves: &now_in,
                leaving: &leaving,
                closed: &closed,
            },
        )?;
        if binding.kind == Kind::Group {
            let word = OwnWord {
                invites: &input.invites,
                roles: &input.roles_given,
            };
            let gone = leaving.iter().copied().chain(closed).collect();
            chat.not_given = word.not_given(chat.roster.not_due(&after, &gone), &chat.roster);
            word.refusal(&chat.not_given, &chat.roster)?;
        }
        let attempt = Uid(self.crypto.id()?);
        let chat_roster = chat.roster.clone();
        let send_number = chat.meta.sent + 1;
        chat.meta.sent = send_number;
        chat.meta.attempt = Some(attempt);
        chat.meta.pending = Some(Pending {
            hash: Hex(hash),
            roster: Raw(after.bytes()),
        });
        let invitation = match welcome {
            None => None,
            Some(welcome) => {
                let welcome = welcome.tls_serialize_detached().map_err(failed)?;
                Some(self.invitation(&welcome, tree, &after, &added)?)
            }
        };
        // The server keeps role and number of everybody as they stand in the keys. It sees no change.
        let is_role_new = !roster_views(&chat_roster, &after).is_empty();
        let roster = (invitation.is_none() && is_role_new).then(|| Raw(after.bytes()));
        Ok(PreparedChange {
            attempt,
            chat: input.chat,
            period,
            epoch,
            change: Raw(commit),
            is_renewal: invitation.is_none() && removed.is_empty() && !has_roster,
            invitation,
            removed: remove,
            roster,
            unusable,
            waiting,
            send_number,
        })
    }

    /// The server took another change or start first, or refused this one. After a start the chat is again
    /// what it was, and a chat that nobody had begun is none. An answer to anything but `attempt` changes
    /// nothing: thrown away for one that came late, a newer change could not be read when it arrives.
    pub fn chat_dropped(&mut self, id: &Id, attempt: Uid) -> Result<()> {
        let chat = self.chat_mut(id)?;
        if !chat.is_last(attempt) {
            return Ok(());
        }
        if chat.meta.state == ChatState::Starting {
            let settled = chat.settled()?;
            if chat.meta.before.is_none() {
                return self.chat_forget(id);
            }
            only(&chat.provider, |name| settled.records.contains(name))?;
            chat.group = None;
            if settled.meta.state != ChatState::Out {
                let name = group_id(id, settled.binding.period);
                let group = MlsGroup::load(chat.provider.storage(), &name).map_err(failed)?;
                chat.group = Some(group.ok_or(Error::Internal)?);
            }
            (chat.binding, chat.roster) = (settled.binding, settled.roster);
            chat.meta = settled.meta;
            return self.save_chat(id);
        }
        if chat.meta.pending.take().is_some() {
            let group = chat.group.as_mut().ok_or(Error::NotAMember)?;
            group
                .clear_pending_commit(chat.provider.storage())
                .map_err(failed)?;
        }
        self.save_chat(id)
    }

    // -------------------------------------------------------------------------------------- texts

    pub fn chat_seal(&mut self, input: SealInput) -> Result<SealedText> {
        let id = input.chat.0;
        let result = self.seal_text(&input);
        if result.is_err() {
            if let Some(chat) = self.chats.get_mut(&id) {
                chat.reset()?;
            }
        }
        let (epoch, envelope, mark) = result?;
        self.save_chat(&id)?;
        let token = self.crypto.random::<32>()?;
        let chat = self.chat(&id)?;
        Ok(SealedText {
            message: input.message,
            period: chat.binding.period,
            epoch,
            envelope: Raw(envelope),
            mark: Hex(mark),
            send_number: chat.meta.sent,
            remove_hash: Hex(self.crypto.hash(&token)?),
            remove_token: Raw(token.to_vec()),
            status: self.brief(&id, input.time)?,
        })
    }

    fn seal_text(&mut self, input: &SealInput) -> Result<(u64, Vec<u8>, Hash)> {
        let id = input.chat.0;
        let kind = self.chat(&id)?.binding.kind;
        let files = self.file_keys(&input.files)?;
        let body = input.content.clone().into_bytes();
        let meaning = written_content(
            &body,
            input.files.len(),
            kind == Kind::Own,
            kind == Kind::Group,
        )?;
        // In a group an id is no name: somebody else can write other words under it.
        let is_unmarked = input.reply_to.is_some() && input.reply_mark.is_none()
            || meaning == Meaning::RemoveUnmarked;
        let is_of_nothing = input.reply_mark.is_some() && input.reply_to.is_none();
        if is_of_nothing || (kind == Kind::Group && is_unmarked) {
            return Err(Error::Malformed);
        }
        if !(self.state() == DeviceState::Waiting && meaning == Meaning::Newcomer) {
            self.must_be_active()?;
        }
        let (brief, needed) = self.brief_and_needed(&id, input.time)?;
        let goes_first = self.goes_first(self.chat(&id)?, needed.as_ref());
        let own = self.own()?;
        let own_list = (own.number(), own.hash());
        let own_account = own.account;
        let log = self.log_word();
        let keys = self.device.keys.pair()?;
        let chat = self.chat(&id)?;
        if self.is_beyond(chat.binding.kind, &chat.roster) {
            return Err(Error::ListOlder);
        }
        let chat = self.chats.get_mut(&id).ok_or(Error::ChatNotOpen)?;
        let is_there = matches!(chat.meta.state, ChatState::Active | ChatState::Starting);
        // After the own `leave` nobody would be shown it. The word itself may be said again.
        let wants_to_leave = chat.meta.leaving.contains(&Uid(own_account));
        let can_send =
            is_there && !chat.meta.waits_for_yes && (!wants_to_leave || meaning == Meaning::Leave);
        let is_held = brief
            .waits_for
            .iter()
            .any(|w| w.reason != HeldReason::DeviceWaiting);
        if !can_send || is_held || goes_first {
            return Err(Error::Held);
        }
        if chat.meta.pending.is_some() {
            return Err(Error::ChangePending);
        }
        // The same message keeps its mark, or what refers to it would point to nothing.
        let same = chat
            .meta
            .outbox
            .iter()
            .rfind(|s| s.message == input.message);
        let mark_key = match same.map(|sent| Text::read(&sent.text.0)).transpose()? {
            Some(Text {
                mark_key: Some(key),
                ..
            }) => key,
            _ => self.crypto.random()?,
        };
        // Sealed again under the same id: the server refused the one before.
        chat.refuse(input.message);
        chat.meta.running += 1;
        chat.meta.sent += 1;
        let text = Text {
            time: input.time,
            reply_to: input.reply_to.map(|r| r.0),
            running: chat.meta.running,
            before: chat.meta.total,
            own_list,
            seen: Seen::Text(chat.meta.last_text),
            read_of_other: chat.meta.read_of_other,
            missed_of_other: chat.meta.missed_of_other,
            log,
            files,
            body,
            mark_key: Some(mark_key),
            reply_mark: input.reply_mark.map(|mark| mark.0),
        };
        let mark = text.mark(&self.crypto, &own_account, &input.message.0)?;
        let mark = mark.ok_or(Error::Internal)?;
        let text = text.bytes();
        chat.meta.total += 1;
        let period = chat.binding.period;
        let group = chat.group.as_mut().ok_or(Error::NotAMember)?;
        let epoch = group.epoch().as_u64();
        group.set_aad(open_part(&id, period, Some(&input.message.0)));
        let sealed = group
            .create_message(&chat.provider, &keys.signer(chat.provider.crypto()), &text)
            .map_err(failed)?
            .tls_serialize_detached()
            .map_err(failed)?;
        if sealed.len() > max::TEXT {
            return Err(Error::Malformed);
        }
        let hash = Hex(self.crypto.hash(&sealed)?);
        chat.meta.outbox.push(Sent {
            message: input.message,
            hash,
            text: Raw(text),
            refused: false,
        });
        if chat.meta.outbox.len() > OUTBOX {
            let at = chat.meta.outbox.iter().position(|s| s.refused).unwrap_or(0);
            chat.meta.outbox.remove(at);
        }
        Ok((epoch, sealed, mark))
    }

    /// The server said no to a text, and it is given up. Never after a lost answer. A text sealed again
    /// under the same id needs no such call.
    pub fn chat_unsent(&mut self, id: &Id, message: Uid) -> Result<()> {
        self.chat_mut(id)?.refuse(message);
        self.save_chat(id)
    }

    // ------------------------------------------------------------------------------------ reading

    pub fn chat_open(&mut self, envelope: Envelope, now: u64) -> Result<(Item, ChatBrief)> {
        let id = envelope.chat.0;
        let item = self.open_or_pass(&envelope, now)?;
        self.save_chat(&id)?;
        self.save_device()?;
        Ok((item, self.brief(&id, now)?))
    }

    /// Several envelopes in the order of their places, stored once at the end: each one alone would store
    /// the whole group. The items are those `chat_open` gives one after the other. It ends early where that
    /// would fail, and says why; what came before counts.
    pub fn chat_open_page(&mut self, envelopes: &[Envelope], now: u64) -> Result<OpenedPage> {
        let id = envelopes.first().ok_or(Error::Malformed)?.chat.0;
        if envelopes.iter().any(|one| one.chat.0 != id) {
            return Err(Error::Malformed);
        }
        let mut items = Vec::with_capacity(envelopes.len());
        let mut stopped = None;
        let (mut from, mut point) = (0, self.point(&id)?);
        for (at, envelope) in envelopes.iter().enumerate() {
            if let Ok(item) = self.open_next(envelope, now) {
                items.push(item);
                continue;
            }
            // Whatever is refused goes back to what was stored last. So the good ones before it are read
            // once more from there and kept, and only then this one is judged.
            self.go_back(&id, point)?;
            for good in &envelopes[from..at] {
                self.open_next(good, now).map_err(|_| Error::Internal)?;
            }
            if from < at {
                self.save_chat(&id)?;
            }
            match self.open_or_pass(envelope, now) {
                Ok(item) => items.push(item),
                Err(error) => {
                    stopped = Some(error);
                    break;
                }
            }
            (from, point) = (at + 1, self.point(&id)?);
        }
        if !items.is_empty() {
            self.save_chat(&id)?;
            self.save_device()?;
        }
        let status = self.brief(&id, now)?;
        Ok(OpenedPage {
            items,
            stopped,
            status,
        })
    }

    /// Where a chat stands, but for the records of the library: of those the stored ones are kept anyway.
    fn point(&self, id: &Id) -> Result<Point> {
        let chat = self.chat(id)?;
        Ok(Point {
            meta: chat.meta.clone(),
            binding: chat.binding.clone(),
            roster: chat.roster.clone(),
        })
    }
    fn go_back(&mut self, id: &Id, point: Point) -> Result<()> {
        let chat = self.chat_mut(id)?;
        let had_group = point.meta.state != ChatState::Out;
        (chat.meta, chat.binding, chat.roster) = (point.meta, point.binding, point.roster);
        chat.saved.restore(&chat.provider)?;
        chat.group = None;
        if had_group {
            let name = group_id(id, chat.binding.period);
            chat.group = MlsGroup::load(chat.provider.storage(), &name).map_err(failed)?;
        }
        Ok(())
    }

    /// Opens the next place. When it fails, the chat is left as it is then: the caller puts it back.
    fn open_next(&mut self, envelope: &Envelope, now: u64) -> Result<Item> {
        let mut author = None;
        let item = self.open_place(envelope, &mut author, now)?;
        self.passed(envelope, &item)?;
        Ok(item)
    }
    fn open_place(
        &mut self,
        envelope: &Envelope,
        author: &mut Option<DeviceRef>,
        now: u64,
    ) -> Result<Item> {
        let id = envelope.chat.0;
        let chat = self.chat(&id)?;
        chat.reads_on()?;
        let known = chat.meta.place;
        if envelope.place <= known {
            Err(Error::Repeated)
        } else if envelope.place != known + 1 {
            Err(Error::TextMismatch)
        } else if chat.group.is_none() {
            Err(Error::NotAMember)
        } else if envelope.period != chat.binding.period {
            Err(Error::WrongPeriod)
        } else {
            match envelope.kind {
                EnvelopeKind::Text => self.open_text(&id, envelope, author, now),
                EnvelopeKind::Change => self.open_change(&id, envelope, now),
            }
        }
    }
    fn passed(&mut self, envelope: &Envelope, item: &Item) -> Result<()> {
        let place = envelope.place;
        let own = Uid(self.name().account);
        let chat = self.chat_mut(&envelope.chat.0)?;
        let is_dm = chat.binding.kind == Kind::Dm;
        let meta = &mut chat.meta;
        meta.place = place;
        if let Item::Text {
            message,
            mark,
            from,
            ..
        } = item
        {
            let (message, mark) = (*message, mark.as_deref().copied());
            meta.last_text = Some(TextAt {
                place,
                message,
                mark,
            });
            if is_dm && from.account != own {
                meta.read_of_other = Some(Marked { message, mark });
            }
        }
        Ok(())
    }

    /// Opens the next place of a chat that stands as it is stored. What cannot be read is passed and says
    /// so, unless it has to be opened again.
    fn open_or_pass(&mut self, envelope: &Envelope, now: u64) -> Result<Item> {
        let id = envelope.chat.0;
        self.chat(&id)?.reads_on()?;
        let place = envelope.place;
        let before = self.chat(&id)?.meta.clone();
        let is_next = place == before.place + 1;
        let mut author = None;
        let item = match self.open_place(envelope, &mut author, now) {
            Ok(item) => item,
            Err(error) if !is_next => return Err(error),
            Err(error) => {
                let chat = self.chat_mut(&id)?;
                let Meta {
                    heard,
                    missed_of_other,
                    ..
                } = std::mem::replace(&mut chat.meta, before);
                chat.reset()?;
                // Nothing has moved: the caller learns the list and opens the same place again. A text
                // that names another log stops a chat of two. In a group it is passed and says why: one
                // member alone can write a false state, and must not stop everybody by that.
                let is_group = chat.binding.kind == Kind::Group;
                if matches!(error, Error::ListOlder | Error::Internal)
                    || (error == Error::LogSplit && !is_group)
                {
                    chat.refused = Some(place);
                    return Err(error);
                }
                // A text whose words cannot be read has arrived all the same: the next one of this
                // device must not call it missing.
                chat.meta.heard = heard;
                chat.meta.missed_of_other = missed_of_other;
                if envelope.kind == EnvelopeKind::Change {
                    // Whoever is out stays out, and has missed what the others did meanwhile.
                    if chat.group.is_some() {
                        chat.meta.state = ChatState::Broken;
                    } else {
                        chat.meta.is_behind = true;
                    }
                }
                let (kind, error) = (kind_name(envelope.kind), error.code());
                Item::Unreadable {
                    place,
                    kind,
                    error,
                    from: author,
                }
            }
        };
        self.passed(envelope, &item)?;
        Ok(item)
    }

    fn message(&self, chat: &Chat, bytes: &[u8], kind: EnvelopeKind) -> Result<PrivateMessageIn> {
        let most = if kind == EnvelopeKind::Text {
            max::TEXT
        } else {
            max::CHANGE
        };
        if bytes.len() > most {
            return Err(Error::Malformed);
        }
        let message =
            MlsMessageIn::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)?;
        let MlsMessageBodyIn::PrivateMessage(message) = message.extract() else {
            return Err(Error::Malformed);
        };
        let content = match kind {
            EnvelopeKind::Text => ContentType::Application,
            EnvelopeKind::Change => ContentType::Commit,
        };
        let group = chat.group()?;
        if message.group_id() != group.group_id() || message.content_type() != content {
            return Err(Error::TextMismatch);
        }
        if message.epoch() != group.epoch() {
            return Err(Error::WrongEpoch);
        }
        Ok(message)
    }

    fn open_text(
        &mut self,
        id: &Id,
        envelope: &Envelope,
        author: &mut Option<DeviceRef>,
        now: u64,
    ) -> Result<Item> {
        let message = envelope.message.ok_or(Error::Malformed)?;
        let hash = Hex(self.crypto.hash(&envelope.bytes.0)?);
        let own = DeviceRef::from(self.name());
        let chat = self.chat_mut(id)?;
        let sent = chat
            .meta
            .outbox
            .iter()
            .position(|s| s.message == message && s.hash == hash);
        if let Some(at) = sent {
            // One of the period before is opened by nobody in this one, whatever the server says it is of.
            match self.message(self.chat(id)?, &envelope.bytes.0, EnvelopeKind::Text) {
                Ok(_) | Err(Error::WrongEpoch) => {}
                Err(error) => return Err(error),
            }
            let chat = self.chat_mut(id)?;
            let sent = chat.meta.outbox.remove(at);
            return self.item(
                id,
                envelope.place,
                message,
                own,
                Text::read(&sent.text.0)?,
                0,
            );
        }
        let chat = self.chat(id)?;
        let sealed = self.message(chat, &envelope.bytes.0, EnvelopeKind::Text)?;
        let chat = self.chat_mut(id)?;
        let period = chat.binding.period;
        let group = chat.group.as_mut().ok_or(Error::NotAMember)?;
        let done = group
            .process_message(&chat.provider, sealed)
            .map_err(|error| unread(&error))?;
        if done.aad() != open_part(id, period, Some(&message.0)) {
            return Err(Error::TextMismatch);
        }
        if !matches!(done.sender(), Sender::Member(_)) {
            return Err(Error::NotAMember);
        }
        let from = Name::read(done.credential())?;
        // An own text that is not kept here was read already, or given up.
        if DeviceRef::from(from) == own {
            return Err(Error::Repeated);
        }
        let ProcessedMessageContent::ApplicationMessage(text) = done.into_content() else {
            return Err(Error::TextMismatch);
        };
        // The device has to be on its person's list with this very key. Whose list is not here yet is not
        // shown.
        let chat = self.chat(id)?;
        let members = chat.members()?;
        let leaf = members.iter().find(|(_, leaf)| leaf.name == from);
        let (_, leaf) = leaf.ok_or(Error::NotAMember)?;
        let person = chat.roster.0.get(&from.account).ok_or(Error::NotAMember)?;
        let listed = devices(&self.known, &from.account, person).map_err(|error| {
            // The list is here, and it is not the one the group goes by: nobody answers for that device.
            let is_known = self.list_in(&from.account, person).is_some();
            if error == Error::ListOlder && is_known {
                Error::NotAMember
            } else {
                error
            }
        })?;
        if !is_listed(&listed, leaf) {
            return Err(Error::NotAMember);
        }
        let list = self.known.list(&from.account);
        let is_former = list.is_some_and(|list| !is_listed(&list.devices, leaf));
        *author = Some(DeviceRef::from(from));
        let text = Text::read(&zeroize::Zeroizing::new(text.into_bytes()))?;
        let chat = self.chat_mut(id)?;
        let from = DeviceRef::from(from);
        let (running, total) = (text.running, text.before + 1);
        let missing = match chat.meta.heard.iter_mut().find(|h| h.from == from) {
            Some(heard) if running <= heard.running && !heard.is_anew => {
                return Err(Error::Repeated)
            }
            Some(heard) => {
                // Nothing can be a repeated one here: what was sealed before it came in opens with no key
                // of the group as it is now.
                let known = if running > heard.running {
                    heard.total
                } else {
                    0
                };
                let missing = text.before.saturating_sub(known);
                *heard = Heard {
                    from,
                    running,
                    total,
                    is_anew: false,
                };
                missing
            }
            // Of somebody never heard before, nothing is known to be missing.
            None => {
                chat.meta.heard.push(Heard {
                    from,
                    running,
                    total,
                    is_anew: false,
                });
                0
            }
        };
        if chat.binding.kind == Kind::Dm && from.account != own.account {
            chat.meta.missed_of_other = chat.meta.missed_of_other.saturating_add(missing);
        }
        // It has arrived, and does not count. What they wrote before that word does.
        if chat.meta.leaving.contains(&from.account) {
            return Err(Error::WantsToLeave);
        }
        if let Some(word) = text.log {
            self.hear_state(word, Uid(*id), from.account, now)?;
        }
        let mut item = self.item(id, envelope.place, message, from, text, missing)?;
        if let Item::Text { is_former: of, .. } = &mut item {
            *of = is_former;
        }
        Ok(item)
    }

    fn item(
        &mut self,
        id: &Id,
        place: u64,
        message: Uid,
        from: DeviceRef,
        text: Text,
        missing_before: u32,
    ) -> Result<Item> {
        let kind = self.chat(id)?.binding.kind;
        let meaning = read_content(
            &text.body,
            text.files.len(),
            kind == Kind::Own,
            kind == Kind::Group,
        )?;
        match meaning {
            Meaning::Leave => {
                let leaving = &mut self.chat_mut(id)?.meta.leaving;
                if !leaving.contains(&from.account) {
                    leaving.push(from.account);
                }
            }
            Meaning::Summary if self.state() == DeviceState::Waiting => {
                self.device.state = DeviceState::Active;
            }
            _ => {}
        }
        let is_dm = kind == Kind::Dm;
        let content_hash = Hex(self.crypto.hash(&text.content())?);
        let mark = text.mark(&self.crypto, &from.account.0, &message.0)?;
        let files = text.files.iter().map(|f| self.file_handle(f).map(Raw));
        let files = files.collect::<Result<_>>()?;
        let content = String::from_utf8(text.body).map_err(|_| Error::Malformed)?;
        let known = self
            .known
            .list(&from.account.0)
            .map_or(0, |list| list.number());
        Ok(Item::Text {
            place,
            message,
            from,
            time: text.time,
            reply_to: text.reply_to.map(Uid),
            reply_mark: text.reply_mark.map(|mark| Box::new(Hex(mark))),
            mark: mark.map(|mark| Box::new(Hex(mark))),
            content,
            files,
            content_hash,
            missing_before,
            author_read: match text.seen {
                Seen::Text(text) => text.map(Box::new),
                Seen::Place(_) => None,
            },
            // Nobody writes them into another kind of chat, and there they would mean nothing.
            read_of_other: text.read_of_other.filter(|_| is_dm).map(Box::new),
            missed_of_other: if is_dm { text.missed_of_other } else { 0 },
            is_former: false,
            newer_lists: text.own_list.0 > known,
        })
    }

    fn open_change(&mut self, id: &Id, envelope: &Envelope, now: u64) -> Result<Item> {
        let place = envelope.place;
        let hash = Hex(self.crypto.hash(&envelope.bytes.0)?);
        let own = self.name();
        let chat = self.chat(id)?;
        let sealed = self.message(chat, &envelope.bytes.0, EnvelopeKind::Change)?;
        let chat = self.chats.get_mut(id).ok_or(Error::ChatNotOpen)?;
        let before = chat.members()?;
        let period = chat.binding.period;
        let group = chat.group.as_mut().ok_or(Error::NotAMember)?;
        within(group.epoch().as_u64() + 1, TURN_MAX)?;
        // Nobody can decrypt what they encrypted. An own change is known by its bytes.
        let pending = chat.meta.pending.as_ref().filter(|p| p.hash == hash);
        let (index, roster, staged) = match pending {
            Some(pending) => (
                group.own_leaf_index(),
                Roster::read(&pending.roster.0)?,
                None,
            ),
            None => {
                // RFC 9420, 7.3: the time of a package is checked by whoever sends the change. Its reader
                // may be days later, or go by another clock, and would lose the chat over it.
                let policy = LeafNodeLifetimePolicy::Skip;
                let done = group
                    .process_message_with_lifetime_policy(&chat.provider, sealed, policy)
                    .map_err(|_| Error::ChangeRefused)?;
                if done.aad() != open_part(id, period, None) {
                    return Err(Error::TextMismatch);
                }
                let Sender::Member(index) = *done.sender() else {
                    return Err(Error::ChangeRefused);
                };
                let ProcessedMessageContent::StagedCommitMessage(staged) = done.into_content()
                else {
                    return Err(Error::ChangeRefused);
                };
                (
                    index,
                    roster_after(&chat.roster, &chat.binding, &staged)?,
                    Some(staged),
                )
            }
        };
        let author = before
            .iter()
            .find(|(at, _)| *at == index)
            .ok_or(Error::NotAMember)?;
        let by = author.1.clone();
        let is_own = staged.is_none();
        let commit = match &staged {
            Some(staged) => &**staged,
            None => group.pending_commit().ok_or(Error::ChangeRefused)?,
        };
        let binding = chat.binding.with(&self.crypto, &roster)?;
        if binding_of(commit.group_context().extensions())? != binding {
            return Err(Error::BindingMismatch);
        }
        if let Some(leaf) = commit.update_path_leaf_node() {
            let is_right = leaf_of(leaf.credential(), leaf.signature_key().as_slice())? == by
                && takes_sealed(&self.crypto, leaf)?;
            if !is_right || !takes_sealed_above(&self.crypto, group, commit)? {
                return Err(Error::ChangeRefused);
            }
        }
        let mut removed = Vec::new();
        for proposal in commit.remove_proposals() {
            let at = proposal.remove_proposal().removed();
            let found = before.iter().find(|(index, _)| *index == at);
            removed.push(found.ok_or(Error::ChangeRefused)?.1.clone());
        }
        let added = commit
            .add_proposals()
            .map(|proposal| {
                let leaf = proposal.add_proposal().key_package().leaf_node();
                // Every change after this one seals something for it.
                if !takes_sealed(&self.crypto, leaf)? {
                    return Err(Error::ChangeRefused);
                }
                leaf_of(leaf.credential(), leaf.signature_key().as_slice())
            })
            .collect::<Result<Vec<_>>>()?;
        if added.len() > ADD_PER_CHANGE {
            return Err(Error::TooManyDevices);
        }
        let left = before
            .iter()
            .map(|(_, leaf)| leaf)
            .filter(|leaf| !removed.contains(leaf));
        let now_in: Vec<Leaf> = left.cloned().chain(added.iter().cloned()).collect();
        let leaving: Vec<Id> = chat.meta.leaving.iter().map(|a| a.0).collect();
        let closed = chat.meta.closed();
        check_change(
            &self.known,
            &Change {
                kind: binding.kind,
                before: &chat.roster,
                after: &roster,
                by: by.name,
                added: &added,
                removed: &removed,
                leaves: &now_in,
                leaving: &leaving,
                closed: &closed,
            },
        )?;

        let is_out = commit.self_removed();
        match staged {
            Some(staged) => group
                .merge_staged_commit(&chat.provider, *staged)
                .map_err(failed)?,
            None => group.merge_pending_commit(&chat.provider).map_err(failed)?,
        }
        chat.meta.pending = None;
        if is_out {
            // Its keys for the chat are gone; what was read stays with the client.
            chat.provider = OpenMlsRustCrypto::default();
            chat.meta.out_at = chat.group.as_ref().map(|group| group.epoch().as_u64());
            chat.group = None;
            chat.meta.state = ChatState::Out;
            chat.meta.outbox.clear();
            // With this it compares when it is taken in again.
            if !roster.0.contains_key(&own.account) {
                chat.meta.entered.clear();
            }
            chat.set(binding, roster);
            return Ok(Item::Out {
                place,
                by: by.name.into(),
            });
        }
        let names = |leaves: &[Leaf]| {
            leaves
                .iter()
                .map(|l| l.name.into())
                .collect::<Vec<DeviceRef>>()
        };
        let item = Item::Change {
            place,
            by: by.name.into(),
            added: names(&added),
            removed: names(&removed),
            roster: roster_views(&chat.roster, &roster),
            is_own,
        };
        let has_new_keys = is_own && (added.is_empty() || !removed.is_empty());
        if has_new_keys && by.name == own {
            chat.meta.renew_at = now + Self::renew_every(now_in.len());
        }
        let stays = |account: &Uid| roster.0.contains_key(&account.0);
        chat.meta.leaving.retain(&stays);
        chat.meta.stopped.retain(|one| stays(&one.account));
        let come: BTreeSet<DeviceRef> = names(&added).into_iter().collect();
        chat.meta.absent.retain(|one| !come.contains(one));
        for heard in &mut chat.meta.heard {
            heard.is_anew |= come.contains(&heard.from);
        }
        if binding.kind == Kind::Group && added.iter().any(|leaf| leaf.name.account == own.account)
        {
            let group = chat.group.as_ref().ok_or(Error::NotAMember)?;
            chat.meta.enters(place, Moment::of(group)?);
        }
        chat.set(binding, roster);
        Ok(item)
    }

    /// Asked at every join of a chat that is known here, also when a lost device comes into the same period
    /// again. Whoever knows the roster of the period before holds the new one against it: a new period gives
    /// nobody a role, but for the changes that are due. The server's word is not enough for that.
    /// The same for an own start, which has no place yet: who is in the group and as what is the server's
    /// word there as well. `coming`: the place, and the devices in it; none for an own start. Answers whether
    /// it passes by the person's yes.
    fn check_new_period(
        &mut self,
        new: &Binding,
        roster: &Roster,
        by: &Id,
        coming: Option<(u64, &[Leaf])>,
    ) -> Result<bool> {
        let at = coming.map(|(place, _)| place);
        let Some(here) = self.chats.get(&new.chat) else {
            return Ok(false);
        };
        let chat = here.settled()?;
        let was_beyond = self.is_beyond(chat.binding.kind, &chat.roster);
        // Behind a number that nobody can show it goes back only as far as the list that is known here, and
        // not without a word of the person.
        let end = |account: &Id| self.beyond(account, chat.roster.0.get(account)?);
        let ends: BTreeMap<Id, (Hash, u32)> = roster
            .0
            .keys()
            .filter_map(|account| Some((*account, end(account)?)))
            .collect();
        let members = here.settled_devices(&chat)?;
        let falls_back =
            self.falls_back(&chat.roster, roster, &members, coming.map(|(_, all)| all));
        let here = self.chats.get_mut(&new.chat).ok_or(Error::Internal)?;
        let meta = &chat.meta;
        // The lists a chat goes by never go back. Not measured by the newest list there is: a start that
        // was true when it was made is often read after its author's list has moved on.
        let is_as_before = roster.0.keys().eq(chat.roster.0.keys());
        if new.kind == Kind::Dm && !is_as_before {
            return Err(Error::BindingMismatch);
        }
        let goes_back = roster.0.iter().any(|(account, person)| {
            let named = chat.roster.0.get(account).and_then(|p| p.list);
            let before = ends.get(account).copied().or(named);
            let ranks = before.zip(person.list);
            ranks.is_some_and(|(before, after)| self.known.is_older(account, after, before))
        });
        if goes_back {
            here.refused = at.or(here.refused);
            return Err(Error::ChangeRefused);
        }
        if new.kind != Kind::Group {
            return Ok(false);
        }
        // Somebody who was in it with another identity, and of whom nothing is known here.
        let is_other = |(account, person): (&Id, &Person)| {
            let before = chat.roster.0.get(account).and_then(|p| p.list);
            let ranks = before.zip(person.list);
            ranks.is_some_and(|(before, after)| before.0 != after.0)
                && self.known.list(account).is_none()
        };
        if roster.0.iter().any(is_other) {
            return Err(Error::ListOlder);
        }
        let hash = Hex(hash_of_shown(&self.crypto, roster, &falls_back)?);
        if meta.takes == Some(hash) {
            return Ok(true);
        }
        let leaving: Vec<Id> = meta.leaving.iter().map(|a| a.0).collect();
        let stopped: Vec<Id> = meta.stopped.iter().map(|s| s.account.0).collect();
        let gone = Gone {
            leaving: &leaving,
            closed: &meta.closed(),
            stopped: &stopped,
        };
        let left: BTreeSet<Id> = leaving.iter().chain(gone.closed).copied().collect();
        let is_quiet = at.is_some() || chat.roster.not_due(roster, &left).is_empty();
        let checked = match check_people(new.kind, &chat.roster, roster, by, &gone) {
            Ok(()) if is_quiet && !was_beyond && chat.roster.numbers_follow(roster) => {
                return Ok(false)
            }
            Err(Error::ListOlder) => Error::ListOlder,
            Ok(()) | Err(_) => Error::RosterDiffers,
        };
        here.refused = at.or(here.refused);
        here.offered = Some(Offered {
            period: new.period,
            by: Uid(*by),
            hash,
            roster: roster
                .0
                .iter()
                .map(|(account, person)| RoleOf {
                    account: Uid(*account),
                    role: person.role,
                    since: Some(person.since),
                })
                .collect(),
            leads_as_offered: roster.leader(&BTreeSet::new()).map(Uid),
            leads_by_keys: chat.roster.leader(&left).map(Uid),
            changes: roster_views(&chat.roster, roster),
            is_behind: meta.is_behind,
            falls_back,
        });
        Err(checked)
    }

    /// Of whom `after` names a shorter list than `before`, which is only let through when nobody can show the
    /// longer one here. `members`: the devices that were in the group. `coming`: those of the new period; for
    /// an own start all that are on the list, for each of them could come in.
    fn falls_back(
        &self,
        before: &Roster,
        after: &Roster,
        members: &BTreeSet<DeviceRef>,
        coming: Option<&[Leaf]>,
    ) -> Vec<FallsBack> {
        let shorter = after.0.iter().filter_map(|(account, person)| {
            let (identity, to) = person.list?;
            let (named, from) = before.0.get(account)?.list?;
            (named == identity && to < from).then_some((account, from, to))
        });
        let devices_of = |account: &Id| -> BTreeSet<DeviceRef> {
            match (coming, self.known.list(account)) {
                (Some(all), _) => all
                    .iter()
                    .filter(|leaf| leaf.name.account == *account)
                    .map(|leaf| leaf.name.into())
                    .collect(),
                (None, Some(list)) => list
                    .devices
                    .iter()
                    .filter(|one| one.class != Class::Recovery)
                    .map(|one| DeviceRef {
                        account: Uid(*account),
                        device: Uid(one.device),
                    })
                    .collect(),
                (None, None) => BTreeSet::new(),
            }
        };
        shorter
            .map(|(account, from, to)| FallsBack {
                account: Uid(*account),
                from,
                to,
                devices: devices_of(account).difference(members).copied().collect(),
            })
            .collect()
    }

    pub fn chat_skip(
        &mut self,
        id: &Id,
        to: u64,
        lost_change: bool,
        now: u64,
    ) -> Result<ChatBrief> {
        let chat = self.chat_mut(id)?;
        chat.reads_on()?;
        let was_seen = chat.refused == Some(to) && to == chat.meta.place + 1;
        chat.meta.place = chat.meta.place.max(to);
        if lost_change {
            if chat.group.is_some() {
                chat.meta.state = ChatState::Broken;
            }
            chat.meta.is_behind |= !was_seen;
        }
        self.save_chat(id)?;
        self.brief(id, now)
    }

    /// `chat` goes on where `previous` ended, another chat of the same two people: its first text says what
    /// was read there. Places are of one chat alone, so that one is named by place 0. Once something was read
    /// in `chat` itself, this changes nothing.
    pub fn chat_follows(&mut self, id: &Id, previous: &Id, now: u64) -> Result<ChatBrief> {
        let before = self.chat(previous)?;
        let chat = self.chat(id)?;
        let is_same = |a: &Chat, b: &Chat| {
            a.binding.kind == Kind::Dm
                && b.binding.kind == Kind::Dm
                && a.roster.0.keys().eq(b.roster.0.keys())
        };
        if id == previous || !is_same(chat, before) {
            return Err(Error::BindingMismatch);
        }
        let read = &before.meta;
        let last_text = read.last_text.map(|text| TextAt { place: 0, ..text });
        let (read_of_other, missed) = (read.read_of_other, read.missed_of_other);
        let meta = &mut self.chat_mut(id)?.meta;
        if meta.last_text.is_none() {
            meta.last_text = last_text;
            meta.read_of_other = read_of_other;
            meta.missed_of_other = meta.missed_of_other.max(missed);
            self.save_chat(id)?;
        }
        self.brief(id, now)
    }

    /// `takes`: the person was shown the people and roles with this hash (`offered`) and takes them, although
    /// they do not follow from the ones this device knows. No others pass by that. The device never says so
    /// by itself: whoever broke the group on purpose could lead the new one.
    pub fn chat_ask_again(&mut self, id: &Id, takes: Option<Hex<48>>, now: u64) -> Result<Vec<u8>> {
        self.must_be_active()?;
        let chat = self.chat_mut(id)?;
        if takes.is_some() {
            let is_shown = chat.offered.as_ref().map(|offered| offered.hash) == takes;
            // While an own start waits, what comes is held against the chat as it counts until then.
            let counts = match &mut chat.meta.before {
                Some(before) => &mut *before.meta,
                None => &mut chat.meta,
            };
            if !(is_shown || matches!(counts.state, ChatState::Broken | ChatState::Out)) {
                return Err(Error::Held);
            }
            counts.takes = takes;
        }
        let package = self.package(false, now)?;
        self.save_packages()?;
        self.save_chat(id)?;
        Ok(package)
    }
}

/// What the person was shown of a period and says yes to: who is in it as what, and whose list falls back with
/// which devices. A yes counts for exactly that.
fn hash_of_shown(crypto: &Crypto, roster: &Roster, falls_back: &[FallsBack]) -> Result<Hash> {
    let people = roster.people_hash(crypto)?;
    if falls_back.is_empty() {
        return Ok(people);
    }
    let all = falls_back.iter().fold(Writer::default(), |w, one| {
        let devices = one.devices.iter();
        let devices = devices.fold(Writer::default(), |w, device| w.raw(&device.device.0));
        w.raw(&one.account.0)
            .u32(one.from)
            .u32(one.to)
            .vec(&devices.done())
    });
    crypto.hash(&Writer::default().raw(&people).vec(&all.done()).done())
}

/// Each step up takes a place of the chat, so in the first period no number is higher than the place at which
/// somebody comes in, and where it begins all are the same. After the server was set back the next period begins
/// at a lower place and keeps the numbers: for what was lost there is `NUMBERS_AHEAD`. A changed program could else
/// name one from which nobody can count on.
fn check_numbers(binding: &Binding, roster: &Roster, place: u64) -> Result<()> {
    let ahead = if binding.period > 1 { NUMBERS_AHEAD } else { 0 };
    let highest = place.saturating_add(ahead);
    let is_made_up = |person: &Person| person.since == 0 || person.since > highest;
    if binding.kind == Kind::Group && roster.0.values().any(is_made_up) {
        return Err(Error::ChangeRefused);
    }
    Ok(())
}

/// Whether something can be sealed for every new key that a change brings for a branch. MLS compares the keys
/// above the own device alone. Later changes are sealed for the others too, and one that is none stops them.
fn takes_sealed_above(crypto: &Crypto, group: &MlsGroup, commit: &StagedCommit) -> Result<bool> {
    let mut known = BTreeSet::new();
    for (_, branch) in group.treesync().full_parents() {
        let branch = branch.tls_serialize_detached().map_err(failed)?;
        known.insert(Reader::plain(&branch).vec()?.to_vec());
    }
    let tree = commit
        .export_ratchet_tree(crypto.0.crypto(), group.export_ratchet_tree())
        .map_err(failed)?;
    // Whom the change takes out is shown none, and seals nothing for anybody here any more.
    let Some(tree) = tree else {
        return Ok(true);
    };
    let tree = tree.tls_serialize_detached().map_err(failed)?;
    let mut new = branch_keys(&tree)?.into_iter();
    Ok(new.all(|key| known.contains(key) || crypto.can_seal_for(key)))
}

/// The roster a change leads to, when the change holds nothing it may not hold.
fn roster_after(before: &Roster, binding: &Binding, staged: &StagedCommit) -> Result<Roster> {
    let mut changes = Vec::new();
    let mut has_binding = false;
    for queued in staged.queued_proposals() {
        match queued.proposal() {
            Proposal::Add(_) | Proposal::Remove(_) => {}
            Proposal::GroupContextExtensions(_) if !has_binding => has_binding = true,
            Proposal::Custom(custom) if custom.proposal_type() == ROSTER_CHANGE => {
                changes.push(custom.payload().to_vec());
            }
            _ => return Err(Error::ChangeRefused),
        }
    }
    match (changes.as_slice(), has_binding) {
        ([], false) => Ok(before.clone()),
        ([change], true) => {
            let after = before.changed(change)?;
            let named = binding_of(staged.group_context().extensions())?;
            // A change that says nothing new is written only by somebody who tries something.
            if after == *before || named.chat != binding.chat {
                return Err(Error::ChangeRefused);
            }
            Ok(after)
        }
        _ => Err(Error::ChangeRefused),
    }
}

/// Keys are used once. A text that comes again finds none, and neither does an own one that was given up.
fn unread<E>(error: &ProcessMessageError<E>) -> Error {
    use openmls::framing::errors::MessageDecryptionError::SecretTreeError;
    match error {
        ProcessMessageError::ValidationError(ValidationError::UnableToDecrypt(
            SecretTreeError(_),
        )) => Error::Repeated,
        _ => Error::SignatureInvalid,
    }
}

/// Leaves only these records of the library in the store.
fn only(provider: &OpenMlsRustCrypto, stays: impl Fn(&Vec<u8>) -> bool) -> Result<()> {
    let mut values = provider.storage().values.write().map_err(failed)?;
    values.retain(|name, _| stays(name));
    Ok(())
}

#[cfg(test)]
mod outside;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_group_names_only_devices_that_fit_and_one_of_each_person_first() {
        let id = |number: u8| crate::wire::id_of([number; 16]);
        let name = |account: u8, device: u8| Name {
            account: id(account),
            device: id(device),
        };
        // The first person has two devices in the group, the second one, the third none.
        let stays = BTreeSet::from([name(1, 11), name(1, 12), name(2, 21)]);
        let missing = [(1, 13), (2, 22), (2, 23), (3, 31), (3, 32)];
        let missing: Vec<DeviceRef> = missing.map(|(a, d)| name(a, d).into()).to_vec();
        // Nobody else can come.
        let room = |devices: usize| Room { devices, people: 3 };
        let named =
            |most: usize| -> Vec<DeviceRef> { fitting(missing.clone(), &[], &stays, room(most)) };
        let of = |names: &[(u8, u8)]| -> Vec<DeviceRef> {
            names.iter().map(|(a, d)| name(*a, *d).into()).collect()
        };
        assert_eq!(named(8), missing);
        assert_eq!(named(6), of(&[(3, 31), (2, 22), (3, 32)]));
        assert_eq!(named(4), of(&[(3, 31)]));
        assert!(named(3).is_empty() && named(2).is_empty());
        // One without a package does not block the last place.
        let absent = of(&[(3, 31)]);
        let named = fitting(missing.clone(), &absent, &stays, room(4));
        assert_eq!(named, of(&[(3, 32)]));

        // At a start the same rule: of the packages those that fit beside the first device, in their order.
        let given = [(3, 33), (1, 12), (3, 31), (2, 21), (1, 13), (3, 32)];
        let start = |most: usize| -> Vec<(u8, u8)> {
            let given = given.map(|(a, d)| ((a, d), name(a, d))).to_vec();
            let fit = that_fit(given, &BTreeSet::from([name(1, 11)]), room(most));
            fit.into_iter().map(|(which, _)| which).collect()
        };
        assert_eq!(start(7), given);
        assert_eq!(start(6), [(1, 12), (3, 31), (2, 21), (1, 13), (3, 32)]);
        assert_eq!(start(5), [(1, 12), (3, 31), (2, 21), (3, 32)]);
        assert_eq!(start(3), [(3, 31), (2, 21)]);
        assert!(start(1).is_empty());
    }

    /// Who comes later finds a place, whatever came before, and nobody goes for that.
    #[test]
    fn somebody_new_gets_a_first_device_into_a_group_with_many_devices() {
        let id = |number: usize| {
            let mut bytes = [0; 16];
            bytes[..8].copy_from_slice(&number.to_be_bytes());
            crate::wire::id_of(bytes)
        };
        let name = |who: usize, device: usize| Name {
            account: id(who),
            device: id(device),
        };
        let five = |who: usize| (0..5).map(move |device| ((), name(who, device)));
        let most = Room::of(Kind::Group);
        // 600 people with five devices each begin, and 400 more come one after the other.
        let first = BTreeSet::from([name(0, 0)]);
        let begin = (0..600).flat_map(five).skip(1).collect();
        let mut there = that_fit(begin, &first, most);
        there.push(((), name(0, 0)));
        assert_eq!(there.len(), 2_600);
        let mut there: BTreeSet<Name> = there.into_iter().map(|(_, name)| name).collect();
        for who in 600..1_000 {
            let missing = five(who).map(|(_, name)| name.into()).collect();
            let named = fitting(missing, &[], &there, most);
            let came = that_fit(five(who).collect(), &there, most);
            assert!(named.len() == 1 && came.len() == 1, "{who}: {}", came.len());
            there.extend(came.into_iter().map(|(_, name)| name));
        }
        assert_eq!(there.len(), 3_000);
        assert!((0..600).all(|who| there.iter().filter(|one| one.account == id(who)).count() >= 4));
        // One that comes back with the same change is in, and the place of one that goes is free for others.
        assert_eq!(that_fit(vec![((), name(0, 0))], &there, most).len(), 1);
        let missing: Vec<DeviceRef> = (0..1_000)
            .flat_map(five)
            .filter(|(_, name)| !there.contains(name))
            .map(|(_, name)| name.into())
            .collect();
        assert!(fitting(missing.clone(), &[], &there, most).is_empty());
        there.remove(&name(0, 0));
        assert_eq!(fitting(missing, &[], &there, most).len(), 1);
        // A thousand with three each fill it, as before.
        let all = (0..1_000).flat_map(five).skip(1).collect();
        assert_eq!(that_fit(all, &first, most).len(), 2_999);
    }
}
