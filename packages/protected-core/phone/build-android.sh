#!/bin/sh
# Builds the library for Android into expo/android/src/main/jniLibs. ANDROID_NDK_HOME names the NDK.
set -eu
. "$(dirname "$0")/env.sh"
tools=$(echo "$ANDROID_NDK_HOME"/toolchains/llvm/prebuilt/*/bin)
out=$workspace/expo/android/src/main/jniLibs
# Newer devices have pages of 16 KB.
export RUSTFLAGS="$paths -C link-arg=-Wl,-z,max-page-size=16384"
rm -rf "$out"
build() {
  abi=$1 triple=$2 linker=$tools/$3-clang
  name=$(echo "$triple" | tr 'a-z-' 'A-Z_')
  export "CARGO_TARGET_${name}_LINKER=$linker"
  rustup target add "$triple"
  cargo rustc --locked -p protected-core-phone --lib --crate-type cdylib --features android --profile phone --target "$triple"
  mkdir -p "$out/$abi"
  cp "$target/$triple/phone/libprotected_core_phone.so" "$out/$abi/"
}
build arm64-v8a aarch64-linux-android aarch64-linux-android24
build armeabi-v7a armv7-linux-androideabi armv7a-linux-androideabi24
# For the emulator.
build x86_64 x86_64-linux-android x86_64-linux-android24
