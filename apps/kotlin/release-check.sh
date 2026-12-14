#!/usr/bin/env bash
# The release build as Google Play gets it, checked before it goes:
#   · minified by R8, and still able to load the core through JNA and uniffi;
#   · the bundle and the APK signed with the upload key;
#   · every .so uncompressed on a 16 KB boundary (Play's page-size rule).
# With a device or emulator attached (adb), the release APK is installed and
# must reach the onboarding screen: a stripped binding would show the core
# refusal instead.
#
# The upload key comes from HQCHAT_UPLOAD_KEYSTORE, _KEYSTORE_PASSWORD,
# _KEY_ALIAS and _KEY_PASSWORD; without them a throwaway key is made, which
# checks everything but the key itself.
#
# Run inside `nix develop .#android`, from anywhere.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
app=martin.rougeron.dissqus
out=$here/android/build/outputs
tools=$ANDROID_HOME/build-tools/36.0.0
fail() {
  echo "release check: $*" >&2
  exit 1
}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
if [ -z "${HQCHAT_UPLOAD_KEYSTORE:-}" ]; then
  keytool -genkeypair -keystore "$work/upload.jks" -storetype PKCS12 -storepass check-only -keypass check-only \
    -alias upload -keyalg RSA -keysize 3072 -validity 1 -dname "CN=HQChat release check" >/dev/null 2>&1
  export HQCHAT_UPLOAD_KEYSTORE=$work/upload.jks HQCHAT_UPLOAD_KEYSTORE_PASSWORD=check-only \
    HQCHAT_UPLOAD_KEY_ALIAS=upload HQCHAT_UPLOAD_KEY_PASSWORD=check-only
fi

gradle -p "$here" --console=plain -q :android:bundleRelease :android:assembleRelease

aab=$out/bundle/release/android-release.aab
apk=$out/apk/release/android-release.apk
[ -s "$out/mapping/release/mapping.txt" ] || fail "R8 did not run: the release is not minified"
# Not -strict: a throwaway key is self-signed and expires tomorrow, which -strict refuses.
case $(jarsigner -verify "$aab" 2>/dev/null || true) in *"jar verified"*) ;; *) fail "the bundle is not signed" ;; esac
"$tools/apksigner" verify --min-sdk-version 31 "$apk" || fail "the APK is not signed"
"$tools/zipalign" -c -P 16 4 "$apk" || fail "a .so is not on a 16 KB boundary"
case $(unzip -Z1 "$aab") in *base/lib/arm64-v8a/libhqchat_ffi.so*) ;; *) fail "the bundle has no arm64 core" ;; esac
echo "release check: signed, minified, aligned ($(du -h "$aab" | cut -f1) bundle)"

if ! adb get-state >/dev/null 2>&1; then
  echo "release check: no device attached, the launch is not checked"
  exit 0
fi
# A debug build signed with another key cannot be replaced in place.
adb uninstall "$app" >/dev/null 2>&1 || true
adb install "$apk" >/dev/null
trap 'adb uninstall "$app" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT
adb shell am start -W -n "$app/hqchat.app.android.MainActivity" >/dev/null
for _ in $(seq 1 30); do
  screen=$(adb exec-out uiautomator dump /dev/tty 2>/dev/null || true)
  case "$screen" in
    *"new profile"*)
      echo "release check: the release app loads the core and reaches onboarding"
      exit 0
      ;;
    *"is broken"*) fail "the release app refused its core: R8 stripped part of the binding" ;;
  esac
  sleep 1
done
adb logcat -d -t 200 | grep -E "AndroidRuntime|$app" | tail -20 >&2 || true
fail "the release app did not reach onboarding"
