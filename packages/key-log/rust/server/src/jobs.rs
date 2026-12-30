//! What the host can ask for. The first byte of the input names the job.

use std::sync::Arc;

use akd::append_only_zks::AzksParallelismConfig;
use akd::auditor::audit_verify;
use akd::errors::{AkdError, StorageError};
use akd::storage::StorageManager;
use akd::{Directory, EpochHash};
use akd_core::proto::specs::types;
use akd_core::utils::get_marker_versions;
use akd_core::verify::history::HistoryParams;
use akd_core::VersionFreshness::{Fresh, Stale};
use akd_core::{AkdLabel, AkdValue, AppendOnlyProof, SingleAppendOnlyProof};
use key_log_check::{self as check, Keys, Name, State, Tree};
use protobuf::Message;

use crate::store::{Mailbox, Rows};
use crate::vrf::Key;
use crate::wire::{Damaged, Reader, Writer};
use crate::Outcome;

/// Codes and nothing else: the library's own errors name people.
#[derive(Debug, Clone, Copy)]
#[repr(u8)]
pub enum Failure {
    /// This name has no entry.
    Unknown = 1,
    /// The input of the job, or a row of the database.
    Damaged = 2,
    /// The library refused.
    Refused = 3,
    /// The new state does not follow from the one before.
    NotFollowing = 4,
    CheckMalformed = 10,
    CheckTooNew = 11,
    CheckWrongSuite = 12,
    CheckInvalid = 13,
    CheckOlder = 14,
    CheckSplit = 15,
    CheckGap = 16,
}

impl From<Damaged> for Failure {
    fn from(_: Damaged) -> Self {
        Self::Damaged
    }
}
impl From<AkdError> for Failure {
    fn from(_: AkdError) -> Self {
        Self::Refused
    }
}
impl From<StorageError> for Failure {
    fn from(_: StorageError) -> Self {
        Self::Refused
    }
}
impl From<protobuf::Error> for Failure {
    fn from(_: protobuf::Error) -> Self {
        Self::Refused
    }
}
impl From<check::Error> for Failure {
    fn from(error: check::Error) -> Self {
        match error {
            check::Error::Malformed => Self::CheckMalformed,
            check::Error::TooNew => Self::CheckTooNew,
            check::Error::WrongSuite => Self::CheckWrongSuite,
            check::Error::Invalid => Self::CheckInvalid,
            check::Error::Older => Self::CheckOlder,
            check::Error::Split => Self::CheckSplit,
            check::Error::Gap => Self::CheckGap,
        }
    }
}

pub async fn run(input: Vec<u8>, mailbox: Arc<Mailbox>) -> Outcome {
    let mut r = Reader(&input);
    match r.u8()? {
        0 => begin(Rows::new(mailbox)).await,
        1 => publish(&mut r, Rows::new(mailbox)).await,
        2 => lookup(&mut r, Rows::new(mailbox)).await,
        3 => history(&mut r, Rows::new(mailbox)).await,
        4 => public_key(&mut r, Rows::new(mailbox)).await,
        5 => check_lookup(&mut r),
        6 => check_history(&mut r),
        7 => check_following(&mut r),
        _ => Err(Failure::Damaged),
    }
}

async fn open(rows: Rows, key: Key) -> Result<Directory<Tree, Rows, Key>, Failure> {
    // Only `begin` makes a log. Everybody else must find one.
    rows.head().await?;
    // The library's own store of what was read needs a clock. `Rows` remembers instead.
    let storage = StorageManager::new_no_cache(rows);
    Ok(Directory::new(storage, key, AzksParallelismConfig::disabled()).await?)
}

/// Writes the empty tree. Out: the root of epoch 0.
async fn begin(rows: Rows) -> Outcome {
    let key = Key::new([0; 32], rows.clone());
    let storage = StorageManager::new_no_cache(rows);
    let log: Directory<Tree, _, _> =
        Directory::new(storage, key, AzksParallelismConfig::disabled()).await?;
    Ok(log.get_epoch_hash().await?.1.to_vec())
}

/// In: secret, root of the newest epoch, names with values. Out: epoch, root, and the proof that the
/// new state follows from the one before, which was checked. An epoch that stays says that every
/// value stood there already.
async fn publish(r: &mut Reader<'_>, rows: Rows) -> Outcome {
    let key = Key::new(r.array()?, rows.clone());
    let before: [u8; 32] = r.array()?;
    let entries = r.list(|r| Ok((AkdLabel(r.bytes()?.to_vec()), AkdValue(r.bytes()?.to_vec()))))?;
    r.end()?;
    let from = rows.head().await?.latest_epoch;
    let log = open(rows, key).await?;
    let EpochHash(epoch, root) = log.publish(entries).await?;
    let mut w = Writer::default();
    w.u64(epoch).raw(&root);
    if epoch == from {
        return Ok(w.bytes(&[]).done());
    }
    let step = log.audit(from, epoch).await?;
    let bytes = match step.proofs.as_slice() {
        [one] => types::SingleAppendOnlyProof::from(one).write_to_bytes()?,
        _ => return Err(Failure::Refused),
    };
    following(before, root, step)?;
    Ok(w.bytes(&bytes).done())
}

fn following(before: [u8; 32], after: [u8; 32], step: AppendOnlyProof) -> Result<(), Failure> {
    // The library hands parts of this to tasks, whatever it is told. One thread runs them in turn.
    let tasks = tokio::runtime::Builder::new_current_thread()
        .build()
        .map_err(|_| Failure::Refused)?;
    tasks
        .block_on(audit_verify::<Tree>(vec![before, after], step))
        .map_err(|_| Failure::NotFollowing)
}

