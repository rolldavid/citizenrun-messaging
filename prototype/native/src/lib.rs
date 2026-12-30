//! Prototype. The core behind a C interface. Memory rules are in `include.h`.

use private_chat_core::{Device, OpenMlsRustCrypto, Received};
use std::ptr;

pub struct Chat(Device<OpenMlsRustCrypto>);

#[repr(C)]
pub struct ChatBytes {
    ptr: *mut u8,
    len: usize,
}

impl ChatBytes {
    const NONE: Self = Self { ptr: ptr::null_mut(), len: 0 };

    fn from(bytes: Vec<u8>) -> Self {
        let mut boxed = bytes.into_boxed_slice();
        let out = Self { ptr: boxed.as_mut_ptr(), len: boxed.len() };
        std::mem::forget(boxed);
        out
    }
}

/// # Safety
/// `ptr` is null, or points to `len` readable bytes for as long as the call lasts.
unsafe fn read<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if ptr.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

fn bytes(result: private_chat_core::Result<Vec<u8>>) -> ChatBytes {
    result.map_or(ChatBytes::NONE, ChatBytes::from)
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_new(name: *const u8, len: usize) -> *mut Chat {
    Device::new(read(name, len)).map_or(ptr::null_mut(), |d| Box::into_raw(Box::new(Chat(d))))
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_restore(state: *const u8, len: usize) -> *mut Chat {
    Device::restore(read(state, len)).map_or(ptr::null_mut(), |d| Box::into_raw(Box::new(Chat(d))))
}

/// # Safety
/// `chat` comes from this library and is not used again.
#[no_mangle]
pub unsafe extern "C" fn chat_close(chat: *mut Chat) {
    if !chat.is_null() {
        drop(Box::from_raw(chat));
    }
}

/// # Safety
/// `bytes` comes from this library and is not used again.
#[no_mangle]
pub unsafe extern "C" fn chat_free(bytes: ChatBytes) {
    if !bytes.ptr.is_null() {
        drop(Box::from_raw(ptr::slice_from_raw_parts_mut(bytes.ptr, bytes.len)));
    }
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_save(chat: *const Chat) -> ChatBytes {
    bytes((*chat).0.save())
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_key_package(chat: *const Chat) -> ChatBytes {
    bytes((*chat).0.key_package())
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_start(chat: *mut Chat, group: *const u8, len: usize) -> i32 {
    (*chat).0.start(read(group, len)).is_ok().into()
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_change(
    chat: *mut Chat,
    group: *const u8,
    len: usize,
    add: *const u8,
    add_len: usize,
    remove: *const u8,
    remove_len: usize,
    welcome: *mut ChatBytes,
) -> ChatBytes {
    let add = if add.is_null() { vec![] } else { vec![read(add, add_len).to_vec()] };
    let remove = if remove.is_null() { vec![] } else { vec![read(remove, remove_len)] };
    match (*chat).0.change(read(group, len), &add, &remove) {
        Ok(made) => {
            if !welcome.is_null() {
                *welcome = made.welcome.map_or(ChatBytes::NONE, ChatBytes::from);
            }
            ChatBytes::from(made.commit)
        }
        Err(_) => ChatBytes::NONE,
    }
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_accepted(chat: *mut Chat, group: *const u8, len: usize) -> i32 {
    (*chat).0.accepted(read(group, len)).is_ok().into()
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_tree(chat: *const Chat, group: *const u8, len: usize) -> ChatBytes {
    bytes((*chat).0.tree(read(group, len)))
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_join(
    chat: *mut Chat,
    welcome: *const u8,
    len: usize,
    tree: *const u8,
    tree_len: usize,
) -> i32 {
    (*chat).0.join(read(welcome, len), read(tree, tree_len)).is_ok().into()
}

/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_send(
    chat: *mut Chat,
    group: *const u8,
    len: usize,
    text: *const u8,
    text_len: usize,
) -> ChatBytes {
    bytes((*chat).0.send(read(group, len), read(text, text_len)))
}

/// The prototype lets every change pass. A client has to compare it with the directory.
///
/// # Safety
/// See `include.h`.
#[no_mangle]
pub unsafe extern "C" fn chat_receive(
    chat: *mut Chat,
    group: *const u8,
    len: usize,
    message: *const u8,
    message_len: usize,
    body: *mut ChatBytes,
) -> i32 {
    match (*chat).0.receive(read(group, len), read(message, message_len), |_| true) {
        Ok(Received::Text { body: text, .. }) => {
            if !body.is_null() {
                *body = ChatBytes::from(text);
            }
            1
        }
        Ok(Received::Changed(_)) => 2,
        Ok(Received::Removed) => 3,
        Ok(Received::Ours) => 4,
        Err(_) => 0,
    }
}
