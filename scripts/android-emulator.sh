#!/usr/bin/env bash
# Starts a headless Android emulator for `scripts/check.sh android-device`
# and waits until it has booted: Android 16 (API 36), Google APIs, the host's
# ABI (arm64-v8a on Apple silicon, x86_64 on CI). The AVD is created on first
# use. Leaves the emulator running; `adb emu kill` stops it.
#
# Runs inside `nix develop .#android`.
set -euo pipefail

: "${ANDROID_HOME:?ANDROID_HOME is not set: run inside nix develop .#android}"
name=hqchat-test
case "$(uname -m)" in
  arm64 | aarch64) abi=arm64-v8a ;;
  *) abi=x86_64 ;;
esac
image="system-images;android-36;google_apis;$abi"

if ! emulator -list-avds | grep -qx "$name"; then
  echo no | avdmanager -s create avd -n "$name" -k "$image" -d pixel_6 >/dev/null
fi

log="${TMPDIR:-/tmp}/hqchat-emulator.log"
nohup emulator -avd "$name" -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect >"$log" 2>&1 &
echo "emulator starting (log: $log)"

adb wait-for-device
deadline=$((SECONDS + 600))
until [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; do
  if ((SECONDS > deadline)); then
    echo "android-emulator: no boot within 10 minutes" >&2
    tail -20 "$log" >&2
    exit 1
  fi
  sleep 3
done
# Animations off: UI tests wait on nothing that is only decoration.
for s in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell settings put global "$s" 0
done
echo "emulator ready: $(adb shell getprop ro.build.version.release | tr -d '\r') on $abi"
