//! The rows of the log as `akd` wants them. Each question goes to the host; what was read or written
//! is remembered for the length of one job, which sees one state of the database and no other.

use std::collections::{HashMap, HashSet};
use std::future::poll_fn;
use std::sync::{Arc, Mutex};
use std::task::Poll;

use akd::errors::StorageError;
use akd::storage::types::{
    DbRecord, KeyData, StorageType, ValueState, ValueStateRetrievalFlag as Which,
};
use akd::storage::{Database, DbSetState, Storable};
use akd::tree_node::{NodeKey, TreeNodeWithPreviousValue};
use akd::Azks;
use akd_core::{AkdLabel, AkdValue, NodeLabel};
use async_trait::async_trait;

use crate::wire::{label_bytes, node_row, read_node_row, Damaged, Reader, Writer};

/// One question at a time: a job does one thing after the other.
#[derive(Default)]
pub struct Mailbox(Mutex<Held>);

#[derive(Default)]
struct Held {
    question: Option<Vec<u8>>,
    answer: Option<Vec<u8>>,
}

impl Mailbox {
    pub fn put(&self, answer: Vec<u8>) {
        self.0.lock().expect("one thread").answer = Some(answer);
    }
    pub fn question(&self) -> Vec<u8> {
        self.0
            .lock()
            .expect("one thread")
            .question
            .take()
            .expect("a job only stops to ask")
    }
    async fn ask(&self, question: Vec<u8>) -> Vec<u8> {
        {
            let mut held = self.0.lock().expect("one thread");
            *held = Held {
                question: Some(question),
                answer: None,
            };
        }
        poll_fn(|_| match self.0.lock().expect("one thread").answer.take() {
            Some(answer) => Poll::Ready(answer),
            None => Poll::Pending,
        })
        .await
    }
}

const NODES: u8 = 1;
const HEAD: u8 = 2;
const NEWEST_VALUES: u8 = 3;
const ALL_VALUES: u8 = 4;
const WRITE: u8 = 5;
const PAUSE: u8 = 6;

/// Keys in one question.
const KEYS: usize = 20_000;

#[derive(Default)]
struct Known {
    head: Option<Azks>,
    nodes: HashMap<NodeLabel, TreeNodeWithPreviousValue>,
}

#[derive(Clone)]
pub struct Rows {
    mailbox: Arc<Mailbox>,
    known: Arc<Mutex<Known>>,
}

fn damaged(_: Damaged) -> StorageError {
    StorageError::Other("damaged".to_string())
}

fn nothing() -> StorageError {
    StorageError::NotFound(String::new())
}

fn read_value(r: &mut Reader) -> Result<ValueState, Damaged> {
    let name = AkdLabel(r.bytes()?.to_vec());
    Ok(ValueState {
        username: name,
        version: r.u64()?,
        epoch: r.u64()?,
        value: AkdValue(r.bytes()?.to_vec()),
        label: NodeLabel::new(r.array()?, 256),
    })
}

impl Rows {
    pub fn new(mailbox: Arc<Mailbox>) -> Self {
        Self {
            mailbox,
            known: Arc::default(),
        }
    }

    /// Lets the host do other work. Without it a large epoch would hold up its whole process.
    pub async fn pause(&self) {
        self.mailbox.ask(vec![PAUSE]).await;
    }

    pub async fn head(&self) -> Result<Azks, StorageError> {
        if let Some(head) = &self.known.lock().expect("one thread").head {
            return Ok(head.clone());
        }
        let answer = self.mailbox.ask(vec![HEAD]).await;
        if answer.is_empty() {
            return Err(nothing());
        }
        let mut r = Reader(&answer);
        let head = Azks {
            latest_epoch: r.u64().map_err(damaged)?,
            num_nodes: r.u64().map_err(damaged)?,
        };
        self.known.lock().expect("one thread").head = Some(head.clone());
        Ok(head)
    }

