#!/bin/sh
# Builds the library for iPhones and for the simulator into expo/ios/ProtectedCoreRust.xcframework.
set -eu
. "$(dirname "$0")/env.sh"
export RUSTFLAGS="$paths" IPHONEOS_DEPLOYMENT_TARGET=16.4
library=libprotected_core_phone.a
out=$workspace/expo/ios/ProtectedCoreRust.xcframework
for triple in aarch64-apple-ios aarch64-apple-ios-sim; do
  rustup target add "$triple"
  cargo rustc --locked -p protected-core-phone --lib --crate-type staticlib --profile phone --target "$triple"
done
rm -rf "$out"
xcodebuild -create-xcframework \
  -library "$target/aarch64-apple-ios/phone/$library" -headers phone/include \
  -library "$target/aarch64-apple-ios-sim/phone/$library" -headers phone/include \
  -output "$out"
