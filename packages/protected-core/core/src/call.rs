//! One door for WebAssembly and for phones: the name of a call and its input as JSON, and its answer as
//! JSON. The names and shapes are those of `ProtectedCore` in the messaging package.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::chats::{ChangeInput, DeviceRef, Envelope, JoinInput, SealInput, StartInput};
use crate::core::{Core, LearnInput, Record};
use crate::error::{Error, Result};
use crate::json::{Raw, Uid};
use crate::lists::claims;
use crate::log::{LogName, LogProof};
use crate::text::LogState;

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
struct OfChat {
    chat: Uid,
    now: u64,
}
#[derive(Deserialize)]
struct OfAccount {
    account: Uid,
    now: u64,
}
#[derive(Deserialize)]
struct OfDevice {
    device: Uid,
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
    now: Option<u64>,
}
#[derive(Deserialize)]
struct Settle {
    state: LogState,
}
#[derive(Deserialize)]
struct Records {
    records: Vec<Record>,
}

impl Core {
    /// Calls one of them. Of a refused call nothing is stored. An answer that is an object carries what
    /// has to be stored as `writes`.
    pub fn call(&mut self, name: &str, input: Value) -> Result<Value> {
        let result = self.dispatch(name, input);
        if result.is_err() {
            self.drop_writes();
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
            "lists.replace" => {
                let signed = self.list_replace(read::<Now>(input)?.now)?;
                signed_entry(signed)
            }
            "lists.remove" => {
                let of: OfDevice = read(input)?;
                signed_entry(self.list_remove(of.device.0, of.now)?)
            }
            "lists.accepted" => {
                let of: OfEntry = read(input)?;
                let time = claims(&of.entry.0)?.0.time;
                let list = self.list_accepted(&of.entry.0, time)?;
                Ok(json!({ "state": answer(self.state())?, "list": answer(list)? }))
            }
            "lists.learn" => {
                let learned = self.learn(read::<LearnInput>(input)?)?;
                Ok(json!({ "contact": answer(learned.contact)?, "news": answer(learned.news)? }))
            }
            "lists.own" => Ok(json!({ "value": answer(self.own_list(read::<Now>(input)?.now))? })),
            "lists.contact" => {
                let of: OfAccount = read(input)?;
                Ok(json!({ "value": answer(self.contact(&of.account.0, of.now))? }))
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
                let of: OfChat = read(input)?;
                Ok(json!({ "value": answer(self.chat_status(&of.chat.0, of.now)?)? }))
            }
            "chats.start" => {
                let (prepared, status) = self.chat_start(read::<StartInput>(input)?)?;
                Ok(json!({ "prepared": answer(prepared)?, "status": answer(status)? }))
            }
            "chats.started" => {
                let of: OfChat = read(input)?;
                moved(self.chat_started(&of.chat.0, of.now)?)
            }
            "chats.join" => moved(self.chat_join(read::<JoinInput>(input)?)?),
            "chats.acceptRequest" => {
                let of: OfChat = read(input)?;
                moved(self.chat_accept(&of.chat.0, of.now)?)
            }
            "chats.change" => {
                let prepared = self.chat_change(read::<ChangeInput>(input)?)?;
                Ok(json!({ "prepared": answer(prepared)? }))
            }
            "chats.absent" => {
                let of: Absent = read(input)?;
                moved(self.chat_absent(&of.chat.0, of.devices, of.now)?)
            }
            "chats.dropped" => {
                self.chat_dropped(&read::<ChatOnly>(input)?.chat.0)?;
                Ok(Value::Object(Map::new()))
            }
            "chats.seal" => answer(self.chat_seal(read::<SealInput>(input)?)?),
            "chats.unsent" => {
                let of: Unsent = read(input)?;
                self.chat_unsent(&of.chat.0, of.message)?;
                Ok(Value::Object(Map::new()))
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
            "chats.askAgain" => {
                let of: OfChat = read(input)?;
                Ok(json!({ "package": answer(Raw(self.chat_ask_again(&of.chat.0, of.now)?))? }))
            }
            "chats.forget" => {
                self.chat_forget(&read::<ChatOnly>(input)?.chat.0)?;
                Ok(Value::Object(Map::new()))
            }
            "log.lookup" => {
                let of: OfLog = read(input)?;
                Ok(json!({ "value": answer(self.log_lookup(&of.name, &of.proof)?)? }))
            }
            "log.own" => {
                let of: OfLog = read(input)?;
                let now = of.now.ok_or(Error::Malformed)?;
                let (result, values) = self.log_own(&of.name, &of.proof, now)?;
                Ok(json!({ "result": answer(result)?, "values": answer(values)? }))
            }
            "log.unsettled" => Ok(json!({ "value": answer(self.log_unsettled())? })),
            "log.settle" => {
                self.log_settle(read::<Settle>(input)?.state)?;
                Ok(Value::Object(Map::new()))
            }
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

fn signed_entry(signed: crate::core::SignedEntry) -> Result<Value> {
    Ok(json!({ "entry": answer(Raw(signed.entry))?, "view": answer(signed.view)? }))
}
fn moved(status: crate::chats::ChatBrief) -> Result<Value> {
    Ok(json!({ "status": answer(status)? }))
}
