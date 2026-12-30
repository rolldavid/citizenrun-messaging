//! What stands inside each encrypted text beside the words, and the words themselves.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::{Zeroize, ZeroizeOnDrop};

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

/// The place and the id of a text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct TextAt {
    pub place: u64,
    pub message: Uid,
}

/// What the author had read when the text was sealed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    /// Version 1 of the format: the last place of any kind, which says nothing about the texts.
    Place(u64),
    /// Version 2: the last text in the order of its device, its own ones included.
    Text(Option<TextAt>),
}
const NEWEST: u16 = 2;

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
        let seen = match self.seen {
            Seen::Place(place) => (1, Writer::default().u64(place)),
            Seen::Text(text) => {
                let text = text.map(|t| Writer::default().u64(t.place).raw(&t.message.0).done());
                (NEWEST, Writer::default().opt(text.as_deref()))
            }
        };
        Writer::of_version(Format::Text, seen.0)
            .u64(self.time)
            .opt(self.reply_to.as_ref().map(|r| r.as_slice()))
            .u32(self.running)
            .u32(self.before)
            .u32(self.own_list.0)
            .raw(&self.own_list.1)
            .raw(&seen.1.done())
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
        let (mut r, version) = Reader::up_to(Format::Text, NEWEST, bytes, max::TEXT)?;
        let text = Self {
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
                    })
                })?)
            },
            log: r.opt(|r| {
                Ok(LogState {
                    epoch: within(r.u64()?, TURN_MAX)?,
                    root: Hex(r.array()?),
                })
            })?,
            files: r.list(KEYS_PER_TEXT, FileKey::read)?,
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
    OwnArchive {
        device: Uid,
        key: String,
        credential: String,
    },
}

const KINDS: [&str; 18] = [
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
    "own_archive",
];

/// A word that is not here comes from a later version, as a content that is not in `KINDS` does. It is
/// `too_new`: "update the app" is true of it, and "cannot be read" is not.
const FILE_KINDS: [&str; 3] = ["photo", "video", "file"];
const SHARED_KINDS: [&str; 3] = ["office", "person", "user"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Meaning {
    Plain,
    Leave,
    Summary,
    Archive,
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
        Content::Leave => Meaning::Leave,
        Content::OwnSummary { .. } => Meaning::Summary,
        Content::OwnArchive { .. } => Meaning::Archive,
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
    Ok(meaning)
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
            Text::read(&[head(3), start, end].concat()).err(),
            Some(Error::TooNew)
        );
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
        let word = format!(
            r#"{{"t":"text","body":"{}","files":[{files}]}}"#,
            "🏛".repeat(2_000)
        );
        assert_eq!(
            read_content(word.as_bytes(), 20, false, false),
            Ok(Meaning::Plain)
        );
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
