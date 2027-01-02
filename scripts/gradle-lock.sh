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

# The tasks are those whose tools Gradle fetches only when they run.
write() {
  local build="$1"
  shift
  rm -f "$root/$build/gradle/verification-metadata.xml"
  gradle -p "$root/$build" --console=plain --no-configuration-cache --write-locks \
    --write-verification-metadata sha256 "$@"
}

write core/kotlin :hqchatcore:testClasses :hqchatcore-desktop:testClasses :hqchatcore-android:assembleRelease \
  :hqchatcore-android:assembleDebugAndroidTest
write apps/kotlin :shared:testClasses :android:assembleDebug :android:assembleDebugAndroidTest :android:lintDebug \
  :android:assembleRelease :android:bundleRelease
