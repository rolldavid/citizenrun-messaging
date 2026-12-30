//! Prototype. The private chat state of one device, on top of OpenMLS.
//!
//! There is no cryptography in this crate. It picks one cipher suite, refuses every other one,
//! and turns the calls of the library into bytes in and bytes out, so that the same core can run
//! in a browser worker and behind a C interface. Not reviewed. Not for real conversations.

use std::collections::HashMap;
use std::fmt;

use openmls::prelude::tls_codec::{DeserializeBytes, Serialize};
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::MemoryStorage;

pub use openmls_rust_crypto::OpenMlsRustCrypto;

/// ML-KEM-1024, AES-256-GCM, HKDF and hash with SHA-384, ML-DSA-87. The draft calls it
/// `MLS_192_MLKEM1024_AES256GCM_SHA384_MLDSA87`; the library still uses the name of an earlier
/// revision. The number on the wire is what counts.
pub const SUITE: Ciphersuite = Ciphersuite::MLS_256_MLKEM1024_AES256GCM_SHA384_MLDSA87;
pub const SUITE_NUMBER: u16 = 0x0022;

/// Epochs whose keys are kept for messages that arrive after a change of the group.
/// More of them means fewer lost messages and more old text in reach of a stolen device.
pub const PAST_EPOCHS: usize = 3;
/// Text is padded to a multiple of this, so that its length says less.
const PADDING: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// The bytes are not what they claim to be, or they name another suite.
    Malformed,
    WrongSuite,
    UnknownGroup,
    /// A change made somebody a member, or took somebody out, and the caller said no.
    ChangeRefused,
    /// The message belongs to an epoch this device has not reached, or has left behind.
    WrongEpoch,
    /// This device is no longer in the group.
    NotAMember,
    /// The library refused. The text is its own and holds no message content.
    Refused(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Refused(why) => write!(f, "refused: {why}"),
            other => write!(f, "{other:?}"),
        }
    }
}

impl std::error::Error for Error {}

fn refused(e: impl fmt::Display) -> Error {
    Error::Refused(e.to_string())
}

pub type Result<T> = std::result::Result<T, Error>;

/// What a change of the group produces: one commit for the devices already in it, and for the
/// ones that come in a welcome and the public tree of the group.
#[derive(Debug, Clone)]
pub struct Change {
    pub commit: Vec<u8>,
    pub welcome: Option<Vec<u8>>,
}

/// Who a commit brings in and takes out, by the names their credentials claim.
/// The library proves that the holder of the key signed. It does not prove whose key it is.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Roster {
    pub by: Option<Vec<u8>>,
    pub added: Vec<Vec<u8>>,
    pub removed: Vec<Vec<u8>>,
    /// A device that came in by itself with the published state of the group.
    pub by_itself: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Received {
    Text { from: Vec<u8>, body: Vec<u8> },
    Changed(Roster),
    /// This device was taken out.
    Removed,
    /// The server sent our own commit back.
    Ours,
}

pub trait Provider: OpenMlsProvider<StorageProvider = MemoryStorage> + Default {}
impl<T: OpenMlsProvider<StorageProvider = MemoryStorage> + Default> Provider for T {}

pub struct Device<P: Provider = OpenMlsRustCrypto> {
    provider: P,
    keys: SignatureKeyPair,
    name: Vec<u8>,
    groups: HashMap<Vec<u8>, MlsGroup>,
    past_epochs: usize,
}

impl<P: Provider> Device<P> {
    pub fn new(name: &[u8]) -> Result<Self> {
        let provider = P::default();
        let keys = SignatureKeyPair::generate(provider.crypto(), SUITE.signature_algorithm())
            .map_err(refused)?;
        Ok(Self { provider, keys, name: name.to_vec(), groups: HashMap::new(), past_epochs: PAST_EPOCHS })
    }

    /// For groups started or joined from now on.
    pub fn keep_past_epochs(&mut self, epochs: usize) {
        self.past_epochs = epochs;
    }

