#!/usr/bin/env bash
# Builds the core for the Android app:
#
#   core/kotlin/hqchatcore-android/src/main/jniLibs/<abi>/libhqchat_ffi.so
#       arm64-v8a (devices) and x86_64 (the emulator on Intel), Android 12+
#       (API 31), linked for 16 KB pages
#   core/kotlin/hqchatcore/src/main/kotlin/hqchat/core/hqchat_ffi.kt
#       the uniffi bindings, generated from that library
#
# As on Apple (build-apple.sh): the libraries are never committed and are
# built here, once after a clone and after every core change; the bindings
# are committed, so a change to the core's Kotlin surface shows in review, and
# CI fails when the ones it generates differ from them. `.built-from` records
# the commit built, or `dirty` when the core's inputs had uncommitted changes.
#
# Runs inside `nix develop .#android` (Rust with the Android targets,
# cargo-ndk, the NDK, HQC_SOURCE).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
core="$(cd "$here/.." && pwd)"
: "${HQC_SOURCE:?HQC_SOURCE is not set: run inside nix develop .#android}"
: "${ANDROID_NDK_HOME:?ANDROID_NDK_HOME is not set: run inside nix develop .#android}"

api=31
abis=(arm64-v8a x86_64)
target_dir="$core/target/android"
jnilibs="$core/kotlin/hqchatcore-android/src/main/jniLibs"
kotlin_out="$core/kotlin/hqchatcore/src/main/kotlin/hqchat/core/hqchat_ffi.kt"
lib=libhqchat_ffi.so
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

built_from="$(git -C "$core" rev-parse HEAD)"
if [[ -n "$(git -C "$core/.." status --porcelain -- core native flake.nix flake.lock)" ]]; then
  built_from=dirty
fi
rm -f "$jnilibs/.built-from"

# 16 KB pages: Play requires them of every app targeting Android 15+, and a
# library linked for 4 KB pages does not load on such devices.
page="-C link-arg=-Wl,-z,max-page-size=16384"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="$page"
export CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS="$page"

rm -rf "$jnilibs"
cd "$core"
ndk_args=()
for a in "${abis[@]}"; do ndk_args+=(-t "$a"); done
cargo ndk "${ndk_args[@]}" --platform "$api" -o "$jnilibs" \
  build --locked --release -p hqchat-ffi --lib --target-dir "$target_dir"

host_bin="$(dirname "$(find "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt" -name llvm-strip -type f -o -name llvm-strip -type l | head -1)")"
for a in "${abis[@]}"; do
  so="$jnilibs/$a/$lib"
  [[ -f "$so" ]] || {
    echo "build-android: $so was not built" >&2
    exit 1
  }
  # Debug info and local symbols out; the exported ones stay.
  "$host_bin/llvm-strip" --strip-debug --discard-all "$so"
  # Every loadable segment aligned to 16 KB, or the build fails.
  bad="$("$host_bin/llvm-readelf" -lW "$so" | awk '$1 == "LOAD" && $NF != "0x4000" { print $NF }')"
  if [[ -n "$bad" ]]; then
    echo "build-android: $a/$lib has LOAD segments aligned to $bad, not 16 KB" >&2
    exit 1
  fi
done

# The bindings come from the library's own metadata, so they always match it.
cargo run -q --manifest-path "$core/Cargo.toml" --locked -p hqchat-ffi --features bindgen --bin uniffi-bindgen -- \
  generate --no-format --library "$jnilibs/arm64-v8a/$lib" --language kotlin --out-dir "$work"
mkdir -p "$(dirname "$kotlin_out")"
cp "$work/hqchat/core/hqchat_ffi.kt" "$kotlin_out"
printf '%s\n' "$built_from" >"$jnilibs/.built-from"

echo "built $jnilibs and $kotlin_out"
du -h "$jnilibs"/*/"$lib" | sed "s|$jnilibs/||"
