//! Protected chats: device lists, encrypted chats, linking, files and recovery of one device.
//!
//! There is no cryptography in this crate. Chats are MLS (RFC 9420) in the library OpenMLS; what
//! stands beside them uses published constructions through the library's own provider. `PROTECTED.md`
//! of the messaging package names each and describes every format. Nobody outside has examined this.
#![forbid(unsafe_code)]

pub mod crypto;
pub mod error;
pub mod limits;
pub mod lists;
pub mod names;
pub mod proof;
pub mod wire;
