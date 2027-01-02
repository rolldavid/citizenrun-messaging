//! The key log as the core sees it. The check of a proof is `akd`'s and stands in `key-log-check`, the
//! signature of a state is checked here, and what follows from a value is decided in `core.rs`.

use key_log_check as check;
use serde::{Deserialize, Serialize};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::json::{Hex, Raw, Uid};
use crate::limits::LOG_HISTORY;
use crate::text::LogState;
use crate::wire::{Format, Hash, Writer};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LogName {
    Account { account: Uid },
    Handle { handle: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum LogValue {
    Account {
        identity: Hex<48>,
        number: u32,
        list_hash: Hex<48>,
    },
    Handle {
        account: Uid,
    },
}

/// One entry of a name. Without a value the name was given up.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LogEntry {
    pub value: Option<LogValue>,
    pub epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProofType {
    Lookup,
    History,
}

/// A state with the signature of the log over it, this log and the time.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SignedState {
    pub state: LogState,
    pub time: u64,
    /// SHA-384 of the public key that signed.
    pub signer: Hex<48>,
    pub signature: Raw,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LogProof {
    #[serde(rename = "type")]
    pub kind: ProofType,
    #[serde(flatten)]
    pub signed: SignedState,
    pub bytes: Raw,
}

pub struct History {
    /// The newest first, without a gap.
    pub entries: Vec<LogEntry>,
    /// The number of the newest entry of this name.
    pub newest: u64,
    /// That of the oldest one the proof covers. 1: nothing was before.
    pub oldest: u64,
}
impl History {
    /// For whoever has checked nothing of this name yet. A server may end a proof wherever it likes, and it holds all
    /// the same. So one that ends before the first entry counts only when it has as many as a log gives at once.
    pub(crate) fn is_enough(&self) -> bool {
        self.oldest <= 1 || self.newest.saturating_sub(self.oldest) + 1 >= LOG_HISTORY
    }
}

/// What checks a proof against a state. It answers `log_proof_invalid` for whatever does not hold.
pub trait KeyLog: Send {
    fn lookup(&self, state: &LogState, name: &LogName, proof: &[u8]) -> Result<LogEntry>;
    /// Nothing may be left out after `known`.
    fn history(
        &self,
        state: &LogState,
        name: &LogName,
        proof: &[u8],
        known: Option<u64>,
    ) -> Result<History>;
}

/// What an application carries with it. Never the word of a server.
#[derive(Debug, Clone, Deserialize)]
pub struct LogKeys {
    /// Public key of the function that hides the names.
    pub vrf: Raw,
    /// The first state this application accepts.
    pub first: LogState,
    /// Public keys of the log: the one in use and the one in reserve.
    pub signers: Vec<Raw>,
}

const SIGNERS: usize = 4;
const LABEL: &str = "log state";

pub struct Log {
    vrf: [u8; 32],
    /// What a text calls this log.
    mark: [u8; 4],
    first: LogState,
    signers: Vec<(Hash, Vec<u8>)>,
    proofs: Box<dyn KeyLog>,
}

impl Log {
    pub fn new(keys: &LogKeys) -> Result<Self> {
        let vrf: [u8; 32] = keys.vrf.as_ref().try_into().map_err(|_| Error::Malformed)?;
        let first = check::State {
            epoch: keys.first.epoch,
            root: keys.first.root.0,
        };
        Self::with(keys, Box::new(Akd(check::Keys { vrf, first })))
    }

    pub fn with(keys: &LogKeys, proofs: Box<dyn KeyLog>) -> Result<Self> {
        if keys.signers.is_empty() || keys.signers.len() > SIGNERS {
            return Err(Error::Malformed);
        }
        let crypto = Crypto::default();
        let signers = keys
            .signers
            .iter()
            .map(|key| Ok((crypto.hash(&key.0)?, key.0.clone())));
        let hash = crypto.hash(&keys.vrf.0)?;
        Ok(Self {
            vrf: keys.vrf.as_ref().try_into().map_err(|_| Error::Malformed)?,
            mark: [hash[0], hash[1], hash[2], hash[3]],
            first: keys.first,
            signers: signers.collect::<Result<_>>()?,
            proofs,
        })
    }

    pub(crate) fn proofs(&self) -> &dyn KeyLog {
        &*self.proofs
    }

    pub(crate) fn mark(&self) -> [u8; 4] {
        self.mark
    }

    pub(crate) fn name(&self) -> &[u8; 32] {
        &self.vrf
    }

    pub(crate) fn first(&self) -> &LogState {
        &self.first
    }

    /// Whether the log signed this state, and not another one than the application knows.
    pub(crate) fn signed(&self, crypto: &Crypto, given: &SignedState) -> Result<()> {
        let signer = self
            .signers
            .iter()
            .find(|(name, _)| *name == given.signer.0);
        let (_, key) = signer.ok_or(Error::LogProofInvalid)?;
        let content = state_content(&self.vrf, &given.state, given.time);
        crypto
            .verify(key, LABEL, &content, &given.signature.0)
            .map_err(|_| Error::LogProofInvalid)?;
        if self.first.epoch == given.state.epoch && self.first.root != given.state.root {
            return Err(Error::LogSplit);
        }
        Ok(())
    }
}

/// What a log signs: itself, the epoch, the root, and when this was the newest state.
pub fn state_content(vrf: &[u8; 32], state: &LogState, time: u64) -> Vec<u8> {
    Writer::new(Format::LogState)
        .raw(vrf)
        .u64(state.epoch)
        .raw(&state.root.0)
        .u64(time)
        .done()
}

struct Akd(check::Keys);

fn name_of(name: &LogName) -> check::Name {
    match name {
        LogName::Account { account } => check::Name::Account(account.0),
        LogName::Handle { handle } => check::Name::handle(handle),
    }
}
fn entry_of(entry: &check::Entry) -> LogEntry {
    let value = match entry.value {
        value if value.is_released() => None,
        check::Value::Account {
            identity,
            number,
            list_hash,
        } => Some(LogValue::Account {
            identity: Hex(identity),
            number,
            list_hash: Hex(list_hash),
        }),
        check::Value::Handle { account } => Some(LogValue::Handle {
            account: Uid(account),
        }),
    };
    LogEntry {
        value,
        epoch: entry.epoch,
    }
}
fn state_of(state: &LogState) -> check::State {
    check::State {
        epoch: state.epoch,
        root: state.root.0,
    }
}
fn refused(error: check::Error) -> Error {
    match error {
        check::Error::TooNew => Error::TooNew,
        check::Error::Split => Error::LogSplit,
        _ => Error::LogProofInvalid,
    }
}

impl KeyLog for Akd {
    fn lookup(&self, state: &LogState, name: &LogName, proof: &[u8]) -> Result<LogEntry> {
        check::lookup(&self.0, &state_of(state), &name_of(name), proof)
            .map(|entry| entry_of(&entry))
            .map_err(refused)
    }

    fn history(
        &self,
        state: &LogState,
        name: &LogName,
        proof: &[u8],
        known: Option<u64>,
    ) -> Result<History> {
        let found = check::history(&self.0, &state_of(state), &name_of(name), proof, known)
            .map_err(refused)?;
        Ok(History {
            entries: found.entries.iter().map(entry_of).collect(),
            newest: found.newest,
            oldest: found.oldest,
        })
    }
}
