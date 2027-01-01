//! Cutting what a device needs to join: the welcome into the part for all and that of each device, and
//! the tree into pieces of which a change alters few. Only bytes are cut and put together again. That
//! they belong together is checked by the MLS library: the tree by its hash in the signed group info.

use crate::error::{Error, Result};
use crate::limits::max;
use crate::wire::{Reader, Writer, SUITE_NUMBER};

const MLS10: u16 = 1;
const WELCOME: u16 = 3;
/// 32 devices and the 31 nodes between them; the node after them belongs to the higher ones.
const LOW: usize = 64;
const HIGH: usize = 128;
const LEAVES: u8 = 0;
const HIGHER: u8 = 1;

pub struct CutWelcome {
    pub common: Vec<u8>,
    /// The reference of a package, and the bytes for the device that made it.
    pub each: Vec<(Vec<u8>, Vec<u8>)>,
}

pub fn cut_welcome(message: &[u8]) -> Result<CutWelcome> {
    let mut r = Reader::plain(message);
    let head = (r.u16()?, r.u16()?, r.u16()?);
    if head != (MLS10, WELCOME, SUITE_NUMBER) {
        return Err(Error::Malformed);
    }
    let mut secrets = Reader::plain(r.vec()?);
    let common = r.vec()?.to_vec();
    r.end()?;
    let mut each = Vec::new();
    while !secrets.is_empty() {
        let (package, output, sealed) = (secrets.vec()?, secrets.vec()?, secrets.vec()?);
        let bytes = Writer::default()
            .vec(package)
            .vec(output)
            .vec(sealed)
            .done();
        each.push((package.to_vec(), bytes));
    }
    Ok(CutWelcome { common, each })
}

pub fn whole_welcome(common: &[u8], secrets: &[u8]) -> Result<Vec<u8>> {
    if common.len() > max::WELCOME || secrets.len() > max::WELCOME_SECRETS {
        return Err(Error::Malformed);
    }
    Ok(Writer::default()
        .u16(MLS10)
        .u16(WELCOME)
        .u16(SUITE_NUMBER)
        .vec(secrets)
        .vec(common)
        .done())
}

/// Passes over one `optional<Node>` of RFC 9420, 12.4.3.3, and gives its bytes.
fn node<'a>(r: &mut Reader<'a>) -> Result<&'a [u8]> {
    let all = r.rest();
    match r.u8()? {
        0 => {}
        1 => match r.u8()? {
            // A leaf: keys, credential, capabilities, where it comes from, extensions, signature.
            1 => {
                r.vec()?;
                r.vec()?;
                if r.u16()? != 1 {
                    return Err(Error::Malformed);
                }
                r.vec()?;
                for _ in 0..5 {
                    r.vec()?;
                }
                match r.u8()? {
                    1 => {
                        r.take(16)?;
                    }
                    2 => {}
                    3 => {
                        r.vec()?;
                    }
                    _ => return Err(Error::Malformed),
                }
                r.vec()?;
                r.vec()?;
            }
            // A parent: key, hash, unmerged leaves.
            2 => {
                r.vec()?;
                r.vec()?;
                r.vec()?;
            }
            _ => return Err(Error::Malformed),
        },
        _ => return Err(Error::Malformed),
    }
    Ok(&all[..all.len() - r.rest().len()])
}

pub fn cut_tree(tree: &[u8]) -> Result<Vec<Vec<u8>>> {
    let mut outer = Reader::plain(tree);
    let mut r = Reader::plain(outer.vec()?);
    outer.end()?;
    let (mut low, mut high): (Vec<Vec<u8>>, Vec<Vec<u8>>) = (Vec::new(), Vec::new());
    let mut at = 0;
    while !r.is_empty() {
        let bytes = node(&mut r)?;
        let (pieces, kind, starts) = if at % LOW == LOW - 1 {
            (&mut high, HIGHER, (at / LOW).is_multiple_of(HIGH))
        } else {
            (&mut low, LEAVES, at % LOW == 0)
        };
        if starts {
            pieces.push(vec![kind]);
        }
        pieces
            .last_mut()
            .ok_or(Error::Internal)?
            .extend_from_slice(bytes);
        at += 1;
    }
    low.append(&mut high);
    Ok(low)
}

/// The public keys of the branches of a tree.
pub fn branch_keys(tree: &[u8]) -> Result<Vec<&[u8]>> {
    let mut outer = Reader::plain(tree);
    let mut r = Reader::plain(outer.vec()?);
    outer.end()?;
    let mut keys = Vec::new();
    while !r.is_empty() {
        // There is a node, it is a branch, and its key stands first.
        if let [1, 2, branch @ ..] = node(&mut r)? {
            keys.push(Reader::plain(branch).vec()?);
        }
    }
    Ok(keys)
}

pub fn whole_tree(pieces: &[impl AsRef<[u8]>]) -> Result<Vec<u8>> {
    let size: usize = pieces.iter().map(|p| p.as_ref().len()).sum();
    if size > max::TREE || pieces.iter().any(|p| p.as_ref().len() > max::TREE_PIECE) {
        return Err(Error::Malformed);
    }
    let split = pieces
        .iter()
        .take_while(|p| p.as_ref().first() == Some(&LEAVES))
        .count();
    let (low, high) = pieces.split_at(split);
    let mut higher = Vec::new();
    for piece in high {
        let mut r = Reader::plain(piece.as_ref());
        if r.u8()? != HIGHER {
            return Err(Error::Malformed);
        }
        while !r.is_empty() {
            higher.push(node(&mut r)?);
        }
    }
    if low.is_empty() || higher.len() + 1 != low.len() {
        return Err(Error::Malformed);
    }
    let mut out = Vec::with_capacity(size);
    for (at, piece) in low.iter().enumerate() {
        out.extend_from_slice(&piece.as_ref()[1..]);
        if let Some(node) = higher.get(at) {
            out.extend_from_slice(node);
        }
    }
    Ok(Writer::default().vec(&out).done())
}
