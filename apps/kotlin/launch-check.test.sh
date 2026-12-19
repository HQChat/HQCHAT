#!/usr/bin/env bash
# launch-check.sh against a stand-in for adb: the release app reaching
# onboarding passes, the core refusal fails as a stripped binding, a system
# "isn't responding" dialog in front is waited out, one naming HQChat fails,
# and a screen that never shows onboarding fails within the limit with what
# was on screen, the focused window and the crash log, so a CI failure says why.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "launch check test: $*" >&2
  exit 1
}

# --- stand-in ----------------------------------------------------------------
# $MODE: onboarding (on the second look), broken (the core refusal), anr (a
# System UI dialog that Wait dismisses), stuck (a System UI dialog that stays),
# hang (a dialog for HQChat itself).
mkdir -p "$work/bin"
cat >"$work/bin/adb" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "adb $*" >>"$STATE/calls"
case "$*" in
  "uninstall "* | "install "* | "shell am start "*) ;;
  "exec-out uiautomator dump /dev/tty")
    case "$MODE" in
      onboarding)
        if [[ -e "$STATE/looked" ]]; then
          echo '<hierarchy><node text="Create a new profile" /></hierarchy>'
        else
          touch "$STATE/looked"
          echo "ERROR: could not get idle state." >&2
          exit 1
        fi ;;
      broken) echo '<hierarchy><node text="HQChat is broken" /></hierarchy>' ;;
      anr)
        if [[ -e "$STATE/tapped" ]]; then
          echo '<hierarchy><node text="Create a new profile" /></hierarchy>'
        else
          echo '<hierarchy><node text="System UI isn&apos;t responding" bounds="[60,1000][1020,1100]" /><node index="2" text="Wait" class="android.widget.Button" bounds="[540,1200][780,1320]" /></hierarchy>'
        fi ;;
      stuck) echo '<hierarchy><node text="System UI isn&apos;t responding" /><node text="Wait" bounds="[540,1200][780,1320]" /></hierarchy>' ;;
      hang) echo '<hierarchy><node text="HQChat isn'"'"'t responding" /><node text="Wait" bounds="[540,1200][780,1320]" /></hierarchy>' ;;
    esac ;;
  "shell input tap "*) touch "$STATE/tapped" ;;
  "shell dumpsys window windows") echo "  mCurrentFocus=Window{1 u0 Application Not Responding: com.android.systemui}" ;;
  "shell pidof "*) echo 4242 ;;
  "logcat -d -b crash -t 50") echo "E AndroidRuntime: FATAL EXCEPTION: main" ;;
  "logcat -d --pid=4242 -t 50") echo "I hqchat: still starting" ;;
  *) echo "adb stand-in: unexpected: $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$work/bin/adb"
touch "$work/app.apk"

# Runs the check in $1's mode; fails the test if it takes more than 30 s.
run() {
  local state="$work/state.$1"
  mkdir -p "$state"
  MODE="$1" STATE="$state" PATH="$work/bin:$PATH" \
    HQCHAT_LAUNCH_SECONDS=3 HQCHAT_LAUNCH_POLL_SECONDS=1 \
    "$here/launch-check.sh" "$work/app.apk" >"$work/out.$1" 2>&1 &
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

# --- onboarding --------------------------------------------------------------
run onboarding || fail "onboarding: failed: $(cat "$work/out.onboarding")"
grep -q "reaches onboarding" "$work/out.onboarding" || fail "onboarding: no success line"
grep -q "adb uninstall martin.rougeron.dissqus" "$work/state.onboarding/calls" || fail "onboarding: the app is not removed after"

# --- the core refusal --------------------------------------------------------
if run broken; then fail "broken: reported success"; fi
grep -q "R8 stripped part of the binding" "$work/out.broken" || fail "broken: no binding message"

# --- a System UI dialog in front -------------------------------------------
run anr || fail "anr: failed: $(cat "$work/out.anr")"
grep -q "reaches onboarding" "$work/out.anr" || fail "anr: no success line"
grep -q "adb shell input tap 660 1260" "$work/state.anr/calls" || fail "anr: Wait was not pressed"

# --- HQChat itself not responding -------------------------------------------
if run hang; then fail "hang: reported success"; fi
grep -q "the release app is not responding" "$work/out.hang" || fail "hang: no ANR message"
if grep -q "input tap" "$work/state.hang/calls"; then fail "hang: waited out the app's own ANR"; fi

# --- a screen that never shows onboarding -----------------------------------
if run stuck; then fail "stuck: reported success"; fi
out="$work/out.stuck"
grep -q "did not reach onboarding within 3 s" "$out" || fail "stuck: no timeout message"
grep -q "System UI isn't responding" "$out" || fail "stuck: what was on screen is not shown"
grep -q "mCurrentFocus=.*Application Not Responding" "$out" || fail "stuck: the focused window is not shown"
grep -q "FATAL EXCEPTION: main" "$out" || fail "stuck: the crash log is not shown"
grep -q "still starting" "$out" || fail "stuck: the app's log is not shown"

echo "launch check test: ok"