    /// Bytes the library writes again with every message, sent or read.
    pub fn rewritten_per_message(&self) -> usize {
        let Ok(values) = self.provider.storage().values.read() else { return 0 };
        let secrets = values.iter().filter(|(key, _)| key.starts_with(b"MessageSecrets"));
        secrets.map(|(_, value)| value.len()).sum()
    }

    pub fn name(&self) -> &[u8] {
        &self.name
    }

    pub fn public_key(&self) -> &[u8] {
        self.keys.public()
    }

    fn credential(&self) -> CredentialWithKey {
        CredentialWithKey {
            credential: BasicCredential::new(self.name.clone()).into(),
            signature_key: self.keys.public().into(),
        }
    }

    fn capabilities() -> Capabilities {
        Capabilities::new(None, Some(&[SUITE]), None, None, Some(&[CredentialType::Basic]))
    }

    fn join_config(&self) -> MlsGroupJoinConfig {
        MlsGroupJoinConfig::builder()
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .padding_size(PADDING)
            .max_past_epochs(self.past_epochs)
            .use_ratchet_tree_extension(false)
            .build()
    }

    /// One use each. The server hands it to whoever starts a conversation with this device.
    pub fn key_package(&self) -> Result<Vec<u8>> {
        self.key_package_for(Lifetime::default())
    }

    pub fn key_package_for(&self, lifetime: Lifetime) -> Result<Vec<u8>> {
        let bundle = KeyPackage::builder()
            .leaf_node_capabilities(Self::capabilities())
            .key_package_lifetime(lifetime)
            .build(SUITE, &self.provider, &self.keys.signer(self.provider.crypto()), self.credential())
            .map_err(refused)?;
        MlsMessageOut::from(bundle.key_package().clone())
            .tls_serialize_detached()
            .map_err(refused)
    }

    pub fn start(&mut self, group: &[u8]) -> Result<()> {
        let config = MlsGroupCreateConfig::builder()
            .ciphersuite(SUITE)
            .capabilities(Self::capabilities())
            .wire_format_policy(PURE_CIPHERTEXT_WIRE_FORMAT_POLICY)
            .padding_size(PADDING)
            .max_past_epochs(self.past_epochs)
            .use_ratchet_tree_extension(false)
            .build();
        let made = MlsGroup::new_with_group_id(
            &self.provider,
            &self.keys.signer(self.provider.crypto()),
            &config,
            GroupId::from_slice(group),
            self.credential(),
        )
        .map_err(refused)?;
        self.groups.insert(group.to_vec(), made);
        Ok(())
    }

