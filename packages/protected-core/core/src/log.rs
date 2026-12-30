//! The key log as the core sees it. The check of a proof is `akd`'s and stands in a part of its own;
//! what follows from a value is decided here.

use serde::{Deserialize, Serialize};

use crate::error::Result;
use crate::json::{Hex, Raw, Uid};
use crate::text::LogState;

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct LogEntry {
    pub value: LogValue,
    pub epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProofType {
    Lookup,
    History,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LogProof {
    #[serde(rename = "type")]
    pub kind: ProofType,
    pub state: LogState,
    pub time: u64,
    pub bytes: Raw,
}

pub struct History {
    /// The newest first.
    pub entries: Vec<LogEntry>,
    pub newest: u64,
}

/// What checks a proof. It knows the log's public key and the first state the app accepts, and answers
/// `log_proof_invalid`, or `log_split` for another root of a known epoch.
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
