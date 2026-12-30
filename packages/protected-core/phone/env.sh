# Read by both build scripts. No path of the computer that builds stands in the result.
workspace=$(cd "$(dirname "$0")/.." && pwd)
target=${CARGO_TARGET_DIR:-$workspace/target}
paths="--remap-path-prefix=$(dirname "$workspace")=/src --remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo --remap-path-prefix=$(rustc --print sysroot)=/rust"
cd "$workspace"
