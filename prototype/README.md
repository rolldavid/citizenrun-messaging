# Encryption prototype

An experiment, not a product. Nothing in `packages/` uses it, no release contains it, and nobody has reviewed it.

It asks one question: can an existing implementation of Messaging Layer Security (RFC 9420) carry private chats on a phone and in a browser with post-quantum keys and signatures? It contains no cryptography of its own. The core is a thin layer over [OpenMLS](https://github.com/openmls/openmls) with its RustCrypto provider, and it accepts one cipher suite only: number `0x0022` of [draft-ietf-mls-pq-ciphersuites-09](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/) with ML-KEM-1024, AES-256-GCM, HKDF and SHA-384, and ML-DSA-87. That document is a draft and its numbers can still change.

    core/     the state of one device: bytes in, bytes out
    web/      the core for a web worker
    native/   the core behind a C interface, for Swift and Kotlin
    check/    a reader that uses OpenSSL and no MLS library, to check the bytes of the core

All people and messages in it are made up.

## Running it

Rust is pinned in `rust-toolchain.toml`, every package in `Cargo.lock`.

```sh
cargo test --locked -p private-chat-core --profile measure
cargo run --locked -p private-chat-core --profile measure --example vectors > /tmp/vectors.json
node check/independent.mjs /tmp/vectors.json
cargo run --locked -p private-chat-core --profile measure --example measure -- 2 1
```

The independent check needs Node 24.7 or newer.

The browser build needs the target `wasm32-unknown-unknown` and `wasm-bindgen` 0.2.131:

```sh
cargo build --locked --release -p private-chat-web --target wasm32-unknown-unknown
wasm-bindgen --target web --out-dir web/pkg --out-name private_chat_web \
  "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/private_chat_web.wasm"
node web/run.mjs <folder of playwright-core> [program of Firefox] [program of WebKit]
```

## What it does not do

It has no directory of keys. The core proves that the holder of a key signed; it does not prove whose key it is. The test `the_library_does_not_know_whose_key_it_is` shows a server reading along by handing out a key of its own. There is no recovery, no transfer of history, no protected storage, and the saved state holds private keys in the clear. It must not carry real conversations.

The phones use the C interface in `native/include.h`:

```sh
cargo rustc --locked --release -p private-chat-native --target aarch64-apple-ios --crate-type staticlib
cargo rustc --locked --release -p private-chat-native --target aarch64-linux-android --crate-type cdylib
```

Android needs `CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER` set to the `clang` of the NDK.
`native/swift/main.swift` calls the interface from Swift. A caller for Kotlin is not written yet.
