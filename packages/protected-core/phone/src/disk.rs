//! Files from disk to disk, so that none of their bytes pass through JavaScript. A file is worked on in
//! steps, and between two of them the device answers other calls. What it writes has another name until
//! the end is proven, and goes away when that never comes.

use std::collections::{BTreeMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use protected_core::core::Core;
use protected_core::crypto::Crypto;
use protected_core::error::Error;
use protected_core::files::sealed_bytes;
use protected_core::json::Raw;
use protected_core::limits::FILE_PIECE;
use protected_core::wire::id_text;
use serde::Deserialize;
use serde_json::{json, Value};
use zeroize::Zeroizing;

/// The file to read is not there any more, or it changed while it was read.
const MISSING: &str = "file_missing";
const FULL: &str = "storage_full";
/// A megabyte: a hundredth of a second, and 250 steps for the largest file.
const PIECES_IN_A_STEP: usize = 16;
const TAG: usize = 16;
/// So many files that are whole can still be stopped, more than are worked on at once.
const ENDED: usize = 16;

type Result<T> = std::result::Result<T, &'static str>;

/// Of the calls that start with this name the core itself knows nothing.
pub const CALLS: &str = "disk.";

#[derive(Deserialize)]
struct Paths {
    from: PathBuf,
    /// One of the module's own. The name of the new file is made here, so that no two are the same.
    folder: PathBuf,
    /// For the application that shows it.
    extension: Option<String>,
}
impl Paths {
    fn to(&self) -> Result<PathBuf> {
        let is_word = |word: &str| {
            (1..=8).contains(&word.len()) && word.bytes().all(|b| b.is_ascii_alphanumeric())
        };
        let extension = self.extension.as_deref();
        let is_right =
            self.from.is_absolute() && self.folder.is_absolute() && extension.is_none_or(is_word);
        if !is_right {
            return Err(Error::Malformed.code());
        }
        let id = Crypto::default().id().map_err(Error::code)?;
        let mut name = id_text(&id);
        if let Some(word) = extension {
            name = format!("{name}.{word}");
        }
        Ok(self.folder.join(name))
    }
}
#[derive(Deserialize)]
struct ToOpen {
    handle: Raw,
    #[serde(flatten)]
    paths: Paths,
}
#[derive(Deserialize)]
struct Which {
    job: u32,
}

/// What is written, under a name of its own until it is whole.
struct Part {
    file: File,
    path: PathBuf,
}
impl Drop for Part {
    fn drop(&mut self) {
        // After `whole` nothing lies there any more.
        let _ = fs::remove_file(&self.path);
    }
}
impl Part {
    fn new(to: &Path) -> Result<Self> {
        let mut path = to.as_os_str().to_owned();
        path.push(".part");
        let path = PathBuf::from(path);
        let mut options = OpenOptions::new();
        let options = options.write(true).create(true).truncate(true).mode(0o600);
        let file = options.open(&path).map_err(|error| unwritten(&error))?;
        Ok(Self { file, path })
    }
    fn write(&mut self, bytes: &[u8]) -> Result<()> {
        self.file.write_all(bytes).map_err(|e| unwritten(&e))
    }
    /// What was sealed is still there when the power goes.
    fn whole(self, to: &Path, is_kept: bool) -> Result<()> {
        if is_kept {
            self.file.sync_all().map_err(|e| unwritten(&e))?;
        }
        fs::rename(&self.path, to).map_err(|e| unwritten(&e))
    }
}
fn unwritten(error: &io::Error) -> &'static str {
    match error.kind() {
        ErrorKind::StorageFull | ErrorKind::QuotaExceeded => FULL,
        _ => Error::Internal.code(),
    }
}

