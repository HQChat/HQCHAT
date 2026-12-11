#!/usr/bin/env bash
# Builds the desktop core for this machine and its Kotlin bindings:
#
#   core/target/kotlin-host/release/libhqchat_desktop.{so,dylib}
#       the engine and the desktop vault in one library, which the JVM tests
#       and a development run of the desktop app load
#   core/kotlin/hqchatcore-desktop/src/main/kotlin/hqchat/desktop/hqchat_desktop.kt
#       the uniffi bindings of the vault, generated from that library
#
# The bindings are committed, as the core's are (build-android.sh): CI fails
# when the ones it generates differ. The core's own bindings, which this
# library also carries, must come out identical to the committed ones.
#
# Runs inside `nix develop .#android` (a JDK and Gradle for what follows).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
core="$(cd "$here/.." && pwd)"
: "${HQC_SOURCE:?HQC_SOURCE is not set: run inside nix develop}"

target_dir="$core/target/kotlin-host"
case "$(uname -s)" in
  Darwin) lib=libhqchat_desktop.dylib ;;
  *) lib=libhqchat_desktop.so ;;
esac
kotlin_out="$core/kotlin/hqchatcore-desktop/src/main/kotlin/hqchat/desktop/hqchat_desktop.kt"
core_bindings="$core/kotlin/hqchatcore/src/main/kotlin/hqchat/core/hqchat_ffi.kt"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

cd "$core"
cargo build --locked --release -p hqchat-desktop --lib --target-dir "$target_dir"
cargo run -q --locked -p hqchat-ffi --features bindgen --bin uniffi-bindgen -- \
  generate --no-format --library "$target_dir/release/$lib" --language kotlin --out-dir "$work"

if ! cmp -s "$work/hqchat/core/hqchat_ffi.kt" "$core_bindings"; then
  echo "build-host: the core's bindings from the desktop library differ from $core_bindings" >&2
  exit 1
fi
mkdir -p "$(dirname "$kotlin_out")"
cp "$work/hqchat/desktop/hqchat_desktop.kt" "$kotlin_out"
echo "built $target_dir/release/$lib and $kotlin_out"
