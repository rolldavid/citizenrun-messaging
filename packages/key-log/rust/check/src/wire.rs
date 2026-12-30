//! The bytes of a name and of a value in the log, and those a state is signed over.

use crate::{Error, Result, State};

const LOG_VALUE: u16 = 16;
const LOG_STATE: u16 = 20;
const VERSION: u16 = 1;
/// Of the log itself. It stays when chats get another suite, or every name would become another one.
const SUITE: u16 = 0x0020;
const ACCOUNT: u8 = 1;
const HANDLE: u8 = 2;

pub const HANDLE_MAX: usize = 64;
/// The label under which a state is signed (`SignWithLabel` of RFC 9420, 5.1.2, with ML-DSA-44).
pub const STATE_LABEL: &str = "ProtectedChat v1 log state";

fn header(format: u16) -> Vec<u8> {
    [format, VERSION, SUITE]
        .iter()
        .flat_map(|number| number.to_be_bytes())
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Name {
    Account([u8; 16]),
    /// As it is written in the log: lower case letters, digits, `_`, `.` and `-`.
    Handle(String),
}

impl Name {
    /// A handle as a person typed it.
    pub fn handle(text: &str) -> Self {
        Self::Handle(text.to_ascii_lowercase())
    }

    pub fn bytes(&self) -> Result<Vec<u8>> {
        let mut out = header(LOG_VALUE);
        match self {
            Self::Account(id) => {
                out.push(ACCOUNT);
                out.extend_from_slice(id);
            }
            Self::Handle(handle) => {
                let fits = |b: u8| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-');
                if handle.is_empty() || handle.len() > HANDLE_MAX || !handle.bytes().all(fits) {
                    return Err(Error::Malformed);
                }
                out.push(HANDLE);
                out.extend_from_slice(handle.as_bytes());
            }
        }
        Ok(out)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Value {
    Account {
        identity: [u8; 48],
        number: u32,
        list_hash: [u8; 48],
    },
    Handle {
        account: [u8; 16],
    },
}

impl Value {
    pub fn bytes(&self) -> Vec<u8> {
        let mut out = header(LOG_VALUE);
        match self {
            Self::Account {
                identity,
                number,
                list_hash,
            } => {
                out.extend_from_slice(identity);
                out.extend_from_slice(&number.to_be_bytes());
                out.extend_from_slice(list_hash);
            }
            Self::Handle { account } => out.extend_from_slice(account),
        }
        out
    }

    pub fn read(name: &Name, bytes: &[u8]) -> Result<Self> {
        let (head, rest) = bytes.split_at_checked(6).ok_or(Error::Malformed)?;
        let number = |at: usize| u16::from_be_bytes([head[at], head[at + 1]]);
        if number(0) != LOG_VALUE || number(2) == 0 {
            return Err(Error::Malformed);
        }
        if number(2) != VERSION {
            return Err(Error::TooNew);
        }
        if number(4) != SUITE {
            return Err(Error::WrongSuite);
        }
        match name {
            Name::Account(_) => {
                let rest: &[u8; 100] = rest.try_into().map_err(|_| Error::Malformed)?;
                let mut identity = [0; 48];
                let mut number = [0; 4];
                let mut list_hash = [0; 48];
                identity.copy_from_slice(&rest[..48]);
                number.copy_from_slice(&rest[48..52]);
                list_hash.copy_from_slice(&rest[52..]);
                Ok(Self::Account {
                    identity,
                    number: u32::from_be_bytes(number),
                    list_hash,
                })
            }
            Name::Handle(_) => Ok(Self::Handle {
                account: rest.try_into().map_err(|_| Error::Malformed)?,
            }),
        }
    }

    /// All zeros: the account is gone, or nobody holds the handle.
    pub fn is_released(&self) -> bool {
        match self {
            Self::Account {
                identity,
                number,
                list_hash,
            } => *number == 0 && *identity == [0; 48] && *list_hash == [0; 48],
            Self::Handle { account } => *account == [0; 16],
        }
    }
}

/// What the server signs: this log, this epoch, this root, and that it was the newest at this time.
pub fn state_content(vrf: &[u8; 32], state: &State, time: u64) -> Vec<u8> {
    let mut out = header(LOG_STATE);
    out.extend_from_slice(vrf);
    out.extend_from_slice(&state.epoch.to_be_bytes());
    out.extend_from_slice(&state.root);
    out.extend_from_slice(&time.to_be_bytes());
    out
}
