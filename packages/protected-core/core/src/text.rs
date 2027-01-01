//! What stands inside each encrypted text beside the words, and the words themselves.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::crypto::Crypto;
use crate::error::{Error, Result};
use crate::json::{Hex, Uid};
use crate::limits::{
    max, COUNT_MAX, DEVICE_NAME, FILES_PER_TEXT, GROUP_PEOPLE, KEYS_PER_TEXT, SLUG, TEXT_SIGNS,
    TITLE_SIGNS, TURN_MAX,
};
use crate::wire::{within, Format, Hash, Id, Reader, Writer};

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
            size: r.count()?,
            hash: r.array()?,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogState {
    pub epoch: u64,
    pub root: Hex<32>,
}

/// A state of the log as a text names it. Together both parts take the 32 bytes that stood there for a root when
/// no application had a log yet: one of then reads such a text and passes over it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogWord {
    pub epoch: u64,
    /// Which log it is of: the start of the SHA-384 of its own key. A log that is begun anew is another one.
    pub log: [u8; 4],
    pub root: RootStart,
}
/// The first 28 bytes of a root. Two that differ and begin alike take about 2^112 tries.
pub type RootStart = Hex<28>;
impl LogState {
    pub fn start(&self) -> RootStart {
        let mut start = [0; 28];
        start.copy_from_slice(&self.root.0[..28]);
        Hex(start)
    }
}

/// The place, the id and the mark of a text. A text before version 3 has no mark and names none.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextAt {
    pub place: u64,
    pub message: Uid,
    #[serde(default)]
    pub mark: Option<Hex<48>>,
}

/// A text named by its id and its mark, without a place.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Marked {
    pub message: Uid,
    pub mark: Option<Hex<48>>,
}

/// What the author had read when the text was sealed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// Version 1 of the format: the last place of any kind, which says nothing about the texts.
    Place(u64),
    /// Since version 2: the last text in the order of its device, its own ones included.
    Text(Option<TextAt>),
}
const NEWEST: u16 = 3;
/// Stands in front of what a mark is made of, and in front of nothing else.
const MARK: &[u8] = b"ProtectedChat v1 mark of a text";