    async fn nodes(
        &self,
        labels: impl IntoIterator<Item = NodeLabel>,
    ) -> Result<Vec<TreeNodeWithPreviousValue>, StorageError> {
        let mut found = Vec::new();
        let mut wanted = Vec::new();
        {
            let known = self.known.lock().expect("one thread");
            for label in labels {
                match known.nodes.get(&label) {
                    Some(node) => found.push(node.clone()),
                    None => wanted.push(label),
                }
            }
        }
        for some in wanted.chunks(KEYS) {
            let mut w = Writer::default();
            w.u8(NODES).u32(some.len());
            for label in some {
                w.bytes(&label_bytes(label));
            }
            let answer = self.mailbox.ask(w.done()).await;
            let read = Reader(&answer)
                .list(|r| read_node_row(r.bytes()?, r.bytes()?))
                .map_err(damaged)?;
            let mut known = self.known.lock().expect("one thread");
            for node in read {
                known.nodes.insert(node.label, node.clone());
                found.push(node);
            }
        }
        Ok(found)
    }

    /// Reads every node between the root and these leaves, and what stands beside them, in two or
    /// three questions. `akd` would ask for them one at a time.
    pub async fn read_ahead(&self, leaves: &[NodeLabel]) -> Result<(), StorageError> {
        let nodes = self.head().await?.num_nodes.max(1);
        // Labels look random: a path is hardly ever longer than this. What is missing is read later.
        let depth = (nodes.ilog2() + 10).min(255);
        let mut path = HashSet::new();
        for leaf in leaves {
            path.extend((0..=depth).map(|len| leaf.get_prefix(len)));
            path.insert(*leaf);
        }
        let on_path = self.nodes(path).await?;
        let beside: HashSet<_> = on_path
            .iter()
            .flat_map(|node| {
                [
                    &node.latest_node,
                    node.previous_node.as_ref().unwrap_or(&node.latest_node),
                ]
            })
            .flat_map(|node| [node.left_child, node.right_child])
            .flatten()
            .collect();
        self.nodes(beside).await?;
        Ok(())
    }

    pub async fn newest_values(
        &self,
        names: &[AkdLabel],
        epoch: u64,
    ) -> Result<Vec<ValueState>, StorageError> {
        let mut out = Vec::new();
        for some in names.chunks(KEYS) {
            let mut w = Writer::default();
            w.u8(NEWEST_VALUES).u64(epoch).u32(some.len());
            for name in some {
                w.bytes(name);
            }
            let answer = self.mailbox.ask(w.done()).await;
            out.append(&mut Reader(&answer).list(read_value).map_err(damaged)?);
        }
        Ok(out)
    }

    /// From the first to the newest.
    pub async fn all_values(&self, name: &AkdLabel) -> Result<Vec<ValueState>, StorageError> {
        let answer = self
            .mailbox
            .ask(Writer::default().u8(ALL_VALUES).bytes(name).done())
            .await;
        Reader(&answer).list(read_value).map_err(damaged)
    }

    async fn write(&self, records: Vec<DbRecord>) -> Result<(), StorageError> {
        let (mut head, mut nodes, mut values) = (None, Vec::new(), Vec::new());
        for record in records {
            match record {
                DbRecord::Azks(azks) => head = Some(azks),
                DbRecord::TreeNode(node) => nodes.push(node),
                DbRecord::ValueState(value) => values.push(value),
            }
        }
        let mut w = Writer::default();
        w.u8(WRITE);
        match &head {
            None => w.u8(0),
            Some(head) => w.u8(1).u64(head.latest_epoch).u64(head.num_nodes),
        };
        w.u32(nodes.len());
        for node in &nodes {
            w.bytes(&label_bytes(&node.label)).bytes(&node_row(node));
        }
        w.u32(values.len());
        for value in &values {
            w.bytes(&value.username)
                .u64(value.version)
                .u64(value.epoch)
                .bytes(&value.value);
            w.raw(&value.label.label_val);
        }
        // The host throws when it cannot write. An answer means that it did.
        self.mailbox.ask(w.done()).await;
        let mut known = self.known.lock().expect("one thread");
        known.head = head.or(known.head.take());
        known
            .nodes
            .extend(nodes.into_iter().map(|node| (node.label, node)));
        Ok(())
    }
}

