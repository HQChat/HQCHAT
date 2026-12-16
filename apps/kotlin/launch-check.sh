#!/usr/bin/env bash
# Installs the release APK on the attached device or emulator and checks it
# reaches the onboarding screen: a stripped binding would show the core refusal
# instead. Another app's "isn't responding" dialog in front (System UI on a
# loaded emulator) is waited out; one for HQChat fails. When it does not get
# there, prints what was on screen, the focused window and the crash log.
# Called by release-check.sh.
#
# Usage: launch-check.sh <apk>
set -euo pipefail

apk=${1:?usage: launch-check.sh <apk>}
app=martin.rougeron.dissqus
limit=${HQCHAT_LAUNCH_SECONDS:-60}
poll=${HQCHAT_LAUNCH_POLL_SECONDS:-1}
fail() {
  echo "release check: $*" >&2
  exit 1
}

# Presses the Wait button of the "isn't responding" dialog in the dump $1.
press_wait() {
  local node bounds x1 y1 x2 y2
  node=$(grep -o '<node[^>]*text="Wait"[^>]*>' <<<"$1" | head -1 || true)
  bounds=$(grep -o 'bounds="\[[0-9]*,[0-9]*\]\[[0-9]*,[0-9]*\]"' <<<"$node" || true)
  [[ -n "$bounds" ]] || return 0
  read -r x1 y1 x2 y2 <<<"$(tr -c '0-9' ' ' <<<"$bounds")"
  adb shell input tap $(((x1 + x2) / 2)) $(((y1 + y2) / 2)) >/dev/null
}

# A debug build signed with another key cannot be replaced in place.
adb uninstall "$app" >/dev/null 2>&1 || true
adb install "$apk" >/dev/null
trap 'adb uninstall "$app" >/dev/null 2>&1 || true' EXIT
adb shell am start -W -n "$app/hqchat.app.android.MainActivity" >/dev/null

screen=""
deadline=$((SECONDS + limit))
while ((SECONDS <= deadline)); do
  screen=$(adb exec-out uiautomator dump /dev/tty 2>&1 || true)
  case "$screen" in
    *"new profile"*)
      echo "release check: the release app loads the core and reaches onboarding"
      exit 0
      ;;
    *"is broken"*) fail "the release app refused its core: R8 stripped part of the binding" ;;
    *"HQChat isn&apos;t responding"* | *"HQChat isn't responding"*) fail "the release app is not responding: Android shows its ANR dialog" ;;
    *"isn&apos;t responding"* | *"isn't responding"*) press_wait "$screen" ;;
  esac
  sleep "$poll"
done

{
  echo "release check: on screen:"
  texts=$(grep -o 'text="[^"]\+"' <<<"$screen" | sed -e 's/^text="//' -e 's/"$//' \
    -e "s/&apos;/'/g" -e 's/&quot;/"/g' -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&amp;/\&/g' || true)
  if [[ -n "$texts" ]]; then
    while IFS= read -r t; do echo "  $t"; done <<<"$texts"
  else
    echo "  (no text; the last dump said: ${screen:0:200})"
  fi
  adb shell dumpsys window windows | grep -E 'mCurrentFocus|mFocusedApp' || true
  pid=$(adb shell pidof "$app" | tr -d '\r' || true)
  echo "release check: crash log:"
  adb logcat -d -b crash -t 50 || true
  if [[ -n "$pid" ]]; then
    echo "release check: the app (pid $pid):"
    adb logcat -d --pid="$pid" -t 50 || true
  else
    echo "release check: the app is not running"
  fi
} >&2
fail "the release app did not reach onboarding within $limit s"