pub struct Text {
    pub time: u64,
    pub reply_to: Option<Id>,
    /// Grows with each text of this device, whether the server took it or not.
    pub running: u32,
    /// How many of its texts came before this one, without those the server refused. The difference of
    /// two such counts is what is missing between two texts.
    pub before: u32,
    pub own_list: (u32, Hash),
    pub seen: Seen,
    pub log: Option<LogWord>,
    pub files: Vec<FileKey>,
    pub body: Vec<u8>,
    /// Random bytes of this message, the same when it is sealed again. None before version 3.
    pub mark_key: Option<[u8; 32]>,
    /// The mark of the text in `reply_to`.
    pub reply_mark: Option<Hash>,
    /// In a chat of two: the newest text of the other person that the author had read, and how many of
    /// theirs were missing before it since the author first heard them. Nothing before version 3.
    pub read_of_other: Option<Marked>,
    pub missed_of_other: u32,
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
        let log = self.log.map(|word| {
            Writer::default()
                .u64(word.epoch)
                .raw(&word.log)
                .raw(&word.root.0)
                .done()
        });
        let version = match (self.seen, self.mark_key) {
            (Seen::Place(_), _) => 1,
            (Seen::Text(_), None) => 2,
            (Seen::Text(_), Some(_)) => NEWEST,
        };
        let text_at = |at: TextAt| {
            let named = Writer::default().u64(at.place).raw(&at.message.0);
            let mark = at.mark.as_ref().map(|mark| mark.0.as_slice());
            match version {
                NEWEST => named.opt(mark).done(),
                _ => named.done(),
            }
        };
        let seen = match self.seen {
            Seen::Place(place) => Writer::default().u64(place),
            Seen::Text(text) => Writer::default().opt(text.map(text_at).as_deref()),
        };
        let text = Writer::of_version(Format::Text, version)
            .u64(self.time)
            .opt(self.reply_to.as_ref().map(|r| r.as_slice()))
            .u32(self.running)
            .u32(self.before)
            .u32(self.own_list.0)
            .raw(&self.own_list.1)
            .raw(&seen.done())
            .opt(log.as_deref())
            .vec(&files.done())
            .vec(&self.body);
        match self.mark_key.filter(|_| version == NEWEST) {
            Some(key) => {
                let of_other = self.read_of_other.map(|read| {
                    let mark = read.mark.as_ref().map(|mark| mark.0.as_slice());
                    Writer::default().raw(&read.message.0).opt(mark).done()
                });
                text.raw(&key)
                    .opt(self.reply_mark.as_ref().map(|mark| mark.as_slice()))
                    .opt(of_other.as_deref())
                    .u32(self.missed_of_other)
                    .done()
            }
            None => text.done(),
        }
    }

    /// What names this text beside its id wherever another one refers to it: its author, its id and all it
    /// says. With the random bytes as the key nobody who has only the mark can guess the words.
    pub fn mark(&self, crypto: &Crypto, author: &Id, message: &Id) -> Result<Option<Hash>> {
        let Some(key) = &self.mark_key else {
            return Ok(None);
        };
        let files = self
            .files
            .iter()
            .fold(Writer::default(), |w, file| w.raw(&file.hash));
        let named = Writer::default()
            .vec(MARK)
            .vec(author)
            .vec(message)
            .vec(self.reply_to.as_ref().map_or(&[], |id| id.as_slice()))
            .vec(self.reply_mark.as_ref().map_or(&[], |mark| mark.as_slice()))
            .vec(&files.done())
            .vec(&self.body)
            .done();
        crypto.mac(key, &named).map(Some)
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
        let (mut r, version) = Reader::up_to(Format::Text, NEWEST, bytes, max::TEXT)?;
        let mut text = Self {
            time: r.count()?,
            reply_to: r.opt(Reader::id)?,
            running: r.u32()?,
            before: r.u32()?,
            own_list: (r.u32()?, r.array()?),
            seen: if version == 1 {
                Seen::Place(r.count()?)
            } else {
                Seen::Text(r.opt(|r| {
                    Ok(TextAt {
                        place: r.count()?,
                        message: Uid(r.id()?),
                        mark: match version {
                            NEWEST => r.opt(Reader::array)?.map(Hex),
                            _ => None,
                        },
                    })
                })?)
            },
            log: r.opt(|r| {
                Ok(LogWord {
                    epoch: within(r.u64()?, TURN_MAX)?,
                    log: r.array()?,
                    root: Hex(r.array()?),
                })
            })?,
            files: r.list(KEYS_PER_TEXT, FileKey::read)?,
            body: r.vec()?.to_vec(),
            mark_key: None,
            reply_mark: None,
            read_of_other: None,
            missed_of_other: 0,
        };
        if version == NEWEST {
            text.mark_key = Some(r.array()?);
            text.reply_mark = r.opt(Reader::array)?;
            text.read_of_other = r.opt(|r| {
                Ok(Marked {
                    message: Uid(r.id()?),
                    mark: r.opt(Reader::array)?.map(Hex),
                })
            })?;
            text.missed_of_other = r.u32()?;
        }
        r.end()?;
        let is_of_nothing = text.reply_mark.is_some() && text.reply_to.is_none();
        if text.before >= text.running || is_of_nothing {
            return Err(Error::Malformed);
        }
        Ok(text)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct FileNote {
    kind: String,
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
        kind: String,
        id: Uid,
        title: Option<String>,
        slug: Option<String>,
    },
    Remove {
        message: Uid,
        /// The mark of that text. A text before version 3 had none to name.
        mark: Option<Hex<48>>,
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
    /// A conversation deleted by the person, up to a place. Whoever hears it judges the place itself.
    OwnCleared {
        chat: Uid,
        place: u64,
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
    "own_cleared",
    "own_draft",
    "own_history",
    "own_history_wanted",
];

/// A word that is not here comes from a later version, as a content that is not in `KINDS` does. It is
/// `too_new`: "update the app" is true of it, and "cannot be read" is not.
const FILE_KINDS: [&str; 3] = ["photo", "video", "file"];
const SHARED_KINDS: [&str; 3] = ["office", "person", "user"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Meaning {
    Plain,
    /// Takes a text back and names it by its id alone.
    RemoveUnmarked,
    Leave,
    Summary,
    /// What a device may write before the others have told it everything.
    Newcomer,
}

fn is_short(words: Option<&String>) -> bool {
    words.is_none_or(|words| words.chars().count() <= TEXT_SIGNS)
}

/// One line that is drawn as it is. Signs that change the direction could show other words than are there.
fn is_title(title: &str) -> bool {
    let turns = |c| matches!(c, '\u{61C}' | '\u{200E}' | '\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}');
    (1..=TITLE_SIGNS).contains(&title.chars().count())
        && !title.chars().any(|c| c.is_control() || turns(c))
}

/// One part of an address of the application, never a whole one. Names of members have `_` and `.`.
fn is_slug(slug: &str) -> bool {
    let is_sign = |b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.');
    (1..=SLUG).contains(&slug.len()) && slug.bytes().all(is_sign) && slug != "." && slug != ".."
}

/// The words, checked for their shape and for the kind of chat they stand in.
pub fn read_content(body: &[u8], files: usize, own: bool, group: bool) -> Result<Meaning> {
    look_at(body, files, own, group).map(|(meaning, _)| meaning)
}

/// The same for own words: they name the stored file of each handle, or nobody could fetch it. Of somebody
/// else's another number is no reason to keep back the words.
pub fn written_content(body: &[u8], files: usize, own: bool, group: bool) -> Result<Meaning> {
    let (meaning, stored) = look_at(body, files, own, group)?;
    if stored == files {
        Ok(meaning)
    } else {
        Err(Error::Malformed)
    }
}

/// What the words mean, and how many stored files they name.
fn look_at(body: &[u8], files: usize, own: bool, group: bool) -> Result<(Meaning, usize)> {
    if body.len() > max::BODY || files > KEYS_PER_TEXT {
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
    let stored = value.get("stored").map(Vec::<Uid>::deserialize);
    let stored = stored.transpose().map_err(|_| Error::Malformed)?;
    let stored = stored.map_or(0, |ids| ids.len());
    if stored > KEYS_PER_TEXT {
        return Err(Error::Malformed);
    }
    let meaning = match &content {
        Content::Text { body, files: notes } => {
            let inside = notes
                .iter()
                .all(|n| n.file < files && n.thumb.is_none_or(|t| t < files));
            let is_empty = body.is_none() && notes.is_empty();
            if !inside || is_empty || notes.len() > FILES_PER_TEXT || !is_short(body.as_ref()) {
                return Err(Error::Malformed);
            }
            if notes.iter().any(|n| !FILE_KINDS.contains(&n.kind.as_str())) {
                return Err(Error::TooNew);
            }
            Meaning::Plain
        }
        Content::Shared {
            body, title, slug, ..
        } if !is_short(body.as_ref())
            || !title.as_deref().is_none_or(is_title)
            || !slug.as_deref().is_none_or(is_slug) =>
        {
            return Err(Error::Malformed)
        }
        Content::Help { body } if !is_short(Some(body)) => return Err(Error::Malformed),
        Content::Shared { kind, .. } if !SHARED_KINDS.contains(&kind.as_str()) => {
            return Err(Error::TooNew)
        }
        Content::OwnHistory { .. } if files != 1 => return Err(Error::Malformed),
        Content::Remove { mark: None, .. } => Meaning::RemoveUnmarked,
        Content::Leave => Meaning::Leave,
        Content::OwnSummary { .. } => Meaning::Summary,
        Content::OwnCleared { place, .. } if *place > COUNT_MAX || files > 0 => {
            return Err(Error::Malformed)
        }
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
    Ok((meaning, stored))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::id_of;

    /// Byte for byte what a device wrote before texts named the last one their author had read.
    #[test]
    fn a_text_of_the_version_before_is_still_read_and_says_nothing_of_what_was_read() {
        let head = |version: u8| vec![0, 6, 0, version, 0, 0x20];
        let start = [
            &[0, 0, 0, 0, 0, 0, 0, 9, 0][..], // time, no reply
            &[0, 0, 0, 2, 0, 0, 0, 1],        // running number, texts before
            &[0, 0, 0, 3],
            &[7; 48],
        ]
        .concat();
        let end = [&[0, 0][..], &[5], b"words"].concat(); // no log state, no files, the words
        let old = [
            head(1),
            start.clone(),
            vec![0, 0, 0, 0, 0, 0, 0, 8],
            end.clone(),
        ]
        .concat();
        let read = Text::read(&old).unwrap();
        assert_eq!(read.seen, Seen::Place(8));
        assert_eq!((read.time, &*read.body), (9, &b"words"[..]));
        assert_eq!(read.bytes(), old);

        let at = [&[1, 0, 0, 0, 0, 0, 0, 0, 8][..], &id_of([4; 16])].concat();
        let new = [head(2), start.clone(), at, end.clone()].concat();
        let read = Text::read(&new).unwrap();
        let last = TextAt {
            place: 8,
            message: Uid(id_of([4; 16])),
            mark: None,
        };
        assert_eq!(read.seen, Seen::Text(Some(last)));
        assert_eq!(read.bytes(), new);
        let none = [head(2), start.clone(), vec![0], end.clone()].concat();
        assert_eq!(Text::read(&none).unwrap().seen, Seen::Text(None));

        // The parts of one version under the number of the other, and a version that is still to come.
        let mut mixed = old.clone();
        mixed[3] = 2;
        assert!(Text::read(&mixed).is_err());
        let mut mixed = new.clone();
        mixed[3] = 1;
        assert!(Text::read(&mixed).is_err());
        assert_eq!(
            Text::read(&[head(4), start, end].concat()).err(),
            Some(Error::TooNew)
        );
    }

    /// The mark is HMAC with SHA-384, worked out by another program from the steps in the document.
    #[test]
    fn a_text_names_itself_and_the_one_it_answers_by_a_mark() {
        let crypto = Crypto::default();
        let mut text = Text {
            time: 9,
            reply_to: Some(id_of([3; 16])),
            running: 2,
            before: 1,
            own_list: (3, [7; 48]),
            seen: Seen::Text(None),
            log: None,
            files: Vec::new(),
            body: b"words".to_vec(),
            mark_key: Some([9; 32]),
            reply_mark: Some([5; 48]),
            read_of_other: Some(Marked {
                message: Uid(id_of([6; 16])),
                mark: Some(Hex([4; 48])),
            }),
            missed_of_other: 258,
        };
        let (author, message) = (id_of([1; 16]), id_of([2; 16]));
        let mark = |text: &Text| text.mark(&crypto, &author, &message).unwrap();
        let expected = "8d532ac0ec733bd5179dac19c66c2335699a6c2cefb13bab8241d6459b620f1db557c2ef7e19b43abb7780efbebc2edb";
        let given = mark(&text).map(|mark| serde_json::to_value(Hex(mark)).unwrap());
        assert_eq!(given, Some(expected.into()));
        let bytes = text.bytes();
        assert_eq!(bytes[..4], [0, 6, 0, 3]);
        assert_eq!(
            bytes[bytes.len() - 151..],
            [
                &[9; 32][..],
                &[1],
                &[5; 48],
                &[1],
                &id_of([6; 16]),
                &[1],
                &[4; 48],
                &[0, 0, 1, 2]
            ]
            .concat()
        );
        let read = Text::read(&bytes).unwrap();
        assert_eq!(
            (read.read_of_other, read.missed_of_other),
            (text.read_of_other, 258)
        );
        assert_eq!(mark(&read), mark(&text));

        // Each part of it counts, and nothing that differs when it is sealed again.
        let first = mark(&text);
        text.running = 7;
        text.time = 10;
        text.read_of_other = None;
        text.missed_of_other = 0;
        assert_eq!(mark(&text), first);
        for change in [
            |t: &mut Text| t.body = b"other".to_vec(),
            |t: &mut Text| t.reply_to = None,
            |t: &mut Text| t.reply_mark = None,
            |t: &mut Text| t.mark_key = Some([8; 32]),
        ] {
            let mut other = Text::read(&bytes).unwrap();
            change(&mut other);
            assert_ne!(mark(&other), first);
        }
        assert_ne!(text.mark(&crypto, &message, &message).unwrap(), first);
        assert_ne!(text.mark(&crypto, &author, &author).unwrap(), first);
        // A mark of no text at all, and a text of the version before, which has none.
        text.reply_to = None;
        assert_eq!(Text::read(&text.bytes()).err(), Some(Error::Malformed));
        text.mark_key = None;
        let old = Text::read(&text.bytes()).unwrap();
        assert_eq!((mark(&old), old.reply_mark), (None, None));
    }

    #[test]
    fn what_a_later_version_adds_is_too_new_and_what_is_broken_is_malformed() {
        let id = "01010101-0101-4101-8101-010101010101";
        let read = |word: &str| read_content(word.as_bytes(), 1, false, false);
        let shared =
            |kind: &str| format!(r#"{{"t":"shared","body":null,"kind":{kind},"id":"{id}"}}"#);
        let file = |kind: &str, file: &str| {
            format!(
                r#"{{"t":"text","body":"with","files":[{{"kind":{kind},"file":{file},"thumb":null,
                    "name":null,"contentType":"a/b","bytes":1,"width":null,"height":null,
                    "durationMs":null}}]}}"#
            )
        };
        for kind in ["office", "person", "user"] {
            assert_eq!(read(&shared(&format!("\"{kind}\""))), Ok(Meaning::Plain));
        }
        for kind in ["photo", "video", "file"] {
            let kind = format!("\"{kind}\"");
            assert_eq!(read(&file(&kind, "0")), Ok(Meaning::Plain));
        }
        // Another content, another thing to share, another kind of file.
        for later in [
            r#"{"t":"poll","question":"when"}"#.to_owned(),
            r#"{"t":"own_theme","color":3}"#.to_owned(),
            shared("\"campaign\""),
            file("\"sticker\"", "0"),
        ] {
            assert_eq!(read(&later), Err(Error::TooNew), "{later}");
        }
        // More beside what is known can be missed.
        let more = shared("\"user\"").replace("null", "null,\"style\":\"large\"");
        assert_eq!(read(&more), Ok(Meaning::Plain));
        for broken in [
            shared("7"),
            shared("null"),
            shared("\"campaign\"").replace(id, "somebody"),
            shared("\"campaign\"").replace("null", "7"),
            file("[]", "0"),
            file("\"sticker\"", "1"),
            file("\"photo\"", "\"0\""),
            r#"{"t":7}"#.to_owned(),
            r#"{"t":"shared"}"#.to_owned(),
            "{".to_owned(),
        ] {
            assert_eq!(read(&broken), Err(Error::Malformed), "{broken}");
        }
    }

    #[test]
    fn what_was_shared_carries_its_title_and_no_address() {
        let read = |more: &str| {
            let id = "01010101-0101-4101-8101-010101010101";
            let word = format!(r#"{{"t":"shared","body":null,"kind":"office","id":"{id}"{more}}}"#);
            read_content(word.as_bytes(), 0, false, false)
        };
        let title = |title: &str| read(&format!(r#","title":"{title}""#));
        let slug = |slug: &str| read(&format!(r#","title":"Mayor","slug":"{slug}""#));
        for good in ["", r#","title":null,"slug":null"#, r#","slug":"mayor""#] {
            assert_eq!(read(good), Ok(Meaning::Plain), "{good}");
        }
        for good in [
            "M",
            "Mayor of Springfield",
            "שלום",
            r#"a \"quoted\" name"#,
            &"🏛".repeat(200),
        ] {
            assert_eq!(title(good), Ok(Meaning::Plain), "{good}");
        }
        let long = "🏛".repeat(201);
        let turned = "\u{061C}\u{200E}\u{200F}\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}\u{2066}\u{2067}\u{2068}\u{2069}";
        let turned = turned.chars().map(|c| format!("May{c}or"));
        let bad = ["", &long, r"a\nb", r"a\u0000", r"a\u007f", r"a\u009b"].map(str::to_owned);
        for bad in bad.into_iter().chain(turned) {
            assert_eq!(title(&bad), Err(Error::Malformed), "{bad:?}");
        }
        for good in ["mayor-of-springfield", "9", "ann_b.c", &"a".repeat(200)] {
            assert_eq!(slug(good), Ok(Meaning::Plain), "{good}");
        }
        let long = "a".repeat(201);
        for bad in [
            "", ".", "..", "a/b", "A", "a b", "a%2fb", "a?b", "a#b", "é", "a:b", "a\\\\b", &long,
        ] {
            assert_eq!(slug(bad), Err(Error::Malformed), "{bad}");
        }
        assert_eq!(read(r#","title":7"#), Err(Error::Malformed));
    }

    #[test]
    fn a_text_has_two_thousand_signs_however_many_bytes_each_takes() {
        let id = "01010101-0101-4101-8101-010101010101";
        for sign in ["a", "é", "語", "🏛"] {
            let long = |count: usize| sign.repeat(count);
            let read = |count: usize| {
                [
                    format!(r#"{{"t":"text","body":"{}","files":[]}}"#, long(count)),
                    format!(
                        r#"{{"t":"shared","body":"{}","kind":"user","id":"{id}"}}"#,
                        long(count)
                    ),
                    format!(r#"{{"t":"help","body":"{}"}}"#, long(count)),
                ]
                .map(|word| read_content(word.as_bytes(), 0, false, false))
            };
            assert_eq!(read(2_000), [Ok(Meaning::Plain); 3], "{sign}");
            assert_eq!(read(2_001), [Err(Error::Malformed); 3], "{sign}");
        }
        // The longest of all, with ten files whose names are as long as they may be.
        let file = format!(
            r#"{{"kind":"photo","file":18,"thumb":19,"name":"{}","contentType":"{}","bytes":262144000,
                "width":100000,"height":100000,"durationMs":9007199254740991}}"#,
            "語".repeat(255),
            "a".repeat(255)
        );
        let files = [&*file; 10].join(",");
        let stored = vec![format!("\"{id}\""); 20].join(",");
        let word = format!(
            r#"{{"t":"text","body":"{}","files":[{files}],"stored":[{stored}]}}"#,
            "🏛".repeat(2_000)
        );
        assert_eq!(
            written_content(word.as_bytes(), 20, false, false),
            Ok(Meaning::Plain)
        );
    }

    #[test]
    fn each_handle_has_the_id_of_its_stored_file() {
        let id = "01010101-0101-4101-8101-010101010101";
        let text = |more: &str| format!(r#"{{"t":"text","body":"a","files":[]{more}}}"#);
        let part = |more: &str| {
            format!(r#"{{"t":"own_history","request":"{id}","part":1,"parts":1{more}}}"#)
        };
        let ids = |count: usize| {
            let ids = vec![format!("\"{id}\""); count];
            format!(",\"stored\":[{}]", ids.join(","))
        };
        let read = |word: &str, files, own| read_content(word.as_bytes(), files, own, false);
        let write = |word: &str, files, own| written_content(word.as_bytes(), files, own, false);
        // Whoever writes names one for each handle, whatever the content is.
        for (more, files) in [(ids(2), 2), (ids(0), 0), (String::new(), 0)] {
            assert_eq!(write(&text(&more), files, false), Ok(Meaning::Plain));
        }
        assert_eq!(write(&part(&ids(1)), 1, true), Ok(Meaning::Plain));
        // Another number is refused there, and whoever reads it still gets the words.
        for (more, files) in [(ids(1), 2), (ids(3), 2), (String::new(), 1), (ids(1), 0)] {
            let text = text(&more);
            assert_eq!(write(&text, files, false), Err(Error::Malformed));
            assert_eq!(read(&text, files, false), Ok(Meaning::Plain));
        }
        assert_eq!(write(&part(""), 1, true), Err(Error::Malformed));
        for broken in ["null", "7", "\"a\"", "[7]", "[\"a\"]", &format!("\"{id}\"")] {
            let text = text(&format!(",\"stored\":{broken}"));
            assert_eq!(read(&text, 1, false), Err(Error::Malformed), "{broken}");
        }
        // No more than there can be handles.
        assert_eq!(read(&text(&ids(20)), 20, false), Ok(Meaning::Plain));
        assert_eq!(read(&text(&ids(21)), 20, false), Err(Error::Malformed));
    }

    #[test]
    fn that_a_conversation_was_deleted_is_said_in_the_own_group_alone() {
        let id = "01010101-0101-4101-8101-010101010101";
        let word = |place: &str| format!(r#"{{"t":"own_cleared","chat":"{id}","place":{place}}}"#);
        let read = |word: &str, files, own, group| read_content(word.as_bytes(), files, own, group);
        for place in ["0", "7", "9007199254740991"] {
            assert_eq!(read(&word(place), 0, true, false), Ok(Meaning::Plain));
            for group in [false, true] {
                assert_eq!(read(&word(place), 0, false, group), Err(Error::Malformed));
            }
            assert_eq!(read(&word(place), 1, true, false), Err(Error::Malformed));
        }
        for place in ["9007199254740992", "-1", "1.5", "null", "\"7\""] {
            assert_eq!(
                read(&word(place), 0, true, false),
                Err(Error::Malformed),
                "{place}"
            );
        }
    }
}
