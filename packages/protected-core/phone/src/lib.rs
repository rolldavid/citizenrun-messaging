//! The core of one device for a phone. Swift reaches it through `include/protected_core.h`, Kotlin
//! through `android.rs`. Both give the key of the records in and never get a key back.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Mutex;

use protected_core::core::{Core, Record};
use protected_core::error::Error;
use protected_core::json::{Raw, Uid};
use protected_core::lists::Class;
use protected_core::log::{Log, LogKeys};
use protected_core::recovery::PasskeySecret;
use serde::Deserialize;
use serde_json::Value;
use zeroize::Zeroizing;

use disk::Disk;

#[cfg(feature = "android")]
mod android;
mod disk;
pub mod ffi;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Open {
    account: Uid,
    device_class: Class,
    records: Vec<Record>,
    log: Option<LogKeys>,
}

/// One device. After a failure inside the core it answers nothing more: its memory cannot be trusted.
pub struct Device(Mutex<Option<(Core, Disk)>>);

/// An answer, or one of the codes of the interface.
pub type Answer = Result<String, &'static str>;

const INTERNAL: &str = "internal";

/// A failure of the code itself must not end the application, and says nothing about its cause.
fn guarded<T>(work: impl FnOnce() -> Result<T, &'static str>) -> Result<T, &'static str> {
    catch_unwind(AssertUnwindSafe(work)).unwrap_or(Err(INTERNAL))
}

impl Device {
    pub fn open(input: &str, key: &[u8]) -> Result<Self, &'static str> {
        guarded(|| {
            let key: [u8; 32] = key.try_into().map_err(|_| Error::KeysUnavailable.code())?;
            let key = Zeroizing::new(key);
            let open: Open = serde_json::from_str(input).map_err(|_| Error::Malformed.code())?;
            let log = open
                .log
                .as_ref()
                .map(Log::new)
                .transpose()
                .map_err(|e| e.code())?;
            let core = Core::open(open.account.0, open.device_class, key, open.records, log);
            Ok(Self(Mutex::new(Some((
                core.map_err(|e| e.code())?,
                Disk::default(),
            )))))
        })
    }

    pub fn call(&self, name: &str, input: &str) -> Answer {
        self.asked(|core, disk| {
            let input = serde_json::from_str(input).map_err(|_| Error::Malformed.code())?;
            if name.starts_with(disk::CALLS) {
                disk.call(core, name, input)
            } else {
                core.call(name, input).map_err(|e| e.code())
            }
        })
    }

    /// `recovery.hold` with what a passkey gave as bytes. The caller overwrites its copy, and this one goes
    /// with the call. `credential` is base64url.
    pub fn hold(&self, credential: &str, output: &[u8], now: u64) -> Answer {
        let secret = PasskeySecret::Prf {
            credential: credential.to_owned(),
            output: Raw(output.to_vec()),
        };
        self.asked(|core, _| core.hold(&secret, now).map_err(|e| e.code()))
    }

    fn asked(
        &self,
        work: impl FnOnce(&mut Core, &mut Disk) -> Result<Value, &'static str>,
    ) -> Answer {
        let mut device = self.0.lock().map_err(|_| INTERNAL)?;
        // Taken out while it works: after a failure of the code nothing of it is left.
        let (mut core, mut disk) = device.take().ok_or(INTERNAL)?;
        let (used, answer) = guarded(move || {
            let answer = work(&mut core, &mut disk);
            let answer = answer.and_then(|one| serde_json::to_string(&one).map_err(|_| INTERNAL));
            Ok(((core, disk), answer))
        })?;
        *device = Some(used);
        answer
    }

    pub fn id(&self) -> Answer {
        let device = self.0.lock().map_err(|_| INTERNAL)?;
        let (core, _) = device.as_ref().ok_or(INTERNAL)?;
        let device = core.name().device;
        Ok(protected_core::wire::id_text(&device))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ANN: &str =
        r#"{"account":"00000000-0000-4000-8000-000000000001","deviceClass":"ios","records":[]}"#;

    #[test]
    fn answers_calls_and_gives_codes_for_what_is_refused() {
        let device = Device::open(ANN, &[7; 32]).unwrap();
        let begun = device.call("begin", r#"{"now":1800000000}"#).unwrap();
        assert!(begun.contains(r#""state":"new""#) && begun.contains(&device.id().unwrap()));
        assert_eq!(device.call("begin", "{"), Err("malformed"));
        assert_eq!(device.call("nothing", "{}"), Err("internal"));
        // It still works after a refusal.
        assert!(device.call("lists.first", r#"{"now":1800000000}"#).is_ok());
        assert_eq!(Device::open(ANN, &[7; 31]).err(), Some("keys_unavailable"));
        assert_eq!(Device::open("", &[7; 32]).err(), Some("malformed"));
    }

    /// The same as `recovery.hold`, and in the answer nothing of the secret.
    #[test]
    fn holds_what_a_passkey_gave_without_a_text_of_it() {
        let device = Device::open(ANN, &[7; 32]).unwrap();
        let secret = [201; 32];
        let answer = device.hold("AQI", &secret, 1_800_000_000).unwrap();
        let answer: Value = serde_json::from_str(&answer).unwrap();
        assert_eq!(answer["self"], device.id().unwrap());
        assert_eq!(answer["writes"], json!([]));
        assert_eq!(answer["value"]["credential"], "AQI");
        let input = json!({
            "secret": { "type": "prf", "credential": "AQI", "output": Raw(secret.to_vec()) },
            "now": 1_800_000_000,
        });
        let same = ask(&device, "recovery.hold", input).unwrap();
        let fields = |one: &Value| one.as_object().unwrap().keys().cloned().collect::<Vec<_>>();
        assert_eq!(fields(&answer["value"]), fields(&same));
        let short = device.hold("AQI", &secret[1..], 1_800_000_000);
        assert_eq!(short, Err("passkey_unsupported"));
        assert_eq!(device.hold("AQI", &secret, u64::MAX), Err("malformed"));
        assert!(device.hold("AQI", &secret, 1_800_000_000).is_ok());
    }

    /// A folder of its own, which goes with the test.
    struct Folder(std::path::PathBuf);
    impl Folder {
        fn new(name: &str) -> Self {
            let name = format!("protected-core-{name}-{}", std::process::id());
            let folder = std::env::temp_dir().join(name);
            std::fs::create_dir_all(&folder).unwrap();
            Self(folder)
        }
        fn path(&self, name: &str) -> String {
            self.0.join(name).to_str().unwrap().to_owned()
        }
        fn names(&self) -> Vec<String> {
            let all = std::fs::read_dir(&self.0).unwrap();
            let name = |one: std::io::Result<std::fs::DirEntry>| one.unwrap().file_name();
            let mut all: Vec<_> = all.map(|one| name(one).into_string().unwrap()).collect();
            all.sort();
            all
        }
    }
    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn ask(device: &Device, name: &str, input: Value) -> Result<Value, &'static str> {
        let answer: Value = serde_json::from_str(&device.call(name, &input.to_string())?).unwrap();
        assert_eq!(answer["self"], device.id().unwrap());
        Ok(answer["value"].clone())
    }
    /// All steps to the end: the file, the handle, and how many there were.
    fn whole(device: &Device, begun: &Value) -> Result<(String, Value, usize), &'static str> {
        for steps in 1.. {
            let step = ask(device, "disk.step", json!({ "job": begun["job"] }))?;
            let done = &step["done"];
            if let Some(file) = done["file"].as_str() {
                assert_eq!(step["doneBytes"], begun["readBytes"]);
                return Ok((file.into(), done["handle"].clone(), steps));
            }
        }
        unreachable!()
    }
    const PIECE: usize = 64 * 1024;

    #[test]
    fn a_file_goes_from_disk_to_disk_and_back() {
        let folder = Folder::new("whole");
        let device = Device::open(ANN, &[7; 32]).unwrap();
        let (from, all) = (folder.path("from"), folder.path(""));
        for (size, steps) in [
            (0, 1),
            (1, 1),
            (PIECE, 1),
            (PIECE + 1, 1),
            (16 * PIECE, 1),
            (40 * PIECE + 7, 3),
        ] {
            let plain: Vec<u8> = (0..size).map(|at| (at / 7) as u8).collect();
            std::fs::write(&from, &plain).unwrap();
            let input = json!({ "from": from, "folder": all });
            let begun = ask(&device, "disk.seal", input).unwrap();
            assert_eq!(begun["plainBytes"], size);
            let (sealed, handle, took) = whole(&device, &begun).unwrap();
            assert_eq!(took, steps);
            let on_disk = std::fs::read(&sealed).unwrap();
            assert_eq!(begun["sealedBytes"], on_disk.len());
            assert!(size < 32 || !on_disk.windows(32).any(|some| some == &plain[..32]));

            let of = json!({ "handle": handle, "from": sealed, "folder": all, "extension": "jpg" });
            let begun = ask(&device, "disk.open", of).unwrap();
            assert_eq!(begun["plainBytes"], size);
            let (opened, none, _) = whole(&device, &begun).unwrap();
            assert!(none.is_null() && opened.ends_with(".jpg") && opened.starts_with(&all));
            assert_eq!(std::fs::read(&opened).unwrap(), plain);
            assert_eq!(folder.names().len(), 3);

            // The same as piece by piece, as a browser opens it.
            let of = json!({ "handle": handle });
            let stream = ask(&device, "files.open", of).unwrap()["stream"].clone();
            let mut read: Vec<u8> = Vec::new();
            for piece in on_disk.chunks(PIECE + 16) {
                let piece = json!({ "stream": stream, "piece": Raw(piece.to_vec()) });
                let plain = ask(&device, "files.piece", piece).unwrap();
                let plain: Raw = serde_json::from_value(plain).unwrap();
                read.extend(&plain.0);
            }
            assert_eq!(read, plain);
            ask(&device, "files.opened", json!({ "stream": stream })).unwrap();
            for file in [sealed, opened] {
                std::fs::remove_file(file).unwrap();
            }
        }
    }

    #[test]
    fn nothing_is_there_before_the_end_is_proven() {
        let folder = Folder::new("proven");
        let device = Device::open(ANN, &[7; 32]).unwrap();
        let out = Folder::new("proven-out");
        let from = folder.path("from");
        std::fs::write(&from, vec![5; 40 * PIECE]).unwrap();
        let input = json!({ "from": from, "folder": folder.path("") });
        let begun = ask(&device, "disk.seal", input).unwrap();
        let step = ask(&device, "disk.step", json!({ "job": begun["job"] })).unwrap();
        assert_eq!(
            step,
            json!({ "doneBytes": 16 * PIECE, "done": Value::Null })
        );
        let part = |folder: &Folder| {
            let names = folder.names();
            names.iter().filter(|name| name.ends_with(".part")).count()
        };
        assert_eq!((folder.names().len(), part(&folder)), (2, 1));
        let (sealed, handle, _) = whole(&device, &begun).unwrap();
        assert_eq!((folder.names().len(), part(&folder)), (2, 0));
        let good = std::fs::read(&sealed).unwrap();

        let open = |device: &Device| {
            let input = json!({ "handle": handle, "from": sealed, "folder": out.path("") });
            ask(device, "disk.open", input)
        };
        let tried = |device: &Device| open(device).and_then(|begun| whole(device, &begun));
        // One bit at the end, a piece left out, one too many, two in the other order.
        let mut bit = good.clone();
        *bit.last_mut().unwrap() ^= 1;
        let sealed_piece = PIECE + 16;
        let short = good[..good.len() - sealed_piece].to_vec();
        let long = [&good[..], &good[..sealed_piece]].concat();
        let (one, two) = good[..2 * sealed_piece].split_at(sealed_piece);
        let mixed = [two, one, &good[2 * sealed_piece..]].concat();
        for bad in [bit, short, long, mixed] {
            std::fs::write(&sealed, bad).unwrap();
            assert_eq!(tried(&device).err(), Some("file_damaged"));
            assert!(out.names().is_empty());
        }
        std::fs::write(&sealed, &good).unwrap();

        // Cut off on the way, stopped, or the device closed.
        let begun = open(&device).unwrap();
        let step = json!({ "job": begun["job"] });
        ask(&device, "disk.step", step.clone()).unwrap();
        let cut = std::fs::OpenOptions::new().write(true).open(&sealed);
        cut.unwrap().set_len(3).unwrap();
        assert_eq!(ask(&device, "disk.step", step.clone()), Err("file_missing"));
        assert_eq!(ask(&device, "disk.step", step), Err("internal"));
        assert!(out.names().is_empty());
        std::fs::write(&sealed, &good).unwrap();
        let begun = open(&device).unwrap();
        ask(&device, "disk.step", json!({ "job": begun["job"] })).unwrap();
        for _ in 0..2 {
            ask(&device, "disk.stop", json!({ "job": begun["job"] })).unwrap();
        }
        assert!(out.names().is_empty());
        // Stopped during its last step: the file is whole, and goes all the same. What was there before stays.
        let begun = open(&device).unwrap();
        whole(&device, &begun).unwrap();
        let begun = open(&device).unwrap();
        whole(&device, &begun).unwrap();
        assert_eq!(out.names().len(), 2);
        for _ in 0..2 {
            ask(&device, "disk.stop", json!({ "job": begun["job"] })).unwrap();
            assert_eq!(out.names().len(), 1);
        }
        std::fs::remove_file(out.path(&out.names()[0])).unwrap();
        open(&device).unwrap();
        assert_eq!((out.names().len(), part(&out)), (1, 1));
        drop(device);
        assert!(out.names().is_empty());
    }

    #[test]
    fn a_file_that_is_not_there_or_not_ours_is_refused_and_holds_no_place() {
        let folder = Folder::new("refused");
        let device = Device::open(ANN, &[7; 32]).unwrap();
        let (from, all) = (folder.path("from"), folder.path(""));
        let seal = |from: &str, to: &str, extension: Option<&str>| {
            let input = json!({ "from": from, "folder": to, "extension": extension });
            ask(&device, "disk.seal", input).map(|_| ())
        };
        // More often than there are places for files at once.
        for _ in 0..20 {
            assert_eq!(seal(&from, &all, None), Err("file_missing"));
            assert_eq!(seal(&all, &all, None), Err("file_missing"));
        }
        std::fs::write(&from, b"some words").unwrap();
        for _ in 0..20 {
            assert_eq!(seal(&from, &folder.path("none"), None), Err("internal"));
            let input = json!({ "handle": Raw(vec![1; 80]), "from": from, "folder": all });
            assert_eq!(ask(&device, "disk.open", input), Err("file_damaged"));
        }
        for (from, to, extension) in [
            ("from", &all[..], None),
            (&from, "folder", None),
            (&from, &all, Some("")),
            (&from, &all, Some("a/../b")),
            (&from, &all, Some("ninesigns")),
        ] {
            assert_eq!(seal(from, to, extension), Err("malformed"));
        }
        assert_eq!(folder.names(), ["from"]);
        // It grows while it is read.
        let input = json!({ "from": from, "folder": all });
        let begun = ask(&device, "disk.seal", input).unwrap();
        std::fs::write(&from, b"some words more").unwrap();
        let step = ask(&device, "disk.step", json!({ "job": begun["job"] }));
        assert_eq!(step, Err("file_missing"));
        assert_eq!(folder.names(), ["from"]);
    }

    #[test]
    fn a_panic_comes_back_as_a_code() {
        let result: Answer = guarded(|| panic!("a test"));
        assert_eq!(result, Err("internal"));
    }
}
