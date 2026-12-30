//! The core of one device for a phone. Swift reaches it through `include/protected_core.h`, Kotlin
//! through `android.rs`. Both give the key of the records in and never get a key back.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::Mutex;

use protected_core::core::{Core, Record};
use protected_core::error::Error;
use protected_core::json::Uid;
use protected_core::lists::Class;
use protected_core::log::{Log, LogKeys};
use serde::Deserialize;
use zeroize::Zeroizing;

#[cfg(feature = "android")]
mod android;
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
pub struct Device(Mutex<Option<Core>>);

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
            Ok(Self(Mutex::new(Some(core.map_err(|e| e.code())?))))
        })
    }

    pub fn call(&self, name: &str, input: &str) -> Answer {
        let mut core = self.0.lock().map_err(|_| INTERNAL)?;
        // Taken out while it works: after a failure of the code nothing of it is left.
        let mut device = core.take().ok_or(INTERNAL)?;
        let (device, answer) = guarded(move || {
            let answer = serde_json::from_str(input)
                .map_err(|_| Error::Malformed)
                .and_then(|input| device.call(name, input))
                .map_err(|e| e.code())
                .and_then(|answer| serde_json::to_string(&answer).map_err(|_| INTERNAL));
            Ok((device, answer))
        })?;
        *core = Some(device);
        answer
    }

    pub fn id(&self) -> Answer {
        let core = self.0.lock().map_err(|_| INTERNAL)?;
        let device = core.as_ref().ok_or(INTERNAL)?.name().device;
        Ok(protected_core::wire::id_text(&device))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn a_panic_comes_back_as_a_code() {
        let result: Answer = guarded(|| panic!("a test"));
        assert_eq!(result, Err("internal"));
    }
}
