# HQChat for Android (Kotlin)

The Android app, around the Rust core as the Apple app is
([docs/architecture/multiplatform.md](../../docs/architecture/multiplatform.md)).

| Module | What |
|---|---|
| `shared` | the shell around the core: the effect loop (`CoreShell`), the file store, the transports, the chat store the screens read (`ChatStore`), profiles, push tokens, the username rule. Plain JVM, so its tests run on the host against a host build of the core |
| `android` | the app: the Compose screens (`ui/`), the session and app model that open the real core, the Keystore vault and unlock prompt, FCM and the keep-connected service |

`shared` is plain JVM rather than Kotlin Multiplatform: the uniffi bindings
are JVM code (JNA), so they cannot sit in `commonMain`. The screens live in
`android` until the desktop app needs them too.

The core comes from the included build [`core/kotlin`](../../core/kotlin)
(its Kotlin bindings and the AAR with the `.so` for each ABI).

```bash
nix develop .#android
core/hqchat-ffi/build-android.sh      # once after a clone and after every core change
scripts/check.sh android              # builds, JVM tests, Android lint
scripts/android-emulator.sh           # a headless emulator, then:
scripts/check.sh android-device       # the instrumented tests on it
scripts/gradle-lock.sh                # after changing a dependency's version
```

Every dependency is pinned twice: its version in each module's
`gradle.lockfile`, and its SHA-256 in `gradle/verification-metadata.xml` (one
per build, here and in `core/kotlin`). A build that meets a file it has no
checksum for stops; `scripts/gradle-lock.sh` rewrites both lists, and its diff
is what a review reads.

## Release

`apps/kotlin/release-check.sh` builds what Play gets, `android-release.aab`:
minified by R8 (keep rules for the binding in `android/proguard-rules.pro`),
signed with the upload key, every `.so` on a 16 KB boundary; with a device
attached it installs the release APK and waits for onboarding, which a
stripped binding would never reach. The upload key and build number come from
the environment:

| Variable | What |
|---|---|
| `HQCHAT_UPLOAD_KEYSTORE`, `_KEYSTORE_PASSWORD`, `_KEY_ALIAS`, `_KEY_PASSWORD` | the upload key (Play App Signing holds the app signing key); without them a throwaway key checks everything else |
| `HQCHAT_VERSION_CODE` | the build number, rising with every upload |
| `HQCHAT_FIREBASE_APP_ID`, `_API_KEY`, `_PROJECT_ID`, `_SENDER_ID` | FCM; without them the build runs with push off |

The version users see is `hqchat.versionName` in `gradle.properties`. The
**Android release** workflow (`.github/workflows/android-release.yml`, by hand
from `main`) builds it with the real key and uploads it to Play's internal
track through `play-upload.mjs`, which calls the Play Developer API itself.
Play steps: [docs/product/publishing.md](../../docs/product/publishing.md#android).

PolyForm Strict 1.0.0 ([LICENSE.md](LICENSE.md)); third-party components in
[third-party.md](third-party.md).
