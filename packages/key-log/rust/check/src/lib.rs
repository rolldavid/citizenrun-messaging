//! What a device checks of the key log, and nothing else: no storage, no clock, no network, no keys.
//!
//! The tree, the hidden names and the proofs are those of `akd`. This crate adds the bytes of names
//! and values, the limits, and the rules that `akd` leaves to its caller. No function panics on bytes
//! from outside, and no error repeats any of them.

#![forbid(unsafe_code)]

use akd_core::configuration::WhatsAppV1Configuration;
use akd_core::proto::specs::types;
use akd_core::verify::history::{key_history_verify, HistoryParams, HistoryVerificationParams};
use akd_core::verify::lookup::lookup_verify;
use akd_core::{AkdLabel, HistoryProof, LookupProof};
use protobuf::Message;

mod wire;
pub use wire::{state_content, Name, Value, HANDLE_MAX, STATE_LABEL};

/// The way `akd` builds its tree. The server's part uses the same one.
pub type Tree = WhatsAppV1Configuration;

/// A larger proof is refused before it is read.
pub const PROOF_MAX: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct State {
    pub epoch: u64,
    pub root: [u8; 32],
}

/// What an app carries with it. Never the word of a server.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Keys {
    /// Public key of the function that hides the names.
    pub vrf: [u8; 32],
    /// The first state this app accepts.
    pub first: State,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    /// Not the bytes of a proof, a name or a value, or too many of them.
    Malformed,
    TooNew,
    WrongSuite,
    /// The proof does not show what it claims for this name and this state.
    Invalid,
    /// From before a state or an entry that is known already.
    Older,
    /// Another root for a known epoch: there are two logs.
    Split,
    /// Entries between the newest known one and the oldest of the proof are left out.
    Gap,
}
pub type Result<T> = std::result::Result<T, Error>;

/// One entry of a name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub value: Value,
    /// Counts the entries of this name from 1, without a gap.
    pub version: u64,
    /// The epoch that brought it in.
    pub epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct History {
    /// The newest first. What stood before a name was given up is not among them.
    pub entries: Vec<Entry>,
    /// The number of the newest entry, to be remembered and named with the next question.
    pub newest: u64,
    /// The number of the oldest entry the proof covers, without a gap up to the newest. It may be among those
    /// that stood before the name was given up.
    pub oldest: u64,
    /// Whether the proof goes back to the first entry of the name.
    pub complete: bool,
}

/// Two states of one log. The same epoch with another root is proof of two logs.
pub fn same_log(known: &State, other: &State) -> Result<()> {
    if known.epoch == other.epoch && known.root != other.root {
        return Err(Error::Split);
    }
    Ok(())
}

fn accept(keys: &Keys, state: &State) -> Result<()> {
    if state.epoch < keys.first.epoch {
        return Err(Error::Older);
    }
    same_log(&keys.first, state)
}

fn parse<T: Message>(bytes: &[u8]) -> Result<T> {
    if bytes.len() > PROOF_MAX {
        return Err(Error::Malformed);
    }
    T::parse_from_bytes(bytes).map_err(|_| Error::Malformed)
}

/// The newest value of a name in this state.
pub fn lookup(keys: &Keys, state: &State, name: &Name, proof: &[u8]) -> Result<Entry> {
    accept(keys, state)?;
    let read: types::LookupProof = parse(proof)?;
    let proof = LookupProof::try_from(&read).map_err(|_| Error::Malformed)?;
    // The library stops the program at a version of 0.
    if proof.version == 0 || proof.epoch > state.epoch {
        return Err(Error::Invalid);
    }
    let found = lookup_verify::<Tree>(
        &keys.vrf,
        state.root,
        state.epoch,
        AkdLabel(name.bytes()?),
        proof,
    )
    .map_err(|_| Error::Invalid)?;
    Ok(Entry {
        value: Value::read(name, &found.value)?,
        version: found.version,
        epoch: found.epoch,
    })
}

/// The entries of a name in this state, down to its first one or as far as the server went.
///
/// `known` is `newest` of the last history that was checked. With it nothing may be left out between
/// then and now, and nothing may have been taken back.
pub fn history(
    keys: &Keys,
    state: &State,
    name: &Name,
    proof: &[u8],
    known: Option<u64>,
) -> Result<History> {
    accept(keys, state)?;
    let read: types::HistoryProof = parse(proof)?;
    let proof = HistoryProof::try_from(&read).map_err(|_| Error::Malformed)?;
    let versions = || proof.update_proofs.iter().map(|update| update.version);
    let (Some(newest), Some(oldest)) = (versions().max(), versions().min()) else {
        return Err(Error::Invalid);
    };
    if oldest == 0
        || proof
            .update_proofs
            .iter()
            .any(|update| update.epoch > state.epoch)
    {
        return Err(Error::Invalid);
    }
    let complete = oldest == 1;
    let history_params = if complete {
        HistoryParams::Complete
    } else {
        HistoryParams::MostRecent(proof.update_proofs.len())
    };
    let found = key_history_verify::<Tree>(
        &keys.vrf,
        state.root,
        state.epoch,
        AkdLabel(name.bytes()?),
        proof,
        HistoryVerificationParams::AllowMissingValues { history_params },
    )
    .map_err(|_| Error::Invalid)?;
    if let Some(known) = known {
        if newest < known {
            return Err(Error::Older);
        }
        if oldest > known.saturating_add(1) {
            return Err(Error::Gap);
        }
    }

    let mut entries = Vec::with_capacity(found.len());
    for one in found {
        // A value may be missing only where the name was given up afterwards.
        let value = Value::read(name, &one.value).map_err(|error| {
            if one.value.0.is_empty() {
                Error::Invalid
            } else {
                error
            }
        })?;
        entries.push(Entry {
            value,
            version: one.version,
            epoch: one.epoch,
        });
        if value.is_released() {
            break;
        }
    }
    Ok(History {
        entries,
        newest,
        oldest,
        complete,
    })
}
