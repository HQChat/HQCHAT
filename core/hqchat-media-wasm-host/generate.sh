#!/usr/bin/env bash
# Generates the iOS media sandbox's C: builds the media worker for
# wasm32-wasip1 (hqchat-media-wasm), meters its loops (hqchat-wasm-fuel),
# translates it with wasm2c, and copies wasm2c's runtime beside it, into
# core/target/media-wasm. Prints that directory; hqchat-media-wasm-host's
# build script compiles it when HQCHAT_MEDIA_WASM names it.
#
# Runs inside `nix develop .#apple` (the wasm32-wasip1 target and wabt).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
core="$(cd "$here/.." && pwd)"
out="$core/target/media-wasm"
command -v wasm2c >/dev/null || {
  echo "wasm2c not found: run inside nix develop .#apple" >&2
  exit 1
}
runtime="$(cd "$(dirname "$(command -v wasm2c)")/../share/wabt/wasm2c" && pwd)"
include="$(cd "$(dirname "$(command -v wasm2c)")/../include" && pwd)"

# Host tools and the guest each get their own environment: the caller may have
# set a cross compiler (build-apple.sh sets CC to Xcode's clang for iOS).
env -u CC -u AR -u CFLAGS cargo build --manifest-path "$core/Cargo.toml" --locked --release \
  -p hqchat-media-wasm --target wasm32-wasip1 --target-dir "$core/target/wasm" >&2
env -u CC -u AR -u CFLAGS cargo build --manifest-path "$core/Cargo.toml" --locked --release \
  -p hqchat-wasm-fuel --target-dir "$core/target/wasm-tools" >&2

mkdir -p "$out"
"$core/target/wasm-tools/release/hqchat-wasm-fuel" \
  "$core/target/wasm/wasm32-wasip1/release/hqchat-media-wasm.wasm" "$out/media.wasm" >&2
# Only rewrite the C when the module changed, so Cargo rebuilds only then.
if ! cmp -s "$out/media.wasm" "$out/.translated.wasm" 2>/dev/null || [[ ! -f "$out/media.c" ]]; then
  wasm2c -n media "$out/media.wasm" -o "$out/media.c"
  cp "$out/media.wasm" "$out/.translated.wasm"
fi
for f in wasm-rt-impl.c wasm-rt-impl.h wasm-rt-mem-impl.c wasm-rt-mem-impl-helper.inc \
  wasm-rt-exceptions-impl.c wasm-rt-impl-tableops.inc; do
  cmp -s "$runtime/$f" "$out/$f" 2>/dev/null || cp "$runtime/$f" "$out/$f"
done
for f in wasm-rt.h wasm-rt-exceptions.h; do
  cmp -s "$include/$f" "$out/$f" 2>/dev/null || cp "$include/$f" "$out/$f"
done
chmod u+w "$out"/*
echo "$out"
