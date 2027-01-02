#!/usr/bin/env bash
# Writes down what the two Kotlin builds depend on, after a version change:
# the resolved versions (gradle.lockfile in each module) and the SHA-256 of
# every file (gradle/verification-metadata.xml). Read the diff before it is
# committed: it is the list of what is newly trusted.
#
#   nix develop .#android --command scripts/gradle-lock.sh
#
# The native libraries are not needed, only the Kotlin bindings, which are
# committed. The result is the same on every system: the one file published
# per system, aapt2, comes from the dev shell's SDK, not from Maven.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"

# Gradle writes down only what it fetches, and leaves out the parents of files
# it already holds. An empty home for each build makes it fetch everything, as
# CI does.
home="$(mktemp -d)"
trap 'rm -rf "$home"' EXIT

# The tasks are those whose tools Gradle fetches only when they run.
write() {
  local build="$1"
  shift
  rm -f "$root/$build/gradle/verification-metadata.xml"
  export GRADLE_USER_HOME="$home/$build"
  mkdir -p "$GRADLE_USER_HOME"
  gradle -p "$root/$build" --console=plain --no-configuration-cache --write-locks \
    --write-verification-metadata sha256 "$@"
  # The daemon takes a moment to let go of its home.
  gradle --stop >/dev/null
  sleep 5
  rm -rf "$GRADLE_USER_HOME"
}

write core/kotlin :hqchatcore:testClasses :hqchatcore-desktop:testClasses :hqchatcore-android:assembleRelease \
  :hqchatcore-android:assembleDebugAndroidTest
write apps/kotlin :shared:testClasses :android:assembleDebug :android:assembleDebugAndroidTest :android:lintDebug \
  :android:assembleRelease :android:bundleRelease
