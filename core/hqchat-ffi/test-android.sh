#!/usr/bin/env bash
# Runs the HQC known-answer tests (core/hqc/tests) on the connected Android
# device or emulator, built for its ABI with the flags the app's library is
# built with (build-android.sh): the same digests as on every other target.
#
# Runs inside `nix develop .#android` with one device online (`adb devices`).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
core="$(cd "$here/.." && pwd)"
: "${HQC_SOURCE:?HQC_SOURCE is not set: run inside nix develop .#android}"

abi="$(adb shell getprop ro.product.cpu.abi | tr -d '\r')"
case "$abi" in
  arm64-v8a | x86_64) ;;
  *)
    echo "test-android: unsupported ABI '$abi'" >&2
    exit 1
    ;;
esac
page="-C link-arg=-Wl,-z,max-page-size=16384"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS="$page"
export CARGO_TARGET_X86_64_LINUX_ANDROID_RUSTFLAGS="$page"

case "$abi" in
  arm64-v8a) triple=aarch64-linux-android ;;
  x86_64) triple=x86_64-linux-android ;;
esac

cd "$core"
cargo ndk -t "$abi" --platform 31 test --locked --release -p hqc --no-run --target-dir "$core/target/android"
# cargo-ndk does not pass on cargo's list of test executables: take the
# newest build of each of hqc's test targets (its unit tests, tests/kem.rs).
deps="$core/target/android/$triple/release/deps"
bins=()
for t in hqc kem; do
  newest="$(find "$deps" -maxdepth 1 -type f -perm -u+x -name "$t-*" ! -name '*.*' -print0 |
    xargs -0 ls -t 2>/dev/null | head -1)"
  [[ -n "$newest" ]] || {
    echo "test-android: no $t test binary in $deps" >&2
    exit 1
  }
  bins+=("$newest")
done

dir=/data/local/tmp/hqchat-tests
adb shell "rm -rf $dir && mkdir -p $dir" >/dev/null
status=0
for b in "${bins[@]}"; do
  name="$(basename "$b")"
  adb push "$b" "$dir/$name" >/dev/null
  echo "── $name on $abi"
  # adb shell returns the remote exit status.
  adb shell "chmod 755 $dir/$name && $dir/$name --test-threads=1" || status=1
done
adb shell "rm -rf $dir" >/dev/null
exit "$status"
