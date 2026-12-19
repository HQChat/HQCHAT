#!/usr/bin/env bash
# android-emulator.sh against stand-ins for emulator, adb and avdmanager: an
# emulator that boots is reported ready; one that dies at start, or never
# boots, fails within seconds instead of holding CI until its timeout, and
# the failure shows the emulator's own log. Nothing here starts an emulator.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "android emulator test: $*" >&2
  exit 1
}

# --- stand-ins -------------------------------------------------------------
# $MODE: boots (ready on the second poll), dies (exits at once), hangs (never
# boots), lost (avdmanager reports success but writes no AVD). The emulator
# finds an AVD only in $ANDROID_AVD_HOME and avdmanager writes to its own
# default unless that is set, as the two tools from the Nix SDK do on Linux.
mkdir -p "$work/bin"
cat >"$work/bin/emulator" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$1" == -list-avds ]]; then
  for f in "${ANDROID_AVD_HOME:-$STATE/nowhere}"/*.ini; do [[ -e "$f" ]] && basename "$f" .ini; done
  exit 0
fi
[[ -e "${ANDROID_AVD_HOME:-$STATE/nowhere}/$2.ini" ]] || { echo "ERROR | Unknown AVD name [$2]"; exit 1; }
case "$MODE" in
  boots) touch "$STATE/started"; exec sleep 60 ;;
  dies) echo "PANIC: Missing emulator engine program for 'x86_64' CPU."; exit 1 ;;
  hangs) echo "emulator: still loading"; exec sleep 60 ;;
esac
EOF
cat >"$work/bin/adb" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "adb $*" >>"$STATE/calls"
case "$*" in
  "wait-for-device") exec sleep 60 ;;
  "shell getprop sys.boot_completed")
    [[ -e "$STATE/started" ]] || { echo "adb: no devices/emulators found" >&2; exit 1; }
    if [[ -e "$STATE/polled" ]]; then echo 1; else touch "$STATE/polled"; echo 0; fi ;;
  "shell getprop ro.build.version.release") echo 16 ;;
  "shell settings put global "*) ;;
  *) echo "adb stand-in: unexpected: $*" >&2; exit 2 ;;
esac
EOF
cat >"$work/bin/avdmanager" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
cat >/dev/null
[[ "$MODE" == lost ]] && exit 0
name=""
while (($#)); do [[ "$1" == -n ]] && name="$2"; shift; done
dir="${ANDROID_AVD_HOME:-$HOME/.android/avd-default}"
mkdir -p "$dir"
touch "$dir/$name.ini"
EOF
chmod +x "$work/bin"/*

# Runs the script in $1's mode; fails the test if it takes more than 30 s.
run() {
  local state="$work/state.$1"
  mkdir -p "$state" "$work/tmp.$1" "$work/home.$1"
  MODE="$1" STATE="$state" HOME="$work/home.$1" PATH="$work/bin:$PATH" ANDROID_HOME="$work" TMPDIR="$work/tmp.$1" \
    HQCHAT_EMULATOR_BOOT_SECONDS=4 HQCHAT_EMULATOR_POLL_SECONDS=1 \
    "$here/android-emulator.sh" >"$work/out.$1" 2>&1 &
  local pid=$! start=$SECONDS
  while kill -0 "$pid" 2>/dev/null; do
    if ((SECONDS - start > 30)); then
      kill "$pid"
      fail "$1: still running after 30 s"
    fi
    sleep 1
  done
  wait "$pid"
}

# --- an emulator that boots ------------------------------------------------
run boots || fail "boots: failed: $(cat "$work/out.boots")"
grep -q "emulator ready: 16" "$work/out.boots" || fail "boots: no ready line"
grep -q "adb shell settings put global hide_error_dialogs 1" "$work/state.boots/calls" ||
  fail "boots: error dialogs are left on, and one in front hides the app under test"

# --- an emulator that dies at start ----------------------------------------
if run dies; then fail "dies: reported success"; fi
grep -q "emulator exited" "$work/out.dies" || fail "dies: does not say the emulator exited"
grep -q "PANIC: Missing emulator engine" "$work/out.dies" || fail "dies: the emulator's log is not shown"

# --- an emulator that never boots ------------------------------------------
if run hangs; then fail "hangs: reported success"; fi
grep -q "no boot within 4 s" "$work/out.hangs" || fail "hangs: no timeout message"
grep -q "still loading" "$work/out.hangs" || fail "hangs: the emulator's log is not shown"

# --- avdmanager that leaves no AVD -----------------------------------------
if run lost; then fail "lost: reported success"; fi
grep -q "no AVD hqchat-test" "$work/out.lost" || fail "lost: does not say the AVD is missing"
if grep -q "emulator starting" "$work/out.lost"; then fail "lost: started the emulator anyway"; fi

echo "android emulator test: ok"
