#!/bin/sh
# Builds a part for WebAssembly into its dist: `sh build.sh check` for the checks of a server, `sh
# build.sh web` for the core of a browser. WASM_BINDGEN names the program of the version in Cargo.lock.
set -eu
part=$1
workspace=$(cd "$(dirname "$0")" && pwd)
here=$workspace/$part
target=${CARGO_TARGET_DIR:-$workspace/target}
cargo_home=${CARGO_HOME:-$HOME/.cargo}
# No path of the computer that builds it stands in the result.
RUSTFLAGS="--remap-path-prefix=$(dirname "$workspace")=/src --remap-path-prefix=$cargo_home=/cargo --remap-path-prefix=$(rustc --print sysroot)=/rust"
export RUSTFLAGS
bindgen=$(command -v "${WASM_BINDGEN:-wasm-bindgen}") || {
  echo 'wasm-bindgen is missing' >&2
  exit 1
}
cd "$workspace"
cargo build --locked -p "protected-core-$part" --target wasm32-unknown-unknown --release
rm -rf "$here/dist"
"$bindgen" --target web --no-typescript --out-dir "$here/dist" \
  "$target/wasm32-unknown-unknown/release/protected_core_$part.wasm"
cp "$here"/node/index.* "$here/dist/" 2>/dev/null || true
cp "$here"/js/*.mjs "$here/dist/" 2>/dev/null || true