/// The label of a node out of the key of any kind, or nothing for the other kinds.
fn node_label<St: Storable>(id: &St::StorageKey) -> Result<NodeLabel, StorageError> {
    let NodeKey(label) =
        TreeNodeWithPreviousValue::key_from_full_binary(&St::get_full_binary_key_id(id))
            .map_err(|_| nothing())?;
    Ok(label)
}

fn chosen(states: Vec<ValueState>, which: Which) -> Option<ValueState> {
    let mut newest_first = states.into_iter().rev();
    match which {
        Which::SpecificVersion(version) => newest_first.find(|one| one.version == version),
        Which::SpecificEpoch(epoch) => newest_first.find(|one| one.epoch == epoch),
        Which::LeqEpoch(epoch) => newest_first.find(|one| one.epoch <= epoch),
        Which::MaxEpoch => newest_first.next(),
        Which::MinEpoch => newest_first.next_back(),
    }
}

#[async_trait]
impl Database for Rows {
    async fn set(&self, record: DbRecord) -> Result<(), StorageError> {
        self.write(vec![record]).await
    }

    async fn batch_set(&self, records: Vec<DbRecord>, _: DbSetState) -> Result<(), StorageError> {
        self.write(records).await
    }

    async fn get<St: Storable>(&self, id: &St::StorageKey) -> Result<DbRecord, StorageError> {
        match St::data_type() {
            StorageType::Azks => self.head().await.map(DbRecord::Azks),
            StorageType::TreeNode => {
                let label = node_label::<St>(id)?;
                self.nodes([label])
                    .await?
                    .pop()
                    .map(DbRecord::TreeNode)
                    .ok_or_else(nothing)
            }
            // The library reads values by name alone.
            StorageType::ValueState => Err(nothing()),
        }
    }

    async fn batch_get<St: Storable>(
        &self,
        ids: &[St::StorageKey],
    ) -> Result<Vec<DbRecord>, StorageError> {
        if St::data_type() != StorageType::TreeNode {
            return Err(nothing());
        }
        let labels = ids
            .iter()
            .map(node_label::<St>)
            .collect::<Result<Vec<_>, _>>()?;
        Ok(self
            .nodes(labels)
            .await?
            .into_iter()
            .map(DbRecord::TreeNode)
            .collect())
    }

    async fn get_user_data(&self, name: &AkdLabel) -> Result<KeyData, StorageError> {
        let states = self.all_values(name).await?;
        if states.is_empty() {
            Err(nothing())
        } else {
            Ok(KeyData { states })
        }
    }

    async fn get_user_state(
        &self,
        name: &AkdLabel,
        which: Which,
    ) -> Result<ValueState, StorageError> {
        let states = match which {
            Which::LeqEpoch(epoch) => {
                self.newest_values(std::slice::from_ref(name), epoch)
                    .await?
            }
            _ => self.all_values(name).await?,
        };
        chosen(states, which).ok_or_else(nothing)
    }

    async fn get_user_state_versions(
        &self,
        names: &[AkdLabel],
        which: Which,
    ) -> Result<HashMap<AkdLabel, (u64, AkdValue)>, StorageError> {
        let Which::LeqEpoch(epoch) = which else {
            return Err(StorageError::Other("not asked by the library".to_string()));
        };
        let states = self.newest_values(names, epoch).await?;
        Ok(states
            .into_iter()
            .map(|one| (one.username, (one.version, one.value)))
            .collect())
    }
}