fn proof_out(EpochHash(epoch, root): EpochHash, proof: &impl Message) -> Outcome {
    let mut w = Writer::default();
    Ok(w.u64(epoch)
        .raw(&root)
        .bytes(&proof.write_to_bytes()?)
        .done())
}

/// In: secret, name. Out: epoch, root, proof.
async fn lookup(r: &mut Reader<'_>, rows: Rows) -> Outcome {
    let key = Key::new(r.array()?, rows.clone());
    let name = AkdLabel(r.bytes()?.to_vec());
    r.end()?;
    let epoch = rows.head().await?.latest_epoch;
    let newest = rows
        .newest_values(std::slice::from_ref(&name), epoch)
        .await?;
    let version = newest.first().ok_or(Failure::Unknown)?.version;
    let marker = 1 << version.max(1).ilog2();
    key.places::<Tree>(vec![
        (name.clone(), Fresh, version),
        (name.clone(), Fresh, marker),
        (name.clone(), Stale, version),
    ])
    .await
    .map_err(|_| Failure::Refused)?;
    let (proof, state) = open(rows, key).await?.lookup(name).await?;
    proof_out(state, &types::LookupProof::from(&proof))
}

/// In: secret, name, the most entries. Out: epoch, root, proof.
async fn history(r: &mut Reader<'_>, rows: Rows) -> Outcome {
    let key = Key::new(r.array()?, rows.clone());
    let name = AkdLabel(r.bytes()?.to_vec());
    let most = r.u32()?.max(1);
    r.end()?;
    let epoch = rows.head().await?.latest_epoch;
    let newest = rows
        .all_values(&name)
        .await?
        .last()
        .map(|one| one.version)
        .ok_or(Failure::Unknown)?;
    let oldest = newest.saturating_sub(most as u64 - 1).max(1);
    let (past, future) = get_marker_versions(oldest, newest, epoch);
    let mut wanted = Vec::new();
    for version in oldest..=newest {
        wanted.push((name.clone(), Fresh, version));
        if version > 1 {
            wanted.push((name.clone(), Stale, version - 1));
        }
    }
    wanted.extend(
        past.into_iter()
            .chain(future)
            .map(|version| (name.clone(), Fresh, version)),
    );
    key.places::<Tree>(wanted)
        .await
        .map_err(|_| Failure::Refused)?;
    let log = open(rows, key).await?;
    let (proof, state) = log
        .key_history(&name, HistoryParams::MostRecent(most))
        .await?;
    proof_out(state, &types::HistoryProof::from(&proof))
}

async fn public_key(r: &mut Reader<'_>, rows: Rows) -> Outcome {
    use akd::ecvrf::VRFKeyStorage;
    let key = Key::new(r.array()?, rows);
    r.end()?;
    Ok(key
        .get_vrf_public_key()
        .await
        .map_err(|_| Failure::Damaged)?
        .as_bytes()
        .to_vec())
}

fn state(r: &mut Reader) -> Result<State, Damaged> {
    Ok(State {
        epoch: r.u64()?,
        root: r.array()?,
    })
}

/// In: public key, first state, state, kind of the name (1 account, 2 handle), name, proof.
fn claim<'a>(r: &mut Reader<'a>) -> Result<(Keys, State, Name, &'a [u8]), Failure> {
    let keys = Keys {
        vrf: r.array()?,
        first: state(r)?,
    };
    let state = state(r)?;
    let kind = r.u8()?;
    let name = r.bytes()?;
    let name = match kind {
        1 => Name::Account(name.try_into().map_err(|_| Damaged)?),
        2 => Name::Handle(String::from_utf8(name.to_vec()).map_err(|_| Damaged)?),
        _ => return Err(Failure::Damaged),
    };
    Ok((keys, state, name, r.bytes()?))
}

fn check_lookup(r: &mut Reader) -> Outcome {
    let (keys, state, name, proof) = claim(r)?;
    r.end()?;
    let found = check::lookup(&keys, &state, &name, proof)?;
    let mut w = Writer::default();
    Ok(w.u64(found.version)
        .u64(found.epoch)
        .bytes(&found.value.bytes())
        .done())
}

fn check_history(r: &mut Reader) -> Outcome {
    let (keys, state, name, proof) = claim(r)?;
    let known = match r.u64()? {
        0 => None,
        known => Some(known),
    };
    r.end()?;
    let found = check::history(&keys, &state, &name, proof, known)?;
    let mut w = Writer::default();
    w.u64(found.newest)
        .u8(u8::from(found.complete))
        .u32(found.entries.len());
    for one in &found.entries {
        w.u64(one.version).u64(one.epoch).bytes(&one.value.bytes());
    }
    Ok(w.done())
}

/// In: the state before, the root after, the proof of one step.
fn check_following(r: &mut Reader) -> Outcome {
    let before = state(r)?;
    let after = r.array()?;
    let read =
        types::SingleAppendOnlyProof::parse_from_bytes(r.bytes()?).map_err(|_| Failure::Damaged)?;
    r.end()?;
    let step = SingleAppendOnlyProof::try_from(&read).map_err(|_| Failure::Damaged)?;
    following(
        before.root,
        after,
        AppendOnlyProof {
            proofs: vec![step],
            epochs: vec![before.epoch],
        },
    )?;
    Ok(Vec::new())
}
