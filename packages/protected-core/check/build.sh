#!/bin/sh
# Builds the checks of a server into check/dist: WebAssembly, its glue and the Node module.
# WASM_BINDGEN names the program of the same version as in Cargo.lock.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
workspace=$(dirname "$here")
target=${CARGO_TARGET_DIR:-$workspace/target}
cargo_home=${CARGO_HOME:-$HOME/.cargo}
# No path of the computer that builds it stands in the result.
RUSTFLAGS="--remap-path-prefix=$workspace=/src --remap-path-prefix=$cargo_home=/cargo --remap-path-prefix=$(rustc --print sysroot)=/rust"
export RUSTFLAGS
bindgen=$(command -v "${WASM_BINDGEN:-wasm-bindgen}") || {
  echo 'wasm-bindgen is missing' >&2
  exit 1
}
cd "$workspace"
cargo build --locked -p protected-core-check --target wasm32-unknown-unknown --release
rm -rf "$here/dist"
"$bindgen" --target web --no-typescript --out-dir "$here/dist" \
  "$target/wasm32-unknown-unknown/release/protected_core_check.wasm"
cp "$here/node/index.mjs" "$here/node/index.d.mts" "$here/dist/"
