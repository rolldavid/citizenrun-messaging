//! Protected chats: device lists, encrypted chats, linking, files and recovery of one device.
//!
//! There is no cryptography in this crate. Chats are MLS (RFC 9420) in the library OpenMLS; what
//! stands beside them uses published constructions through the library's own provider. `PROTECTED.md`
//! of the messaging package names each and describes every format. Nobody outside has examined this.
#![forbid(unsafe_code)]

/// The tests inside share the world of those outside.
#[cfg(test)]
extern crate self as protected_core;

pub mod binding;
mod books;
pub mod call;
pub mod chats;
pub mod copy;
pub mod core;
pub mod crypto;
pub mod error;
pub mod files;
mod in_log;
pub mod json;
pub mod limits;
pub mod link;
pub mod lists;
pub mod log;
pub mod names;
pub mod numbers;
mod pack;
pub mod proof;
pub mod recovery;
pub mod state;
pub mod text;
pub mod tree;
pub mod wire;
