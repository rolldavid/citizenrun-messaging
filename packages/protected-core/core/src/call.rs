//! One door for WebAssembly and for phones: the name of a call and its input as JSON, and its answer as
//! JSON. The names and shapes are those of `ProtectedCore` in the messaging package.

use std::collections::BTreeSet;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use zeroize::{Zeroize, Zeroizing};

use crate::chats::{
    ChangeInput, DeviceRef, Envelope, JoinInput, Request, SealInput, StartInput, Stopped,
};
use crate::core::{Core, LearnInput, Named, RecallNote, Record};
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::COUNT_MAX;
use crate::lists::claims;
use crate::log::{LogName, LogProof, SignedState};
use crate::recovery::{Given, PasskeySecret, Touch};

fn read<T: DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| Error::Malformed)
}
fn answer(value: impl Serialize) -> Result<Value> {
    serde_json::to_value(value).map_err(|_| Error::Internal)
}

#[derive(Deserialize)]
struct Now {
    now: u64,
}
#[derive(Deserialize)]
struct Show {
    entries: Vec<Raw>,
    now: u64,
}
#[derive(Deserialize)]
struct YesTo {
    chat: Uid,
    request: Option<Request>,
    now: u64,
}
#[derive(Deserialize)]
struct StartedOne {
    chat: Uid,
    attempt: Uid,
    now: u64,
}
#[derive(Deserialize)]
struct DroppedOne {
    chat: Uid,
    attempt: Uid,
}
#[derive(Deserialize)]
struct StatusOf {
    chat: Uid,
    room: Option<BTreeSet<Uid>>,
    now: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AskAgain {
    chat: Uid,
    as_it_is: Option<Hex<48>>,
    now: u64,
}
#[derive(Deserialize)]
struct After {
    after: u32,
}
#[derive(Deserialize)]
struct OfAccount {
    account: Uid,
    now: u64,
}
#[derive(Deserialize)]
struct Compare {
    account: Uid,
    code: String,
    now: u64,
}
#[derive(Deserialize)]
struct ReadCode {
    text: String,
    offer: Raw,
    now: u64,
}
#[derive(Deserialize)]
struct Approve {
    request: Uid,
    gone: Option<Uid>,
    touch: Option<Touch>,
    now: u64,
}
#[derive(Deserialize)]
struct Finish {
    entries: Vec<Raw>,
    answer: Raw,
    join: JoinInput,
}
#[derive(Deserialize)]
struct OffList {
    device: Uid,
    touch: Option<Touch>,
    now: u64,
}
#[derive(Deserialize)]
struct OfEntry {
    entry: Raw,
}
#[derive(Deserialize)]
struct Load {
    chat: Uid,
    records: Vec<Record>,
    now: u64,
}
#[derive(Deserialize)]
struct Absent {
    chat: Uid,
    devices: Vec<DeviceRef>,
    stopped: Option<Vec<Stopped>>,
    now: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Skip {
    chat: Uid,
    to_place: u64,
    lost_change: bool,
    now: u64,
}
#[derive(Deserialize)]
struct Follows {
    chat: Uid,
    previous: Uid,
    now: u64,
}
#[derive(Deserialize)]
struct Unsent {
    chat: Uid,
    message: Uid,
}
#[derive(Deserialize)]
struct ChatOnly {
    chat: Uid,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Make {
    count: usize,
    with_last_resort: bool,
    now: u64,
}
#[derive(Deserialize)]
struct Prove {
    value: Raw,
    account: Uid,
    session: Uid,
}
#[derive(Deserialize)]
struct OfLog {
    name: LogName,
    proof: LogProof,
    now: u64,
}
#[derive(Deserialize)]
struct OfName {
    name: LogName,
}
#[derive(Deserialize)]
struct Settle {
    given: SignedState,
}
#[derive(Deserialize)]
struct Records {
    records: Vec<Record>,
}

/// No sum of a time or a place can run over.
fn has_sane_numbers(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.as_u64().is_some_and(|n| n <= COUNT_MAX),
        Value::Array(all) => all.iter().all(has_sane_numbers),
        Value::Object(all) => all.values().all(has_sane_numbers),
        _ => true,
    }
}

impl Core {
    /// Calls one of them. Of a refused call nothing is stored. An answer that is an object carries what
    /// has to be stored as `writes`.
    pub fn call(&mut self, name: &str, input: Value) -> Result<Value> {
        let now = input.get("now").and_then(Value::as_u64);
        let result = if has_sane_numbers(&input) {
            self.dispatch(name, input)
        } else {
            Err(Error::Malformed)
        };
        self.answered(now, result)
    }

