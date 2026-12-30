//! What travels between this module and its host, and how a node of the tree is kept in a row.
//! Numbers are big-endian. The host is trusted, but a row may be damaged: nothing here panics.

use akd::tree_node::{TreeNode, TreeNodeType, TreeNodeWithPreviousValue};
use akd_core::{AzksValue, NodeLabel};

#[derive(Debug, Clone, Copy)]
pub struct Damaged;
pub type Result<T> = std::result::Result<T, Damaged>;

#[derive(Default)]
pub struct Writer(pub Vec<u8>);

impl Writer {
    pub fn raw(&mut self, bytes: &[u8]) -> &mut Self {
        self.0.extend_from_slice(bytes);
        self
    }
    pub fn u8(&mut self, value: u8) -> &mut Self {
        self.raw(&[value])
    }
    pub fn u32(&mut self, value: usize) -> &mut Self {
        self.raw(&(value as u32).to_be_bytes())
    }
    pub fn u64(&mut self, value: u64) -> &mut Self {
        self.raw(&value.to_be_bytes())
    }
    pub fn bytes(&mut self, bytes: &[u8]) -> &mut Self {
        self.u32(bytes.len()).raw(bytes)
    }
    pub fn done(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.0)
    }
}

pub struct Reader<'a>(pub &'a [u8]);

impl<'a> Reader<'a> {
    pub fn take(&mut self, len: usize) -> Result<&'a [u8]> {
        let (head, tail) = self.0.split_at_checked(len).ok_or(Damaged)?;
        self.0 = tail;
        Ok(head)
    }
    pub fn array<const N: usize>(&mut self) -> Result<[u8; N]> {
        self.take(N)?.try_into().map_err(|_| Damaged)
    }
    pub fn u8(&mut self) -> Result<u8> {
        Ok(self.array::<1>()?[0])
    }
    pub fn u32(&mut self) -> Result<usize> {
        Ok(u32::from_be_bytes(self.array()?) as usize)
    }
    pub fn u64(&mut self) -> Result<u64> {
        Ok(u64::from_be_bytes(self.array()?))
    }
    pub fn bytes(&mut self) -> Result<&'a [u8]> {
        let len = self.u32()?;
        self.take(len)
    }
    pub fn list<T>(&mut self, mut one: impl FnMut(&mut Self) -> Result<T>) -> Result<Vec<T>> {
        (0..self.u32()?).map(|_| one(self)).collect()
    }
    pub fn end(&self) -> Result<()> {
        if self.0.is_empty() {
            Ok(())
        } else {
            Err(Damaged)
        }
    }
}

/// Set when bits stand behind the length of a label, as in the library's mark of an empty child.
const WHOLE: u16 = 0x8000;

/// The length in bits and as many bytes as it needs: short for the many nodes near the root.
pub fn label_bytes(label: &NodeLabel) -> Vec<u8> {
    let used = (label.label_len as usize).div_ceil(8).min(32);
    let (kept, mark) = if label.label_val[used..].iter().all(|byte| *byte == 0) {
        (used, 0)
    } else {
        (32, WHOLE)
    };
    let mut out = (label.label_len as u16 | mark).to_be_bytes().to_vec();
    out.extend_from_slice(&label.label_val[..kept]);
    out
}

pub fn read_label(r: &mut Reader) -> Result<NodeLabel> {
    let first = u16::from_be_bytes(r.array()?);
    let len = u32::from(first & !WHOLE);
    if len > 256 {
        return Err(Damaged);
    }
    let kept = if first & WHOLE == 0 {
        (len as usize).div_ceil(8)
    } else {
        32
    };
    let mut value = [0; 32];
    value[..kept].copy_from_slice(r.take(kept)?);
    Ok(NodeLabel::new(value, len))
}

const NODE: u8 = 1;

fn write_node(w: &mut Writer, node: &TreeNode) {
    w.u64(node.last_epoch)
        .u64(node.min_descendant_epoch)
        .raw(&label_bytes(&node.parent));
    w.u8(match node.node_type {
        TreeNodeType::Leaf => 1,
        TreeNodeType::Root => 2,
        TreeNodeType::Interior => 3,
    });
    for child in [&node.left_child, &node.right_child] {
        match child {
            None => w.u8(0),
            Some(label) => w.u8(1).raw(&label_bytes(label)),
        };
    }
    w.raw(&node.hash.0);
}

fn read_node(r: &mut Reader, label: NodeLabel) -> Result<TreeNode> {
    let last_epoch = r.u64()?;
    let min_descendant_epoch = r.u64()?;
    let parent = read_label(r)?;
    let node_type = match r.u8()? {
        1 => TreeNodeType::Leaf,
        2 => TreeNodeType::Root,
        3 => TreeNodeType::Interior,
        _ => return Err(Damaged),
    };
    let mut child = || match r.u8()? {
        0 => Ok(None),
        1 => read_label(r).map(Some),
        _ => Err(Damaged),
    };
    let (left_child, right_child) = (child()?, child()?);
    let hash = AzksValue(r.array()?);
    Ok(TreeNode {
        label,
        last_epoch,
        min_descendant_epoch,
        parent,
        node_type,
        left_child,
        right_child,
        hash,
    })
}

/// The row of a node, without its label: that is the key.
pub fn node_row(node: &TreeNodeWithPreviousValue) -> Vec<u8> {
    let mut w = Writer::default();
    w.u8(NODE);
    write_node(&mut w, &node.latest_node);
    match &node.previous_node {
        None => w.u8(0),
        Some(previous) => {
            write_node(w.u8(1), previous);
            &mut w
        }
    }
    .done()
}

pub fn read_node_row(key: &[u8], row: &[u8]) -> Result<TreeNodeWithPreviousValue> {
    let mut key = Reader(key);
    let label = read_label(&mut key)?;
    key.end()?;
    let mut r = Reader(row);
    if r.u8()? != NODE {
        return Err(Damaged);
    }
    let latest_node = read_node(&mut r, label)?;
    let previous_node = match r.u8()? {
        0 => None,
        1 => Some(read_node(&mut r, label)?),
        _ => return Err(Damaged),
    };
    r.end()?;
    Ok(TreeNodeWithPreviousValue {
        label,
        latest_node,
        previous_node,
    })
}
