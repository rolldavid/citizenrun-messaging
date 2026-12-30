//! The functions of `Native.kt`. Text travels as UTF-8 in byte arrays: a string of the virtual machine
//! has another form for signs like emoji.

use jni::errors::{Result, ThrowRuntimeExAndDefault};
use jni::objects::{JByteArray, JClass, JLongArray};
use jni::sys::jlong;
use jni::EnvUnowned;
use zeroize::{Zeroize, Zeroizing};

use crate::{Answer, Device, INTERNAL};

/// One byte that says whether it is a code, 1, or an answer, 0; then the text.
fn given(answer: Answer) -> Zeroizing<Vec<u8>> {
    let is_error = u8::from(answer.is_err());
    let mut text = answer.unwrap_or_else(str::to_owned).into_bytes();
    let mut all = Vec::with_capacity(text.len() + 1);
    all.push(is_error);
    all.extend_from_slice(&text);
    text.zeroize();
    Zeroizing::new(all)
}

fn text(bytes: &[u8]) -> std::result::Result<&str, &'static str> {
    std::str::from_utf8(bytes).map_err(|_| "malformed")
}

/// Puts the device into `device[0]`, where 0 is none.
#[no_mangle]
pub extern "system" fn Java_expo_modules_protectedcore_Native_open<'a>(
    mut env: EnvUnowned<'a>,
    _class: JClass<'a>,
    input: JByteArray<'a>,
    key: JByteArray<'a>,
    device: JLongArray<'a>,
) -> JByteArray<'a> {
    env.with_env(|env| -> Result<_> {
        let input = Zeroizing::new(env.convert_byte_array(&input)?);
        let key = Zeroizing::new(env.convert_byte_array(&key)?);
        let opened = text(&input).and_then(|input| Device::open(input, &key));
        let answer = match opened.and_then(|opened| Ok((opened.id()?, opened))) {
            Err(code) => Err(code),
            Ok((id, opened)) => {
                let opened = Box::into_raw(Box::new(opened));
                if let Err(error) = device.set_region(env, 0, &[opened as jlong]) {
                    // SAFETY: made two lines above and handed to nobody.
                    drop(unsafe { Box::from_raw(opened) });
                    return Err(error);
                }
                Ok(id)
            }
        };
        env.byte_array_from_slice(&given(answer))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// `device` is what `open` gave and is not closed: `Native.kt` sees to that.
#[no_mangle]
pub extern "system" fn Java_expo_modules_protectedcore_Native_call<'a>(
    mut env: EnvUnowned<'a>,
    _class: JClass<'a>,
    device: jlong,
    name: JByteArray<'a>,
    input: JByteArray<'a>,
) -> JByteArray<'a> {
    env.with_env(|env| -> Result<_> {
        let name = env.convert_byte_array(&name)?;
        let input = Zeroizing::new(env.convert_byte_array(&input)?);
        // SAFETY: the promise above.
        let device = unsafe { (device as *const Device).as_ref() };
        let answer = device
            .ok_or(INTERNAL)
            .and_then(|device| device.call(text(&name)?, text(&input)?));
        env.byte_array_from_slice(&given(answer))
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}

/// Once for each device, when no call of it is under way.
#[no_mangle]
pub extern "system" fn Java_expo_modules_protectedcore_Native_close<'a>(
    mut env: EnvUnowned<'a>,
    _class: JClass<'a>,
    device: jlong,
) {
    env.with_env(|_| -> Result<()> {
        if device != 0 {
            // SAFETY: the promise above.
            drop(unsafe { Box::from_raw(device as *mut Device) });
        }
        Ok(())
    })
    .resolve::<ThrowRuntimeExAndDefault>()
}