    /// `recovery.hold` for a phone, whose module has the secret as bytes: it never becomes a text.
    pub fn hold(&mut self, secret: &PasskeySecret, now: u64) -> Result<Value> {
        let result = if has_sane_numbers(&now.into()) {
            self.hold_secret(secret, now)
        } else {
            Err(Error::Malformed)
        };
        self.answered(Some(now), result)
    }
    fn hold_secret(&mut self, secret: &PasskeySecret, now: u64) -> Result<Value> {
        let (held, credential) = self.recovery_hold(secret, now)?;
        let value = json!({ "held": answer(Uid(held))?, "credential": credential });
        Ok(json!({ "value": value }))
    }

    fn answered(&mut self, now: Option<u64>, result: Result<Value>) -> Result<Value> {
        if result.is_err() {
            self.drop_writes();
        } else if let Some(now) = now {
            self.forget_codes(now);
        }
        let mut value = result?;
        let writes = self.take_writes();
        if let Value::Object(object) = &mut value {
            object.insert("writes".to_owned(), answer(writes)?);
            // It changes when the device takes new keys.
            object.insert("self".to_owned(), answer(Uid(self.name().device))?);
        }
        Ok(value)
    }

    fn dispatch(&mut self, name: &str, input: Value) -> Result<Value> {
        match name {
            "begin" => {
                let (state, list) = self.begin(read::<Now>(input)?.now)?;
                Ok(json!({ "state": answer(state)?, "list": answer(list)? }))
            }
            "lists.first" => {
                let signed = self.list_first(read::<Now>(input)?.now)?;
                signed_entry(signed)
            }
            "lists.reset" => {
                let signed = self.list_reset(read::<Now>(input)?.now)?;
                signed_entry(signed)
            }
            "lists.replace" => with_copy(self.list_replace(read::<Now>(input)?.now)?),
            "lists.remove" => {
                let of: OffList = read(input)?;
                with_copy(self.list_remove(of.device.0, of.touch.as_ref(), of.now)?)
            }
            "lists.accepted" => {
                let of: OfEntry = read(input)?;
                let time = claims(&of.entry.0)?.0.time;
                let list = self.list_accepted(&of.entry.0, time)?;
                Ok(json!({ "state": answer(self.state())?, "list": answer(list)? }))
            }
            "lists.release" => {
                self.list_release(&read::<OfEntry>(input)?.entry.0)?;
                Ok(json!({}))
            }
            "lists.learn" => {
                let learned = self.learn(read::<LearnInput>(input)?)?;
                Ok(json!({
                    "contact": answer(learned.contact)?,
                    "news": answer(learned.news)?,
                    "isProved": learned.is_proved,
                }))
            }
            "lists.recall" => {
                let of: Recall = read(input)?;
                self.recall(of.notes, of.is_former)?;
                Ok(Value::Object(Map::new()))
            }
            "lists.own" => Ok(json!({ "value": answer(self.own_list(read::<Now>(input)?.now))? })),
            "lists.ownFrom" => {
                let after = read::<After>(input)?.after;
                Ok(json!({ "value": answer(self.list_own_from(after))? }))
            }
            "lists.contact" => {
                let of: OfAccount = read(input)?;
                Ok(json!({ "value": answer(self.contact(&of.account.0, of.now))? }))
            }
            "link.show" => {
                let of: Show = read(input)?;
                answer(self.link_show(&of.entries, of.now)?)
            }
            "link.read" => {
                let code: ReadCode = read(input)?;
                Ok(
                    json!({ "value": answer(self.link_read(&code.text, &code.offer.0, code.now)?)? }),
                )
            }
            "link.approve" => {
                let approve: Approve = read(input)?;
                let gone = approve.gone.map(|gone| gone.0);
                let approval = self.link_approve(
                    &approve.request.0,
                    gone,
                    approve.touch.as_ref(),
                    approve.now,
                )?;
                Ok(json!({
                    "entry": answer(Raw(approval.entry.entry))?,
                    "answer": answer(Raw(approval.answer))?,
                    "ownChange": answer(approval.own_change)?,
                    "copy": answer(approval.copy)?,
                }))
            }
            "link.finish" => {
                let finish: Finish = read(input)?;
                let (list, own) =
                    self.link_finish(&finish.entries, &finish.answer.0, finish.join)?;
                Ok(json!({ "list": answer(list)?, "own": answer(own)? }))
            }
            "packages.make" => {
                let make: Make = read(input)?;
                let made = self.packages(make.count, make.with_last_resort, make.now)?;
                let packages: Vec<Value> = made
                    .into_iter()
                    .map(|(package, last_resort, expires_at)| {
                        Ok(json!({
                            "package": answer(Raw(package))?,
                            "lastResort": last_resort,
                            "expiresAt": expires_at,
                        }))
                    })
                    .collect::<Result<_>>()?;
                Ok(json!({ "packages": packages }))
            }
            "chats.load" => {
                let load: Load = read(input)?;
                Ok(
                    json!({ "value": answer(self.chat_load(load.chat.0, load.records, load.now)?)? }),
                )
            }
            "chats.unload" => {
                self.chat_unload(&read::<ChatOnly>(input)?.chat.0);
                Ok(Value::Object(Map::new()))
            }
            "chats.status" => {
                let of: StatusOf = read(input)?;
                let status = self.chat_status(&of.chat.0, of.room.as_ref(), of.now)?;
                Ok(json!({ "value": answer(status)? }))
            }
            "chats.start" => {
                let (prepared, status) = self.chat_start(read::<StartInput>(input)?)?;
                Ok(json!({ "prepared": answer(prepared)?, "status": answer(status)? }))
            }
            "chats.started" => {
                let of: StartedOne = read(input)?;
                moved(self.chat_started(&of.chat.0, of.attempt, of.now)?)
            }
            "chats.join" => moved(self.chat_join(read::<JoinInput>(input)?)?),
            "chats.acceptRequest" => {
                let of: YesTo = read(input)?;
                moved(self.chat_accept(&of.chat.0, of.request, of.now)?)
            }
            "chats.change" => {
                let prepared = self.chat_change(read::<ChangeInput>(input)?)?;
                Ok(json!({ "prepared": answer(prepared)? }))
            }
            "chats.absent" => {
                let of: Absent = read(input)?;
                moved(self.chat_absent(&of.chat.0, of.devices, of.stopped, of.now)?)
            }
            "chats.dropped" => {
                let of: DroppedOne = read(input)?;
                self.chat_dropped(&of.chat.0, of.attempt)?;
                Ok(Value::Object(Map::new()))
            }
            "chats.seal" => answer(self.chat_seal(read::<SealInput>(input)?)?),
            "chats.unsent" => {
                let of: Unsent = read(input)?;
                self.chat_unsent(&of.chat.0, of.message)?;
                Ok(Value::Object(Map::new()))
            }
            "chats.openPage" => {
                #[derive(Deserialize)]
                struct OpenPage {
                    envelopes: Vec<Envelope>,
                    now: u64,
                }
                let open: OpenPage = read(input)?;
                let page = self.chat_open_page(&open.envelopes, open.now)?;
                Ok(json!({
                    "items": answer(page.items)?,
                    "stopped": page.stopped.map(|error| error.code()),
                    "status": answer(page.status)?,
                }))
            }
            "chats.open" => {
                #[derive(Deserialize)]
                struct Open {
                    envelope: Envelope,
                    now: u64,
                }
                let open: Open = read(input)?;
                let (item, status) = self.chat_open(open.envelope, open.now)?;
                Ok(json!({ "item": answer(item)?, "status": answer(status)? }))
            }
            "chats.skip" => {
                let skip: Skip = read(input)?;
                moved(self.chat_skip(&skip.chat.0, skip.to_place, skip.lost_change, skip.now)?)
            }
            "chats.follows" => {
                let of: Follows = read(input)?;
                moved(self.chat_follows(&of.chat.0, &of.previous.0, of.now)?)
            }
            "chats.askAgain" => {
                let of: AskAgain = read(input)?;
                let package = self.chat_ask_again(&of.chat.0, of.as_it_is, of.now)?;
                Ok(json!({ "package": answer(Raw(package))? }))
            }
            "chats.forget" => {
                self.chat_forget(&read::<ChatOnly>(input)?.chat.0)?;
                Ok(Value::Object(Map::new()))
            }
            "numbers.make" => {
                let of: OfAccount = read(input)?;
                Ok(json!({ "value": answer(self.number(&of.account.0, of.now)?)? }))
            }
            // By the camera, or by the person's word.
            "numbers.scan" | "numbers.confirm" => {
                let shown: Compare = read(input)?;
                compared(self.compare(&shown.account.0, &shown.code, shown.now)?)
            }
            "files.seal" => {
                let (stream, bytes) = self.file_seal(read::<FileSize>(input)?.plain_bytes)?;
                Ok(json!({ "value": { "stream": stream, "sealedBytes": bytes } }))
            }
            "files.open" => {
                let (stream, bytes) = self.file_open(&read::<FileHandle>(input)?.handle.0)?;
                Ok(json!({ "value": { "stream": stream, "plainBytes": bytes } }))
            }
            "files.piece" => {
                let of: FilePiece = read(input)?;
                Ok(json!({ "value": answer(Raw(self.file_piece(of.stream, &of.piece.0)?))? }))
            }
            "files.sealed" => {
                let handle = self.file_sealed(read::<FileStream>(input)?.stream)?;
                Ok(json!({ "value": answer(Raw(handle))? }))
            }
            "files.opened" => {
                self.file_opened(read::<FileStream>(input)?.stream)?;
                Ok(Value::Object(Map::new()))
            }
            "files.cancel" => {
                self.file_cancel(read::<FileStream>(input)?.stream);
                Ok(Value::Object(Map::new()))
            }
            "recovery.state" => {
                Ok(json!({ "value": answer(self.recovery_state(read::<Now>(input)?.now)?)? }))
            }
            "recovery.hold" => {
                let of: Hold = read(input)?;
                self.hold_secret(&of.secret, of.now)
            }
            "recovery.letGo" => {
                self.recovery_let_go(&read::<LetGo>(input)?.held.0);
                Ok(Value::Object(Map::new()))
            }
            "recovery.begin" => {
                Ok(json!({ "copy": answer(self.recovery_begin(read::<Now>(input)?.now)?)? }))
            }
            "recovery.create" => {
                let of: Create = read(input)?;
                let setup = self.recovery_create(&of.held.0, of.touch.as_ref(), of.now)?;
                let mut made = with_copy(setup.made)?;
                made["passkey"] = answer(setup.passkey)?;
                Ok(made)
            }
            "recovery.check" => {
                let of: Check = read(input)?;
                let opens = self.recovery_check(&of.held.0, &of.passkey.0, &of.copy.0, of.now)?;
                Ok(json!({ "opens": opens }))
            }
            "recovery.sealHere" => {
                let mut of: SealHere = read(input)?;
                let key = <[u8; 32]>::try_from(of.key.0.as_slice()).map(Zeroizing::new);
                of.key.0.zeroize();
                let key = key.map_err(|_| Error::Malformed)?;
                Ok(json!({ "value": answer(self.recovery_seal_here(&of.name, &key)?)? }))
            }
            "recovery.openHere" => {
                let of: OpenHere = read(input)?;
                let key = self.recovery_open_here(&of.held.0, &of.name, &of.sealed.0, of.now)?;
                Ok(json!({ "value": answer(Raw(key.to_vec()))? }))
            }
            "recovery.remove" => {
                let of: OffList = read(input)?;
                with_copy(self.recovery_remove(&of.device.0, of.touch.as_ref(), of.now)?)
            }
            "recovery.open" => {
                let of: SealedNow = read(input)?;
                match self.recovery_open(&of.sealed.0, of.now) {
                    Err(Error::CopyKeyUnavailable) => Ok(json!({ "opens": false })),
                    opened => opened.map(|()| json!({ "opens": true })),
                }
            }
            "recovery.turn" => {
                let of: Turn = read(input)?;
                let front = of.front.as_ref().map(|front| &front.0[..]);
                let (keys, front) = self.recovery_turn(of.from, front)?;
                Ok(json!({ "copy": answer(keys)?, "front": answer(front)? }))
            }
            "recovery.seen" => {
                let of: Seen = read(input)?;
                let front = of.front.as_ref().map(|front| &front.0[..]);
                Ok(json!({ "front": answer(self.recovery_seen(front)?)? }))
            }
            "recovery.read" => {
                let of: ArchiveBytes = read(input)?;
                let (revision, lines) = self.recovery_read(of.number, &of.bytes.0)?;
                Ok(json!({ "revision": revision, "lines": lines }))
            }
            "recovery.found" => {
                let of: Found = read(input)?;
                self.recovery_found(of.number, of.bytes.as_ref().map(|bytes| &bytes.0[..]))?;
                Ok(Value::Object(Map::new()))
            }
            "recovery.piece" => {
                let of: Lines = read(input)?;
                answer(self.recovery_piece(of.number, of.revision, &of.lines, of.now)?)
            }
            "recovery.front" => {
                let of: Data = read(input)?;
                answer(self.recovery_front(&of.data, of.now)?)
            }
            "recovery.taken" => {
                self.recovery_taken(read::<Taken>(input)?.revision)?;
                Ok(Value::Object(Map::new()))
            }
            "recovery.restore" => {
                let mut of: Back = read(input)?;
                let (held, gone, now) = (of.held.0, of.gone.map(|gone| gone.0), of.now);
                let made = self.recovery_restore(&held, of.given(), gone, now)?;
                Ok(json!({
                    "entry": answer(Raw(made.entry))?,
                    "copy": answer(made.copy)?,
                    "front": answer(made.front)?,
                }))
            }
            "recovery.readFormer" => {
                let mut of: Back = read(input)?;
                let (held, now) = (of.held.0, of.now);
                let front = self.recovery_read_former(&held, of.given(), now)?;
                Ok(json!({ "value": { "front": answer(front)? } }))
            }
            "recovery.leaveFormer" => {
                self.recovery_leave_former();
                Ok(Value::Object(Map::new()))
            }
            "log.lookup" => {
                let of: OfLog = read(input)?;
                Ok(json!({ "value": answer(self.log_lookup(&of.name, &of.proof, of.now)?)? }))
            }
            "log.missed" => {
                let of: Missed = read(input)?;
                let contact = self.log_missed(&of.account.0, of.of, of.now)?;
                Ok(json!({ "contact": answer(contact)? }))
            }
            "log.own" => {
                let of: OfLog = read(input)?;
                let (result, values) = self.log_own(&of.name, &of.proof, of.now)?;
                Ok(json!({ "result": answer(result)?, "values": answer(values)? }))
            }
            "log.unsettled" => Ok(json!({ "value": answer(self.log_unsettled())? })),
            "log.settle" => {
                let split = self.log_settle(&read::<Settle>(input)?.given)?;
                Ok(json!({ "split": answer(split)? }))
            }
            "log.checked" => Ok(json!({ "value": self.log_checked(&read::<OfName>(input)?.name) })),
            "log.newest" => Ok(json!({ "value": answer(self.log_newest())? })),
            "sealRecord" => {
                Ok(json!({ "value": answer(self.seal_records(read::<Records>(input)?.records)?)? }))
            }
            "openRecord" => {
                Ok(json!({ "value": answer(self.open_records(read::<Records>(input)?.records)?)? }))
            }
            "proveDevice" => {
                let of: Prove = read(input)?;
                let signature = self.prove(&of.value.0, of.account.0, of.session.0)?;
                Ok(json!({ "signature": answer(Raw(signature))? }))
            }
            _ => Err(Error::Internal),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Recall {
    notes: Vec<RecallNote>,
    is_former: bool,
}
#[derive(Deserialize)]
struct Missed {
    account: Uid,
    of: Named,
    now: u64,
}
#[derive(Deserialize)]
struct Hold {
    secret: PasskeySecret,
    now: u64,
}
#[derive(Deserialize)]
struct Create {
    held: Uid,
    touch: Option<Touch>,
    now: u64,
}
#[derive(Deserialize)]
struct Turn {
    from: u32,
    front: Option<Raw>,
}
#[derive(Deserialize)]
struct LetGo {
    held: Uid,
}
#[derive(Deserialize)]
struct SealHere {
    name: String,
    key: Raw,
}
#[derive(Deserialize)]
struct OpenHere {
    held: Uid,
    name: String,
    sealed: Raw,
    now: u64,
}
#[derive(Deserialize)]
struct Check {
    held: Uid,
    passkey: Raw,
    copy: Raw,
    now: u64,
}
#[derive(Deserialize)]
struct OldKey {
    version: u32,
    sealed: Raw,
}
#[derive(Deserialize)]
struct Back {
    held: Uid,
    entries: Vec<Raw>,
    passkey: Raw,
    copies: Vec<OldKey>,
    fronts: Vec<Raw>,
    gone: Option<Uid>,
    #[serde(default)]
    proof: Option<LogProof>,
    now: u64,
}
impl Back {
    fn given(&mut self) -> Given<'_> {
        Given {
            entries: std::mem::take(&mut self.entries),
            proof: self.proof.take(),
            passkey: &self.passkey.0,
            copies: self
                .copies
                .iter()
                .map(|copy| (copy.version, &copy.sealed.0[..]))
                .collect(),
            fronts: self.fronts.iter().map(|front| &front.0[..]).collect(),
        }
    }
}
#[derive(Deserialize)]
struct SealedNow {
    sealed: Raw,
    now: u64,
}
#[derive(Deserialize)]
struct Seen {
    front: Option<Raw>,
}
#[derive(Deserialize)]
struct Data {
    data: String,
    now: u64,
}
#[derive(Deserialize)]
struct Taken {
    revision: u32,
}
#[derive(Deserialize)]
struct Lines {
    /// As one text, so that nothing in them is read as a form of ours.
    lines: String,
    number: u32,
    revision: u32,
    now: u64,
}
#[derive(Deserialize)]
struct ArchiveBytes {
    number: u32,
    bytes: Raw,
}
#[derive(Deserialize)]
struct Found {
    number: u32,
    bytes: Option<Raw>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileSize {
    plain_bytes: u64,
}
#[derive(Deserialize)]
struct FileHandle {
    handle: Raw,
}
#[derive(Deserialize)]
struct FilePiece {
    stream: u32,
    piece: Raw,
}
#[derive(Deserialize)]
struct FileStream {
    stream: u32,
}

fn signed_entry(signed: crate::core::SignedEntry) -> Result<Value> {
    Ok(json!({ "entry": answer(Raw(signed.entry))?, "view": answer(signed.view)? }))
}
fn with_copy(made: crate::recovery::EntryWithCopy) -> Result<Value> {
    let mut entry = signed_entry(made.signed)?;
    entry["copy"] = answer(made.copy)?;
    Ok(entry)
}
fn compared((matches, contact): (bool, crate::core::ContactView)) -> Result<Value> {
    Ok(json!({ "matches": matches, "contact": answer(contact)? }))
}
fn moved(status: crate::chats::ChatBrief) -> Result<Value> {
    Ok(json!({ "status": answer(status)? }))
}