struct Job {
    is_seal: bool,
    from: File,
    to: PathBuf,
    part: Part,
    bytes: u64,
    /// Of the file that is read.
    left: u64,
}
impl Job {
    fn new(is_seal: bool, from: File, bytes: u64, to: PathBuf) -> Result<Self> {
        Ok(Self {
            is_seal,
            from,
            part: Part::new(&to)?,
            to,
            bytes,
            left: bytes,
        })
    }
    /// The next pieces. An empty file has one empty piece.
    fn step(&mut self, core: &mut Core, stream: u32) -> Result<()> {
        let most = FILE_PIECE + if self.is_seal { 0 } else { TAG };
        let mut piece = Zeroizing::new(vec![0; most]);
        for _ in 0..PIECES_IN_A_STEP {
            let length = self.left.min(most as u64) as usize;
            let piece = &mut piece[..length];
            self.from.read_exact(piece).map_err(|_| MISSING)?;
            let done = core.file_piece(stream, piece).map_err(Error::code)?;
            self.part.write(&Zeroizing::new(done))?;
            self.left -= length as u64;
            if self.left == 0 {
                break;
            }
        }
        Ok(())
    }
    /// Proves the end. Only then the file has its name.
    fn end(self, core: &mut Core, stream: u32) -> Result<Option<Raw>> {
        let length = self.from.metadata().map_err(|_| MISSING)?.len();
        if length != self.bytes {
            return Err(MISSING);
        }
        let handle = if self.is_seal {
            Some(Raw(core.file_sealed(stream).map_err(Error::code)?))
        } else {
            core.file_opened(stream).map_err(Error::code)?;
            None
        };
        self.part.whole(&self.to, self.is_seal)?;
        Ok(handle)
    }
}

fn read(from: &Path) -> Result<(File, u64)> {
    let file = File::open(from).map_err(|_| MISSING)?;
    let of = file.metadata().map_err(|_| MISSING)?;
    if of.is_file() {
        Ok((file, of.len()))
    } else {
        Err(MISSING)
    }
}

/// The files on their way, by their numbers in the core, and the last ones that came to their end.
#[derive(Default)]
pub struct Disk {
    jobs: BTreeMap<u32, Job>,
    ended: VecDeque<(u32, PathBuf)>,
}

impl Disk {
    pub fn call(&mut self, core: &mut Core, name: &str, input: Value) -> Result<Value> {
        let mut value = match name {
            "disk.seal" => {
                let paths: Paths = given(input)?;
                let to = paths.to()?;
                let (from, bytes) = read(&paths.from)?;
                let (stream, sealed) = core.file_seal(bytes).map_err(Error::code)?;
                self.add(core, stream, Job::new(true, from, bytes, to))?;
                json!({ "job": stream, "plainBytes": bytes, "sealedBytes": sealed, "readBytes": bytes })
            }
            "disk.open" => {
                let ToOpen { handle, paths } = given(input)?;
                let to = paths.to()?;
                let (from, bytes) = read(&paths.from)?;
                let (stream, plain) = core.file_open(&handle.0).map_err(Error::code)?;
                let job = if bytes == sealed_bytes(plain) {
                    Job::new(false, from, bytes, to)
                } else {
                    Err(Error::FileDamaged.code())
                };
                self.add(core, stream, job)?;
                json!({ "job": stream, "plainBytes": plain, "sealedBytes": bytes, "readBytes": bytes })
            }
            "disk.step" => self.step(core, given::<Which>(input)?.job)?,
            "disk.stop" => {
                let Which { job } = given(input)?;
                core.file_cancel(job);
                self.jobs.remove(&job);
                // Whoever stops during the last step wants no file either.
                if let Some(at) = self.ended.iter().position(|(ended, _)| *ended == job) {
                    let ended = self.ended.remove(at);
                    let _ = ended.map(|(_, file)| fs::remove_file(file));
                }
                Value::Null
            }
            _ => return Err(Error::Internal.code()),
        };
        let device = id_text(&core.name().device);
        value = json!({ "value": value, "writes": [], "self": device });
        Ok(value)
    }

    fn add(&mut self, core: &mut Core, stream: u32, job: Result<Job>) -> Result<()> {
        let job = job.inspect_err(|_| core.file_cancel(stream))?;
        self.jobs.insert(stream, job);
        Ok(())
    }
    /// After a failure the file is given up, and what was written of it is gone.
    fn step(&mut self, core: &mut Core, stream: u32) -> Result<Value> {
        let mut job = self.jobs.remove(&stream).ok_or(Error::Internal.code())?;
        job.step(core, stream)
            .inspect_err(|_| core.file_cancel(stream))?;
        let done = job.bytes - job.left;
        if job.left > 0 {
            self.jobs.insert(stream, job);
            return Ok(json!({ "doneBytes": done, "done": null }));
        }
        let file = job.to.clone();
        let handle = job
            .end(core, stream)
            .inspect_err(|_| core.file_cancel(stream))?;
        self.ended.truncate(ENDED - 1);
        self.ended.push_front((stream, file.clone()));
        Ok(json!({ "doneBytes": done, "done": { "handle": handle, "file": file } }))
    }
}
fn given<T: serde::de::DeserializeOwned>(input: Value) -> Result<T> {
    serde_json::from_value(input).map_err(|_| Error::Malformed.code())
}
