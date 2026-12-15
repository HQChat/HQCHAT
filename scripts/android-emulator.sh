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

# One AVD folder for both tools: unset, avdmanager and the emulator from the
# Nix SDK default to different ones on Linux, and the emulator finds no AVD.
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
mkdir -p "$ANDROID_AVD_HOME"
if ! emulator -list-avds | grep -qx "$name"; then
  echo no | avdmanager -s create avd -n "$name" -k "$image" -d pixel_6 >/dev/null
fi
if [[ ! -e "$ANDROID_AVD_HOME/$name.ini" ]]; then
  echo "android-emulator: no AVD $name in $ANDROID_AVD_HOME after avdmanager created it" >&2
  exit 1
fi

log="${TMPDIR:-/tmp}/hqchat-emulator.log"
nohup emulator -avd "$name" -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect >"$log" 2>&1 &
pid=$!
echo "emulator starting (log: $log)"

# Polls instead of `adb wait-for-device`, which waits forever for an emulator
# that has died: either one ends the wait with the emulator's own log.
limit="${HQCHAT_EMULATOR_BOOT_SECONDS:-600}"
poll="${HQCHAT_EMULATOR_POLL_SECONDS:-3}"
deadline=$((SECONDS + limit))
until [[ "$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "android-emulator: the emulator exited before it booted; its log:" >&2
    tail -40 "$log" >&2
    exit 1
  fi
  if ((SECONDS > deadline)); then
    echo "android-emulator: no boot within $limit s; the emulator's log:" >&2
    tail -40 "$log" >&2
    kill "$pid" 2>/dev/null || true
    exit 1
  fi
  sleep "$poll"
done
# Animations off: UI tests wait on nothing that is only decoration.
for s in window_animation_scale transition_animation_scale animator_duration_scale; do
  adb shell settings put global "$s" 0
done
# No crash or ANR dialogs: System UI freezing under load would cover the app
# under test; a crash or hang of the app still shows in its tests and logs.
adb shell settings put global hide_error_dialogs 1
echo "emulator ready: $(adb shell getprop ro.build.version.release | tr -d '\r') on $abi"
