//! The interface for Swift. `include/protected_core.h` says what a caller has to keep to.

use std::ptr;
use std::slice;

use zeroize::Zeroize;

use crate::{Answer, Device, INTERNAL};

#[repr(C)]
pub struct Given {
    bytes: *mut u8,
    length: usize,
    is_error: bool,
}
impl From<Answer> for Given {
    fn from(answer: Answer) -> Self {
        let is_error = answer.is_err();
        let text = answer.unwrap_or_else(str::to_owned).into_bytes();
        let text = Box::leak(text.into_boxed_slice());
        Self {
            bytes: text.as_mut_ptr(),
            length: text.len(),
            is_error,
        }
    }
}

/// # Safety
/// `bytes` points to `length` readable bytes, or `length` is 0.
unsafe fn bytes<'a>(bytes: *const u8, length: usize) -> &'a [u8] {
    if bytes.is_null() || length == 0 {
        return &[];
    }
    // SAFETY: the caller's promise.
    unsafe { slice::from_raw_parts(bytes, length) }
}
/// # Safety
/// As for `bytes`.
unsafe fn text<'a>(of: *const u8, length: usize) -> Result<&'a str, &'static str> {
    // SAFETY: the caller's promise.
    std::str::from_utf8(unsafe { bytes(of, length) }).map_err(|_| "malformed")
}

/// # Safety
/// The pointers are those the header asks for.
#[no_mangle]
pub unsafe extern "C" fn protected_core_open(
    input: *const u8,
    input_length: usize,
    key: *const u8,
    key_length: usize,
    device: *mut *mut Device,
) -> Given {
    if device.is_null() {
        return Err(INTERNAL).into();
    }
    // SAFETY: the caller's promise; `device` was looked at.
    let opened = unsafe {
        device.write(ptr::null_mut());
        text(input, input_length).and_then(|input| Device::open(input, bytes(key, key_length)))
    };
    let answer = opened.and_then(|opened| {
        let id = opened.id()?;
        // SAFETY: as above.
        unsafe { device.write(Box::into_raw(Box::new(opened))) };
        Ok(id)
    });
    answer.into()
}

/// # Safety
/// `device` came from `protected_core_open` and is not closed.
#[no_mangle]
pub unsafe extern "C" fn protected_core_call(
    device: *const Device,
    name: *const u8,
    name_length: usize,
    input: *const u8,
    input_length: usize,
) -> Given {
    // SAFETY: the caller's promise.
    let (device, name, input) = unsafe {
        let texts = (text(name, name_length), text(input, input_length));
        (device.as_ref(), texts.0, texts.1)
    };
    let answer = device
        .ok_or(INTERNAL)
        .and_then(|device| device.call(name?, input?));
    answer.into()
}

/// # Safety
/// `device` came from `protected_core_open` and is not closed. The other pointers are those the header asks
/// for.
#[no_mangle]
pub unsafe extern "C" fn protected_core_hold(
    device: *const Device,
    credential: *const u8,
    credential_length: usize,
    secret: *const u8,
    secret_length: usize,
    now: u64,
) -> Given {
    // SAFETY: the caller's promise.
    let (device, credential, secret) = unsafe {
        let credential = text(credential, credential_length);
        (device.as_ref(), credential, bytes(secret, secret_length))
    };
    let answer = device
        .ok_or(INTERNAL)
        .and_then(|device| device.hold(credential?, secret, now));
    answer.into()
}

/// # Safety
/// `device` came from `protected_core_open`, and nothing uses it any more.
#[no_mangle]
pub unsafe extern "C" fn protected_core_close(device: *mut Device) {
    if !device.is_null() {
        // SAFETY: the caller's promise.
        drop(unsafe { Box::from_raw(device) });
    }
}

/// # Safety
/// `answer` came from a call of this interface and is given back once.
#[no_mangle]
pub unsafe extern "C" fn protected_core_free(answer: Given) {
    if !answer.bytes.is_null() {
        let bytes = ptr::slice_from_raw_parts_mut(answer.bytes, answer.length);
        // SAFETY: the caller's promise. It may have held a text.
        unsafe { Box::from_raw(bytes) }.zeroize();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(answer: Given) -> (String, bool) {
        // SAFETY: the answer is whole and used once.
        unsafe {
            let text = String::from_utf8(bytes(answer.bytes, answer.length).to_vec());
            let is_error = answer.is_error;
            protected_core_free(answer);
            (text.unwrap(), is_error)
        }
    }

    #[test]
    fn opens_calls_and_closes() {
        let input = br#"{"account":"00000000-0000-4000-8000-000000000001","deviceClass":"ios","records":[]}"#;
        let (key, begin, now) = ([7u8; 32], b"begin", br#"{"now":1800000000}"#);
        let mut device = ptr::null_mut();
        // SAFETY: every pointer is one of a value above, with its length.
        unsafe {
            let open = |key: &[u8], device: *mut *mut Device| {
                protected_core_open(input.as_ptr(), input.len(), key.as_ptr(), key.len(), device)
            };
            assert_eq!(
                read(open(&key[1..], &mut device)),
                ("keys_unavailable".into(), true)
            );
            assert!(device.is_null());
            let (id, is_error) = read(open(&key, &mut device));
            assert_eq!((id.len(), is_error), (36, false));
            let call = |device: *const Device| {
                read(protected_core_call(
                    device,
                    begin.as_ptr(),
                    5,
                    now.as_ptr(),
                    now.len(),
                ))
            };
            assert!(!call(device).1);
            assert_eq!(call(ptr::null()), ("internal".into(), true));
            let hold = |secret: &[u8]| {
                let (at, length) = (secret.as_ptr(), secret.len());
                read(protected_core_hold(
                    device,
                    b"AQI".as_ptr(),
                    3,
                    at,
                    length,
                    1,
                ))
            };
            assert!(!hold(&[9; 32]).1);
            assert_eq!(hold(&[]), ("passkey_unsupported".into(), true));
            protected_core_close(device);
        }
    }
}