    fn read_key_package(&self, bytes: &[u8]) -> Result<KeyPackage> {
        let message = MlsMessageIn::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)?;
        let MlsMessageBodyIn::KeyPackage(package) = message.extract() else {
            return Err(Error::Malformed);
        };
        let package = package
            .validate(self.provider.crypto(), ProtocolVersion::Mls10)
            .map_err(refused)?;
        if package.ciphersuite() != SUITE {
            return Err(Error::WrongSuite);
        }
        Ok(package)
    }

    /// Prepares a change. Nothing of it counts before `accepted`, which the caller calls when the
    /// server has put this commit first in its epoch.
    pub fn change(&mut self, group: &[u8], add: &[Vec<u8>], remove: &[&[u8]]) -> Result<Change> {
        let packages = add.iter().map(|b| self.read_key_package(b)).collect::<Result<Vec<_>>>()?;
        let state = self.groups.get_mut(group).ok_or(Error::UnknownGroup)?;
        let out: Vec<LeafNodeIndex> = state
            .members()
            .filter(|m| remove.contains(&m.credential.serialized_content()))
            .map(|m| m.index)
            .collect();
        if out.len() < remove.len() {
            return Err(Error::NotAMember);
        }
        let signer = self.keys.signer(self.provider.crypto());
        let bundle = state
            .commit_builder()
            .force_self_update(true)
            .propose_adds(packages)
            .propose_removals(out)
            .load_psks(self.provider.storage())
            .map_err(refused)?
            .build(self.provider.rand(), self.provider.crypto(), &signer, |_| true)
            .map_err(refused)?
            .stage_commit(&self.provider)
            .map_err(refused)?;
        let (commit, welcome, _) = bundle.into_messages();
        Ok(Change {
            commit: commit.tls_serialize_detached().map_err(refused)?,
            welcome: welcome.map(|w| w.tls_serialize_detached().map_err(refused)).transpose()?,
        })
    }

    pub fn accepted(&mut self, group: &[u8]) -> Result<()> {
        let state = self.groups.get_mut(group).ok_or(Error::UnknownGroup)?;
        state.merge_pending_commit(&self.provider).map_err(refused)
    }

    /// The server took somebody else's commit for this epoch.
    pub fn overtaken(&mut self, group: &[u8]) -> Result<()> {
        let state = self.groups.get_mut(group).ok_or(Error::UnknownGroup)?;
        state.clear_pending_commit(self.provider.storage()).map_err(refused)
    }

    /// The public tree of the group: keys and names of all devices, no secret.
    pub fn tree(&self, group: &[u8]) -> Result<Vec<u8>> {
        let state = self.groups.get(group).ok_or(Error::UnknownGroup)?;
        state.export_ratchet_tree().tls_serialize_detached().map_err(refused)
    }

    pub fn join(&mut self, welcome: &[u8], tree: &[u8]) -> Result<Vec<u8>> {
        let message = MlsMessageIn::tls_deserialize_exact_bytes(welcome).map_err(|_| Error::Malformed)?;
        let MlsMessageBodyIn::Welcome(welcome) = message.extract() else {
            return Err(Error::Malformed);
        };
        let tree = RatchetTreeIn::tls_deserialize_exact_bytes(tree).map_err(|_| Error::Malformed)?;
        let staged = StagedWelcome::build_from_welcome(&self.provider, &self.join_config(), welcome)
            .map_err(refused)?
            .with_ratchet_tree(tree)
            .replace_old_group()
            .build()
            .map_err(refused)?;
        if staged.group_context().ciphersuite() != SUITE {
            return Err(Error::WrongSuite);
        }
        let state = staged.into_group(&self.provider).map_err(refused)?;
        let id = state.group_id().as_slice().to_vec();
        self.groups.insert(id.clone(), state);
        Ok(id)
    }

    /// What a device needs that comes in by itself. Whoever holds it can join, so a server that
    /// hands it out can add readers; the others see it and can refuse.
    pub fn group_info(&self, group: &[u8]) -> Result<Vec<u8>> {
        let state = self.groups.get(group).ok_or(Error::UnknownGroup)?;
        state
            .export_group_info(
                self.provider.crypto(),
                &self.keys.signer(self.provider.crypto()),
                false,
            )
            .map_err(refused)?
            .tls_serialize_detached()
            .map_err(refused)
    }

    pub fn join_by_itself(&mut self, info: &[u8], tree: &[u8]) -> Result<Vec<u8>> {
        let info = MlsMessageIn::tls_deserialize_exact_bytes(info).map_err(|_| Error::Malformed)?;
        let MlsMessageBodyIn::GroupInfo(info) = info.extract() else {
            return Err(Error::Malformed);
        };
        let tree = RatchetTreeIn::tls_deserialize_exact_bytes(tree).map_err(|_| Error::Malformed)?;
        let signer = self.keys.signer(self.provider.crypto());
        let leaf = LeafNodeParameters::builder().with_capabilities(Self::capabilities()).build();
        let (state, bundle) = MlsGroup::external_commit_builder()
            .with_ratchet_tree(tree)
            .with_config(self.join_config())
            .build_group(&self.provider, info, self.credential())
            .map_err(refused)?
            .leaf_node_parameters(leaf)
            .load_psks(self.provider.storage())
            .map_err(refused)?
            .build(self.provider.rand(), self.provider.crypto(), &signer, |_| true)
            .map_err(refused)?
            .finalize(&self.provider)
            .map_err(refused)?;
        let id = state.group_id().as_slice().to_vec();
        self.groups.insert(id, state);
        bundle.into_commit().tls_serialize_detached().map_err(refused)
    }

    pub fn send(&mut self, group: &[u8], text: &[u8]) -> Result<Vec<u8>> {
        let state = self.groups.get_mut(group).ok_or(Error::UnknownGroup)?;
        let signer = self.keys.signer(self.provider.crypto());
        state
            .create_message(&self.provider, &signer, text)
            .map_err(refused)?
            .tls_serialize_detached()
            .map_err(refused)
    }

    /// `allow` sees who comes and goes before the change counts.
    pub fn receive(
        &mut self,
        group: &[u8],
        bytes: &[u8],
        allow: impl FnOnce(&Roster) -> bool,
    ) -> Result<Received> {
        let state = self.groups.get_mut(group).ok_or(Error::UnknownGroup)?;
        if !state.is_active() {
            return Err(Error::NotAMember);
        }
        let message = MlsMessageIn::tls_deserialize_exact_bytes(bytes).map_err(|_| Error::Malformed)?;
        let message = message.try_into_protocol_message().map_err(|_| Error::Malformed)?;
        if message.epoch() > state.epoch() {
            return Err(Error::WrongEpoch);
        }
        let done = state.process_message(&self.provider, message).map_err(refused)?;
        let from = done.credential().serialized_content().to_vec();
        let by_itself = matches!(done.sender(), Sender::NewMemberCommit);
        match done.into_content() {
            ProcessedMessageContent::ApplicationMessage(text) => {
                Ok(Received::Text { from, body: text.into_bytes() })
            }
            ProcessedMessageContent::OwnPendingCommit { .. } => Ok(Received::Ours),
            ProcessedMessageContent::StagedCommitMessage(staged) => {
                let names: HashMap<LeafNodeIndex, Vec<u8>> = state
                    .members()
                    .map(|m| (m.index, m.credential.serialized_content().to_vec()))
                    .collect();
                let mut added: Vec<Vec<u8>> = staged
                    .add_proposals()
                    .map(|a| {
                        let leaf = a.add_proposal().key_package().leaf_node();
                        leaf.credential().serialized_content().to_vec()
                    })
                    .collect();
                if by_itself {
                    added.push(from.clone());
                }
                let roster = Roster {
                    by: Some(from),
                    added,
                    removed: staged
                        .remove_proposals()
                        .filter_map(|r| names.get(&r.remove_proposal().removed()).cloned())
                        .collect(),
                    by_itself,
                };
                if !allow(&roster) {
                    return Err(Error::ChangeRefused);
                }
                let out = staged.self_removed();
                state.merge_staged_commit(&self.provider, *staged).map_err(refused)?;
                Ok(if out { Received::Removed } else { Received::Changed(roster) })
            }
            _ => Err(Error::ChangeRefused),
        }
    }

    pub fn epoch(&self, group: &[u8]) -> Result<u64> {
        Ok(self.groups.get(group).ok_or(Error::UnknownGroup)?.epoch().as_u64())
    }

    pub fn members(&self, group: &[u8]) -> Result<Vec<Vec<u8>>> {
        let state = self.groups.get(group).ok_or(Error::UnknownGroup)?;
        Ok(state.members().map(|m| m.credential.serialized_content().to_vec()).collect())
    }

    /// The same on every device of a group in the same epoch, and only there.
    pub fn agreement(&self, group: &[u8]) -> Result<Vec<u8>> {
        let state = self.groups.get(group).ok_or(Error::UnknownGroup)?;
        Ok(state.epoch_authenticator().as_slice().to_vec())
    }

    /// Everything this device needs to go on after a restart. It holds the private keys: a real
    /// client keeps it encrypted under a key of the system's key store, never in a backup.
    pub fn save(&self) -> Result<Vec<u8>> {
        let mut out = Vec::new();
        put(&mut out, &self.name);
        put(&mut out, &self.keys.tls_serialize_detached().map_err(refused)?);
        out.extend((self.groups.len() as u32).to_be_bytes());
        for id in self.groups.keys() {
            put(&mut out, id);
        }
        let values = self.provider.storage().values.read().map_err(refused)?;
        for (key, value) in values.iter() {
            put(&mut out, key);
            put(&mut out, value);
        }
        Ok(out)
    }

    pub fn restore(bytes: &[u8]) -> Result<Self> {
        let mut rest = bytes;
        let name = take(&mut rest)?.to_vec();
        let keys = SignatureKeyPair::tls_deserialize_exact_bytes(take(&mut rest)?)
            .map_err(|_| Error::Malformed)?;
        let (count, tail) = rest.split_first_chunk::<4>().ok_or(Error::Malformed)?;
        rest = tail;
        let ids = (0..u32::from_be_bytes(*count))
            .map(|_| take(&mut rest).map(<[u8]>::to_vec))
            .collect::<Result<Vec<_>>>()?;
        let provider = P::default();
        {
            let mut values = provider.storage().values.write().map_err(refused)?;
            while !rest.is_empty() {
                let key = take(&mut rest)?.to_vec();
                values.insert(key, take(&mut rest)?.to_vec());
            }
        }
        let mut groups = HashMap::new();
        for id in ids {
            let state = MlsGroup::load(provider.storage(), &GroupId::from_slice(&id))
                .map_err(refused)?
                .ok_or(Error::UnknownGroup)?;
            groups.insert(id, state);
        }
        Ok(Self { provider, keys, name, groups, past_epochs: PAST_EPOCHS })
    }
}

