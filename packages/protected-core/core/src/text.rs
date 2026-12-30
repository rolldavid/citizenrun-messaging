//! What stands inside each encrypted text beside the words, and the words themselves.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::error::{Error, Result};
use crate::json::{Hex, Uid};
use crate::limits::{max, DEVICE_NAME, FILES_PER_TEXT, GROUP_PEOPLE};
use crate::wire::{Format, Hash, Id, Reader, Writer};

/// The key of one encrypted file. It stands only inside a text and in the sealed handle of a device.
#[derive(Clone, PartialEq, Eq, Zeroize, ZeroizeOnDrop)]
pub struct FileKey {
    pub key: [u8; 32],
    pub nonce: [u8; 7],
    pub size: u64,
    pub hash: Hash,
}

impl FileKey {
    pub fn write(&self, w: Writer) -> Writer {
        w.raw(&self.key)
            .raw(&self.nonce)
            .u64(self.size)
            .raw(&self.hash)
    }
    pub fn read(r: &mut Reader<'_>) -> Result<Self> {
        Ok(Self {
            key: r.array()?,
            nonce: r.array()?,
            size: r.u64()?,
            hash: r.array()?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogState {
    pub epoch: u64,
    pub root: Hex<32>,
}

pub struct Text {
    pub time: u64,
    pub reply_to: Option<Id>,
    /// Grows with each text of this device, whether the server took it or not.
    pub running: u32,
    /// How many of its texts came before this one, without those the server refused. The difference of
    /// two such counts is what is missing between two texts.
    pub before: u32,
    pub own_list: (u32, Hash),
    pub place: u64,
    pub log: Option<LogState>,
    pub files: Vec<FileKey>,
    pub body: Vec<u8>,
}

/// The part that stands beside the encryption as well, so that the server cannot call a text by
/// another name.
pub fn open_part(chat: &Id, period: u32, message: Option<&Id>) -> Vec<u8> {
    let message = message.map(|m| m.as_slice());
    Writer::new(Format::Text)
        .raw(chat)
        .u32(period)
        .opt(message)
        .done()
}

impl Text {
    pub fn bytes(&self) -> Vec<u8> {
        let files = self
            .files
            .iter()
            .fold(Writer::default(), |w, file| file.write(w));
        let log = self
            .log
            .map(|log| Writer::default().u64(log.epoch).raw(&log.root.0).done());
        Writer::new(Format::Text)
            .u64(self.time)
            .opt(self.reply_to.as_ref().map(|r| r.as_slice()))
            .u32(self.running)
            .u32(self.before)
            .u32(self.own_list.0)
            .raw(&self.own_list.1)
            .u64(self.place)
            .opt(log.as_deref())
            .vec(&files.done())
            .vec(&self.body)
            .done()
    }

    /// What makes two texts the same: words, reply and files, and nothing that differs each time a text
    /// is sealed. Its hash stays on the device.
    pub fn content(&self) -> Vec<u8> {
        let files = self
            .files
            .iter()
            .fold(Writer::default(), |w, file| w.raw(&file.hash));
        Writer::default()
            .opt(self.reply_to.as_ref().map(|r| r.as_slice()))
            .vec(&files.done())
            .vec(&self.body)
            .done()
    }

    pub fn read(bytes: &[u8]) -> Result<Self> {
        let mut r = Reader::new(Format::Text, bytes, max::TEXT)?;
        let text = Self {
            time: r.u64()?,
            reply_to: r.opt(Reader::array)?,
            running: r.u32()?,
            before: r.u32()?,
            own_list: (r.u32()?, r.array()?),
            place: r.u64()?,
            log: r.opt(|r| {
                Ok(LogState {
                    epoch: r.u64()?,
                    root: Hex(r.array()?),
                })
            })?,
            files: r.list(FILES_PER_TEXT, FileKey::read)?,
            body: r.vec()?.to_vec(),
        };
        r.end()?;
        if text.before >= text.running {
            return Err(Error::Malformed);
        }
        Ok(text)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct FileNote {
    kind: FileKind,
    file: usize,
    thumb: Option<usize>,
    name: Option<String>,
    content_type: String,
    bytes: u64,
    width: Option<u32>,
    height: Option<u32>,
    duration_ms: Option<u64>,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum FileKind {
    Photo,
    Video,
    File,
}
#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SharedKind {
    Office,
    Person,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct ReadPlace {
    chat: Uid,
    place: u64,
}

/// The kinds of `ProtectedContent`. What is read here is only checked: the caller gets the JSON.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "snake_case", rename_all_fields = "camelCase")]
#[allow(dead_code)]
enum Content {
    Text {
        body: Option<String>,
        files: Vec<FileNote>,
    },
    Shared {
        body: Option<String>,
        kind: SharedKind,
        id: Uid,
    },
    Remove {
        message: Uid,
    },
    GroupName {
        name: String,
    },
    Leave,
    Help {
        body: String,
    },
    OwnContact {
        contact: Value,
    },
    OwnChat {
        chat: Value,
    },
    OwnSummary {
        contacts: u32,
        chats: u32,
    },
    OwnBlocked {
        people: Vec<Uid>,
    },
    OwnDevice {
        device: Uid,
        name: String,
    },
    OwnRead {
        chats: Vec<ReadPlace>,
    },
    OwnDraft {
        chat: Uid,
        body: Option<String>,
        time: u64,
    },
    OwnHistory {
        request: Uid,
        part: u32,
        parts: u32,
    },
    OwnHistoryWanted {
        request: Uid,
        device: Uid,
        after: Option<u32>,
    },
    OwnPackages {
        device: Uid,
        count: usize,
    },
    OwnArchive {
        key: String,
        credential: String,
    },
}

const KINDS: [&str; 17] = [
    "text",
    "shared",
    "remove",
    "group_name",
    "leave",
    "help",
    "own_contact",
    "own_chat",
    "own_summary",
    "own_device",
    "own_blocked",
    "own_packages",
    "own_read",
    "own_draft",
    "own_history",
    "own_history_wanted",
    "own_archive",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Meaning {
    Plain,
    Leave,
    Summary,
    Archive,
    /// What a device may write before the others have told it everything.
    Newcomer,
}

/// The words, checked for their shape and for the kind of chat they stand in.
pub fn read_content(body: &[u8], files: usize, own: bool, group: bool) -> Result<Meaning> {
    if body.len() > max::BODY {
        return Err(Error::Malformed);
    }
    let value: Value = serde_json::from_slice(body).map_err(|_| Error::Malformed)?;
    let kind = value
        .get("t")
        .and_then(Value::as_str)
        .ok_or(Error::Malformed)?;
    if !KINDS.contains(&kind) {
        return Err(Error::TooNew);
    }
    if kind.starts_with("own_") != own || (matches!(kind, "leave" | "group_name") && !group) {
        return Err(Error::Malformed);
    }
    let content = Content::deserialize(&value).map_err(|_| Error::Malformed)?;
    let meaning = match &content {
        Content::Text { body, files: notes } => {
            let inside = notes
                .iter()
                .all(|n| n.file < files && n.thumb.is_none_or(|t| t < files));
            if !inside || (body.is_none() && notes.is_empty()) {
                return Err(Error::Malformed);
            }
            Meaning::Plain
        }
        Content::OwnHistory { .. } if files != 1 => return Err(Error::Malformed),
        Content::Leave => Meaning::Leave,
        Content::OwnSummary { .. } => Meaning::Summary,
        Content::OwnArchive { .. } => Meaning::Archive,
        Content::OwnPackages { count, .. } if *count != files => return Err(Error::Malformed),
        Content::OwnPackages { .. } | Content::OwnHistoryWanted { .. } => Meaning::Newcomer,
        Content::OwnDevice { name, .. } if name.chars().count() > DEVICE_NAME => {
            return Err(Error::Malformed)
        }
        Content::OwnBlocked { people } if people.len() > 10 * GROUP_PEOPLE => {
            return Err(Error::Malformed)
        }
        _ => Meaning::Plain,
    };
    Ok(meaning)
}