fn put(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend((bytes.len() as u32).to_be_bytes());
    out.extend(bytes);
}

fn take<'a>(rest: &mut &'a [u8]) -> Result<&'a [u8]> {
    let (len, tail) = rest.split_first_chunk::<4>().ok_or(Error::Malformed)?;
    let len = u32::from_be_bytes(*len) as usize;
    if tail.len() < len {
        return Err(Error::Malformed);
    }
    let (head, tail) = tail.split_at(len);
    *rest = tail;
    Ok(head)
}


#[cfg(test)]
mod tests {
    use super::*;

    /// The checks of this crate stand aside here: the library itself gets the message.
    #[test]
    fn the_library_has_no_key_for_a_message_after_the_removal() {
        let mut ada = Device::<OpenMlsRustCrypto>::new(b"ada/1").unwrap();
        let mut ben = Device::<OpenMlsRustCrypto>::new(b"ben/1").unwrap();
        ada.start(b"r").unwrap();
        let made = ada.change(b"r", &[ben.key_package().unwrap()], &[]).unwrap();
        ada.accepted(b"r").unwrap();
        ben.join(&made.welcome.unwrap(), &ada.tree(b"r").unwrap()).unwrap();
        let out = ada.change(b"r", &[], &[b"ben/1"]).unwrap();
        ada.accepted(b"r").unwrap();
        let secret = ada.send(b"r", b"alone again").unwrap();
        let read = |b: &[u8]| {
            let message = MlsMessageIn::tls_deserialize_exact_bytes(b).unwrap();
            message.try_into_protocol_message().unwrap()
        };
        let state = ben.groups.get_mut(b"r".as_slice()).unwrap();
        assert!(state.process_message(&ben.provider, read(&secret)).is_err());
        let done = state.process_message(&ben.provider, read(&out.commit)).unwrap();
        let ProcessedMessageContent::StagedCommitMessage(staged) = done.into_content() else {
            panic!("a commit");
        };
        assert!(staged.self_removed());
        state.merge_staged_commit(&ben.provider, *staged).unwrap();
        assert!(state.process_message(&ben.provider, read(&secret)).is_err());
    }
}
